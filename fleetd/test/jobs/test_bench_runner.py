import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import Mock, patch


runner = types.ModuleType('runner')
jobs = Path(__file__).resolve().parents[2] / 'src/node/jobs'
for source in ('bench_journal.py', 'grader.py', 'bench_connected.py', 'bench.py', 'run.py'):
    exec((jobs / source).read_text(), vars(runner))
Trial = runner.Trial
check_staging = runner.check_staging


def sha(value):
    return hashlib.sha256(value.encode()).hexdigest()


def job(native=False):
    setup = 'echo staged'
    command = 'cat ready' if native else 'echo done'
    common = dict(setupSha256=sha(setup), size='2/4', timeoutSec=20)
    manifest = dict(common, mode='native' if native else 'lifecycle', trialId='trial',
                    inputs=[], commandSha256=sha(command), projects=[])
    if native:
        manifest.update(projects=[dict(projectId='project', repoId='repo')], nodeSha256='a'*64,
                        verifierSha256='b'*64, policySha256='c'*64, gateSha256='d'*64)
    binding = dict(workspaceId='workspace', botId='["devbox","qa"]', jobId='job', attemptRef='attempt',
                   allocationId='computer', manifestSha256=hashlib.sha256(runner.encoded(manifest)).hexdigest())
    return dict(common, setup=setup, command=command, deadlineMs=int(time.time()*1000)+20000,
                bench=dict(binding=binding, manifest=manifest))


GATE = '''
import json, os, signal, socket, sys
from pathlib import Path
owner = socket.socket(fileno=int(sys.argv[1]))
def send(**message):
    owner.sendall(json.dumps(message).encode())
    assert owner.recv(16) == b'ok'
def stop(*args):
    if Path('late').exists():
        send(record=dict(identity, event='removed'))
        with socket.socket(socket.AF_UNIX) as server:
            server.bind('gate.sock')
            server.listen()
            server.settimeout(1)
            try:
                server.accept()
            except TimeoutError:
                pass
    send(stopped=True)
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
Path('service/cgroup.procs').write_text(str(os.getpid()))
send(node=os.getpid())
identity = dict(trialId='trial', projectId='project', repoId='repo', generation='generation', path='/work',
                sessionId='session', runId='run', taskId=None, attempt=None, parentTaskId=None)
send(record=dict(identity, event='intent'))
for reason in ('fresh', 'handoff'):
    send(record=dict(identity, event='check', request=dict(identity, reason=reason, head='abc')))
    if Path('lost').exists():
        sys.exit(1)
    if Path('cancel').exists():
        Path('bench.stop').touch()
        signal.pause()
    send(record=dict(identity, event='verified', reason=reason, head='abc'))
send(record=dict(identity, event='ready'))
assert json.loads(Path('bench.ack').read_text())['seq'] == 9
if not Path('late').exists():
    send(record=dict(identity, event='removed'))
Path('job/work/ready').write_text('handoff')
signal.pause()
'''


class StandInTrial:
    def __init__(self):
        self.path = Path.cwd()
        self.drained = []
        self.children = {}
        Path('service').mkdir()

    def launch(self, group, argv, **kwargs):
        if group == 'service':
            argv = [sys.executable, '-I', '-c', GATE, argv[-1]]
            kwargs['cwd'] = self.path
            os.mkfifo('job/work/ready')
        child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, **kwargs)
        self.children[group] = child
        return child

    def drain(self, group, deadline):
        self.drained.append(group)
        child = self.children.get(group)
        if child:
            child.kill()
            child.wait()
        return True


class Runner(unittest.TestCase):
    def setUp(self):
        previous = signal.signal(signal.SIGALRM, runner.expired)
        self.addCleanup(signal.signal, signal.SIGALRM, previous)
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(temp)
        Path('job').mkdir()
        self.trial = StandInTrial()
        self.enterContext(patch.multiple(runner, SPOOL=True, PRIVATE_SPOOL=True, ACK={},
                                         Trial=Mock(return_value=self.trial), check_staging=Mock(return_value='gate')))
        self.enterContext(patch.object(os, 'geteuid', return_value=0))
        self.enterContext(patch.object(os, 'chown'))
        self.enterContext(patch.object(tempfile, 'mkdtemp', return_value=str(Path.cwd() / 'job')))
        wait = runner.Journal.wait

        def persist(journal, deadline, check):
            raw = Path(f'bench.{journal.seq}').read_bytes()
            Path('bench.ack').write_text(json.dumps(dict(seq=journal.seq, digest=hashlib.sha256(raw).hexdigest())))
            wait(journal, deadline, check)

        self.enterContext(patch.object(runner.Journal, 'wait', persist))

    def run_job(self, native=False, deadline=None):
        result = runner.supervise(job(native), deadline or time.monotonic() + 5)
        self.records = [json.loads(Path(f'bench.{seq}').read_bytes())['record']
                        for seq in range(1, result['bench']['seq'] + 1)]
        return result

    def test_lifecycle_observes_outer_shell_and_recursive_empty_before_seal(self):
        result = self.run_job()
        self.assertEqual(result['state'], 'succeeded')
        self.assertEqual(result['outputTail'], 'staged\ndone\n')
        self.assertEqual(result['bench']['coverage'], 'complete')
        self.assertEqual([entry['event'] for entry in self.records],
                         ['setup', 'commandStarted', 'commandExited', 'trialEmpty', 'seal'])
        self.assertEqual(self.records[1]['entrypointSha256'], runner.sha256_file(Path('/bin/bash')))
        self.assertEqual(self.trial.drained, ['setup', 'command', ''])

    def test_node_and_gate_survive_driver_cleanup_and_stop_before_seal(self):
        result = self.run_job(native=True)
        self.assertEqual(result['outputTail'], 'staged\nhandoff')
        self.assertEqual(result['bench']['coverage'], 'complete')
        self.assertEqual(self.trial.drained, ['setup', 'command', 'service', ''])
        self.assertEqual([entry['event'] for entry in self.records[-5:]],
                         ['removed', 'commandExited', 'serviceStopped', 'trialEmpty', 'seal'])

    def test_stop_during_startup_does_not_launch(self):
        Path('bench.stop').touch()
        self.assertEqual(self.run_job(True)['bench']['coverage'], 'unknown')
        self.assertEqual(self.records[-1]['cause'], 'cancel')
        self.assertFalse(self.trial.children)

    def test_stop_allows_idle_gate_accept_after_last_disposition(self):
        Path('late').touch()
        result = self.run_job(native=True, deadline=time.monotonic() + 20)
        self.assertEqual(result['bench']['coverage'], 'complete')
        self.assertEqual([entry['event'] for entry in self.records[-5:]],
                         ['commandExited', 'removed', 'serviceStopped', 'trialEmpty', 'seal'])

    def test_local_timeout_reserves_drain_and_durable_seal_inside_hard_deadline(self):
        clock = Mock(wraps=time)
        clock.monotonic.return_value = 100
        collect = runner.Supervisor.collect

        def run_to_timeout(owner, child, output, keep):
            if 'command' not in self.trial.children:
                return collect(owner, child, output, keep)
            for tick in range(101, 121):
                clock.monotonic.return_value = tick
                owner.check()

        with patch.object(runner, 'time', clock), patch.object(runner.Supervisor, 'collect', run_to_timeout):
            result = self.run_job(deadline=120)
        self.assertEqual(result['state'], 'timed_out')
        self.assertEqual(self.trial.drained, ['setup', 'command', ''])
        self.assertEqual(self.records[-2]['event'], 'trialEmpty')
        self.assertEqual(self.records[-1]['cause'], 'timeout')
        self.assertEqual(result['bench']['coverage'], 'unknown')
        self.assertTrue(result['bench']['sealed'])
        self.assertLess(clock.monotonic(), 120)

    def test_stop_during_check_cannot_dispatch(self):
        Path('cancel').touch()
        result = self.run_job(True)
        self.assertEqual(result['bench']['coverage'], 'unknown')
        self.assertEqual(self.records[-1]['cause'], 'cancel')
        self.assertNotIn('ready', [record['event'] for record in self.records])
        self.assertEqual(self.trial.drained, ['setup', 'command', 'service', ''])

    def test_lost_gate_kills_driver_and_keeps_prefix(self):
        Path('lost').touch()
        result = self.run_job(True)
        self.assertEqual(result['state'], 'failed')
        self.assertEqual(result['bench']['coverage'], 'unknown')
        self.assertIn('check', [record['event'] for record in self.records])
        self.assertEqual(self.trial.drained, ['setup', 'command', 'service', ''])

    def test_local_deadline_and_failed_empty_check_never_complete(self):
        self.trial.drain = Mock(return_value=False)
        self.assertEqual(self.run_job(deadline=time.monotonic()-1)['bench']['coverage'], 'unknown')
        self.assertEqual(self.records, [dict(event='seal', mode='lifecycle', cause='timeout', coverage='unknown')])

    def test_recursive_drain_requires_populated_zero(self):
        trial = Trial.__new__(Trial)
        trial.path = Path('service')
        events = trial.path / 'cgroup.events'
        events.write_text('populated 1\nfrozen 0\n')
        self.assertFalse(trial.drain('', 0))
        self.assertEqual((trial.path / 'cgroup.kill').read_text(), '1')
        events.write_text('populated 0\nfrozen 0\n')
        self.assertTrue(trial.drain('', 0))

    def test_staged_pins_and_entire_mapping_must_match(self):
        self.assertEqual(runner.BENCH_BASE, Path('/usr/lib/fleetd-bench'))
        request = job(True)
        projects = runner.validate_bench(request)
        manifest = request['bench']['manifest']
        for name, pin in [('fleetd', 'nodeSha256'), ('bench_gate.py', 'gateSha256'),
                          ('verify', 'verifierSha256'), ('policy.json', 'policySha256')]:
            Path(name).write_text(name)
            manifest[pin] = sha(name)
        config = Path('fleetd-bench.json')
        config.write_text(json.dumps(dict(projects=projects)))
        with patch.object(runner.pwd, 'getpwnam', side_effect=lambda name: Mock(pw_uid=42 if name == 'fleetd-qa' else 43)), \
             patch.object(runner, 'protected'), patch.object(runner, 'Path', side_effect=lambda path: Path(Path(path).name)) as staging_path:
            Path('fleetd-bench').mkdir()
            for name in ('fleetd', 'bench_gate.py', 'verify', 'policy.json'):
                Path(name).rename(Path('fleetd-bench') / name)
            self.assertEqual(check_staging(manifest, projects).name, 'bench_gate.py')
            staging_path.assert_any_call(str(runner.BENCH_BASE))
            config.write_text(json.dumps(dict(projects={})))
            with self.assertRaises(ValueError):
                check_staging(manifest, projects)
            config.write_text(json.dumps(dict(projects=projects)))
            Path('fleetd-bench/verify').write_text('changed')
            with self.assertRaises(ValueError):
                check_staging(manifest, projects)

    def test_only_complete_grader_controls_dispatch_without_shell(self):
        request = dict(job(), runtime='podman', grader={})
        bench = request['bench']
        bench['manifest'].update(runtime='podman', integrity={})
        bench['binding']['manifestSha256'] = hashlib.sha256(runner.encoded(bench['manifest'])).hexdigest()
        with patch.object(runner, 'steps') as steps:
            refused = runner.supervise(request, time.monotonic() + 60)
            self.assertEqual(refused['state'], 'failed')
            self.assertEqual(refused['bench']['coverage'], 'unknown')
            self.assertIsNone(refused['exitCode'])
            del request['grader']
            with self.assertRaises(ValueError):
                runner.supervise(request, 42)
            with self.assertRaises(ValueError):
                runner.supervise(dict(job(), grader={}), 42)
            steps.assert_not_called()

    def test_only_acknowledged_terminal_grader_result_carries_timing(self):
        request = job()
        timing = dict(binding=request['bench']['binding'], chargeableNs=14_000_000_000)
        with patch.object(runner, 'run_offline_grader', return_value=(7, timing)):
            answer = runner.supervise_grader(request, time.monotonic() + 10)
            self.assertEqual(answer['exitCode'], 7)
            self.assertEqual(answer['bench']['graderTiming'], timing)
            self.assertNotIn('graderTiming', Path('bench.1').read_text())
            Path('bench.1').unlink()
            with patch.object(runner.Journal, 'wait', side_effect=TimeoutError):
                lost = runner.supervise_grader(request, time.monotonic() + 10)
                self.assertIsNone(lost['exitCode'])
                self.assertNotIn('graderTiming', lost['bench'])

    def test_grader_heartbeat_cannot_interrupt_publication_or_cancel_cleanup(self):
        completed = []
        link = os.link

        def publish(source, target):
            Path('bench.stop').touch()
            signal.raise_signal(signal.SIGALRM)
            link(source, target)

        def run(request, journal, deadline, check, start):
            with patch.object(os, 'link', publish):
                journal.emit(dict(event='setup', outcome='succeeded'))
            try:
                check()
            finally:
                signal.raise_signal(signal.SIGALRM)
                completed.append('drained')

        with patch.object(runner, 'run_offline_grader', run):
            answer = runner.supervise_grader(job(), time.monotonic() + 60)
        self.assertEqual(completed, ['drained'])
        self.assertEqual(json.loads(Path('bench.2').read_bytes())['record']['cause'], 'cancel')
        self.assertEqual(answer['bench']['coverage'], 'unknown')

    def test_grader_work_cutoff_is_timeout_but_transport_timeout_is_abort(self):
        with patch.object(runner, 'GraderTransfer') as transfer:
            answer = runner.supervise_grader(job(), time.monotonic() + 10)
            self.assertEqual(answer['state'], 'timed_out')
            self.assertTrue(answer['bench']['sealed'])
            self.assertEqual(json.loads(Path('bench.1').read_bytes())['record']['cause'], 'timeout')
            transfer.return_value.download.assert_not_called()
            Path('bench.1').unlink()
            transfer.side_effect = TimeoutError
            answer = runner.supervise_grader(job(), time.monotonic() + 60)
            self.assertEqual(answer['state'], 'failed')
            self.assertEqual(json.loads(Path('bench.1').read_bytes())['record']['cause'], 'abort')

    def test_changed_inputs_and_unsupported_starts_are_refused_before_setup(self):
        for field in ('command', 'size', 'timeoutSec', 'setupSha256', 'runtime'):
            with self.assertRaises(ValueError):
                runner.validate_bench(dict(job(), **{field: 'wrong'}))
        for field in ('integrity', 'runtime'):
            request = job()
            bench = request['bench']
            bench['manifest'][field] = {}
            bench['binding']['manifestSha256'] = hashlib.sha256(runner.encoded(bench['manifest'])).hexdigest()
            with self.assertRaises(ValueError):
                runner.validate_bench(request)
        with self.assertRaises(ValueError):
            runner.validate_bench(dict(job(), files=[dict(name='extra', sha256='wrong')]))
        self.assertFalse(self.trial.children)
