"""Opt-in protected supervisor client for the offline Bench duplex v4 fixture."""

import asyncio
import base64
from collections import deque
from copy import deepcopy
from hashlib import sha256
import json
import logging
from pathlib import Path
import re
import secrets
import socket
import ssl
import threading
import time
from urllib.parse import urlsplit
from uuid import UUID

from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
import h11
from websockets.asyncio.client import ClientConnection, connect

from bench_model_http import BLOCK, Exchange, NATIVE, PATHS, parse, require
from bench_native_linux import note_secret


PROTOCOL = 'bench.duplex.v4'
PATH = '/bench/v1/duplex'
HEX = re.compile('[0-9a-f]{64}')
LAG = 30
WINDOW = 64
FAILURES = 64
TCP_RTO_MAX_MS = 44  # linux/tcp.h, since Linux 6.15
RTO_MAX = 2000
SYN_RETRIES = 20  # at most 2 s apart, so connecting outlasts LAG; the usual 6 end after 13 s
USER_TIMEOUT = 60_000  # ms; replaces the usual 15 retries, which end after 28 s at 2 s apart, before LAG


def binary(text):
    require(isinstance(text, str))
    raw = base64.b64decode(text, validate=True)
    require(base64.b64encode(raw).decode() == text)
    return raw


def identity(values, keys):
    require(values.keys() == set(keys.split()))
    require(all(isinstance(value, str) and value for value in values.values()))


async def dial(host, port):
    """The first address that answers, on a socket capped before its first packet."""
    loop = asyncio.get_running_loop()
    failed = OSError('no address')
    for family, kind, proto, _, address in await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM):
        sock = None
        try:
            sock = socket.socket(family, kind, proto)
            sock.setblocking(False)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_SYNCNT, SYN_RETRIES)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_USER_TIMEOUT, USER_TIMEOUT)
            capped = cap_retries(sock)
            await loop.sock_connect(sock, address)
            return sock, capped
        except BaseException as error:
            if sock:
                sock.close()
            if not isinstance(error, OSError):
                raise
            failed = error
    raise failed


class Direct(connect):
    def process_redirect(self, exc):
        return exc

    async def create_connection(self):
        url = urlsplit(self.uri)
        self.connection_kwargs['sock'], capped = await dial(url.hostname, url.port or 443)
        connection = await super().create_connection()
        connection.capped = capped
        return connection


async def attach(relay, authorization, cafile):
    pins = relay['tlsSpkiSha256']
    require(isinstance(pins, list) and 1 <= len(pins) <= 2 and all(HEX.fullmatch(pin) for pin in pins))
    origin = relay['origin']
    parsed = urlsplit(origin)
    require(parsed.hostname and parsed.username is None and origin == 'https://' + parsed.netloc)
    require(re.fullmatch(r'[A-Za-z0-9._~+/=-]+', authorization))

    class Pinned(ClientConnection):
        async def handshake(self, *args, **kwargs):
            cert = self.transport.get_extra_info('ssl_object').getpeercert(binary_form=True)
            key = x509.load_der_x509_certificate(cert).public_key()
            spki = key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
            require(sha256(spki).hexdigest() in pins)
            await super().handshake(*args, **kwargs)

    return await Direct('wss://' + parsed.netloc + PATH, ssl=ssl.create_default_context(cafile=cafile),
                        proxy=None, create_connection=Pinned, subprotocols=[PROTOCOL], compression=None,
                        additional_headers={'Authorization': 'Bearer ' + authorization}, ping_interval=None,
                        max_size=65536, open_timeout=LAG, close_timeout=1,
                        logger=logging.Logger('bench-duplex', logging.CRITICAL))


def cap_retries(sock):
    """TCP doubles its wait between retries, so a 15 s pause could otherwise cost 30 s of silence."""
    try:
        sock.setsockopt(socket.IPPROTO_TCP, TCP_RTO_MAX_MS, RTO_MAX)
        return RTO_MAX if sock.getsockopt(socket.IPPROTO_TCP, TCP_RTO_MAX_MS) == RTO_MAX else None
    except OSError:
        return None


class Bridge:
    """Synchronous supervisor seam. The private event loop owns all relay and listener state."""

    def __init__(self, *, binding, trial_id, mode, network_sha256, relay_id, bridge_id, relay,
                 authorization, deadline, on_break, spool=Path('/run/fleetd-job'), lifecycle=None, cafile=None):
        identity(binding, 'workspaceId botId attemptRef jobId allocationId manifestSha256')
        require(HEX.fullmatch(binding['manifestSha256']) and HEX.fullmatch(network_sha256))
        require(mode in ('native', 'lifecycle'))
        require(all(isinstance(value, str) and value for value in (trial_id, relay_id, bridge_id)))
        self.job = dict(binding=dict(binding), trialId=trial_id, mode=mode, networkSha256=network_sha256,
                        relayId=relay_id, bridgeId=bridge_id)
        self.relay, self.authorization, self.cafile = deepcopy(relay), authorization, cafile
        self.key = Ed25519PublicKey.from_public_bytes(binary(relay['publicKey']))
        self.lifecycle = dict(lifecycle or {})
        self.spool, self.deadline, self.on_break = Path(spool), deadline, on_break
        self.state = 'new'
        self.ws = self.pending = self.interval = None
        self.seq = self.ack = self.received = self.cursor = self.next_id = self.inbound = self.failures = 0
        self.sent, self.window = deque(), deque()
        self.sessions, self.streams, self.used = {}, {}, set()
        self.changed = asyncio.Event()
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _run(self):
        asyncio.set_event_loop(self.loop)
        self.loop.run_forever()
        tasks = asyncio.all_tasks(self.loop)
        for task in tasks:
            task.cancel()
        self.loop.run_until_complete(asyncio.gather(*tasks, return_exceptions=True))
        self.loop.close()

    def _call(self, operation, *args):
        if self.loop.is_closed():
            raise RuntimeError('closed Bench bridge')
        return asyncio.run_coroutine_threadsafe(self._guard(operation(*args)), self.loop).result()

    async def _guard(self, operation):
        try:
            async with asyncio.timeout(max(0, self.deadline - time.monotonic())):
                return await operation
        except Exception:
            self._break()
            raise RuntimeError('invalid Bench interval') from None

    def _break(self):
        if self.state in ('broken', 'drained'):
            return
        self.state = 'broken'
        self.changed.set()
        for server, clients in self.sessions.values():
            server.close()
            for client in clients:
                client.writer.transport.abort()
        if self.ws:
            self.ws.transport.abort()
        self.on_break()

    def _check(self):
        now = time.monotonic()
        require(self.state != 'broken' and now < self.deadline)
        require(now - min(self.local, self.peer) < LAG and (not self.sent or now - self.sent[0] < LAG))

    def _watch(self):
        if self.state in ('broken', 'drained'):
            return
        try:
            self._check()
        except ValueError:
            self._break()
            return
        oldest = min(self.local, self.peer, self.sent[0] if self.sent else self.local)
        self.loop.call_later(min(self.deadline, oldest + LAG) - time.monotonic(), self._watch)

    async def _wait(self, done):
        while not done():
            self._check()
            self.changed.clear()
            await self.changed.wait()
        self._check()

    async def _send(self, kind, data, *, stream=False):
        self._check()
        self.seq += 1
        text = json.dumps(dict(seq=self.seq, ack=self.received, type=kind, data=data), allow_nan=False)
        require(len(text) <= 65536)
        self.sent.append(time.monotonic())
        if stream:
            self.window.append(self.seq)
        self.inbound = 0
        await self.ws.send(text)

    async def _control(self, kind, data, reply, echo=None):
        require(self.pending is None)
        self.pending = (reply, self.seq + 1, echo)
        await self._send(kind, data)
        await self._wait(lambda: self.pending is None)
        return self.reply

    def _attestation(self, phase, data):
        identity(data, 'body signature')
        self.key.verify(binary(data['signature']), data['body'].encode())
        body = parse(data['body'])
        interval = body['intervalId']
        require(isinstance(interval, str) and interval and interval == (self.interval or interval))
        require(body['continuous'] is True and body == dict(self.job, intervalId=interval, phase=phase, continuous=True))
        self.interval = interval
        return dict(bridgeId=self.job['bridgeId'], intervalId=interval, relayId=self.job['relayId'],
                    attestation=data)

    async def _receive(self):
        while True:
            message = parse(await self.ws.recv())
            self._check()
            require(message.keys() == {'seq', 'ack', 'type', 'data'})
            seq, ack, kind, data = (message[key] for key in ('seq', 'ack', 'type', 'data'))
            require(type(seq) is int and seq == self.received + 1 and isinstance(data, dict))
            require(type(ack) is int and self.ack <= ack <= self.seq)
            for _ in range(ack - self.ack):
                self.sent.popleft()
            while self.window and self.window[0] <= ack:
                self.window.popleft()
            if kind == 'heartbeat':
                require(not data)
                self.peer = time.monotonic()
            elif kind in ('response', 'body', 'responseEnd'):
                self.inbound += 1
                require(self.inbound <= WINDOW)
                self._response(kind, data)
            else:
                require(self.pending and self.pending[0] == kind and ack >= self.pending[1])
                echo = self.pending[2]
                if echo is None:
                    self.reply = self._attestation(kind, data)
                else:
                    require(data == echo and ('seq' not in data or type(data['seq']) is int))
                    self.reply = data
                self.pending = None
            self.ack, self.received = ack, seq
            self.changed.set()
            if kind == 'drained':
                self.state = 'drained'
                return

    async def _heartbeat(self):
        while True:
            await asyncio.sleep(max(0, self.local + 1 - time.monotonic()))
            if self.state in ('drained', 'broken'):
                return
            self._check()
            self.local = time.monotonic()
            await self._send('heartbeat', {})

    def _supervise(self, task):
        if not task.cancelled() and task.exception():
            self._break()

    def ready(self, scope):
        return self._call(self._ready, dict(scope))

    async def _ready(self, scope):
        require(self.state == 'new' and time.monotonic() < self.deadline)
        self.state = 'opening'
        identity(scope, 'bootId parentDev parentIno netnsIno')
        require(all(re.fullmatch('[0-9]+', scope[name]) for name in ('parentDev', 'parentIno', 'netnsIno')))
        self.hello = dict(self.job, scope=scope)
        self.ws = await attach(self.relay, self.authorization, self.cafile)
        self.authorization = None
        require(self.ws.subprotocol == PROTOCOL)
        self.peer = self.local = time.monotonic()
        self._watch()
        for operation in (self._heartbeat(), self._receive()):
            self.loop.create_task(self._guard(operation)).add_done_callback(self._supervise)
        self.lock = await self._control('hello', dict(self.hello, tcpRtoMaxMs=self.ws.capped), 'ready')
        self.state = 'ready'
        return deepcopy(self.lock)

    async def _committed(self, seq, expected):
        require(type(seq) is int and self.cursor < seq <= 4096)
        raw = await asyncio.to_thread((self.spool / f'bench.{seq}').read_bytes)
        require(len(raw) <= 65536 and raw.endswith(b'\n') and raw.count(b'\n') == 1)
        chunk = parse(raw.decode())
        require(chunk.keys() == {'binding', 'seq', 'previous', 'record'})
        require(chunk['binding'] == self.job['binding'] and type(chunk['seq']) is int and chunk['seq'] == seq)
        record = chunk['record']
        require(isinstance(record, dict) and all(record[key] == value for key, value in expected.items()))
        if expected['event'] == 'empty':
            require(type(record['populated']) is int)
        if expected['event'] == 'modelAssigned':
            require(record == expected)
        ref = dict(seq=seq, digest=sha256(raw).hexdigest())
        ack = parse(await asyncio.to_thread((self.spool / 'bench.ack').read_text, encoding='utf-8'))
        require(type(ack['seq']) is int and ack == ref)
        self._check()
        self.cursor = seq
        return ref

    def _record(self, event):
        return {key: value for key, value in dict(self.hello, intervalId=self.interval, event=event).items()
                if key != 'binding'}

    def activate(self, seq):
        self._call(self._activate, seq)

    async def _activate(self, seq):
        require(self.state == 'ready')
        await self._committed(seq, {**self._record('networkLocked'), **self.lock})
        self.state = 'active'

    def check(self):
        self._call(self._live)

    async def _live(self):
        self._check()

    def serve(self, listener, session_id, dispatch_id, api, model, seq):
        try:
            return self._call(self._serve, listener, session_id, dispatch_id, api, model, seq)
        except Exception:
            listener.close()
            raise

    async def _serve(self, listener, session, dispatch, api, model, seq):
        require(self.state == 'active' and isinstance(session, str) and session)
        require(str(UUID(dispatch)) == dispatch and dispatch not in self.used)
        require(all(key[0] != session for key in self.sessions))
        require(listener.family == socket.AF_INET and listener.getsockname()[0] == '127.0.0.1')
        require(api in PATHS and model == NATIVE[1])
        require(api == NATIVE[0] if self.job['mode'] == 'native' else self.lifecycle.get(session) == api)
        assignment = dict(sessionId=session, dispatchId=dispatch, api=api, model=model, effort=NATIVE[2])
        ref = await self._committed(seq, dict(assignment, event='modelAssigned'))
        data = dict(assignment, **ref)
        await self._control('assign', data, 'assigned', data)
        require(self.state == 'active')
        self.used.add(dispatch)
        token, clients = secrets.token_urlsafe(32), set()
        note_secret(token)

        async def accept(reader, writer):
            if self.state != 'active' or (session, dispatch) not in self.sessions or len(clients) >= 8:
                writer.close()
                return
            client = Exchange(reader, writer, assignment)
            clients.add(client)
            try:
                await client.run(self, token)
            except RuntimeError:
                self._break()
            finally:
                clients.remove(client)

        server = await asyncio.start_server(accept, sock=listener, start_serving=False)
        self.sessions[session, dispatch] = server, clients
        await server.start_serving()
        self._check()
        return token

    def _admitted(self, client):
        assignment = client.assignment
        return (self.state == 'active' and not client.writer.is_closing() and
                (assignment['sessionId'], assignment['dispatchId']) in self.sessions)

    async def request(self, client, body):
        await self._guard(self._request(client, body))

    async def _request(self, client, body):
        await self._wait(lambda: len(self.window) < WINDOW)
        if not self._admitted(client):
            return
        if len(self.streams) >= 8 or self.spent:
            client.respond(429, 'application/json')
            client.write(h11.EndOfMessage())
            return
        self.next_id += 1
        number = self.next_id
        self.streams[number] = client
        data = dict(client.assignment, id=number)
        data['path'] = PATHS[data.pop('api')]
        await self._send('request', data, stream=True)
        for offset in range(0, len(body), BLOCK):
            await self._wait(lambda: len(self.window) < WINDOW)
            if not self._admitted(client):
                break
            encoded = base64.b64encode(body[offset:offset + BLOCK]).decode()
            await self._send('body', dict(id=number, bytes=encoded), stream=True)
        await self._wait(lambda: len(self.window) < WINDOW)
        if self._admitted(client):
            client.uploaded = True
            await self._send('requestEnd', dict(id=number), stream=True)
            delivery = asyncio.create_task(client.deliver())
            delivery.add_done_callback(self._supervise)
            try:
                await client.reader.read(1)
            except OSError:
                pass
            finally:
                delivery.cancel()
        if number in self.streams:
            await self._wait(lambda: len(self.window) < WINDOW)
            if number in self.streams:
                client.cancelled = True
                await self._send('cancel', dict(id=number), stream=True)

    def _response(self, kind, data):
        number = data['id']
        require(type(number) is int)
        client = self.streams[number]
        if kind == 'response':
            require(data.keys() == {'id', 'status', 'contentType', 'retryAfter'} and client.uploaded)
            client.start(data['status'], data['contentType'], data['retryAfter'])
        elif kind == 'body':
            require(data.keys() == {'id', 'bytes'})
            client.feed(binary(data['bytes']))
        else:
            require(data.keys() == {'id', 'end'})
            client.finish(data['end'])
            self.failures += client.failed or data['end'] == 'broken'
            del self.streams[number]

    @property
    def spent(self):
        """The attempt has used up its failed tries, so no other call gets an answer."""
        return self.failures >= FAILURES

    def revoke(self, session_id, dispatch_id):
        self._call(self._retire, (session_id, dispatch_id))

    async def _retire(self, key):
        server, clients = self.sessions.pop(key)
        server.close()
        for client in clients:
            client.writer.transport.abort()
        await self._wait(lambda: not any(client.assignment['dispatchId'] == key[1]
                                         for client in self.streams.values()))
        data = dict(sessionId=key[0], dispatchId=key[1])
        await self._control('retire', data, 'retired', data)

    def fence(self):
        self._call(self._fence)

    async def _fence(self):
        require(self.state == 'active')
        self.state = 'fenced'
        for key in list(self.sessions):
            await self._retire(key)

    def drain(self, seq):
        return self._call(self._drain, seq)

    async def _drain(self, seq):
        require(self.state == 'fenced' and not self.sessions and not self.streams)
        ref = await self._committed(seq, dict(self._record('empty'), populated=0))
        closure = dict(self.hello, intervalId=self.interval, **ref)
        await self._control('closure', closure, 'verified', ref)
        result = await self._control('drain', ref, 'drained')
        await self.ws.close()
        return result

    def close(self):
        if self.thread.is_alive():
            self.loop.call_soon_threadsafe(self._break)
            self.loop.call_soon_threadsafe(self.loop.stop)
            self.thread.join()
