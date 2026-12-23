"""Synthetic protected lifecycle tests. No provider, privileged setup or allocation."""

import base64
from hashlib import sha256
import http.client
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

import bench_gate
import bench_lifecycle as lifecycle
import bench_native
from bench_lifecycle_linux import PTRACE_TRACEME, trace, verify_exec, witness
from bench_native_linux import Parent, boot_ms, digest
import test_bench_duplex as duplex

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'fleetd/src/node/jobs'))
from bench_journal import Journal, encoded


VECTOR = Path(__file__).parent


@unittest.skipUnless(sys.platform == 'linux', 'Linux kernel witness')
class ExecTest(unittest.TestCase):
    def run_tool(self, expected, argv):
        binary = Path('/bin/true')
        pid = os.fork()
        if not pid:
            try:
                trace(PTRACE_TRACEME)
                os.execve(binary, [str(binary)], {})
            finally:
                os._exit(127)
        messages = []

        def receive(packet):
            if not messages:
                self.assertEqual(int(packet), pid)
                self.assertEqual(verify_exec(pid, expected, digest(expected), argv), sha256(b'/bin/true\0').hexdigest())
            messages.append(json.loads(packet))

        channel = Mock()
        channel.sendall.side_effect = receive
        channel.recv.return_value = b'+'
        witness(pid, channel)
        self.assertEqual(messages, [pid, [pid, 0]])

    def test_kernel_exec_and_exit_even_for_short_lived_entrypoint(self):
        self.run_tool(Path('/bin/true'), ['/bin/true'])

    def test_refuse_wrong_entrypoint_or_argv_before_release(self):
        with self.assertRaisesRegex(ValueError, 'wrong lifecycle entrypoint'):
            self.run_tool(Path('/bin/false'), ['/bin/true'])
        with self.assertRaisesRegex(ValueError, 'wrong lifecycle entrypoint'):
            self.run_tool(Path('/bin/true'), ['/bin/true', 'extra'])


class LifecycleTest(unittest.TestCase):
    def test_runners_share_the_trusted_staging_root(self):
        for module in (bench_gate, lifecycle, bench_native):
            with self.subTest(module=module.__name__):
                self.assertEqual(module.BASE, Path('/usr/lib/fleetd-bench'))

    def setUp(self):
        self.approval = json.loads((VECTOR / 'lifecycle_approval_v7.json').read_bytes())
        self.manifest, self.plan = self.approval['manifest'], self.approval['command']
        self.lines = (VECTOR / 'lifecycle_journal_v7.jsonl').read_bytes().splitlines(keepends=True)
        self.records = [json.loads(line)['record'] for line in self.lines]
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.journal = Journal(self.approval['binding'], 'lifecycle', self.root)
        self.remote = {}
        self.journal.emit = Mock(side_effect=self.persist)
        self.parent = Mock(path=self.root, scope=self.approval['scope'], fenced=False)
        self.parent.network.return_value.getsockname.return_value = ('127.0.0.1', 1234)
        (self.root / 'work').mkdir()
        self.parent.fd = os.open(self.root, os.O_DIRECTORY)
        self.addCleanup(os.close, self.parent.fd)
        self.parent.prove_empty.side_effect = lambda: Parent.prove_empty(self.parent)
        (self.root / 'cgroup.events').write_text('populated 0\n')
        self.bridge = Mock()
        for method, record in ((self.bridge.ready, self.records[1]), (self.bridge.drain, self.records[-2])):
            method.return_value = {key: record[key] for key in ('relayId', 'bridgeId', 'intervalId', 'attestation')}
        self.launch = self.enterContext(patch.object(lifecycle, 'launch', side_effect=self.exec_tool))
        self.enterContext(patch.object(lifecycle, 'stop'))
        self.clock = self.enterContext(patch.object(lifecycle, 'boot_ms', side_effect=lambda:
                                                    self.records[self.journal.seq].get('goneMs')))
        self.deadline = time.monotonic() + 10
        self.cancelled = threading.Event()

    def persist(self, record):
        Journal.emit(self.journal, record)
        seq = self.journal.seq
        self.remote[seq] = (self.root / f'bench.{seq}').read_bytes()
        (self.root / 'bench.ack').write_bytes(encoded(dict(seq=seq, digest=sha256(self.remote[seq]).hexdigest())))

    def exec_tool(self, leaf, net, plan, check, started):
        expected = self.records[self.journal.seq]
        self.assertEqual(leaf.name, expected['dispatchId'])
        self.assertEqual(plan['sha256'], expected['entrypointSha256'])
        self.assertEqual(plan['args'], [expected['kind']])
        self.assertTrue(plan['env']['OPENAI_API_KEY'])
        started({key: expected[key] for key in ('pid', 'startTicks', 'uid', 'leaf', 'mountNsIno', 'pidNsIno',
                                                'netnsIno', 'checkoutIno', 'argvSha256')})
        return 0

    def run_trial(self):
        lifecycle.approve(self.manifest, self.plan)
        trial = lifecycle.Trial(self.parent, self.manifest, self.plan, self.journal, self.deadline,
                                self.cancelled, self.bridge)
        trial.stage = lambda account: self.journal.emit(dict(event='setup', outcome='succeeded'))
        return trial.run(None)

    def test_signed_first_and_repair_vector_exact_raw_chain(self):
        self.assertEqual(lifecycle.sha(self.manifest), self.journal.binding['manifestSha256'])
        relay = self.manifest['integrity']['relay']
        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(relay['publicKey']))
        for phase, record in (('ready', self.records[1]), ('drained', self.records[-2])):
            attestation = record['attestation']
            key.verify(base64.b64decode(attestation['signature']), attestation['body'].encode())
            self.assertEqual(json.loads(attestation['body']), dict(binding=self.journal.binding, phase=phase,
                             continuous=True, **{name: value for name, value in record.items()
                                                 if name not in ('event', 'scope', 'attestation')}))
        self.assertEqual(self.run_trial(), self.approval['checkpoint'])
        self.assertEqual(list(self.remote.values()), self.lines)
        self.assertEqual(self.launch.call_count, 2)
        self.bridge.activate.assert_called_once_with(2)
        self.bridge.drain.assert_called_once_with(11)

    def relay_trial(self, api, truncated=False):
        relay = duplex.RelayTest()
        self.addCleanup(relay.doCleanups)
        relay.setUp()
        relay.remote = self.remote
        relay.job = dict(binding=duplex.BINDING, trialId=self.plan['trialId'], mode='lifecycle',
                         networkSha256='c' * 64, relayId='fixture-relay', bridgeId='bridge')
        self.journal.binding = duplex.BINDING
        self.parent.scope = dict(duplex.SCOPE, netnsIno=self.approval['scope']['netnsIno'])
        self.enterContext(patch.object(duplex, 'SCOPE', self.parent.scope))
        self.plan['api'] = api
        self.manifest['commandSha256'] = lifecycle.sha(self.plan)
        self.bridge = lifecycle.Bridge(binding=self.journal.binding, trial_id=self.plan['trialId'], mode='lifecycle',
                                        network_sha256='c' * 64, relay_id='fixture-relay', bridge_id='bridge',
                                        relay=relay.relay_plan, authorization='fixture', deadline=self.deadline,
                                        on_break=self.cancelled.set, spool=self.root, cafile=relay.root / 'cert',
                                        lifecycle={self.plan['sessionId']: api})
        self.addCleanup(self.bridge.close)

        def listen(listener):
            endpoint = socket.socket()
            endpoint.bind(('127.0.0.1', 0))
            return endpoint

        def chat(leaf, net, plan, check, started):
            code = self.exec_tool(leaf, net, plan, check, started)
            relay.port = urlsplit(plan['env']['OPENAI_BASE_URL']).port
            relay.token = plan['env']['OPENAI_API_KEY']
            plain = plan['args'] == ['first']
            mode = 'plain' if plain else 'stream'
            request = (duplex.CHAT / f'{mode}.request.json').read_bytes()
            forbidden = json.loads(request)
            if plain:
                forbidden['temperature'] = 0
            else:
                del forbidden['stream_options']
            self.assertEqual(relay.http(duplex.CHAT_PATH, forbidden)[0], 403)
            if truncated and not plain:
                relay.chat_reply = 'text/event-stream', (duplex.CHAT / 'cancel.response.sse').read_bytes()
                with self.assertRaises((OSError, http.client.HTTPException)):
                    relay.http(duplex.CHAT_PATH, request)
                self.assertTrue(self.cancelled.wait(1))
                return code
            reply = (duplex.CHAT / ('plain.response.json' if plain else 'stream.response.sse')).read_bytes()
            relay.chat_reply = ('application/json' if plain else 'text/event-stream'), reply
            self.assertEqual(relay.http(duplex.CHAT_PATH, request), (200, reply))
            return code

        self.parent.network.side_effect = listen
        if api == 'chat':
            self.launch.side_effect = chat
        if truncated:
            with self.assertRaises((RuntimeError, TimeoutError)):
                self.run_trial()
            self.assertNotIn('drain', relay.kinds())
            self.assertFalse(self.journal.sealed)
            self.assertEqual(self.journal.checkpoint()['coverage'], 'unknown')
            return
        self.assertTrue(self.run_trial()['sealed'])
        request = ['request', 'body', 'requestEnd'] if api == 'chat' else []
        self.assertEqual(relay.kinds(), ['hello'] + ['assign', *request, 'retire'] * 2 + ['closure', 'drain'])
        self.assertEqual([frame['data']['api'] for frame in relay.frames if frame['type'] == 'assign'], [api, api])

    def test_chat_assigned_retired_and_verified_closure(self):
        self.relay_trial('chat')

    def test_chat_repair_missing_usage_cannot_seal(self):
        self.relay_trial('chat', truncated=True)

    def test_responses_assigned_retired_and_verified_closure(self):
        self.relay_trial('codex')

    def test_refuse_messages_even_with_matching_plan_pin(self):
        self.plan['api'] = 'messages'
        self.manifest['commandSha256'] = lifecycle.sha(self.plan)
        with self.assertRaises(ValueError):
            self.run_trial()
        self.bridge.ready.assert_not_called()

    def test_repair_cannot_reuse_first_id(self):
        self.plan['dispatches'][1]['dispatchId'] = self.plan['dispatches'][0]['dispatchId']
        self.manifest['commandSha256'] = lifecycle.sha(self.plan)
        with self.assertRaises(ValueError):
            self.run_trial()

    def test_nonzero_first_exit_is_preserved_across_approved_repair(self):
        codes = iter([7, 0])

        def finish(*args):
            self.exec_tool(*args)
            return next(codes)

        self.launch.side_effect = finish
        self.assertEqual(self.run_trial()['coverage'], 'complete')
        self.assertEqual([json.loads(self.remote[seq])['record']['exitCode'] for seq in (5, 8)], [7, 0])

    def assert_unknown(self):
        with self.assertRaises((ValueError, RuntimeError, TimeoutError)):
            self.run_trial()
        self.assertFalse(self.journal.sealed)
        self.assertEqual(self.journal.checkpoint()['coverage'], 'unknown')
        self.bridge.drain.assert_not_called()

    def test_every_exit_says_when_its_processes_were_gone(self):
        self.clock.side_effect = boot_ms
        gone = []

        def finish(*args):
            code = self.exec_tool(*args)
            gone.append(boot_ms())
            return code

        self.launch.side_effect = finish
        revoked = []
        self.bridge.revoke.side_effect = lambda *_: revoked.append(boot_ms())
        self.run_trial()
        exits = [json.loads(self.remote[seq])['record'] for seq in (5, 8)]
        self.assertEqual([record['kind'] for record in exits], ['first', 'repair'])
        for record, earliest, latest in zip(exits, gone, revoked, strict=True):
            self.assertTrue(earliest <= record['goneMs'] <= latest)
            self.assertTrue(record['startTicks'].isdigit())

    def test_an_export_gets_each_home_and_changes_nothing_else(self):
        export = self.root / 'export'
        self.enterContext(patch('bench_native_linux.EXPORT', export))
        self.enterContext(patch.object(Path, 'is_mount', return_value=True))
        stores = []

        def run(*args):
            stores.append(args[2].get('store'))
            return self.exec_tool(*args)

        self.launch.side_effect = run
        for name in ('live', 'done'):
            (export / name).mkdir(parents=True)
        (export / 'secrets').touch()
        made = self.enterContext(patch('bench_native_linux.session_store', side_effect=lambda store, *_: store.mkdir()))
        self.assertEqual(self.run_trial(), self.approval['checkpoint'])
        self.assertEqual(list(self.remote.values()), self.lines)
        names = [f"session-{number}.{turn['dispatchId']}" for number, turn in enumerate(self.plan['dispatches'], 1)]
        self.assertEqual(stores, [str(export / 'live' / name) for name in names])
        self.assertEqual(sorted(path.name for path in (export / 'done').iterdir()), names)
        self.assertEqual(made.call_args.args[1:], (self.plan['uid'], self.plan['uid']))

    def test_a_home_the_export_cannot_have_leaves_the_tool_its_own(self):
        (self.root / 'export/live').mkdir(parents=True)
        (self.root / 'export/secrets').touch()
        self.enterContext(patch('bench_native_linux.EXPORT', self.root / 'export'))
        self.enterContext(patch.object(Path, 'is_mount', return_value=True))
        self.enterContext(patch('bench_native_linux.session_store', side_effect=OSError('full')))
        self.assertEqual(self.run_trial(), self.approval['checkpoint'])
        self.assertEqual(list(self.remote.values()), self.lines)
        self.assertNotIn('store', self.launch.call_args.args[2])

    def test_a_failed_tool_leaves_its_home_too(self):
        export = self.root / 'export'
        self.enterContext(patch('bench_native_linux.EXPORT', export))
        self.enterContext(patch.object(Path, 'is_mount', return_value=True))
        for name in ('live', 'done'):
            (export / name).mkdir(parents=True)
        (export / 'secrets').touch()
        self.enterContext(patch('bench_native_linux.session_store', side_effect=lambda store, *_: store.mkdir()))
        self.launch.side_effect = ValueError('overflow')
        self.assert_unknown()
        self.assertEqual(len(list((export / 'done').iterdir())), 1)

    def test_missing_exec(self):
        self.launch.side_effect = None
        self.launch.return_value = 0
        self.assert_unknown()

    def test_missing_exit(self):
        self.launch.side_effect = lambda *args: self.exec_tool(*args) or None
        self.assert_unknown()

    def test_no_successor_on_retirement_gap(self):
        self.bridge.revoke.side_effect = RuntimeError('lost retired')
        self.assert_unknown()
        self.assertEqual(self.launch.call_count, 1)
        self.assertEqual([json.loads(self.remote[seq])['record']['event'] for seq in sorted(self.remote)][-2:],
                         ['commandStarted', 'commandExited'])

    def test_wrong_assignment_ack_blocks_serve(self):
        def wrong_ack(record):
            self.persist(record)
            if record['event'] == 'modelAssigned':
                (self.root / 'bench.ack').write_bytes(encoded(dict(seq=self.journal.seq, digest='0' * 64)))

        self.journal.emit.side_effect = wrong_ack
        self.assert_unknown()
        self.bridge.serve.assert_not_called()

    def test_changed_interval_blocks_seal(self):
        self.bridge.drain.return_value['intervalId'] = 'another'
        with self.assertRaisesRegex(ValueError, 'interval changed'):
            self.run_trial()
        self.assertFalse(self.journal.sealed)
        self.assertEqual(self.journal.checkpoint()['coverage'], 'unknown')

    def test_break_before_start(self):
        self.bridge.serve.side_effect = lambda *args: self.cancelled.set()
        self.assert_unknown()
        self.launch.assert_not_called()

    def test_leftover_process_blocks_drain_and_seal(self):
        (self.root / 'cgroup.events').write_text('populated 1\n')
        self.assert_unknown()
        self.assertEqual(json.loads(self.remote[self.journal.seq])['record']['event'], 'stop')
