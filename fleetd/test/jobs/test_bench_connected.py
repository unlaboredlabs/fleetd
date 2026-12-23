import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

from test_bench_runner import job, runner, sha


def approved(native, online=True, rounds=False):
    request = job(native)
    manifest = request['bench']['manifest']
    binding = request['bench']['binding']
    request['files'] = [dict(name='fixture', data='YQ==', sha256=sha('a'))]
    manifest['inputs'] = [dict(name='fixture', sha256=sha('a'))]
    integrity = dict(entrypointSha256=sha('tool'), networkSha256=sha('policy'), relayId=None)
    manifest['integrity'] = integrity
    control = dict(keyId='allowed')
    modules = ['bench_native_linux.py']
    if native:
        modules.extend(('bench_native_host.py', 'bench_native.py'))
    else:
        profile = 'connected-lifecycle-rounds-v1' if rounds else 'connected-lifecycle-v1'
        request['command'] = runner.encoded(dict(profile=profile)).decode()
        manifest['commandSha256'] = sha(request['command'])
        integrity['imageSha256'] = sha('image')
        modules.extend(('bench_lifecycle.py', 'bench_lifecycle_linux.py'))
        if rounds:
            modules.extend(('bench_lifecycle_rounds.py', 'bench_lifecycle_revision.py'))
    if online:
        integrity.update(relayId='qa', relay=dict(origin='https://relay.invalid', tlsSpkiSha256=[sha('tls')],
                                                  publicKey=base64.b64encode(bytes(32)).decode()))
        control['authorization'] = 'synthetic-bearer'
        modules.extend(('bench_duplex.py', 'bench_model_http.py'))
    binding['manifestSha256'] = hashlib.sha256(runner.encoded(manifest)).hexdigest()
    pins = {name: sha(name) for name in modules}
    if native:
        pins['bench_native.py'] = manifest['gateSha256']
    request['deadlineMs'] = 120000
    control['approval'] = dict(keyId='allowed', binding=binding.copy(), deadlineMs=120000, modules=pins)
    request['connected'] = control
    return request


class Connected(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(self.enterContext(tempfile.TemporaryDirectory()))
        self.scope = Path.cwd() / 'scope'
        self.scope.mkdir()
        for name, value in [('cpu.max', '200000 100000'), ('memory.max', str(4 << 30)), ('pids.max', '2048')]:
            (self.scope / name).write_text(value)
        self.clock = Mock()
        self.clock.monotonic.return_value = 100
        self.steps = Mock(side_effect=AssertionError('unexpected shell'))
        self.addCleanup(self.steps.assert_not_called)
        self.enterContext(patch.multiple(runner, SPOOL=True, PRIVATE_SPOOL=True, steps=self.steps, time=self.clock,
                                         bench_scope=lambda: self.scope, protected=Mock()))
        self.enterContext(patch.object(os, 'geteuid', return_value=0))
        self.enterContext(patch.object(threading, 'Thread'))

    def test_explicit_private_profile_only_on_protected_native_runner(self):
        for request in (approved(True, False), approved(False), job(True)):
            manifest = request['bench']['manifest']
            manifest['profile'] = 'offline-native-private-git-v1'
            binding = request['bench']['binding']
            binding['manifestSha256'] = hashlib.sha256(runner.encoded(manifest)).hexdigest()
            if manifest['mode'] == 'native' and 'connected' in request:
                request['connected']['approval']['binding'] = binding.copy()
                self.assertTrue(runner.validate_bench(request))
            else:
                with self.assertRaisesRegex(ValueError, 'wrong Bench profile'):
                    runner.validate_bench(request)

    def dispatch(self, native, online, rounds=False):
        request = approved(native, online, rounds)
        manifest = request['bench']['manifest']

        def launch(group, actual, journal, deadline, cancelled, authorization):
            self.assertEqual(group, self.scope / 'bench-trial')
            self.assertEqual(actual, manifest)
            self.assertEqual((journal.mode, journal.binding, journal.directory, journal.seq),
                             (manifest['mode'], request['bench']['binding'], Path.cwd(), 0))
            self.assertEqual(deadline, 120)
            self.assertFalse(cancelled.is_set())
            self.assertEqual(authorization, 'synthetic-bearer' if online else None)
            journal.emit(dict(event='setup', outcome='succeeded'))
            journal.seal('exit', 'complete', deadline, lambda: None)
            return journal.checkpoint()

        def persist(journal, record):
            emit(journal, record)
            Path('bench.ack').write_text(json.dumps(dict(seq=journal.seq, digest=journal.digest)))

        emit = runner.Journal.emit
        with patch.object(runner, 'connected_launcher', return_value=launch) as loader, patch.object(runner.Journal, 'emit', persist):
            answer = runner.supervise(request, 120)
        loader.assert_called_once_with(manifest, request['connected']['approval']['modules'], request['command'])
        self.assertEqual(answer['state'], 'succeeded')
        self.assertIsNone(answer['exitCode'])
        self.assertEqual(answer['bench']['digest'], hashlib.sha256(Path('bench.2').read_bytes()).hexdigest())
        self.assertNotIn('synthetic-bearer', json.dumps(answer) + Path('bench.1').read_text() + Path('bench.2').read_text())

    def test_allowed_connected_native(self):
        self.dispatch(True, True)

    def test_allowed_offline_native(self):
        self.dispatch(True, False)

    def test_allowed_lifecycle(self):
        self.dispatch(False, True)

    def test_allowed_rounds(self):
        self.dispatch(False, True, rounds=True)

    def test_round_modules_required_only_for_approved_rounds(self):
        for name in ('bench_lifecycle_rounds.py', 'bench_lifecycle_revision.py'):
            request = approved(False, rounds=True)
            del request['connected']['approval']['modules'][name]
            with self.assertRaises(ValueError):
                runner.validate_bench(request)
        for native in (True, False):
            request = approved(native)
            request['connected']['approval']['modules'].update({
                'bench_lifecycle_rounds.py': sha('rounds'), 'bench_lifecycle_revision.py': sha('revision')})
            with self.assertRaises(ValueError):
                runner.validate_bench(request)
        request = approved(False)
        request['command'] = approved(False, rounds=True)['command']
        request['connected']['approval']['modules'] = approved(False, rounds=True)['connected']['approval']['modules']
        with self.assertRaisesRegex(ValueError, 'does not match approval'):
            runner.validate_bench(request)

    def test_no_private_approval_or_wrong_key_binding_or_inputs_never_launch(self):
        with patch.object(runner, 'connected_launcher') as loader:
            for native in (True, False):
                for change in (lambda request: request.pop('connected'),
                               lambda request: request['connected'].update(keyId='other'),
                               lambda request: request['connected']['approval'].update(keyId='other'),
                               lambda request: request['connected'].pop('authorization'),
                               lambda request: request.update(deadlineMs=120001),
                               lambda request: request.update(setup='different'),
                               lambda request: request.update(grader={}),
                               lambda request: request.update(runtime='podman'),
                               lambda request: request.update(secretBase64='YQ=='),
                               lambda request: request['files'][0].update(data='Yg=='),
                               lambda request: request['connected']['approval']['modules'].pop('bench_native_linux.py')):
                    request = approved(native)
                    change(request)
                    with self.assertRaises((ValueError, KeyError)):
                        runner.supervise(request, 120)
                for field in approved(native)['bench']['binding']:
                    request = approved(native)
                    request['connected']['approval']['binding'][field] = 'other'
                    with self.assertRaises(ValueError):
                        runner.supervise(request, 120)
            with self.assertRaises(ValueError):
                runner.supervise(approved(False, False), 120)
            loader.assert_not_called()

    def test_unmatched_scope_and_preexisting_stop_refuse_before_launch(self):
        with patch.object(runner, 'connected_launcher') as loader:
            (self.scope / 'cpu.max').write_text('100000 100000')
            self.assertEqual(runner.supervise(approved(False), 120)['state'], 'failed')
            Path('bench.stop').touch()
            with self.assertRaises(ValueError):
                runner.supervise(approved(True), 120)
            loader.assert_not_called()

    def test_loss_never_reports_a_complete_checkpoint(self):
        def lost(group, manifest, journal, deadline, cancelled, authorization):
            journal.emit(dict(event='setup', outcome='succeeded'))
            raise RuntimeError(authorization)

        with patch.object(runner, 'connected_launcher', return_value=lost):
            answer = runner.supervise(approved(False), 120)
        self.assertEqual(answer['state'], 'failed')
        self.assertNotIn('bench', answer)
        self.assertNotIn('synthetic-bearer', json.dumps(answer))
        self.assertTrue(Path('bench.1').exists())

    def test_a_job_that_exports_says_which_evidence_limit_ended_it(self):
        limited = ValueError('private')
        limited.failure = dict(kind='patchBytes', limit=64 << 20, observed=(64 << 20) + 1, slot='patch')

        def fail(group, manifest, journal, deadline, cancelled, authorization):
            if fault == 'journal':
                try:
                    journal.emit(dict(event='x' * 65536))
                except ValueError:
                    raise TimeoutError('another thread says only that it stopped') from None
            if fault == 'late':
                self.clock.monotonic.return_value = deadline
            raise limited if fault != 'other' else ValueError('private')

        export = Path.cwd() / 'export'
        self.enterContext(patch.object(runner, 'BENCH_EXPORT', export))
        with patch.object(runner, 'connected_launcher', return_value=fail):
            for fault, expected in (('limit', None), ('mkdir', limited.failure), ('journal', 'lineBytes'), ('other', None), ('late', None)):
                if fault == 'mkdir':
                    export.mkdir()
                for path in Path.cwd().glob('bench.*'):
                    path.unlink()
                answer = runner.supervise(approved(False), 120)
                failure = answer.pop('evidenceFailure', None)
                self.assertEqual(failure['kind'] if fault == 'journal' else failure, expected, fault)
                self.assertEqual(answer, runner.result('timed_out', None, '') if fault == 'late' else
                                 runner.result('failed', None, 'Protected Bench job refused.'))

    def test_only_the_matching_final_checkpoint_returns_after_launch(self):
        def finish(group, manifest, journal, deadline, cancelled, authorization):
            journal.sealed = True
            journal.coverage = 'complete'
            checkpoint = journal.checkpoint()
            if fault == 'mismatch':
                checkpoint['digest'] = sha('other')
            elif fault == 'timeout':
                self.clock.monotonic.return_value = deadline
            else:
                cancelled.set()
            return checkpoint

        with patch.object(runner, 'connected_launcher', return_value=finish):
            for fault in ('mismatch', 'cancel', 'timeout'):
                answer = runner.supervise(approved(False), 120)
                self.assertEqual(answer['state'], 'timed_out' if fault == 'timeout' else 'failed')
                self.assertNotIn('bench', answer)

    def test_watch_heartbeats_and_latches_cancellation(self):
        finished, cancelled = Mock(), threading.Event()
        finished.is_set.return_value = False
        finished.wait.side_effect = lambda _: Path('bench.stop').touch()
        runner.watch_connected(Path.cwd(), 120, cancelled, finished)
        self.assertTrue(Path('heartbeat').exists())
        self.assertTrue(cancelled.is_set())

    def test_loader_checks_every_pin_before_importing_and_selects_only_the_profile(self):
        for native in (False, True):
            request = approved(native)
            manifest = request['bench']['manifest']
            pins = request['connected']['approval']['modules']
            for name in pins:
                source = f'run_{manifest["mode"]} = __name__\n'
                Path(name).write_text(source)
                pins[name] = sha(source)
            with patch.dict(sys.modules), patch.object(runner, 'BENCH_BASE', Path.cwd()), \
                 patch.object(runner, 'sys', Mock(version_info=(3, 12), modules=sys.modules)):
                with self.assertRaises(ValueError):
                    runner.connected_launcher(manifest, {**pins, 'bench_duplex.py': sha('different')}, request['command'])
                self.assertNotIn('bench_native_linux', sys.modules)
                self.assertEqual(runner.connected_launcher(manifest, pins, request['command']), 'bench_' + manifest['mode'])
