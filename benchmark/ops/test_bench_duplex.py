"""Synthetic QA only. Run in benchmark/ops: python3 -m unittest test_bench_duplex"""

import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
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
from uuid import uuid4

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from websockets.exceptions import ConnectionClosed
from websockets.sync.server import serve

from bench_duplex import Bridge


MODEL = 'gpt-6.3-astra'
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
        self.lifecycle = {'session': 'chat'}
        server = serve(self.handle, '127.0.0.1', 0, ssl=context, subprotocols=['bench.duplex.v3'],
                       ping_interval=None, close_timeout=1, logger=logging.Logger('fixture', logging.CRITICAL))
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
        self.assertEqual(ws.subprotocol, 'bench.duplex.v3')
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
                    self.calls[data['id']] = bytearray()
                elif kind == 'body':
                    self.calls[data['id']].extend(base64.b64decode(data['bytes']))
                elif kind == 'requestEnd':
                    pending.append(data['id'])
                    self.uploaded.set()
                    if self.fault in ('hold', 'credit') or (self.fault == 'pair' and len(pending) == 1):
                        continue
                    while pending:
                        number = pending.pop()
                        send('response', dict(id=number, status=200, contentType='text/event-stream'))
                        payload = json.loads(self.calls[number])
                        answer = payload['input'] if isinstance(payload.get('input'), str) else payload['model']
                        for part in (b'data: ', answer.encode() + b'\n\n'):
                            send('body', dict(id=number, bytes=encoded(part)))
                        send('responseEnd', dict(id=number))
                elif kind == 'cancel':
                    if self.fault == 'credit':
                        self.assertTrue(self.blocked.is_set())
                    pending.remove(data['id'])
                    send('responseEnd', data)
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
                             deadline=time.monotonic() + 10, on_break=self.stopped.set, spool=self.root,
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

    def http(self, path='/v1/responses', payload=REQUEST, token=None):
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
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

    def test_idle_heartbeat_required(self):
        self.fault = 'silent'
        self.start()
        self.assertTrue(self.second_beat.wait(4))
        self.bridge.check()
        self.assertTrue(self.stopped.wait(5))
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

    def test_lifecycle_approved_chat(self):
        self.mode = 'lifecycle'
        self.start()
        self.session('chat')
        payload = dict(model=MODEL, messages=[], reasoning_effort='medium')
        self.assertEqual(self.http('/v1/chat/completions', payload)[0], 200)
        self.assertEqual(self.http()[0], 403)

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
