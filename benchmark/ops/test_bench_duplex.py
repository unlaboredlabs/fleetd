"""Synthetic QA only. Run in benchmark/ops: python3 -m unittest test_bench_duplex"""

import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from datetime import datetime, timedelta, timezone
import errno
from hashlib import sha256
import http.client
import ipaddress
import json
import logging
from pathlib import Path
import socket
import ssl
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from websockets.asyncio.client import ClientConnection
from websockets.exceptions import ConnectionClosed
from websockets.sync.server import serve

from bench_duplex import Bridge, FAILURES, RTO_MAX, TCP_RTO_MAX_MS, USER_TIMEOUT, cap_retries
import bench_lifecycle_rounds as rounds
from bench_model_http import ChatResponse, ERROR_LIMIT, ModelResponse, clean, dump, validate


MODEL = 'gpt-6.3-astra'
CHAT = Path(__file__).with_name('fixtures') / 'chat'
CHAT_PATH = '/v1/chat/completions'
SCOPE = dict(bootId='boot', parentDev='2', parentIno='3', netnsIno='4')
REQUEST = dict(model=MODEL, reasoning={'effort': 'medium'}, input='hello', stream=True)
LOCAL = dict(type='function', name='request_user_input', description='Ask', strict=False,
             parameters={'type': 'object', 'properties': {}})
NAMESPACE = dict(type='namespace', name='message_user', description='Local', tools=[LOCAL])
METADATA = {'x-codex-window-id': 'window', 'turn_id': 'turn', 'thread_id': 'thread',
            'x-codex-turn-metadata': '{"model":"gpt-6.3-astra"}', 'root_turn_id': 'root',
            'x-codex-installation-id': 'installation', 'session_id': 'not-the-assignment'}
FIRST_TURN = dict(REQUEST, client_metadata=METADATA, reasoning={'effort': 'medium', 'summary': 'auto'},
                  input=[{'type': 'message', 'role': 'user', 'content': [{'type': 'input_text', 'text': 'hello'}]}],
                  tools=[dict(LOCAL, name='exec_command'), NAMESPACE], tool_choice='auto', include=[],
                  parallel_tool_calls=True, prompt_cache_key='fixture', store=False)
BINDING = dict(workspaceId='workspace', botId='["devbox","qa"]', attemptRef='attempt', jobId='job',
               allocationId='allocation', manifestSha256='1' * 64)


def encoded(raw):
    return base64.b64encode(raw).decode()


def tls(root):
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, 'devbox')])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(1).not_valid_before(now - timedelta(minutes=1)).not_valid_after(now + timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]), False)
            .sign(key, hashes.SHA256()))
    pem = serialization.Encoding.PEM
    (root / 'cert').write_bytes(cert.public_bytes(pem))
    (root / 'key').write_bytes(key.private_bytes(pem, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(root / 'cert', root / 'key')
    pin = key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return context, sha256(pin).hexdigest()


class ChatPolicyTest(unittest.TestCase):
    def test_function_and_stream_boundaries(self):
        assignment = dict(api='chat', model=MODEL, effort='medium')
        payload = json.loads((CHAT / 'stream.request.json').read_bytes())
        tools = [dict(type='function', function=dict(name=f'local_{index}')) for index in range(128)]
        tools[0]['function'].update(name='a' * 128, description='é' * 8192, parameters={'x': 'a' * 65528})
        for choice in ('none', 'auto', 'required'):
            validate(dict(payload, tools=tools, tool_choice=choice), assignment)
        for change in (dict(tools=tools + [dict(type='function', function=dict(name='overflow'))]),
                       dict(tools=[dict(type='function', function=dict(name='a' * 129))]),
                       dict(tools=[dict(type='function', function=dict(type='function', name='echo'))]),
                       dict(stream_options=dict(include_usage=True, extra=False)),
                       dict(stream_options=dict(include_usage=False)), dict(stream=1)):
            self.assertRaises(ValueError, validate, dict(payload, **change), assignment)

    def test_response_headers(self):
        for stream, mime in ((False, 'text/event-stream'), (True, 'application/json')):
            self.assertRaises(ValueError, ChatResponse(stream).start, 200, mime)
            for status in (201, 403, 502):
                self.assertRaises(ValueError, ChatResponse(not stream).start, status, mime)

    def test_plain_usage_and_choice(self):
        body = json.loads((CHAT / 'plain.response.json').read_bytes())
        usage = body['usage']
        choice = body['choices'][0]
        for change in (dict(usage=None), dict(usage=dict(usage, total_tokens=43)),
                       dict(usage=dict(usage, prompt_tokens=True)), dict(usage=dict(usage, completion_tokens=12.0)),
                       dict(usage=dict(usage, extra=0)), dict(extra=None), dict(model='other'),
                       dict(choices=[choice] * 2), dict(choices=[dict(choice, finish_reason='stop')]),
                       dict(choices=[dict(choice, message=dict(choice['message'], refusal='no'))]),
                       dict(choices=[dict(choice, message=dict(choice['message'], tool_calls=[]))])):
            response = ChatResponse(False)
            self.assertEqual(response.feed(json.dumps(dict(body, **change)).encode()), b'')
            self.assertRaises(ValueError, response.finish)
        del usage['completion_tokens_details']
        body['choices'] = [dict(index=0, message=dict(role='assistant', content='ok'), finish_reason='stop')]
        raw = json.dumps(body).encode()
        response = ChatResponse(False)
        response.feed(raw)
        self.assertEqual(response.finish(), raw)

    def test_stream_split_function_calls(self):
        raw = (CHAT / 'stream.response.sse').read_bytes()
        first, text, finish, usage, done, _ = raw.split(b'\n\n')
        call = dict(index=0, id='call', type='function', function=dict(name='echo', arguments='{'))
        more = dict(index=0, function=dict(arguments='}'))
        event = json.loads(text[6:])
        chunks = [first]
        for fragment in (call, more):
            event['choices'][0]['delta'] = dict(tool_calls=[fragment])
            chunks.append(b'data: ' + json.dumps(event).encode())
        chunks.extend([finish.replace(b'"stop"', b'"tool_calls"'), usage, done, b''])
        wire = b'\r\n\r\n'.join(chunks)
        response = ChatResponse(True)
        self.assertEqual(b''.join(response.feed(bytes([byte])) for byte in wire), wire)
        self.assertEqual(response.finish(), b'')

    def test_stream_invalid_sequence_or_usage(self):
        first, text, finish, usage, done, _ = (CHAT / 'stream.response.sse').read_bytes().split(b'\n\n')
        for events in ([text, finish, usage, done], [first, first, finish, usage, done],
                       [first, usage, done], [first, finish, done], [first, finish, usage],
                       [first, finish, usage, usage, done], [first, finish, usage, done, done],
                       [first, text.replace(b'"created":2', b'"created":3'), finish, usage, done],
                       [first, text.replace(b'"content"', b'"thinking"'), finish, usage, done],
                       [first, finish, usage.replace(b'"reasoning_tokens":3', b'"reasoning_tokens":6'), done],
                       [first, finish, usage.replace(b'"reasoning_tokens":3', b'"reasoning_tokens":-1'), done],
                       [first, finish, usage.replace(b'"total_tokens":13', b'"total_tokens":13,"total_tokens":13'), done]):
            with self.subTest(events=events), self.assertRaises(ValueError):
                response = ChatResponse(True)
                response.feed(b'\n\n'.join(events + [b'']))
                response.finish()


class RelayTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        context, pin = tls(self.root)
        self.signer = ed25519.Ed25519PrivateKey.generate()
        self.frames, self.responses, self.remote, self.calls = [], [], {}, {}
        self.interval = 'interval'
        self.upgraded, self.stopped, self.beat = threading.Event(), threading.Event(), threading.Event()
        self.uploaded = threading.Event()
        self.second_beat, self.blocked = threading.Event(), threading.Event()
        self.errors = []
        self.addCleanup(self.assertEqual, self.errors, [])
        self.fault = None
        self.seq, self.previous = 0, None
        self.mode = 'native'
        self.lifecycle = {}
        self.chat_reply = None
        self.script = []
        self.limit = 10
        server = serve(self.handle, '127.0.0.1', 0, ssl=context, subprotocols=['bench.duplex.v4'],
                       ping_interval=None, open_timeout=60, close_timeout=1, logger=logging.Logger('fixture', logging.CRITICAL))
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.relay_plan = dict(origin=f'https://127.0.0.1:{server.socket.getsockname()[1]}',
                               tlsSpkiSha256=['0' * 64, pin], publicKey=encoded(self.signer.public_key().public_bytes_raw()))

    def handle(self, ws):
        try:
            self.relay(ws)
        except Exception as error:
            self.errors.append(error)

    def relay(self, ws):
        self.upgraded.set()
        self.ws = ws
        self.assertEqual(ws.request.path, '/bench/v1/duplex')
        self.assertEqual(ws.request.headers['Authorization'], 'Bearer fixture')
        self.assertEqual(ws.subprotocol, 'bench.duplex.v4')
        ack = 0

        def send(kind, data):
            envelope = dict(seq=len(self.responses) + 1, ack=ack, type=kind, data=data)
            if self.fault == 'gap':
                envelope['seq'] += 1
            if self.fault == 'early':
                envelope['ack'] = 0
            if kind == 'heartbeat':
                if self.fault == 'silent' or (self.fault == 'credit' and not self.blocked.is_set()):
                    return
            self.responses.append(envelope)
            ws.send(json.dumps(envelope))

        def attest(phase):
            body = json.dumps(dict(self.job, phase=phase, intervalId=self.interval, continuous=True))
            signature = self.signer.sign(body.encode())
            if self.fault == 'signature':
                body += ' '
            send(phase, dict(body=body, signature=encoded(signature)))

        def readback(data, event):
            raw = self.remote[data['seq']]
            self.assertEqual(data['digest'], sha256(raw).hexdigest())
            chunk = json.loads(raw)
            self.assertEqual(chunk['binding'], BINDING)
            self.assertEqual(chunk['record']['event'], event)
            return chunk['record']

        active, retired, pending = {}, set(), []
        verified = delayed = None
        try:
            while True:
                try:
                    message = json.loads(ws.recv(timeout=1))
                except TimeoutError:
                    send('heartbeat', {})
                    continue
                self.frames.append(message)
                ack += 1
                self.assertEqual(message['seq'], ack)
                self.assertLessEqual(message['ack'], len(self.responses))
                kind, data = message['type'], message['data']
                if kind == 'hello':
                    self.capped = data.pop('tcpRtoMaxMs')
                    self.assertEqual(data, dict(self.job, scope=SCOPE))
                    attest('ready')
                elif kind == 'heartbeat':
                    if self.beat.is_set():
                        self.second_beat.set()
                    self.beat.set()
                    if self.fault == 'credit' and pending:
                        self.assertEqual(self.kinds()[-1], 'requestEnd')
                        self.blocked.set()
                    if delayed and message['ack'] >= delayed[2]:
                        self.assertEqual(self.kinds()[-1], delayed[0])
                        send(delayed[1], delayed[3])
                        delayed = None
                    send('heartbeat', {})
                elif kind == 'assign':
                    assignment = readback(data, 'modelAssigned')
                    self.assertEqual(dict(assignment, digest=data['digest'], seq=data['seq']), dict(data, event='modelAssigned'))
                    self.assertNotIn(data['dispatchId'], retired)
                    active[data['dispatchId']] = data
                    if self.fault == 'async':
                        send('heartbeat', {})
                        delayed = (kind, 'assigned', len(self.responses), data)
                    else:
                        send('assigned', data)
                elif kind == 'request':
                    assignment = active[data['dispatchId']]
                    for field in ('sessionId', 'model', 'effort'):
                        self.assertEqual(data[field], assignment[field])
                    if assignment['api'] == 'chat':
                        self.assertEqual(data['path'], CHAT_PATH)
                    self.calls[data['id']] = bytearray()
                elif kind == 'body':
                    self.calls[data['id']].extend(base64.b64decode(data['bytes']))
                elif kind == 'requestEnd':
                    pending.append(data['id'])
                    self.uploaded.set()
                    if self.script:
                        pending.remove(data['id'])
                        reply = self.script.pop(0)
                        if reply == 'fault':
                            ws.close()
                            return
                        head, raw, end = reply
                        if head:
                            send('response', dict(id=data['id'], status=head[0], contentType=head[1], retryAfter=head[2]))
                        for offset in range(0, len(raw), 32768):
                            send('body', dict(id=data['id'], bytes=encoded(raw[offset:offset + 32768])))
                        send('responseEnd', dict(id=data['id'], end=end))
                        continue
                    if self.chat_reply:
                        mime, raw = self.chat_reply
                        send('response', dict(**data, status=200, contentType=mime, retryAfter=None))
                        split = min(raw.find(b'\xc3') + 1 or len(raw) // 2, 32768)
                        outstanding = [len(self.responses)]
                        for offset in range(0, len(raw), split):
                            while len(outstanding) >= 60:
                                beat = json.loads(ws.recv(timeout=2))
                                self.assertEqual(beat['type'], 'heartbeat')
                                ack += 1
                                self.assertEqual(beat['seq'], ack)
                                send('heartbeat', {})
                                outstanding = [seq for seq in outstanding if seq > beat['ack']]
                            part = raw[offset:offset + split]
                            send('body', dict(**data, bytes=encoded(part)))
                            outstanding.append(len(self.responses))
                        if self.fault != 'cancel':
                            pending.remove(data['id'])
                            send('responseEnd', dict(data, end='complete'))
                        continue
                    if self.fault in ('hold', 'credit') or (self.fault == 'pair' and len(pending) == 1):
                        continue
                    while pending:
                        number = pending.pop()
                        send('response', dict(id=number, status=200, contentType='text/event-stream', retryAfter=None))
                        payload = json.loads(self.calls[number])
                        answer = payload['input'] if isinstance(payload.get('input'), str) else payload['model']
                        for part in (b'data: ', answer.encode() + b'\n\n'):
                            send('body', dict(id=number, bytes=encoded(part)))
                        send('responseEnd', dict(id=number, end='complete'))
                elif kind == 'cancel':
                    if self.fault == 'credit':
                        self.assertTrue(self.blocked.is_set())
                    pending.remove(data['id'])
                    send('responseEnd', dict(data, end='cancelled'))
                elif kind == 'retire':
                    self.assertFalse(pending)
                    self.assertEqual(active.pop(data['dispatchId'])['sessionId'], data['sessionId'])
                    retired.add(data['dispatchId'])
                    send('retired', data)
                elif kind == 'closure':
                    self.assertFalse(active)
                    self.assertEqual(readback(data, 'empty')['populated'], 0)
                    verified = dict(seq=data['seq'], digest=data['digest'])
                    if self.fault == 'async':
                        send('heartbeat', {})
                        delayed = (kind, 'verified', len(self.responses), verified)
                    else:
                        send('verified', dict(verified, digest='0' * 64) if self.fault == 'readback' else verified)
                elif kind == 'drain':
                    self.assertEqual(data, verified)
                    attest('drained')
                else:
                    self.fail(kind)
        except ConnectionClosed:
            pass

    def start(self):
        self.job = dict(binding=BINDING, trialId='trial', mode=self.mode, networkSha256='2' * 64,
                        relayId='qa', bridgeId='bridge')
        self.bridge = Bridge(binding=BINDING, trial_id='trial', mode=self.mode, network_sha256='2' * 64,
                             relay_id='qa', bridge_id='bridge', relay=self.relay_plan, authorization='fixture',
                             deadline=time.monotonic() + self.limit, on_break=self.stopped.set, spool=self.root,
                             cafile=self.root / 'cert', lifecycle=self.lifecycle)
        self.addCleanup(self.bridge.close)
        ready = self.bridge.ready(SCOPE)
        self.scope = {key: value for key, value in self.job.items() if key != 'binding'}
        self.scope.update(scope=SCOPE, intervalId='interval')
        self.bridge.activate(self.emit({**self.scope, **ready, 'event': 'networkLocked'}))

    def emit(self, record, commit=True):
        self.seq += 1
        line = json.dumps(dict(binding=BINDING, seq=self.seq, previous=self.previous, record=record)) + '\n'
        raw = line.encode()
        (self.root / f'bench.{self.seq}').write_bytes(raw)
        self.previous = sha256(raw).hexdigest()
        if commit:
            self.remote[self.seq] = raw
            (self.root / 'bench.ack').write_text(json.dumps(dict(seq=self.seq, digest=self.previous)))
        return self.seq

    def session(self, api='codex', dispatch=None):
        self.dispatch = dispatch or str(uuid4())
        seq = self.emit(dict(event='modelAssigned', sessionId='session', dispatchId=self.dispatch,
                             api=api, model=MODEL, effort='medium'))
        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        self.port = listener.getsockname()[1]
        self.token = self.bridge.serve(listener, 'session', self.dispatch, api, MODEL, seq)

    def http(self, path='/v1/responses', payload=REQUEST, token=None, timeout=5):
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=timeout)
        try:
            raw = payload if isinstance(payload, bytes) else json.dumps(payload) if payload else None
            client.request('POST' if payload else 'GET', path, raw,
                           {'Authorization': 'Bearer ' + (token or self.token), 'Content-Type': 'application/json'})
            response = client.getresponse()
            return response.status, response.read()
        finally:
            client.close()

    def empty(self, commit=True, populated=0):
        return self.emit(dict(self.scope, event='empty', populated=populated), commit)

    def kinds(self):
        return [frame['type'] for frame in self.frames if frame['type'] != 'heartbeat']

    def test_idle_multiplex_discovery_retire_and_drain(self):
        self.start()
        self.assertTrue(self.beat.wait(3))
        self.session()
        status, raw = self.http('/v1/models', None)
        self.assertEqual((status, json.loads(raw)['data']), (200, [{'id': MODEL, 'object': 'model'}]))
        self.assertEqual(self.kinds(), ['hello', 'assign'])
        self.fault = 'pair'
        requests = [dict(REQUEST, input=value) for value in ('first', 'second')]
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda payload: self.http(payload=payload), requests))
        self.assertEqual(results, [(200, b'data: first\n\n'), (200, b'data: second\n\n')])
        self.assertCountEqual([json.loads(call) for call in self.calls.values()], requests)
        self.bridge.revoke('session', self.dispatch)
        self.assertRaises(OSError, self.http)
        self.session()
        self.bridge.fence()
        drained = self.bridge.drain(self.empty())
        self.assertEqual(drained['intervalId'], 'interval')
        self.assertFalse(self.stopped.is_set())
        self.assertEqual(self.kinds()[-5:], ['retire', 'assign', 'retire', 'closure', 'drain'])

    def test_bad_pin_before_upgrade(self):
        self.relay_plan['tlsSpkiSha256'] = ['0' * 64]
        self.assertRaises(RuntimeError, self.start)
        self.assertFalse(self.upgraded.is_set())
        self.assertTrue(self.stopped.is_set())

    def test_disconnect_irreversible(self):
        self.start()
        self.session()
        self.ws.close()
        self.assertTrue(self.stopped.wait(2))
        self.assertRaises(RuntimeError, self.bridge.check)
        self.assertRaises(RuntimeError, self.bridge.ready, SCOPE)
        self.assertRaises(OSError, self.http)
        self.assertEqual(self.kinds(), ['hello', 'assign'])

    @patch('bench_duplex.LAG', 3)
    def test_idle_heartbeat_required(self):
        self.fault = 'silent'
        self.start()
        self.assertTrue(self.second_beat.wait(4))
        self.bridge.check()
        self.assertTrue(self.stopped.wait(3))
        self.assertRaises(RuntimeError, self.bridge.check)

    def test_transport_ack_does_not_authorize_assignment_or_drain(self):
        self.fault = 'async'
        self.start()
        self.session()
        self.assertIn('assigned', [reply['type'] for reply in self.responses])
        self.bridge.fence()
        self.bridge.drain(self.empty())
        self.assertEqual(self.kinds(), ['hello', 'assign', 'retire', 'closure', 'drain'])

    def test_cancel_needs_stream_credit_but_heartbeat_does_not(self):
        self.start()
        self.session()
        self.fault = 'credit'
        payload = dict(REQUEST, input='x' * (61 * 32768))
        with ThreadPoolExecutor(1) as pool:
            request = pool.submit(self.http, payload=payload)
            self.assertTrue(self.uploaded.wait(3))
            self.bridge.fence()
            self.assertRaises(OSError, request.result)
        self.assertEqual(self.kinds().count('body'), 62)
        self.assertEqual(self.kinds()[-3:], ['requestEnd', 'cancel', 'retire'])

    def test_sequence_gap(self):
        self.fault = 'gap'
        self.assertRaises(RuntimeError, self.start)
        self.assertTrue(self.stopped.is_set())

    def test_ready_must_ack_hello(self):
        self.fault = 'early'
        self.assertRaises(RuntimeError, self.start)
        self.assertTrue(self.stopped.is_set())

    def test_signature_covers_exact_ready_body(self):
        self.fault = 'signature'
        self.assertRaises(RuntimeError, self.start)
        self.assertTrue(self.stopped.is_set())

    def test_retirement_settles_active_stream(self):
        self.start()
        self.session()
        self.fault = 'hold'
        with ThreadPoolExecutor(1) as pool:
            request = pool.submit(self.http)
            self.assertTrue(self.uploaded.wait(3))
            self.bridge.fence()
            self.assertRaises(OSError, request.result)
        self.bridge.drain(self.empty())
        self.assertEqual(self.kinds()[-4:], ['cancel', 'retire', 'closure', 'drain'])

    def test_native_refusals_never_forwarded(self):
        self.start()
        self.session()
        for path in ('https://elsewhere.invalid/v1/responses', '/v1/responses?url=other', '/v1/messages',
                     '/v1/chat/completions', '/v1/responses/compact'):
            self.assertEqual(self.http(path)[0], 403)
        for payload in (dict(REQUEST, model='other'), dict(REQUEST, reasoning={}), dict(REQUEST, upstream='other'),
                        dict(REQUEST, reasoning={'effort': 'high'}), dict(REQUEST, tools=[{'type': 'web_search'}])):
            self.assertEqual(self.http(payload=payload)[0], 403)
        self.assertEqual(self.http(token='wrong')[0], 403)
        self.assertEqual(self.kinds(), ['hello', 'assign'])

    def test_pinned_codex_first_turn(self):
        self.start()
        self.session()
        for payload in (dict(REQUEST, client_metadata={}), dict(REQUEST, tools=[NAMESPACE]), FIRST_TURN):
            with self.subTest(fields=payload.keys()):
                self.assertEqual(self.http(payload=payload)[0], 200)
                self.assertEqual(json.loads(self.calls[len(self.calls)]), payload)
        self.assertEqual([frame['data']['sessionId'] for frame in self.frames if frame['type'] == 'request'],
                         ['session'] * 3)

    def test_responses_baseline_vectors(self):
        self.start()
        self.session()
        accepted = [
            {'tools': [{'type': 'function', 'name': 'local'}, {'type': 'custom', 'name': 'raw', 'format': None}]},
            {'tools': [{'type': 'custom', 'name': 'local', 'format': {'type': 'grammar', 'syntax': 'lark', 'definition': 'x'}}]},
            {'tool_choice': {'type': 'function', 'name': 'local'}},
            {'tool_choice': None, 'input': []},
            {'input': [{}, {'content': None, 'output': 'ok'}, {'type': 'reasoning', 'extra': True}]},
            {'input': [{'type': 'function_call_output', 'output': [{'type': 'tool_result', 'content': 'ok'}]},
                       {'content': [{'type': 'input_text', 'extra': 1}], 'output': None}]},
            {'reasoning': {'effort': 'medium', 'extra': None}, 'text': {'extra': True}, 'temperature': -1,
             'stream': None, 'max_output_tokens': None},
        ]
        for change in accepted:
            payload = dict(REQUEST, **change)
            self.assertEqual(self.http(payload=payload)[0], 200)
            self.assertEqual(json.loads(self.calls[len(self.calls)]), payload)
        refused = [
            {'tools': [{'type': 'function'}, {'type': 'custom', 'format': None, 'extra': 1}]},
            {'tools': [{'type': 'custom', 'format': {'type': 'grammar', 'syntax': 'lark', 'definition': 'x'}}]},
            {'tool_choice': {'type': 'function', 'name': 'local', 'extra': None}},
            {'tools': None}, {'tools': [{'type': 'hosted'}]}, {'tools': [{'format': {}}]},
            {'tool_choice': {'type': 'required'}}, {'tool_choice': 'any'}, {'input': None}, {'input': [None]},
            {'input': [{'type': None}]}, {'input': [{'content': {}}]}, {'input': [{'output': ['text']}]},
            {'input': [{'content': [{'type': 'image'}]}]}, {'input': [{'output': [{'type': 'tool_result'}]}]},
            {'reasoning': None}, {'reasoning': {'effort': None}}, {'store': None}, {'store': 0},
        ]
        for change in refused:
            self.assertEqual(self.http(payload=dict(REQUEST, **change))[0], 403)
        self.assertEqual(self.http(payload={key: value for key, value in REQUEST.items() if key != 'input'})[0], 403)
        self.assertEqual(self.http(payload=json.dumps(REQUEST).replace('true', '1e999').encode())[0], 403)
        self.assertEqual(len(self.calls), len(accepted))

    def test_strict_responses_tools_and_choices(self):
        self.start()
        self.session()
        custom = dict(type='custom', name='local')
        grammar = dict(type='grammar', syntax='regex', definition='é' * 32768)
        for tool in (custom, dict(custom, format={'type': 'text'}), dict(custom, format=grammar), LOCAL):
            self.assertEqual(self.http(payload=dict(REQUEST, tools=[tool]))[0], 200)
        for kind in ('auto', 'any', 'none'):
            self.assertEqual(self.http(payload=dict(REQUEST, tool_choice=dict(type=kind)))[0], 200)
        for kind in ('function', 'custom', 'tool'):
            self.assertEqual(self.http(payload=dict(REQUEST, tool_choice=dict(type=kind, name='local')))[0], 200)
        for tool in (dict(type='function'), dict(type='custom'), dict(LOCAL, extra=True), dict(LOCAL, strict=1),
                     dict(LOCAL, parameters=[]), dict(LOCAL, parameters={'x': 'a' * 65529}), dict(custom, extra=True),
                     dict(custom, name='invalid name'), dict(custom, description='x' * 16385)):
            self.assertEqual(self.http(payload=dict(REQUEST, tools=[tool]))[0], 403)
        for spec in ('text', {}, {'type': 'text', 'extra': True}, dict(grammar, extra=True),
                     dict(grammar, syntax='other'), dict(grammar, definition=''), dict(grammar, definition=1),
                     dict(grammar, definition=grammar['definition'] + 'a')):
            self.assertEqual(self.http(payload=dict(REQUEST, tools=[dict(custom, format=spec)]))[0], 403)
        for choice in (dict(type='auto', name='local'), dict(type='any', extra=True), dict(type='function'),
                       dict(type='custom'), dict(type='tool', name='x' * 129), dict(type='none', extra=None)):
            self.assertEqual(self.http(payload=dict(REQUEST, tool_choice=choice))[0], 403)
        self.assertEqual(len(self.calls), 10)

    def test_pinned_codex_refusals_never_forwarded(self):
        self.start()
        self.session()
        for metadata in ([], {'upstream': 'other'}, {'turn_id': 1}, {'session_id': 'é' * 2049}):
            self.assertEqual(self.http(payload=dict(FIRST_TURN, client_metadata=metadata))[0], 403)
        for namespace in (dict(NAMESPACE, server_url='other'), dict(NAMESPACE, name='x' * 129),
                          dict(NAMESPACE, description='x' * 16385), dict(NAMESPACE, tools=[]),
                          dict(NAMESPACE, tools=[LOCAL] * 129), dict(NAMESPACE, tools='function')):
            self.assertEqual(self.http(payload=dict(FIRST_TURN, tools=[namespace]))[0], 403)
        for child in (NAMESPACE, dict(LOCAL, type='mcp'), dict(LOCAL, type='web_search'),
                      dict(LOCAL, type='custom'), dict(LOCAL, url='other'), dict(LOCAL, strict=1),
                      dict(LOCAL, name=1), dict(LOCAL, parameters=[]), dict(LOCAL, parameters={'x': 'a' * 65529})):
            payload = dict(FIRST_TURN, tools=[dict(NAMESPACE, tools=[child])])
            self.assertEqual(self.http(payload=payload)[0], 403)
        self.assertEqual(self.http(payload=dict(FIRST_TURN, tools=[NAMESPACE] * 257))[0], 403)
        for key in ('turn_id', 'strict'):
            name = json.dumps(key) + ':'
            raw = json.dumps(FIRST_TURN).replace(name, name + 'null,' + name).encode()
            self.assertEqual(self.http(payload=raw)[0], 403)
        self.assertEqual(self.kinds(), ['hello', 'assign'])

    def chat_session(self):
        self.mode = 'lifecycle'
        self.lifecycle = {'session': 'chat'}
        self.start()
        self.session('chat')

    def test_lifecycle_chat_requires_approval(self):
        self.mode = 'lifecycle'
        self.start()
        self.assertRaises(RuntimeError, self.session, 'chat')
        self.assertEqual(self.kinds(), ['hello'])

    def test_lifecycle_approved_chat(self):
        self.chat_session()
        for mode, suffix, mime in (('plain', 'json', 'application/json'), ('stream', 'sse', 'text/event-stream')):
            request = (CHAT / f'{mode}.request.json').read_bytes()
            reply = (CHAT / f'{mode}.response.{suffix}').read_bytes()
            self.chat_reply = mime, reply
            self.assertEqual(self.http(CHAT_PATH, request), (200, reply))
            self.assertEqual(self.calls[len(self.calls)], request)
        self.assertEqual(self.http()[0], 403)
        self.assertEqual(self.http('/v1/messages')[0], 403)
        self.bridge.revoke('session', self.dispatch)
        self.bridge.fence()
        self.assertEqual(self.bridge.drain(self.empty())['intervalId'], 'interval')
        self.bridge.close()
        self.assertFalse(self.stopped.is_set())
        self.assertEqual(self.kinds(), ['hello', 'assign'] + ['request', 'body', 'requestEnd'] * 2 +
                         ['retire', 'closure', 'drain'])

    def test_lifecycle_chat_large_event_reaches_reader_before_drain(self):
        self.chat_session()
        wire = (CHAT / 'stream.response.sse').read_bytes().replace('café'.encode(), b'x' * (8 * 1024 * 1024))
        self.chat_reply = 'text/event-stream', wire
        self.assertEqual(self.http(CHAT_PATH, (CHAT / 'stream.request.json').read_bytes()), (200, wire))
        self.bridge.fence()
        self.bridge.drain(self.empty())
        self.assertNotIn('cancel', self.kinds())
        self.assertFalse(self.stopped.is_set())

    def test_lifecycle_chat_cancel_mid_stream(self):
        self.chat_session()
        self.fault = 'cancel'
        prefix = (CHAT / 'cancel.response.sse').read_bytes()
        self.assertTrue((CHAT / 'stream.response.sse').read_bytes().startswith(prefix))
        self.chat_reply = 'text/event-stream', prefix
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        self.addCleanup(client.close)
        client.request('POST', CHAT_PATH, (CHAT / 'stream.request.json').read_bytes(),
                       {'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'})
        with client.getresponse() as response:
            self.assertEqual(response.read(len(prefix)), prefix)
        self.bridge.fence()
        self.bridge.drain(self.empty())
        self.assertFalse(self.stopped.is_set())
        self.assertEqual(self.kinds()[-4:], ['cancel', 'retire', 'closure', 'drain'])

    def test_lifecycle_chat_refusals_never_forwarded(self):
        self.chat_session()
        for raw in (CHAT / 'refused.requests.jsonl').read_bytes().splitlines():
            self.assertEqual(self.http(CHAT_PATH, raw)[0], 403, raw)
        plain = json.loads((CHAT / 'plain.request.json').read_bytes())
        for field in ('model', 'messages', 'reasoning_effort', 'stream', 'tools'):
            self.assertEqual(self.http(CHAT_PATH, {key: value for key, value in plain.items() if key != field})[0], 403)
        for field, values in {
            'model': ['other'], 'reasoning_effort': ['high', None], 'stream': [0, None],
            'stream_options': [{}], 'temperature': [0], 'tools': [None, [], plain['tools'] * 2],
            'tool_choice': [None, 'any', {'type': 'auto'}, dict(plain['tool_choice'], extra=True),
                            {'type': 'function', 'function': {'name': 'echo', 'extra': None}}],
        }.items():
            for value in values:
                self.assertEqual(self.http(CHAT_PATH, dict(plain, **{field: value}))[0], 403, (field, value))
        for message in ({}, {'role': 'other', 'content': 'text'}, {'role': 'user', 'content': None},
                        {'role': 'user', 'content': []}, {'role': 'user', 'content': [{'type': 'image'}]},
                        {'role': 'user', 'content': 'hello', 'name': 'extra'}, {'role': 'tool', 'content': 'x'},
                        {'role': 'assistant', 'tool_calls': []}, {'role': 'assistant', 'tool_calls': [{}]}):
            self.assertEqual(self.http(CHAT_PATH, dict(plain, messages=[message]))[0], 403, message)
        for change in ({'url': 'other'}, {'name': 'bad name'}, {'strict': 1}, {'description': 'é' * 8193},
                       {'parameters': []}, {'parameters': {'x': 'a' * 65529}}):
            tool = dict(type='function', function={**plain['tools'][0]['function'], **change})
            self.assertEqual(self.http(CHAT_PATH, dict(plain, tools=[tool]))[0], 403)
        self.assertEqual(self.kinds(), ['hello', 'assign'])

    def test_lifecycle_chat_uncancelled_truncation_breaks_interval(self):
        self.chat_session()
        self.chat_reply = 'text/event-stream', (CHAT / 'cancel.response.sse').read_bytes()
        with self.assertRaises((OSError, http.client.HTTPException)):
            self.http(CHAT_PATH, (CHAT / 'stream.request.json').read_bytes())
        self.assertTrue(self.stopped.wait(1))
        self.assertRaises(RuntimeError, self.bridge.fence)
        self.assertNotIn('drain', self.kinds())

    def test_lifecycle_messages_requires_approval(self):
        self.mode = 'lifecycle'
        self.start()
        self.assertRaises(RuntimeError, self.session, 'messages')
        self.assertEqual(self.kinds(), ['hello'])

    def test_lifecycle_approved_messages(self):
        self.mode = 'lifecycle'
        self.lifecycle = {'session': 'messages'}
        self.start()
        self.session('messages')
        payload = dict(model=MODEL, messages=[], output_config={'effort': 'medium'})
        self.assertEqual(self.http('/v1/messages', payload)[0], 200)
        self.assertEqual(self.http('/v1/chat/completions', payload)[0], 403)

    def test_retired_dispatch_cannot_be_reused(self):
        self.start()
        self.session()
        self.bridge.revoke('session', self.dispatch)
        self.assertRaises(RuntimeError, self.session, dispatch=self.dispatch)
        self.assertEqual(self.kinds(), ['hello', 'assign', 'retire'])

    def test_empty_before_ack_refused(self):
        self.start()
        self.bridge.fence()
        self.assertRaises(RuntimeError, self.bridge.drain, self.empty(commit=False))
        self.assertNotIn('closure', self.kinds())

    def test_ack_excluding_line_feed_refused(self):
        self.start()
        self.bridge.fence()
        seq = self.empty()
        digest = sha256(self.remote[seq].rstrip()).hexdigest()
        (self.root / 'bench.ack').write_text(json.dumps(dict(seq=seq, digest=digest)))
        self.assertRaises(RuntimeError, self.bridge.drain, seq)
        self.assertNotIn('closure', self.kinds())

    def test_nonempty_refused_even_with_ack(self):
        self.start()
        self.bridge.fence()
        self.assertRaises(RuntimeError, self.bridge.drain, self.empty(populated=1))
        self.assertNotIn('closure', self.kinds())

    def test_drain_before_closure_refused(self):
        self.start()
        self.assertRaises(RuntimeError, self.bridge.drain, self.seq)
        self.assertNotIn('drain', self.kinds())

    def test_drain_requires_matching_independent_readback(self):
        self.start()
        self.bridge.fence()
        self.fault = 'readback'
        self.assertRaises(RuntimeError, self.bridge.drain, self.empty())
        self.assertEqual(self.kinds(), ['hello', 'closure'])

    def test_changed_signed_interval_refused(self):
        self.start()
        self.bridge.fence()
        self.interval = 'replacement'
        self.assertRaises(RuntimeError, self.bridge.drain, self.empty())
        self.assertTrue(self.stopped.is_set())

    def ask(self, api='codex'):
        """One try as a tool sees it: status, headers, body and whether the answer ended whole."""
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        try:
            path, raw = ((CHAT_PATH, (CHAT / 'stream.request.json').read_bytes()) if api == 'chat' else
                         ('/v1/responses', json.dumps(REQUEST)))
            client.request('POST', path, raw, {'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'})
            response = client.getresponse()
            try:
                return response.status, dict(response.getheaders()), response.read(), True
            except http.client.IncompleteRead as cut:
                return response.status, dict(response.getheaders()), cut.partial, False
        except (http.client.RemoteDisconnected, ConnectionResetError):
            return None, {}, b'', False
        finally:
            client.close()

    def tries(self, api, *replies):
        """Each reply, then an answer that works, on one interval that still drains whole."""
        if api == 'chat':
            self.chat_session()
            good = (CHAT / 'stream.response.sse').read_bytes()
        else:
            self.start()
            self.session()
            good = b'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1"}}\n\n'
        self.script = [*replies, ((200, 'text/event-stream', None), good, 'complete')]
        seen = [self.ask(api) for _ in replies]
        self.assertEqual(self.ask(api)[::2], (200, good))
        self.assertEqual([frame['data']['id'] for frame in self.frames if frame['type'] == 'request'],
                         list(range(1, len(replies) + 2)))
        self.bridge.fence()
        self.bridge.drain(self.empty())
        self.assertFalse(self.stopped.is_set())
        return seen

    def test_model_errors_reach_the_tool_and_the_next_try_works(self):
        for api in ('codex', 'chat'):
            with self.subTest(api=api):
                self.setUp()
                limited = dict(message='Rate limit reached. Try again in 6s.', type='tokens', code='rate_limit_exceeded')
                overloaded = dict(message='Overloaded', type='server_error')
                first, second, third = self.tries(
                    api, ((429, 'application/json', 6), json.dumps(dict(error=limited)).encode(), 'complete'),
                    ((500, 'application/json', None), json.dumps(dict(error=overloaded)).encode(), 'complete'),
                    ((503, 'text/plain', None), b'<html>upstream host 10.0.0.1</html>', 'broken'))
                self.assertEqual((first[0], first[1]['Retry-After'], first[3]), (429, '6', True))
                self.assertEqual(json.loads(first[2]), dict(error=dict(limited, param=None)))
                self.assertEqual(second[0], 500)
                self.assertNotIn('Retry-After', second[1])
                self.assertEqual(json.loads(second[2]), dict(error=dict(overloaded, code=None, param=None)))
                self.assertEqual((third[0], third[3]), (503, True))
                self.assertEqual(json.loads(third[2])['error']['message'],
                                 'The model request failed: 503 Service Unavailable.')
                self.assertEqual(set(first[1]), {'Content-Type', 'Connection', 'Retry-After', 'Transfer-Encoding'})

    def test_error_body_that_breaks_off_becomes_the_fixed_text(self):
        whole = json.dumps(dict(error=dict(message='Overloaded', type='server_error'))).encode()
        for api in ('codex', 'chat'):
            for raw in (whole, whole.ljust(ERROR_LIMIT), b''):
                with self.subTest(api=api, size=len(raw)):
                    self.setUp()
                    seen, = self.tries(api, ((503, 'application/json', 4), raw, 'broken'))
                    self.assertEqual((seen[0], seen[1]['Retry-After'], seen[3]), (503, '4', True))
                    self.assertEqual(json.loads(seen[2])['error'], dict(
                        message='The model request failed: 503 Service Unavailable.', type=None, code=None, param=None))

    def test_odd_events_pass_and_the_attempt_goes_on(self):
        odd = (b'event: error', b': error', b'data: [DONE] error', b'data: ["error"]', b'event: error\ndata: overloaded')
        raw = b''.join(event + b'\n\n' for event in odd)
        hidden = b'event: error\ndata: failed for org-Ab12\n\n'
        seen, = self.tries('codex', ((200, 'text/event-stream', None), raw + hidden + b'data: {}\n\n', 'complete'))
        self.assertEqual(seen[2], raw + b'data: {}\n\n')

    def test_cut_answer_reaches_the_tool_as_a_broken_stream(self):
        chat = (CHAT / 'cancel.response.sse').read_bytes()
        codex = b'event: response.created\ndata: {"type":"response.created"}\n\n'
        for api, whole in (('chat', chat), ('codex', codex)):
            with self.subTest(api=api):
                self.setUp()
                cut, silent = self.tries(api, ((200, 'text/event-stream', None), whole + b'data: {"half', 'broken'),
                                         (None, b'', 'broken'))
                self.assertEqual((cut[0], cut[2], cut[3]), (200, whole, False))
                self.assertEqual(silent, (None, {}, b'', False))

    def test_error_inside_a_stream_is_cleaned(self):
        secret = 'Limit reached for organization org-Ab12 (req_011CabcDEF)'
        error = dict(message=secret, type='tokens', code='rate_limit_exceeded', user='user-9')
        chat = (CHAT / 'cancel.response.sse').read_bytes()
        failed = dict(type='response.failed', response=dict(id='resp_1', user='user-9', error=error))
        for api, whole, event, end in (('chat', chat, b'data: ' + json.dumps(dict(error=error)).encode(), 'broken'),
                                       ('codex', b'', b'data: ' + json.dumps(failed).encode(), 'complete'),
                                       ('codex', b'', b'data: ' + json.dumps(dict(error, type='error')).encode(), 'complete'),
                                       ('codex', b'', b'data: ' + json.dumps(dict(type='error', error=error)).encode(), 'broken')):
            with self.subTest(api=api, event=event):
                self.setUp()
                seen, = self.tries(api, ((200, 'text/event-stream', None), whole + event + b'\n\n', end))
                self.assertTrue(seen[2].startswith(whole))
                self.assertIn(b'rate_limit_exceeded', seen[2])
                for hidden in (b'org-', b'req_', b'user', b'organization'):
                    self.assertNotIn(hidden, seen[2][len(whole):])
                self.assertEqual(seen[3], end == 'complete')

    def test_relay_fault_still_ends_the_attempt(self):
        event = (200, 'text/event-stream', None)
        for reply in ('fault', ((401, 'application/json', None), b'{}', 'complete'),
                      ((302, 'application/json', None), b'{}', 'complete'),
                      ((500, 'text/html', None), b'x', 'complete'), ((429, 'application/json', 1.5), b'{}', 'complete'),
                      (event, b'data: {}\n\n', 'cancelled'), (event, b'data: {}\n\n', 'cut'),
                      (None, b'', 'complete'), (None, b'early', 'broken')):
            with self.subTest(reply=reply):
                self.setUp()
                self.start()
                self.session()
                self.script = [reply]
                with suppress(OSError):
                    self.ask()
                self.assertTrue(self.stopped.wait(2))
                self.assertRaises(RuntimeError, self.bridge.check)
                self.assertNotIn('drain', self.kinds())

    def test_failed_tries_are_capped_for_the_attempt(self):
        self.limit = 30
        self.start()
        self.session()
        self.script = [((500, 'application/json', None), b'{}', 'complete')] * FAILURES
        self.assertEqual({self.ask()[0] for _ in range(FAILURES // 2)}, {500})
        self.bridge.revoke('session', self.dispatch)
        self.session()
        self.assertEqual({self.ask()[0] for _ in range(FAILURES // 2 - 1)}, {500})
        self.assertFalse(self.bridge.spent)
        self.assertEqual(self.ask()[0], 500)
        self.assertEqual(self.ask()[0], 429)
        self.assertTrue(self.bridge.spent)
        self.assertEqual(self.kinds().count('request'), FAILURES)
        self.bridge.fence()
        self.bridge.drain(self.empty())

    def test_retries_are_capped_before_the_first_packet(self):
        with socket.socket() as probe:
            supported = cap_retries(probe)
        seen = []

        def cap(sock):
            with self.assertRaises(OSError):
                sock.getpeername()
            seen.append('cap')
            return cap_retries(sock)

        async def handshake(connection, *args, **kwargs):
            if supported:
                sock = connection.transport.get_extra_info('socket')
                self.assertEqual(sock.getsockopt(socket.IPPROTO_TCP, TCP_RTO_MAX_MS), RTO_MAX)
            seen.append('upgrade')
            await upgrade(connection, *args, **kwargs)

        upgrade = ClientConnection.handshake
        with patch('bench_duplex.cap_retries', cap), patch.object(ClientConnection, 'handshake', handshake):
            self.start()
        self.assertEqual(seen, ['cap', 'upgrade'])
        self.assertEqual(self.capped, supported)
        self.bridge.fence()
        self.bridge.drain(self.empty())

    def test_next_address_is_tried_and_none_is_unknown(self):
        def info(*ports):
            async def found(loop, host, port, **kwargs):
                return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', port)) for port in ports]
            return patch.object(asyncio.BaseEventLoop, 'getaddrinfo', found)

        with socket.socket() as closed:
            closed.bind(('127.0.0.1', 0))
            dead = closed.getsockname()[1]
            with info(dead, int(self.relay_plan['origin'].rsplit(':', 1)[1])):
                self.start()
            self.bridge.fence()
            self.bridge.drain(self.empty())
            self.setUp()
            with info(dead), self.assertRaises(RuntimeError):
                self.start()
            self.assertTrue(self.stopped.is_set())

    def test_opening_message_says_if_retries_are_capped(self):
        with socket.socket() as probe:
            supported = cap_retries(probe)
            if supported:
                self.assertEqual(probe.getsockopt(socket.IPPROTO_TCP, TCP_RTO_MAX_MS), RTO_MAX)
        self.start()
        self.assertEqual(self.capped, supported)
        self.setUp()
        missing = Mock(setsockopt=Mock(side_effect=OSError(errno.ENOPROTOOPT, 'Protocol not available')))
        with patch('bench_duplex.cap_retries', lambda sock: cap_retries(missing)):
            self.start()
        self.assertIsNone(self.capped)
        self.bridge.fence()
        self.bridge.drain(self.empty())


# Published wording of the errors tools act on: (status, type, code, param, message).
KEPT = [
    (400, 'invalid_request_error', 'context_length_exceeded', 'messages',
     "This model's maximum context length is 128000 tokens. However, your messages resulted in 130536 tokens. "
     'Please reduce the length of the messages.'),
    (400, 'invalid_request_error', 'context_length_exceeded', 'messages',
     "This model's maximum context length is 1047576 tokens. However, you requested 1052672 tokens (1048576 in the "
     'messages, 4096 in the completion). Please reduce the length of the messages or completion.'),
    (400, 'invalid_request_error', 'context_length_exceeded', 'input',
     'Your input exceeds the context window of this model. Please adjust your input and try again.'),
    (400, 'invalid_request_error', None, None, 'prompt is too long: 214315 tokens > 200000 maximum'),
    (400, 'invalid_request_error', None, None,
     'input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, decrease input length or '
     '`max_tokens` and try again'),
    (529, 'overloaded_error', None, None, 'Overloaded'),
    (503, 'server_error', 'server_is_overloaded', None, 'Our servers are currently overloaded. Please try again later.'),
    (400, 'invalid_request_error', 'unsupported_parameter', 'max_tokens',
     "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."),
    (400, 'invalid_request_error', 'string_above_max_length', 'input[2].id',
     "Invalid 'input[2].id': string too long. Expected a string with maximum length 64, but got a string with length "
     '70 instead.'),
]
REPLACED = [
    (429, 'tokens', 'rate_limit_exceeded', None,
     'Rate limit reached for gpt-6.3-astra in organization org-AbCdEf on tokens per min (TPM): Limit 30000, Used '
     '28000, Requested 5000. Please try again in 6s. Visit https://platform.openai.com/account/rate-limits to learn more.'),
    (429, 'rate_limit_error', None, None,
     "This request would exceed your organization's rate limit of 400,000 input tokens per minute."),
    (500, 'server_error', None, None,
     'The server had an error while processing your request. Please include the request ID req_0123abcd in your message.'),
    (400, 'invalid_request_error', None, 'input',
     'No tool call found for function call output with call_id call_9fK2mQ7xLw3TzR8bN1vC.'),
]


class ErrorWordingTest(unittest.TestCase):
    def test_common_errors_keep_what_tools_act_on(self):
        for kept, errors in ((True, KEPT), (False, REPLACED)):
            for status, kind, code, param, message in errors:
                with self.subTest(message=message):
                    error = dict(type=kind, code=code, param=param, message=message)
                    seen = clean(dict(error, request_id='req_1'), status)
                    if not kept:
                        self.assertRegex(seen['message'], f'^The model request failed: {status} ')
                        error['message'] = seen['message']
                    self.assertEqual(seen, error)

    def test_replaced_message_keeps_only_a_plain_wait(self):
        text = 'Rate limit reached in organization org-Ab12: Limit 30000. Please try again in {}. Visit https://host.'
        for wait, kept in (('6.2s', '6.2s'), ('450ms', '450ms'), ('20 seconds', '20 seconds'), ('1 second', '1 second'),
                           ('1m12s', None), ('6h', None), ('org-7s', None), ('1234567s', None), ('6.2sk', None)):
            with self.subTest(wait=wait):
                end = f' Please try again in {kept}.' if kept else ''
                error = dict(message=text.format(wait), type='tokens', code='rate_limit_exceeded')
                self.assertEqual(clean(error, 429)['message'], 'The model request failed: 429 Too Many Requests.' + end)
                failed = dict(type='response.failed', response=dict(id='resp_1', error=error))
                answer = ModelResponse()
                answer.start(200, 'text/event-stream')
                seen = answer.feed(b'data: ' + json.dumps(failed).encode() + b'\n\n')
                error = json.loads(seen.split(b'data: ')[1])['response']['error']
                self.assertEqual(error, dict(message='The model request failed.' + end, type='tokens',
                                             code='rate_limit_exceeded', param=None))

    def test_identifiers_never_pass(self):
        for hidden in ('org-acme', 'proj_x1', 'user-7', 'acct_1', 'req_011CabcDEF', 'sess-a', 'sk-live', 'key_1',
                       'ORG-ACME', 'a@b.example', 'https://host', 'www.host', '3f2b8c1e-0d4a-4f6b-9c7d-112233445566',
                       '9f86d081884c7d65', 'the account', 'this Workspace', 'API key', 'request id 7', 'Organisation'):
            with self.subTest(hidden=hidden):
                seen = clean(dict(message=f'Failed for {hidden}.', type=hidden + ' 1', code=hidden + ' 1', param=hidden + ' 1'), 400)
                self.assertEqual(seen, dict(message='The model request failed: 400 Bad Request.', type=None, code=None, param=None))
        self.assertEqual(clean(dict(message='caf\ud800'))['message'], 'caf\ud800')
        self.assertEqual(json.loads(dump(clean(dict(message='caf\ud800'))))['message'], 'caf\ud800')
        for error in (None, 'org-acme', dict(message=['org-acme']), dict(message='x' * 2049), {}):
            self.assertEqual(clean(error)['message'], 'The model request failed.')

    def test_plain_answer_with_an_error_is_cleaned(self):
        answer = ModelResponse()
        answer.start(200, 'application/json')
        self.assertEqual(answer.feed(json.dumps(dict(id='resp_1', error=dict(message='org-acme'))).encode()), b'')
        self.assertNotIn(b'org-acme', answer.finish())


class Link:
    """A loopback hop that can stop carrying bytes both ways without closing, or not answer at first."""

    def __init__(self, port, silent=0):
        self.up = threading.Event()
        self.up.set()
        self.target = port
        self.listener = socket.create_server(('127.0.0.1', 0), backlog=0 if silent else None)
        self.port = self.listener.getsockname()[1]
        self.ends = [self.listener]
        self.silent = silent
        if silent:  # One waiting connection fills the queue, so the kernel drops every further SYN.
            self.ends.append(socket.create_connection(('127.0.0.1', self.port)))
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        with suppress(OSError):
            if self.silent:
                time.sleep(self.silent)
                self.ends.append(self.listener.accept()[0])
            near, _ = self.listener.accept()
            far = socket.create_connection(('127.0.0.1', self.target))
            self.ends += [near, far]
            for source, sink in ((near, far), (far, near)):
                threading.Thread(target=self.carry, args=(source, sink), daemon=True).start()

    def carry(self, source, sink):
        with suppress(OSError):
            while raw := source.recv(65536):
                self.up.wait()
                sink.sendall(raw)
            sink.shutdown(socket.SHUT_WR)

    def pause(self, seconds):
        self.up.clear()
        threading.Timer(seconds, self.up.set).start()

    def close(self):
        self.up.set()
        for end in self.ends:
            end.close()


class Loss:
    """Total packet loss both ways: the kernel drops whatever arrives below a socket's minimum TTL."""

    def __init__(self, *socks):
        self.socks = [socket.fromfd(sock.fileno(), socket.AF_INET, socket.SOCK_STREAM) for sock in socks]

    def drop(self, on):
        for sock in self.socks:
            sock.setsockopt(socket.IPPROTO_IP, 21, 255 if on else 0)  # IP_MINTTL, linux/in.h

    def close(self):
        for sock in self.socks:
            sock.close()


class PauseTest(unittest.TestCase):
    """Real pauses and losses: about 30 s for each test."""

    def lose(self, mode, seconds):
        """How long the bridge had heard nothing when it heard again, or when it broke, and which it was."""
        relay = RelayTest()
        try:
            relay.setUp()
            relay.limit, relay.mode = 60, mode
            silence = lambda: time.monotonic() - min(relay.bridge.peer, relay.bridge.local)
            broken = []
            relay.stopped.set = lambda: (broken.append(silence()), threading.Event.set(relay.stopped))
            relay.start()
            bridge, far = relay.bridge, relay.ws.socket
            # The relay's end, as the contract asks of it.
            cap_retries(far)
            far.setsockopt(socket.IPPROTO_TCP, socket.TCP_USER_TIMEOUT, USER_TIMEOUT)
            loss = Loss(bridge.ws.transport.get_extra_info('socket'), far)
            relay.addCleanup(loss.close)
            # Just before a heartbeat: the longest silence, and the most retries, for a loss this long.
            beat = bridge.local
            while bridge.local == beat:
                time.sleep(0.005)
            time.sleep(0.85)
            heard = bridge.peer
            loss.drop(True)
            relay.addCleanup(loss.drop, False)
            if relay.stopped.wait(seconds):
                return 'broken', broken[0]
            loss.drop(False)
            while bridge.peer == heard and not broken:
                time.sleep(0.005)
            if broken:
                return 'broken', broken[0]
            silent = bridge.peer - heard
            time.sleep(1.5)
            bridge.fence()
            bridge.drain(relay.empty())
            return 'whole', silent
        finally:
            relay.doCleanups()

    def test_the_silence_limit_ends_a_lost_connection_and_never_the_kernel(self):
        with socket.socket() as probe:
            if not cap_retries(probe):
                self.skipTest('needs Linux 6.15 for the retry cap')
        cases = [(mode, seconds) for mode in ('native', 'lifecycle') for seconds in (26.5, 40)]
        with ThreadPoolExecutor(len(cases)) as pool:
            ends = dict(zip(cases, pool.map(lambda case: self.lose(*case), cases)))
        for (mode, seconds), (end, silent) in ends.items():
            with self.subTest(mode=mode, seconds=seconds, silent=silent):
                self.assertEqual(end, 'whole' if seconds < 30 else 'broken')
                if end == 'broken':
                    self.assertGreaterEqual(silent, 30)
                    self.assertLess(silent, 31)

    def pause(self, seconds, when):
        relay = RelayTest()
        try:
            relay.setUp()
            relay.limit = 60
            link = Link(int(relay.relay_plan['origin'].rsplit(':', 1)[1]), seconds if when == 'connecting' else 0)
            relay.addCleanup(link.close)
            relay.relay_plan['origin'] = f'https://127.0.0.1:{link.port}'
            if when == 'opening':
                link.pause(seconds)
            try:
                relay.start()
                if when == 'grading':
                    self.grade(relay, link, seconds)
                elif when == 'running':
                    relay.session()
                    link.pause(seconds)
                    self.assertEqual(relay.http(timeout=40), (200, b'data: hello\n\n'))
                relay.bridge.fence()
                relay.bridge.drain(relay.empty())
                return 'whole'
            except (OSError, RuntimeError):
                self.assertTrue(relay.stopped.is_set())
                self.assertRaises(RuntimeError, relay.bridge.check)
                self.assertNotIn('drain', relay.kinds())
                return 'unknown'
        finally:
            relay.doCleanups()

    def grade(self, relay, link, seconds):
        """The real wait for a grade, which checks the relay all along."""
        path = relay.root / 'round.1.decision'
        answer = dict(decision='pass', reason=None, nextPromptSha256=None)
        trial = Mock(check=relay.bridge.check, cancelled=threading.Event(), journal=Mock(binding=BINDING, seq=1, digest='0' * 64))
        link.pause(seconds)

        def decided():
            relay.stopped.wait(seconds + 2)
            staged = relay.root / 'staged'
            staged.write_text(json.dumps(answer))
            staged.rename(path)

        grader = threading.Thread(target=decided)
        grader.start()
        try:
            rounds.decide(trial, dict(round=1), path)
        finally:
            grader.join()
        self.assertEqual(trial.barrier.call_args.args[0]['decision'], 'pass')

    @patch.object(rounds, 'read_private', lambda path, limit: path.read_bytes())
    @patch.object(rounds, 'feedback', lambda plan, checkpoint, answer: None)
    def test_pauses_up_to_15_s_survive_and_past_30_s_is_unknown(self):
        cases = [(seconds, when) for when in ('running', 'connecting', 'opening', 'grading') for seconds in (2, 5, 15, 32)]
        with ThreadPoolExecutor(len(cases)) as pool:
            ends = list(pool.map(lambda case: self.pause(*case), cases))
        self.assertEqual(dict(zip(cases, ends)),
                         {case: 'unknown' if case[0] > 30 else 'whole' for case in cases})
