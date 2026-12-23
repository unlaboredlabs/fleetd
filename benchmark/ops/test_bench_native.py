import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
import uuid

if sys.platform != 'linux' or sys.version_info < (3, 12):
    raise unittest.SkipTest('Linux with Python 3.12 required')

from bench_native import IDENTITY, PRIVATE_PROFILE, PROFILE, Trial, measured_network, native_profile
from bench_native_host import Witness, broker_call, complete, encoded, exchange, host, review, sha
from bench_native_image import build
from bench_native_linux import CGROUP, Parent, boot_ms, digest, group, harness_env, launch, note_secret, private_runtime, stop
from bench_revision import git, seal, stage


INITIALIZE = dict(jsonrpc='2.0', id=1, method='initialize', params=dict(protocolVersion='2025-03-26',
                  clientInfo=dict(name='fleetd', version='1'), capabilities={}))


def assignment(**fields):
    return {**dict(sessionId='review', generation=str(uuid.uuid4()), trialId='trial', taskId='review-task',
                   projectId='project', repoId='repo', path='/checkout', parentTaskId=None, attempt=1,
                   dispatchId=str(uuid.uuid4()), runId='first', alias=None, role='worker', review=True), **fields}


def start(run='first'):
    return dict(id=3, method='turn/start', params=dict(threadId='thread', clientUserMessageId=run,
                                                     effort='medium', input=[dict(type='text', text='review')]))


class Protected(unittest.TestCase):
    @unittest.skipUnless(shutil.which('unshare') and Path('/usr/bin/dpkg-query').exists() and
                         Path('/usr/bin/rg').exists() and os.uname().machine == 'x86_64', 'needs the image builder')
    def test_private_git_chroot_runs_practice(self):
        program = '''import json, os, subprocess, sys
from pathlib import Path
import bench_native_linux as linux
root = Path(sys.argv[1])
linux.mount_image(root, dict(checkout=root.parent / 'checkout', broker=root.parent / 'broker', uid=0, gid=0))
linux.restrict()
os.chroot(root)
os.chdir('/work')
for descriptor in os.openpty():
    os.close(descriptor)
env = linux.harness_env()
subprocess.run(['/bin/bash', '-lec', sys.argv[2]], env=env, check=True)
for command in json.loads(sys.argv[3]):
    with subprocess.Popen(command, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as server:
        print(sys.argv[4], file=server.stdin, flush=True)
        for line in server.stdout:
            reply = json.loads(line)
            if reply.get('id') == 1:
                assert 'result' in reply, reply
                break
        else:
            raise AssertionError(command)
        server.communicate()
        assert server.returncode == 0, command
'''
        practice = '''
test ! -w /bin/bash
/bin/sh -c 'git init -q'
export GIT_TEST_ASSUME_DIFFERENT_OWNER=1
git add answer.py test_answer.py
echo 'answer = 42' > answer.py
/usr/bin/env python3 -m unittest
rg -q '42' answer.py
test "$(git diff --name-only)" = answer.py
test -z "$(git ls-files --others)"
'''
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            root, work = base / 'image', base / 'checkout'
            work.mkdir()
            (base / 'broker').touch()
            (work / 'answer.py').write_text('answer = 0\n')
            (work / 'test_answer.py').write_text('import unittest, ssl, json, sqlite3\nfrom answer import answer\n'
                                                  'class Practice(unittest.TestCase):\n'
                                                  '    def test_answer(self): self.assertEqual(answer, 42)\n')
            binaries, probes = [], []
            for name, args in [('codex', ['app-server', '--stdio']), ('fleetd', ['agent-mcp', '--role', 'worker'])]:
                binary = os.environ.get('BENCH_TEST_' + name.upper())
                binaries.append(Path(binary or '/usr/bin/dash'))
                if binary:
                    probes.append(['/bin/' + name, *args])
            records = build(root, *binaries)
            self.assertEqual([item['path'] for item in records], sorted('image/' + str(path.relative_to(root))
                                                                       for path in root.rglob('*') if path.is_file()))
            cmd = ['unshare', '--user', '--map-root-user', '--mount', '--net', '--pid', '--fork', '--mount-proc',
                   sys.executable, '-B', '-c', program, root, practice, json.dumps(probes), json.dumps(INITIALIZE)]
            result = subprocess.run(cmd, capture_output=True, timeout=15, cwd=Path(__file__).parent)
            if result.stderr.startswith(b'unshare:') and b'Operation not permitted' in result.stderr:
                self.skipTest('user namespaces disabled')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(b'Ran 1 test', result.stderr)
            (root / 'usr/bin/python3').unlink()
            with self.assertRaisesRegex(ValueError, 'missing private Git runtime'):
                private_runtime(root)

    @unittest.skipUnless(os.geteuid() == 0 and os.access(CGROUP, os.W_OK) and Path('/usr/bin/dpkg-query').exists() and
                         Path('/usr/bin/rg').exists() and os.uname().machine == 'x86_64', 'needs root and the image builder')
    def test_qa_reads_a_writers_commit_and_no_other_user_reads_its_session(self):
        qa, writer, other = 999, 61001, 61002
        self.addCleanup(os.umask, os.umask(0o022))
        base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        base.chmod(0o755)
        build(base / 'image', Path('/usr/bin/dash'), Path('/usr/bin/dash'))
        source, session, scratch = base / 'source', base / str(writer), base / 'scratch'
        for folder in (source, session, scratch):
            folder.mkdir()
        os.chown(scratch, qa, qa)
        git(source, 'init', '--template=', '-b', 'main')
        (source / 'file').write_text('before\n')
        git(source, 'add', 'file')
        git(source, '-c', 'user.name=Base', '-c', 'user.email=base@example.invalid', 'commit', '-m', 'base')
        head = git(source, 'rev-parse', 'HEAD').decode().strip()
        work, branch = session / 'work', 'fleetd/T1-bench'
        stage(work, git(source, 'pack-objects', '--stdout', '--revs', data=b'HEAD\n'), head, head, [], branch)
        git(work, 'config', 'core.sharedRepository', 'group')
        for path in (work, *work.rglob('*')):
            os.chown(path, qa, writer)
            path.chmod(0o2770 if path.is_dir() else 0o660)

        def denied(uid, read):
            child = os.fork()
            if not child:
                try:
                    os.setgroups([])
                    os.setgid(uid)
                    os.setuid(uid)
                    read()
                    os._exit(0)
                except PermissionError:
                    os._exit(13)
                finally:
                    os._exit(1)
            return os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]) == 13

        # The runner starts the supervisor this way, and everything but the harness keeps it.
        os.umask(0o077)
        path = CGROUP / f'bench-test-{os.getpid()}'
        parent = Parent(path)
        try:
            leaf = path / 'work' / 'dispatch'
            leaf.mkdir()
            broker = base / 'broker'
            broker.touch()
            script = ('cd /work; echo after > file; git commit -qam edit; echo secret > ~/.codex/auth.json; echo secret > ~/note;'
                      'echo secret > /tmp/note; echo ready; read -r line')
            plan = dict(uid=writer, gid=writer, root=str(base / 'image'), checkout=str(work), broker=str(broker),
                        args=['-ec', script], sha256=digest(base / 'image/bin/codex'), env={})
            process, pidfd, before = launch(leaf, parent.net, plan, lambda: None)
            os.close(pidfd)
            self.assertEqual(process.stdout.readline(), b'ready\n')
            inside = Path(f'/proc/{before["pid"]}/root')
            home = os.open(inside / 'home', os.O_PATH)
            self.addCleanup(os.close, home)
            for name in ('home/.codex/auth.json', 'home/note', 'tmp/note'):
                self.assertEqual((inside / name).read_text(), 'secret\n')
            for uid in (qa, other):
                for name in ('home/note', 'tmp/note'):
                    self.assertTrue(denied(uid, (inside / name).read_text), (uid, name))
                # Not even with a handle on the home itself.
                for name in ('note', '.codex/auth.json'):
                    self.assertTrue(denied(uid, lambda: os.open(name, os.O_RDONLY, dir_fd=home)), (uid, name))
            self.assertTrue(denied(other, (work / 'file').read_text))
            self.assertTrue(denied(other, (work / '.git/refs/heads' / branch).read_text))
        finally:
            stop(path, time.monotonic() + 5)
            process.wait(timeout=5)
            for folder in sorted((item for item in path.rglob('*') if item.is_dir()), reverse=True):
                folder.rmdir()
            path.rmdir()
            parent.close()

        def export():
            os.umask(0o077)
            proof, _ = seal(work, scratch, branch, head, head)
            (scratch / 'proof').write_text(proof['head'])
        self.assertFalse(denied(qa, export))
        self.assertEqual((scratch / 'proof').read_text(), (work / '.git/refs/heads' / branch).read_text().strip())
        self.assertNotEqual((scratch / 'proof').read_text(), head)

    def test_practice_tests_leave_no_untracked_bytecode(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ('home', 'tmp', 'work'):
                (root / name).mkdir()
            work = root / 'work'
            (work / 'answer.py').write_text('answer = 42\n')
            subprocess.run([sys.executable, '-c', 'from answer import answer; assert answer == 42'],
                           env=harness_env(root), cwd=work, check=True)
            self.assertEqual(list(work.iterdir()), [work / 'answer.py'])

    def test_an_end_and_a_process_start_share_one_clock(self):
        before = boot_ms()
        with subprocess.Popen([sys.executable, '-I', '-c', 'input()'], stdin=subprocess.PIPE) as child:
            ticks = int(Path(f'/proc/{child.pid}/stat').read_text().rsplit(')', 1)[1].split()[19])
            child.communicate(b'\n')
        self.assertEqual(os.sysconf('SC_CLK_TCK'), 100)
        self.assertTrue(before - 10 <= 10 * ticks <= boot_ms())

    def test_only_the_response_to_this_actual_send_witnesses_acceptance(self):
        request = assignment(alias='retry')
        witness = Witness(request)
        reply = dict(id=3, result=dict(turn=dict(id='accepted')))
        self.assertIsNone(witness.received(reply))
        with self.assertRaises(ValueError):
            witness.sending(start())
        witness.sending(start('retry'))
        self.assertIsNone(witness.received(dict(reply, id=4)))
        self.assertIsNone(witness.received(dict(method='turn/started', params=reply)))
        for invalid in [dict(reply, error={}), dict(id=3, result=dict(turn=dict(id=''))),
                        dict(method='turn/completed', params=dict(threadId='thread', turn=dict(id='accepted')))]:
            with self.assertRaises(ValueError):
                witness.received(invalid)
        self.assertEqual(witness.received(reply), dict(event='turnAccepted', threadId='thread', requestId=3,
                                                       inputSha256=sha(start()['params']['input']),
                                                       turnId='accepted'))
        with self.assertRaises(ValueError):
            witness.received(reply)

    def test_a_failed_turn_says_what_it_failed_of(self):
        for error, expected in [
                (dict(message='busy', codexErrorInfo=dict(httpConnectionFailed=dict(httpStatusCode=503))),
                 dict(kind='httpConnectionFailed', status=503)),
                (dict(message='cut', codexErrorInfo=dict(responseStreamDisconnected=dict(httpStatusCode=None))),
                 dict(kind='responseStreamDisconnected', status=None)),
                (dict(message='bad', codexErrorInfo='badRequest'), dict(kind='badRequest', status=None)),
                (dict(message='odd', codexErrorInfo=None), dict(kind=None, status=None)),
                (None, dict(kind=None, status=None))]:
            witness = Witness(assignment())
            witness.sending(start())
            witness.received(dict(id=3, result=dict(turn=dict(id='accepted'))))
            self.assertEqual(witness.received(dict(method='turn/completed', params=dict(
                threadId='thread', turn=dict(id='accepted', status='failed', error=error)))),
                dict(event='turnCompleted', turnId='accepted', status='failed', error=expected))

    def test_only_a_carried_on_turn_opens_its_own_earlier_thread(self):
        first = Witness(assignment())
        first.sending(dict(method='thread/start'))
        with self.assertRaisesRegex(ValueError, 'unsupported'):
            first.sending(dict(method='thread/resume'))
        for thread in ('thread', 'other'):
            carried = Witness(assignment(alias='retry'), thread)
            carried.sending(dict(method='thread/resume'))
            with self.assertRaisesRegex(ValueError, 'unsupported'):
                carried.sending(dict(method='thread/start'))
            if thread == 'thread':
                carried.sending(start('retry'))
            else:
                with self.assertRaisesRegex(ValueError, 'unbound turn'):
                    carried.sending(start('retry'))

    def test_witness_reads_a_real_child_private_protocol_after_ready(self):
        source = '''import json,sys
json.loads(sys.stdin.readline())
message = json.loads(sys.stdin.readline())
turn = dict(id='real-turn',status='completed')
print(json.dumps(dict(id=message['id'],result=dict(turn=turn))),flush=True)
print(json.dumps(dict(method='turn/completed',params=dict(threadId='thread',turn=turn))),flush=True)
sys.stdin.readline()
'''
        protocol, harness = socket.socketpair()
        with protocol, harness:
            process = subprocess.Popen([sys.executable, '-I', '-c', source], stdin=harness, stdout=harness)
            process.stdin = protocol.makefile('wb', buffering=0)
            process.stdout = protocol.makefile('rb', buffering=0)
        config = dict(mcp_servers={}, web_search='disabled', agents=dict(enabled=False), features={},
                      shell_environment_policy=dict(inherit='all', exclude=['BENCH_MODEL']))
        params = dict(model='gpt-6.3-astra', modelProvider='fleetd', cwd='/work', approvalPolicy='untrusted',
                      approvalsReviewer='user', allowProviderModelFallback=False, serviceTier=None, config=config)
        request = assignment(pid=process.pid, config=config, listenerPort=0,
                             configSha256=sha(dict(config, model_providers=dict(fleetd={}))))
        trial = Mock(deadline=time.monotonic() + 3, ready={request['dispatchId']}, turns={request['dispatchId']: {}})
        node, host = socket.socketpair()
        try:
            with node, host, socket.socket(socket.AF_UNIX) as server:
                server.bind('')
                server.listen()
                node.sendall(encoded(dict(plannedInput=start()['params']['input'])))
                node.sendall(encoded(dict(rpc=dict(method='thread/start', params=params))))
                node.sendall(encoded(dict(rpc=start())))
                check = Mock()
                began = boot_ms()
                _, event, read = exchange(trial, host, process, server, request, None, {}, request, check, {})
                self.assertEqual(event['turnId'], 'real-turn')
                self.assertTrue(began <= read <= boot_ms())
                self.assertEqual(check.call_count, 3)
                trial.pin.assert_called_once_with('sendIntent', request, inputSha256=sha(start()['params']['input']))
                self.assertEqual(trial.emit.call_args_list[0].args[0]['event'], 'threadConfig')
                trial.emit.assert_called_with(dict(request, event='turnAccepted', requestId=3,
                                                   inputSha256=sha(start()['params']['input']),
                                                   threadId='thread', turnId='real-turn'), accepted=start()['params']['input'])
                with node.makefile('rb') as lines:
                    self.assertEqual(json.loads(lines.readline())['pid'], process.pid)
                    accepted = json.loads(lines.readline())
                    self.assertEqual(accepted['turnId'], accepted['rpc']['result']['turn']['id'])
        finally:
            process.kill()
            process.stdin.close()
            process.stdout.close()
            process.wait(timeout=2)

    def test_no_rpc_without_send_pin(self):
        request = assignment(pid=42)
        trial = Mock(deadline=time.monotonic() + 3, ready={request['dispatchId']}, turns={request['dispatchId']: {}})
        trial.pin.side_effect = ValueError('pin refused')
        for plan in (None, ['private']):
            node, host = socket.socketpair()
            protocol, harness = socket.socketpair()
            with node, host, protocol, harness, socket.socket(socket.AF_UNIX) as server:
                server.bind('')
                server.listen()
                if plan:
                    node.sendall(encoded(dict(plannedInput=plan)))
                node.sendall(encoded(dict(rpc=start())))
                process = Mock(stdout=protocol)
                with self.assertRaisesRegex(ValueError, 'pin refused' if plan else 'missing send plan'):
                    exchange(trial, host, process, server, request, None, {}, request, Mock(), {})
                process.stdin.write.assert_not_called()
                trial.emit.assert_not_called()

    def test_only_same_session_reviewer_can_report_no_other_routes_or_targets(self):
        current = assignment()
        call = dict(op='review_verdict', findings=[], summary='A complete summary of the checks and review verdict.')
        frame = dict(t='lead_call', cwd='/work', id='cli-original', threadId='review', call=call)
        self.assertEqual(review(frame, current)['call'], call)
        for invalid in [dict(frame, threadId='other'), dict(frame, t='browser_call'), dict(frame, url='other'),
                        dict(frame, call=dict(call, taskId='other')), dict(frame, call=dict(call, checks=[])),
                        *(dict(frame, call={'op': op}) for op in ('job_run', 'fetch', 'share_port', 'remote_exec',
                                                                  'mcp_relay', 'agent_message'))]:
            with self.assertRaises(ValueError):
                review(invalid, current)
        with self.assertRaises(ValueError):
            review(frame, dict(current, review=False))
        client, peer = socket.socketpair()
        with client, peer:
            client.sendall(encoded(frame))
            with self.assertRaises(ValueError):
                broker_call(peer, current, os.getuid(), Path('/stale'))
            old, forwarded = broker_call(peer, current, os.getuid(), group('self'))
            self.assertNotEqual(forwarded['id'], old)

    def test_broker_carries_large_review_evidence_within_node_budget(self):
        finding = dict(severity='blocking', claim='Example drops data',
                       repro=dict(command='bun test', test='a' * 8000, output='b' * 4000))
        call = dict(op='review_verdict', findings=[finding] * 6, summary='Checked each failure against the attached sample.')
        frame = encoded(dict(t='lead_call', cwd='/work', id='cli-original', threadId='review', call=call))
        self.assertGreater(len(frame), 65536)
        client, peer = socket.socketpair()
        with client, peer:
            client.sendall(frame)
            _, forwarded = broker_call(peer, assignment(), os.getuid(), group('self'))
            self.assertEqual(forwarded['call'], call)

    @unittest.skipUnless(shutil.which('unshare'), 'needs Linux namespace tools')
    def test_dispatches_have_separate_ptys(self):
        program = '''import os, signal, sys
from pathlib import Path
import bench_native_linux as linux
signal.alarm(10)
host = os.stat('/dev/pts').st_dev
root = Path(sys.argv[1])
linux.session_mounts(root, os.getuid(), os.getgid())
linux.restrict()
os.chroot(root)
os.chdir('/')
master, slave = os.openpty()
assert not os.path.islink('/dev/ptmx') and os.path.samefile('/dev/ptmx', '/dev/pts/ptmx')
assert os.stat('/dev/ptmx').st_mode & 0o777 == 0o666
assert os.fstat(slave).st_dev != host and os.ttyname(slave) == '/dev/pts/0'
os.write(master, b'ready\\n')
assert os.read(slave, 6) == b'ready\\n'
print(os.fstat(slave).st_dev, flush=True)
input()
'''
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for name in ('home', 'tmp', 'proc', 'dev/pts'):
                (root / name).mkdir(parents=True)
            (root / 'dev/ptmx').touch()
            cmd = ['unshare', '--user', '--map-root-user', '--mount', '--pid', '--fork', '--mount-proc',
                   sys.executable, '-B', '-c', program, root]
            with subprocess.Popen(cmd, cwd=Path(__file__).parent, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True) as first:
                try:
                    device = first.stdout.readline()
                    if not device:
                        error = first.stderr.read()
                        if error.startswith('unshare:') and 'Operation not permitted' in error:
                            self.skipTest('user namespaces disabled')
                        self.fail(error)
                    second = subprocess.run(cmd, cwd=Path(__file__).parent, input='\n', capture_output=True, text=True, timeout=5)
                    self.assertEqual(second.returncode, 0, second.stderr)
                    self.assertIsNone(first.poll())
                    self.assertNotEqual(second.stdout, device)
                finally:
                    _, error = first.communicate('\n', timeout=5)
                self.assertEqual(first.returncode, 0, error)

    @unittest.skipUnless(shutil.which('unshare'), 'needs Linux namespace tools')
    def test_isolated_home_and_self_executable(self):
        program = '''import os, sys
from pathlib import Path
import bench_native_linux as linux
root = Path(sys.argv[1])
for name in ('home', 'tmp', 'proc', 'dev/pts'):
    (root / name).mkdir(parents=True)
(root / 'dev/ptmx').touch()
linux.session_mounts(root, os.getuid(), os.getgid())
env = linux.harness_env(root)
assert Path(env['CODEX_HOME']).is_dir() and not Path(env['CODEX_HOME']).is_relative_to(env['TMPDIR'])
assert os.readlink(root / 'proc/self') == '1' and not (root / 'proc/sys').exists()
assert (root / 'proc/self/exe').samefile('/proc/self/exe')
os.chdir(root)
linux.restrict()
os.execve(sys.argv[2], sys.argv[2:], env)
'''
        probe = '''import json, os, sys
assert os.path.samefile('/proc/self/exe', sys.executable)
assert os.access(os.environ['CODEX_HOME'], os.W_OK)
print(json.dumps(dict(id=json.loads(input())['id'], result={})))
'''
        for name, args in [('probe', ['-I', '-c', probe]), ('codex', ['app-server', '--stdio']),
                           ('fleetd', ['agent-mcp', '--role', 'worker'])]:
            binary = sys.executable if name == 'probe' else os.environ.get('BENCH_TEST_' + name.upper())
            if not binary:
                continue
            with self.subTest(name=name), tempfile.TemporaryDirectory() as root:
                cmd = ['unshare', '--user', '--map-root-user', '--mount', '--net', '--pid', '--fork', '--mount-proc',
                       sys.executable, '-B', '-c', program, root, binary, *args]
                result = subprocess.run(cmd, input=encoded(INITIALIZE), capture_output=True, timeout=15,
                                        cwd=Path(__file__).parent)
                if result.stderr.startswith(b'unshare:') and b'Operation not permitted' in result.stderr:
                    self.skipTest('user namespaces disabled')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn(b'Cannot create Codex helper binaries', result.stderr)
                self.assertTrue(any(json.loads(line).get('id') == 1 and 'result' in json.loads(line)
                                    for line in result.stdout.splitlines()), result.stderr)

    @unittest.skipUnless(shutil.which('unshare'), 'needs Linux namespace tools')
    def test_a_session_left_to_the_export_keeps_its_files_and_its_memory_goes_with_it(self):
        program = '''import os, subprocess, sys
from pathlib import Path
import bench_native_linux as linux
linux.EXPORT = root = Path(sys.argv[1])
linux.mount('-t', 'tmpfs', 'tmpfs', root)
for name in ('live', 'done'):
    (root / name).mkdir()
(root / 'secrets').touch()
store = linux.export_store('session', os.getuid(), os.getgid())
(store / 'home/log').write_text('kept')
held = (store / 'home/held').open('w')
(store / 'tmp/log').write_text('kept too')
# A later tool, whose own mounts still show this session's.
later = subprocess.Popen(['unshare', '--mount', 'sh', '-c', 'echo; cat; ls "$0"', root / 'done/session/home'],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE)
later.stdout.readline()
linux.leave_store(store)
left = root / 'done/session'
assert not store.exists() and (left / 'home/log').read_text() == 'kept' and os.path.ismount(left / 'home')
assert (left / 'tmp/log').read_text() == 'kept too' and os.path.ismount(left / 'tmp')
held.close()
linux.drop_store(left)
assert not left.exists()
seen = later.communicate()[0]
assert b'held' not in seen, seen
'''
        with tempfile.TemporaryDirectory() as folder:
            result = subprocess.run(['unshare', '--user', '--map-root-user', '--mount', sys.executable, '-B', '-c', program, folder],
                                    cwd=Path(__file__).parent, capture_output=True, text=True, timeout=10)
        if result.stderr.startswith('unshare:') and 'Operation not permitted' in result.stderr:
            self.skipTest('user namespaces disabled')
        self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipUnless(shutil.which('unshare'), 'needs Linux namespace tools')
    def test_a_slow_full_or_broken_export_never_costs_the_trial_a_session(self):
        program = '''import itertools, os, socket, sys
from pathlib import Path
import bench_native as native, bench_native_linux as linux
root = Path(sys.argv[1])
# What the trial needs of /run for one session and its broker, and nothing to spare.
linux.mount('-t', 'tmpfs', '-o', 'nr_inodes=13', 'tmpfs', root)
runtime, export = root / 'fleetd-bench', root / 'fleetd-export'
runtime.mkdir()
export.mkdir()
(runtime / 'gate.sock').touch()
linux.EXPORT = export
full = range(4, 40)
for drain, inodes in [(True, 13), (False, None), *((False, inodes) for inodes in full), (None, 13), (None, 100)]:
    if inodes:
        linux.mount('-t', 'tmpfs', '-o', f'nr_inodes={inodes}', 'tmpfs', export)
    live, done, secrets = export / 'live', export / 'done', export / 'secrets'
    trial = native.Trial.__new__(native.Trial)
    trial.runtime, trial.stores, trial.made = runtime, {}, itertools.count(1)
    if inodes:
        live.mkdir()
        if drain is not None:
            done.mkdir()
        secrets.touch()
    taken = 0
    for _ in range(10):
        store = trial.store('one', 0, False)
        assert os.path.ismount(store / 'home') and os.path.ismount(store / 'tmp')
        broker = runtime / 'dispatch.sock'
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(str(broker))
            broker.unlink()
        trial.release('one')
        if drain:
            for left in done.iterdir():
                linux.drop_store(left)
                taken += 1
    if not inodes:
        assert not list(export.iterdir())
        continue
    left = [store for folder in (live, done) if folder.exists() for store in folder.iterdir()]
    whole = taken + sum(os.path.ismount(store / 'home') for store in left)
    missing = not secrets.exists() or any(not (store / 'home').exists() for store in left)
    assert missing == (whole < 10), (drain, inodes, whole, left)
    assert whole == 10 if drain or inodes == 39 else whole < 10 or inodes > 30, (drain, inodes, whole)
    linux.subprocess.run(['umount', '--lazy', export], check=True)
'''
        with tempfile.TemporaryDirectory() as folder:
            result = subprocess.run(['unshare', '--user', '--map-root-user', '--mount', sys.executable, '-B', '-c', program, folder],
                                    cwd=Path(__file__).parent, capture_output=True, text=True, timeout=60)
        if result.stderr.startswith('unshare:') and 'Operation not permitted' in result.stderr:
            self.skipTest('user namespaces disabled')
        self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipUnless(shutil.which('unshare'), 'needs Linux namespace tools')
    def test_the_next_dispatch_finds_the_conversation_but_no_settings_left_in_it(self):
        child = '''import os, sys
from pathlib import Path
import bench_native_linux as linux
root, store = map(Path, sys.argv[1:3])
linux.session_mounts(root, os.getuid(), os.getgid(), store)
first = not (root / 'home/.codex').exists()
env = linux.harness_env(root)
codex = Path(env['CODEX_HOME'])
found = sorted(str(path.relative_to(root)) for name in ('home', 'tmp') for path in (root / name).rglob('*') if path.is_file())
assert found == ([] if first else ['home/.cache/tool', 'home/.codex/sessions/thread', 'tmp/notes']), found
for path in (codex / 'sessions/thread', codex / 'rules/allow', codex / 'config.toml', root / 'home/.cache/tool', root / 'tmp/notes'):
    path.parent.mkdir(exist_ok=True)
    path.write_text('kept')
'''
        program = '''import os, subprocess, sys
from pathlib import Path
import bench_native_linux as linux
root, store, child = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
linux.session_store(store, os.getuid(), os.getgid())
assert store.stat().st_mode & 0o777 == 0o700
for _ in range(2):
    subprocess.run(['unshare', '--mount', '--pid', '--fork', '--mount-proc', sys.executable, '-B', '-c', child, root, store], check=True)
linux.drop_store(store)
assert not store.exists()
'''
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'image'
            for name in ('home', 'tmp', 'proc', 'dev/pts'):
                (root / name).mkdir(parents=True)
            (root / 'dev/ptmx').touch()
            result = subprocess.run(['unshare', '--user', '--map-root-user', '--mount', sys.executable, '-B', '-c', program, root,
                                     Path(folder) / 'store', child], capture_output=True, timeout=15, cwd=Path(__file__).parent)
            if result.stderr.startswith(b'unshare:') and b'Operation not permitted' in result.stderr:
                self.skipTest('user namespaces disabled')
            self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipUnless(shutil.which('unshare') and shutil.which('ip'), 'needs Linux namespace tools')
    def test_workload_can_only_reach_loopback(self):
        program = '''import errno, socket, bench_native_linux as linux
linux.network()
linux.restrict()
with socket.socket() as listener, socket.socket() as local, socket.socket() as external:
    listener.bind(('127.0.0.1',0))
    listener.listen()
    local.connect(listener.getsockname())
    assert external.connect_ex(('192.0.2.1',443)) == errno.ENETUNREACH
'''
        result = subprocess.run(['unshare', '--user', '--map-root-user', sys.executable, '-B', '-c', program],
                                cwd=Path(__file__).parent, capture_output=True, text=True, timeout=5)
        if result.stderr.startswith('unshare:') and 'Operation not permitted' in result.stderr:
            self.skipTest('user namespaces disabled')
        self.assertEqual(result.returncode, 0, result.stderr)


class NoteTest(unittest.TestCase):
    def test_a_secret_is_noted_or_the_note_goes_so_that_nothing_is_exported(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch('bench_native_linux.EXPORT', folder))
        note_secret('none kept')
        self.assertEqual(list(folder.iterdir()), [])
        noted = folder / 'secrets'
        noted.touch()
        note_secret('one')
        note_secret('two')
        self.assertEqual(noted.read_text(), 'one\ntwo\n')
        with patch('bench_native_linux.open', side_effect=OSError, create=True):
            note_secret('lost')
        self.assertFalse(noted.exists())
        note_secret('later')
        self.assertFalse(noted.exists())


class Closure(unittest.TestCase):
    def setUp(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.events = folder / 'cgroup.events'
        self.events.write_text('populated 0\nfrozen 0\n')
        self.parent = Parent.__new__(Parent)
        self.parent.path = folder
        self.parent.scope = dict(parentDev='1', parentIno='2', netnsIno='3', bootId='devbox')
        self.parent.fd = os.open(folder, os.O_DIRECTORY)
        self.addCleanup(os.close, self.parent.fd)
        self.parent.fenced = False
        self.enterContext(patch('bench_native_linux.trusted'))
        self.made = self.enterContext(patch('bench_native.session_store'))
        self.enterContext(patch('bench_native_linux.session_store', self.made))
        self.dropped = self.enterContext(patch('bench_native_linux.drop_store'))
        self.enterContext(patch('bench_native.pwd.getpwnam', side_effect=lambda name: Mock(pw_uid=len(name))))

    def trial(self, bridge=None):
        self.parent.fenced = False
        self.journal = Mock(seq=0)
        self.records = []

        def append(record):
            self.records.append(record)
            self.journal.seq += 1
        self.journal.emit.side_effect = append
        manifest = dict(trialId='trial', projects=[dict(projectId='project', repoId='repo')],
                        integrity=dict(networkSha256='f' * 64, relayId='relay' if bridge else None))
        trial = Trial(self.parent, manifest, dict(sessionUids=[5001], profile=PROFILE), self.journal,
                      time.monotonic() + 5, threading.Event(), bridge)
        trial.ready.add('dispatch')
        trial.completed.add('dispatch')
        trial.turns['dispatch'] = dict(identity=assignment())
        return trial

    def test_private_profile_needs_its_own_manifest_policy_and_network(self):
        private = dict(profile=PRIVATE_PROFILE)
        public = dict(profile=PROFILE)
        self.assertEqual(native_profile({}, public), PROFILE)
        self.assertEqual(native_profile(private, private), PRIVATE_PROFILE)
        with patch('bench_native.BASE', Path(__file__).parent):
            self.assertNotEqual(measured_network(None), measured_network(None, PRIVATE_PROFILE))
        for manifest, policy in (({}, private), (public, private), (private, public), (public, public)):
            with self.assertRaisesRegex(ValueError, 'wrong native profile'):
                native_profile(manifest, policy)

    def test_reviewer_is_not_complete_before_durable_turn_ack(self):
        trial = self.trial()
        trial.check = Mock()
        trial.completed.clear()
        self.journal.wait.side_effect = ValueError('lost ACK')
        with self.assertRaisesRegex(ValueError, 'lost ACK'):
            complete(trial, dict(writer=False, review=True), dict(dispatchId='dispatch'),
                     dict(event='turnCompleted', status='completed'), None)
        self.assertEqual(self.records[-1]['event'], 'turnCompleted')
        self.assertFalse(trial.completed)

    def test_private_evidence_is_separate_and_requires_a_receipt(self):
        trial = self.trial(Mock())
        trial.manifest.update(profile=PRIVATE_PROFILE)
        self.journal.digest = 'b' * 64
        items = [dict(type='text', text='history'), dict(type='text', text='repair')]
        record = dict(event='turnAccepted', dispatchId='dispatch', inputSha256=sha(items))
        with patch('bench_native.socket.socket') as socket_type:
            peer = socket_type.return_value.__enter__.return_value
            reply = peer.makefile.return_value.__enter__.return_value.readline
            reply.return_value = encoded(dict(ok=True, result=dict(recorded=True)))
            trial.emit(record, accepted=items)
            self.assertEqual(self.records, [record])
            peer.sendall.assert_called_with(encoded(dict(op='accepted', request=dict(
                dispatchId='dispatch', seq=1, digest=self.journal.digest, input=items))))
            reply.return_value = b'{"ok":false}\n'
            with self.assertRaisesRegex(ValueError, 'refused protected observation'):
                trial.emit(dict(event='ready'), durable=True)
            self.journal.wait.assert_called_once()
            peer.sendall.assert_called_with(encoded(dict(op='ack', request=dict(seq=2, digest=self.journal.digest))))

    def test_accepted_input_can_fill_but_not_exceed_the_separate_17_mib_socket_request(self):
        trial = self.trial(Mock())
        trial.manifest.update(profile=PRIVATE_PROFILE)
        request = dict(seq=1, digest='b' * 64, dispatchId='dispatch', input=[dict(type='text', text='')])
        limit = 17 << 20
        request['input'][0]['text'] = 'a' * (limit - len(encoded(dict(op='accepted', request=request))))
        received = []
        client, server = socket.socketpair()

        def acknowledge():
            with server, server.makefile('rb') as stream:
                received.append(stream.readline(limit + 1))
                server.sendall(encoded(dict(ok=True, result=dict(recorded=True))))

        thread = threading.Thread(target=acknowledge)
        thread.start()
        with client, patch('bench_native.socket.socket') as socket_type:
            peer = socket_type.return_value.__enter__.return_value
            peer.sendall = client.sendall
            peer.makefile = client.makefile
            trial.evidence('accepted', **request)
            peer.connect.assert_called_once_with('/run/fleetd-bench-control/evidence.sock')
            request['input'][0]['text'] += 'a'
            with self.assertRaisesRegex(ValueError, 'oversized protected observation'):
                trial.evidence('accepted', **request)
        thread.join()
        self.assertEqual(len(received[0]), limit)

    def test_gate_requires_exact_identity_handoff_and_ack_before_release(self):
        trial = self.trial()
        self.parent.fenced = False
        turn = assignment()
        request = {key: turn[key] for key in IDENTITY if key not in ('dispatchId', 'alias')}
        expected = dict(ok=True, head='a' * 40, treeDigest='b' * 64, gitlinksUnchanged=True)
        trial.request = Mock(return_value=expected)

        def gate(name, **detail):
            return trial.gate(Mock(), {**turn, 'event': name, **detail})

        gate('intent')
        with self.assertRaisesRegex(ValueError, 'dispatch changed'):
            gate('ready', taskId='other')
        with self.assertRaisesRegex(ValueError, 'no protected host'):
            gate('ready')
        for reason in ('fresh', 'handoff'):
            gate('check', request=dict(request, head=expected['head'], reason=reason))
            gate('verified', reason=reason, **expected)
        with patch('bench_native.host', return_value={}) as run, patch('bench_native.workspace'):
            gate('launch', profile=PROFILE, writer=False)
            run.assert_called_once()
        with self.assertRaisesRegex(ValueError, 'no protected host'):
            gate('ready')
        trial.turns[turn['dispatchId']]['state'] = 'exec'
        self.journal.wait.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            gate('ready')
        self.assertNotIn(turn['dispatchId'], trial.ready)
        self.parent.fenced = True
        with self.assertRaisesRegex(ValueError, 'fenced'):
            gate('intent', dispatchId=str(uuid.uuid4()))

    def failed(self, trial, **fields):
        """A dispatch whose turn was accepted and ended failed."""
        event = assignment(event='intent', **fields)
        trial.gate(Mock(), event)
        turn = trial.turns[event['dispatchId']]
        turn.update(thread='thread', status='failed')
        return event

    def test_a_continues_naming_another_sessions_another_generations_or_an_already_continued_dispatch_is_refused(self):
        def carry(event, **fields):
            return dict(event, dispatchId=str(uuid.uuid4()), alias=str(uuid.uuid4()), continues=event['dispatchId'], **fields)

        trial = self.trial()
        first = self.failed(trial)
        for other in (dict(sessionId='other'), dict(generation=str(uuid.uuid4())), dict(path='/elsewhere'), dict(taskId='other'),
                      dict(attempt=2), dict(continues=str(uuid.uuid4())), dict(continues=None)):
            with self.subTest(other=other), self.assertRaisesRegex(ValueError, 'no failed turn to carry on'):
                trial.gate(Mock(), {**carry(first), **other})
        second = carry(first)
        trial.gate(Mock(), second)
        self.assertEqual(self.records[-1], second)
        for again in (carry(first), carry(second)):
            with self.assertRaisesRegex(ValueError, 'no failed turn to carry on'):
                trial.gate(Mock(), again)
        trial.turns[second['dispatchId']].update(thread='thread', status='completed')
        with self.assertRaisesRegex(ValueError, 'no failed turn to carry on'):
            trial.gate(Mock(), carry(second))
        self.assertEqual(len(self.records), 2)

    def test_the_supervisor_not_the_guest_ties_a_carried_on_dispatch_to_the_failed_one(self):
        trial = self.trial()
        trial.runtime = self.parent.path
        first = self.failed(trial)
        second = dict(first, dispatchId=str(uuid.uuid4()), alias=str(uuid.uuid4()), continues=first['dispatchId'])
        trial.gate(Mock(), second)
        receipt = dict(ok=True, head='a' * 40, treeDigest='b' * 64, gitlinksUnchanged=True)
        trial.request = Mock(return_value=receipt)
        identity = {key: second[key] for key in IDENTITY}
        base = dict(identity, event='check', request={key: value for key, value in identity.items() if key not in ('dispatchId', 'alias')})
        for reason in ('reuse', 'handoff'):
            request = dict(base['request'], head=receipt['head'], reason=reason)
            trial.gate(Mock(), dict(base, request=request))
            self.assertEqual(trial.request.call_args.args, ('verify', dict(request, dispatchId=second['dispatchId'])))
            trial.gate(Mock(), dict(identity, **receipt, event='verified', reason=reason))
        with patch('bench_native.host', return_value={}) as run, patch('bench_native.workspace'):
            trial.gate(Mock(), dict(identity, event='launch', profile=PROFILE, writer=True, role='worker', review=False))
            run.assert_called_once()
        executable, stage = trial.request.call_args.args
        self.assertEqual((executable, stage['op'], stage['continues'], stage['head']), ('revision', 'stage', first['dispatchId'], receipt['head']))
        self.assertNotIn('continues', run.call_args.args[3])
        self.assertEqual(trial.turns[second['dispatchId']]['resumes'], 'thread')

    def test_the_journal_alone_names_the_writers_own_commit_beside_every_published_one(self):
        work = self.parent.path / 'work'
        refs = work / '.git/refs/heads/fleetd'
        refs.mkdir(parents=True)
        identity = dict(assignment(taskId='T1'), head='c' * 40, treeDigest='b' * 64)
        sealed = dict(head='a' * 40, treeDigest='b' * 64, gitlinksUnchanged=True)

        def published(op='publish', **answer):
            trial = self.trial()
            trial.request = Mock(return_value=dict(sealed, ok=True, **answer))
            self.assertEqual(trial.revision(op, identity, work), {**sealed, **answer})
            self.assertNotIn('writerHead', trial.request.call_args.args[1])
            return self.records[-1]

        for writer in ('a' * 40, 'd' * 40):
            (refs / 'T1-bench').write_text(f'{writer}\n')
            self.assertEqual(published(), {**identity, **sealed, 'event': 'revisionPublished', 'writerHead': writer})
        (refs / 'T1-bench').unlink()
        (work / '.git/packed-refs').write_text(f'# pack-refs with: peeled\n{"f" * 40} refs/heads/fleetd/T1-bench-2\n{"e" * 40} refs/heads/fleetd/T1-bench\n')
        self.assertEqual(published()['writerHead'], 'e' * 40)
        self.assertNotIn('writerHead', published('stage', head=identity['head']))
        (refs / 'T1-bench').symlink_to(work / '.git/packed-refs')
        with self.assertRaises(OSError):
            published()

    def test_the_journal_names_a_writer_whose_branch_is_gone_and_no_other_failure(self):
        loose = 'git switch -qc fleetd/T1-bench; git commit -q --allow-empty -m work; '
        packed = loose + 'git pack-refs --all; '
        gone = {
            'renamed': loose + 'git branch -m mine',
            'renamed to its folder': loose + 'git branch -m fleetd',
            'renamed below itself': loose + 'git branch -m fleetd/T1-bench/mine',
            'renamed after packing': packed + 'git branch -m mine',
            'deleted': loose + 'git switch -q --detach; git branch -qD fleetd/T1-bench',
            'deleted after packing': packed + 'git switch -q --detach; git branch -qD fleetd/T1-bench',
        }
        other = {
            'no repository': loose + 'rm -rf .git',
            'no refs': packed + 'rm -rf .git/refs .git/packed-refs',
            'linked refs': loose + 'mv .git/refs elsewhere; ln -s ../nowhere .git/refs',
            'a linked folder': loose + 'rm -r .git/refs/heads/fleetd; ln -s nowhere .git/refs/heads/fleetd',
            'linked packed refs': packed + 'mv .git/packed-refs elsewhere; ln -s ../nowhere .git/packed-refs',
            'a branch that names no commit': loose + 'echo broken > .git/refs/heads/fleetd/T1-bench',
            'a packed branch that names no commit': packed + 'echo "broken refs/heads/fleetd/T1-bench" > .git/packed-refs',
            'packed refs past the limit': loose + 'rm -r .git/refs/heads/fleetd; head -c 1048577 /dev/zero > .git/packed-refs',
        }
        for name, script in {**gone, **other}.items():
            with self.subTest(name):
                work = Path(tempfile.mkdtemp(dir=self.parent.path))
                subprocess.run(['/usr/bin/bash', '-ec', 'git init -q --template= -b main; ' + script], cwd=work, check=True, env=dict(
                    PATH='/usr/bin:/bin', GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_AUTHOR_NAME='Writer',
                    GIT_COMMITTER_NAME='Writer', GIT_AUTHOR_EMAIL='writer@example.invalid', GIT_COMMITTER_EMAIL='writer@example.invalid'))
                trial = self.trial()
                trial.request = Mock()
                identity = dict(assignment(taskId='T1'), head='c' * 40, treeDigest='b' * 64)
                with self.assertRaises((ValueError, OSError)):
                    trial.revision('publish', identity, work)
                trial.request.assert_not_called()
                self.assertEqual(self.records, [{**identity, 'event': 'revisionRefused', 'code': 'turn_branch_gone'}] if name in gone else [])

    def test_a_failed_turns_home_stays_until_a_turn_of_its_session_ends_well(self):
        trial = self.trial()
        trial.runtime = self.parent.path
        with self.assertRaisesRegex(ValueError, 'nothing kept'):
            trial.store('one', 5001, kept=True)
        store = trial.store('one', 5001, kept=False)
        self.assertEqual(trial.store('one', 5001, kept=True), store)
        self.made.assert_called_once_with(store, 5001, 5001)
        self.dropped.assert_not_called()
        trial.store('one', 5001, kept=False)
        self.dropped.assert_called_once_with(store)
        trial.release('one')
        trial.release('one')
        self.assertEqual((self.made.call_count, self.dropped.call_count), (2, 2))

    def test_each_finished_session_is_left_to_the_export_when_the_job_has_one(self):
        trial = self.trial()
        trial.runtime = self.parent.path
        self.made.side_effect = lambda store, *_: store.mkdir()
        export = self.parent.path / 'export'
        self.enterContext(patch('bench_native_linux.EXPORT', export))
        self.enterContext(patch.object(Path, 'is_mount', return_value=True))
        for name in ('live', 'done'):
            (export / name).mkdir(parents=True)
        (export / 'secrets').touch()
        first = trial.store('one', 5001, kept=False)
        self.assertEqual(first, export / 'live/session-1.one')
        self.assertEqual(trial.store('one', 5001, kept=True), first)
        second = trial.store('one', 5001, kept=False)
        trial.release('one')
        self.assertEqual(sorted(path.name for path in (export / 'done').iterdir()), [first.name, second.name])
        self.assertEqual(list((export / 'live').iterdir()), [])
        self.dropped.assert_not_called()

    def test_a_broken_export_folder_leaves_each_session_a_store_of_its_own(self):
        trial = self.trial()
        trial.runtime = self.parent.path
        export = self.parent.path / 'export'
        self.enterContext(patch('bench_native_linux.EXPORT', export))
        self.enterContext(patch.object(Path, 'is_mount', return_value=True))
        (export / 'live').mkdir(parents=True)
        (export / 'secrets').touch()

        def full(store, *_):
            if store.parent == export / 'live':
                raise subprocess.CalledProcessError(32, 'mount')
            store.mkdir()
        self.made.side_effect = full
        own = trial.store('one', 5001, kept=False)
        self.assertEqual(own, trial.runtime / 'session-one')
        self.assertFalse((export / 'secrets').exists())
        trial.release('one')
        self.dropped.assert_called_once_with(own)
        # Nothing it leaves counts any more, so it gets no more stores.
        own.rmdir()
        self.assertEqual(trial.store('one', 5001, kept=False), own)
        trial.release('one')
        (export / 'secrets').touch()
        # Made, but with nowhere to go once finished: its empty folder says so.
        self.made.side_effect = lambda store, *_: [(store / name).mkdir(parents=True) for name in ('home', 'tmp')]
        store = trial.store('one', 5001, kept=False)
        trial.release('one')
        self.assertEqual((list(store.iterdir()), trial.stores), ([], {}))

    def test_only_a_failed_turn_says_the_tries_are_spent_after_its_own_calls_are_over(self):
        for spent, status, said in [(True, 'failed', True), (False, 'failed', False), (True, 'completed', False), (True, 'interrupted', False)]:
            with self.subTest(spent=spent, status=status):
                bridge = Mock(spent=False)
                trial = self.trial(bridge)
                trial.runtime = self.parent.path
                trial.policy['args'] = ['app-server']
                trial.manifest['integrity']['entrypointSha256'] = 'a' * 64
                self.parent.net = Mock()
                self.parent.network = Mock(return_value=Mock(getsockname=lambda: ('127.0.0.1', 1234)))
                (trial.runtime / 'work').mkdir(exist_ok=True)
                trial.phase = 'running'
                trial.pin = Mock()
                bridge.revoke.side_effect = lambda *_: setattr(bridge, 'spent', spent)
                server = dict(command='/bin/fleetd', args=['agent-mcp', '--role', 'worker'],
                              env=dict(FLEETD_THREAD_ID='review', FLEETD_NODE_SOCK='/run/broker.sock'))
                event = assignment(writer=False, model='gpt-6.3-astra', effort='medium', args=['app-server'],
                                   config=dict(mcp_servers=dict(fleetd=server)))
                trial.turns[event['dispatchId']] = dict(identity=event)
                with patch('bench_native_host.launch', return_value=(Mock(), os.open(trial.runtime, os.O_DIRECTORY), dict(pid=42))), \
                        patch('bench_native_host.exchange', return_value=({}, dict(event='turnCompleted', turnId='turn', status=status), 1)), \
                        patch('bench_native_host.stop'), patch('bench_native_host.os.chown'):
                    answer = host(trial, Mock(), event, event, trial.runtime, os.getuid())
                self.assertEqual(answer, dict(dispatchId=event['dispatchId'], rpc={}, **(dict(spent=True) if said else {})))
                self.assertEqual(trial.turns[event['dispatchId']]['status'], status)
                self.assertEqual(event['generation'] in trial.stores, status == 'failed')

    def test_disposition_uses_last_dispatch_in_generation_not_checkout_run(self):
        trial = self.trial()
        first = assignment(event='intent')
        repair = dict(first, dispatchId=str(uuid.uuid4()), runId='repair', attempt=2)
        retry = dict(repair, dispatchId=str(uuid.uuid4()), alias='retry')
        for dispatch in (first, repair, retry):
            trial.gate(Mock(), dispatch)
        for stale in (first, repair, dict(retry, runId='first')):
            with self.assertRaisesRegex(ValueError, 'unexpected checkout disposition'):
                trial.gate(Mock(), dict(stale, event='retained'))
        trial.gate(Mock(), dict(retry, event='retained'))
        self.assertFalse(trial.generations)

    def test_live_descendant_or_unfenced_or_substituted_parent_blocks_seal(self):
        trial = self.trial()
        trial.lock_network()
        with self.assertRaisesRegex(ValueError, 'missing fence'):
            trial.finish()
        trial.fence()
        trial.stopped()
        self.events.write_text('populated 1\nfrozen 0\n')
        with self.assertRaisesRegex(ValueError, 'not empty'):
            trial.finish()
        self.events.write_text('populated 0\nfrozen 0\n')
        self.parent.fenced = False
        with self.assertRaisesRegex(ValueError, 'not empty'):
            trial.finish()
        self.parent.fenced = True
        self.parent.path = self.parent.path / 'other'
        self.parent.path.mkdir()
        with self.assertRaisesRegex(ValueError, 'parent changed'):
            trial.finish()
        self.journal.seal.assert_not_called()
        self.assertEqual([record['event'] for record in self.records], ['networkLocked', 'fence', 'stop'])

    def test_live_child_in_a_real_populated_cgroup_cannot_seal(self):
        trial = self.trial()
        trial.lock_network()
        trial.fence()
        trial.stopped()
        with subprocess.Popen([sys.executable, '-I', '-c', 'input()'], stdin=subprocess.PIPE) as child:
            path = group(child.pid)
            if not (path / 'cgroup.events').is_file():
                self.skipTest('no visible cgroup.events')
            self.parent.path = path
            self.parent.fd = os.open(path, os.O_DIRECTORY)
            self.addCleanup(os.close, self.parent.fd)
            with self.assertRaisesRegex(ValueError, 'not empty'):
                trial.finish()
            self.assertIsNone(child.poll())
            child.communicate(b'finish\n')
        self.journal.seal.assert_not_called()

    def test_assignment_ack_then_retirement_before_successor_and_fence(self):
        bridge = Mock()
        bridge.ready.return_value = dict(bridgeId='bridge', intervalId='interval', relayId='relay', attestation={})
        trial = self.trial(bridge)
        trial.runtime = self.parent.path
        trial.policy['args'] = ['app-server']
        trial.manifest['integrity']['entrypointSha256'] = 'a' * 64
        self.parent.net = Mock()
        self.parent.network = Mock(return_value=Mock(getsockname=lambda: ('127.0.0.1', 1234)))
        (trial.runtime / 'work').mkdir()
        trial.lock_network()
        server = dict(command='/bin/fleetd', args=['agent-mcp', '--role', 'worker'],
                      env=dict(FLEETD_THREAD_ID='review', FLEETD_NODE_SOCK='/run/broker.sock'))
        current = assignment(writer=False, model='gpt-6.3-astra', effort='medium', args=['app-server'],
                             head='a' * 40, treeDigest='b' * 64,
                             config=dict(mcp_servers=dict(fleetd=server)))
        def acknowledge(executable, request):
            self.assertEqual(executable, 'revision')
            self.assertEqual(request['op'], 'launchIntent')
            self.assertEqual(request['listenerPort'], 1234)
            self.assertEqual(request['nodeConfigSha256'], sha(current['config']))
            self.assertNotIn('config', request)
            return dict(ok=True, **{key: request[key] for key in ('op', 'dispatchId', 'argsSha256', 'listenerPort',
                                                                  'nodeConfigSha256', 'configSha256')})
        trial.request = Mock(side_effect=acknowledge)
        def retire(session, dispatch):
            self.assertEqual((self.records[-1]['event'], self.records[-1]['dispatchId']), ('turnEnded', dispatch))
        bridge.revoke.side_effect = retire

        def publish(op, identity, work):
            self.assertEqual(op, 'publish')
            self.assertEqual(self.records[-1]['event'], 'turnCompleted')
            self.assertEqual(self.journal.wait.call_count, ack + 2)

        trial.revision = Mock(side_effect=publish)
        for run in ('first', 'wake'):
            dispatch = str(uuid.uuid4())
            event = dict(current, dispatchId=dispatch, runId=run, writer=True, review=False)
            trial.turns[dispatch] = dict(identity=event)
            index = len(self.records)
            ack = self.journal.wait.call_count
            completed = dict(event='turnCompleted', turnId='turn', status='completed')
            process = Mock()
            process.wait.side_effect = lambda timeout: gone.append(boot_ms())
            gone, read = [], boot_ms()
            with patch('bench_native_host.launch', return_value=(process, os.open(trial.runtime, os.O_DIRECTORY), dict(pid=42))), \
                    patch('bench_native_host.exchange', return_value=({}, completed, read)), \
                    patch('bench_native_host.stop') as stop, patch('bench_native_host.os.chown'):
                host(trial, Mock(), event, event, trial.runtime, os.getuid())
            launched, ended = (next(dict(record) for record in self.records[index:] if record['event'] == name)
                               for name in ('harnessExec', 'turnEnded'))
            del launched['argsSha256']
            after = ended.pop('goneMs')
            self.assertTrue(gone[0] <= after <= boot_ms())
            self.assertEqual(ended, dict(launched, event='turnEnded', turnId='turn', status='completed', completedMs=read))
            self.assertEqual(self.journal.wait.call_count, ack + 2)
            self.assertEqual(self.records[index + 1]['configSha256'], trial.request.call_args.args[1]['configSha256'])
            self.assertEqual(self.records[index], dict(event='modelAssigned', sessionId='review', dispatchId=dispatch,
                                                       api='codex', model='gpt-6.3-astra', effort='medium'))
            bridge.serve.assert_called_with(self.parent.network.return_value, 'review', dispatch, 'codex',
                                            'gpt-6.3-astra', index + 1)
            stop.assert_called_once()
            bridge.revoke.assert_called_with('review', dispatch)
        trial.fence()
        self.assertEqual(self.records[-1]['event'], 'fence')
        self.assertEqual(bridge.revoke.call_count, 2)
        self.assertEqual(trial.revision.call_count, 2)

    def test_a_turn_that_breaks_off_has_no_end_line(self):
        trial = self.trial()
        trial.runtime = self.parent.path
        trial.policy['args'] = ['app-server']
        trial.manifest['integrity']['entrypointSha256'] = 'a' * 64
        self.parent.net = Mock()
        (trial.runtime / 'work').mkdir()
        trial.phase = 'running'
        trial.pin = Mock()
        server = dict(command='/bin/fleetd', args=['agent-mcp', '--role', 'worker'],
                      env=dict(FLEETD_THREAD_ID='review', FLEETD_NODE_SOCK='/run/broker.sock'))
        event = assignment(writer=False, model='gpt-6.3-astra', effort='medium', args=['app-server'],
                           config=dict(mcp_servers=dict(fleetd=server)))
        trial.turns[event['dispatchId']] = dict(identity=event)
        with patch('bench_native_host.launch', return_value=(Mock(), os.open(trial.runtime, os.O_DIRECTORY), dict(pid=42))), \
                patch('bench_native_host.exchange', side_effect=ValueError('protected dispatch interrupted')), \
                patch('bench_native_host.stop'), patch('bench_native_host.os.chown'):
            with self.assertRaisesRegex(ValueError, 'interrupted'):
                host(trial, Mock(), event, event, trial.runtime, os.getuid())
        self.assertEqual([record['event'] for record in self.records], ['harnessExec'])

    def supervise(self, node='signal.pause()', driver='input()', on=None):
        """The real supervisor loop around two real processes. Returns the journal from the command's start."""
        trial = self.trial()
        trial.runtime = self.parent.path / str(uuid.uuid4())
        trial.accounts['bench'] = Mock(pw_dir='/home/bench', pw_gid=os.getgid())
        kill = self.parent.path / 'cgroup.kill'
        kill.unlink(missing_ok=True)
        os.mkfifo(kill)
        programs = dict(stage='', node='import signal; signal.signal(15, lambda *_: exit(0)); print(flush=True); ' + node,
                        driver=driver)
        self.children = {}

        def service(leaf, *_):
            child = subprocess.Popen([sys.executable, '-I', '-c', programs[leaf]], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            self.children[leaf] = child
            self.addCleanup(child.stdout.close)
            self.addCleanup(child.stdin.close)
            self.addCleanup(child.wait)
            self.addCleanup(child.kill)
            if leaf == 'node':
                child.stdout.readline()
            return child
        trial.service = service

        def killed():
            kill.read_text()
            for child in self.children.values():
                child.kill()
        killer = threading.Thread(target=killed)
        killer.start()
        append = self.journal.emit.side_effect

        def emit(record):
            if on:
                on(trial, record)
            append(record)
        self.journal.emit.side_effect = emit
        with patch('bench_native.stop'), patch('bench_native.os.chown'):
            try:
                trial.run()
                self.ended = None
            except (ValueError, OSError) as error:
                self.ended = str(error)
        killer.join(timeout=5)
        self.assertIsNotNone(self.children['node'].wait(timeout=5))
        for record in self.records:
            if record['event'].startswith('node'):
                self.assertTrue(0 < record.pop('atMs') <= boot_ms())
        names = [record['event'] for record in self.records]
        return self.records[names.index('commandStarted') + 1:]

    def die(self, code=signal.SIGKILL):
        self.children['node'].send_signal(code)
        os.waitid(os.P_PID, self.children['node'].pid, os.WEXITED | os.WNOWAIT)

    def test_normal_stop_is_recorded_before_the_node_exits(self):
        records = self.supervise(driver='')
        self.assertIsNone(self.ended)
        self.assertEqual([record['event'] for record in records],
                         ['fence', 'commandExited', 'nodeStopping', 'nodeExited', 'serviceStopped', 'stop', 'empty',
                          'networkDrained'])
        self.assertEqual(records[2:4], [dict(event='nodeStopping', signal=15),
                                        dict(event='nodeExited', exitCode=0, signal=None, stopSent=True)])

    def test_node_that_dies_first_was_not_stopped(self):
        for node, code, number in (('raise SystemExit(3)', 3, None), ('signal.raise_signal(9)', None, 9)):
            with self.subTest(node=node):
                self.assertEqual(self.supervise(node),
                                 [dict(event='nodeExited', exitCode=code, signal=number, stopSent=False)])
                self.assertEqual(self.ended, 'node lost')

    def test_runner_that_ends_first_says_so_before_it_kills(self):
        def cancel(trial, record):
            if record['event'] == 'commandStarted':
                trial.cancelled.set()
            if record['event'] == 'nodeStopping':
                self.assertIsNone(self.children['node'].poll())
        self.assertEqual(self.supervise(on=cancel),
                         [dict(event='nodeStopping', signal=9),
                          dict(event='nodeExited', exitCode=None, signal=9, stopSent=True)])

    def test_node_that_dies_just_before_the_signal_was_not_stopped(self):
        for at, stopping in (('commandExited', []), ('nodeStopping', [dict(event='nodeStopping', signal=15)])):
            with self.subTest(at=at):
                records = self.supervise(driver='', on=lambda trial, record: record['event'] == at and self.die())
                self.assertEqual([record for record in records if record['event'].startswith('node')],
                                 [*stopping, dict(event='nodeExited', exitCode=None, signal=9, stopSent=False)])
                self.assertEqual(self.ended, 'incomplete trial')

    def test_the_last_look_before_the_kill_decides_who_stopped_the_node(self):
        looks, seen = [], []

        def on(trial, record):
            if record['event'] == 'commandStarted':
                trial.cancelled.set()
            if record['event'] == 'nodeStopping':
                poll = trial.node.poll

                def look():
                    looks.append(poll())
                    if len(looks) == 1:
                        self.die()
                    return looks[-1]
                trial.node.poll = look
        write = Path.write_text

        def kill(path, text):
            if path.name == 'cgroup.kill':
                seen.append(looks[-1])
            return write(path, text)
        with patch.object(Path, 'write_text', autospec=True, side_effect=kill):
            stopping, exited = self.supervise(on=on)
        self.assertEqual(stopping, dict(event='nodeStopping', signal=9))
        self.assertEqual(exited, dict(event='nodeExited', exitCode=None, signal=9, stopSent=seen == [None]))

    def test_a_cancel_as_the_node_exits_keeps_its_exit(self):
        def on(trial, record):
            if record['event'] == 'nodeStopping':
                poll = trial.node.poll

                def look():
                    code = poll()
                    if code is not None:
                        trial.cancelled.set()
                    return code
                trial.node.poll = look
        records = self.supervise(driver='', on=on)
        self.assertEqual([record for record in records if record['event'].startswith('node')],
                         [dict(event='nodeStopping', signal=15),
                          dict(event='nodeExited', exitCode=0, signal=None, stopSent=True)])
        self.assertIn('cancelled', self.ended)

    def test_a_lost_line_never_holds_up_the_kill(self):
        def broken(trial, record):
            if record['event'] == 'commandStarted':
                self.journal.emit.side_effect = ValueError('closed Bench journal')
                trial.cancelled.set()

        def busy(trial, record):
            if record['event'] == 'commandStarted':
                trial.cancelled.set()
                trial.records = threading.Lock()
                trial.records.acquire()
        for on in (broken, busy):
            with self.subTest(on=on.__name__):
                began = time.monotonic()
                self.assertEqual(self.supervise(on=on), [])
                self.assertLess(time.monotonic() - began, 3)
                self.assertEqual(self.children['node'].returncode, -9)

    def test_null_relay_no_attachment_and_no_implicit_turn_credit(self):
        trial = self.trial()
        trial.lock_network()
        trial.fence()
        trial.stopped()
        trial.completed.clear()
        with self.assertRaisesRegex(ValueError, 'missing dispatch'):
            trial.finish()
        self.journal.seal.assert_not_called()
        trial.completed.add('dispatch')
        trial.finish()
        self.assertEqual(self.records, [dict(trial.lock, event='networkLocked'),
                                        dict(trial.lock, event='fence'),
                                        dict(trial.lock, event='stop'),
                                        dict(trial.lock, event='empty', populated=0),
                                        dict(trial.lock, event='networkDrained')])
        self.assertIsNone(trial.lock['relayId'])
        self.assertNotIn('attestation', trial.lock)
        self.journal.seal.assert_called_once()

    def test_no_drain_before_exact_empty_ack(self):
        bridge = Mock()
        fields = dict(bridgeId='bridge', intervalId='interval', relayId='relay')
        bridge.ready.return_value = dict(fields, attestation=dict(body='ready', signature='ready-signature'))
        bridge.drain.return_value = dict(fields, attestation=dict(body='drained', signature='drained-signature'))
        trial = self.trial(bridge)
        trial.lock_network()
        self.assertEqual(self.records[0], dict(trial.lock, event='networkLocked', **bridge.ready.return_value))
        bridge.activate.assert_called_once_with(1)
        trial.fence()
        trial.stopped()
        bridge.fence.assert_called_once()
        self.journal.wait.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            trial.finish()
        bridge.drain.assert_not_called()
        self.journal.seal.assert_not_called()
        trial = self.trial(bridge)
        trial.lock_network()
        trial.fence()
        trial.stopped()
        trial.finish()
        self.assertEqual(self.records[1], dict(trial.lock, event='fence'))
        self.assertEqual(self.records[2], dict(trial.lock, event='stop'))
        self.assertEqual(self.records[3], dict(trial.lock, event='empty', populated=0))
        bridge.drain.assert_called_once_with(4)
        self.assertEqual(self.records[4], dict(trial.lock, event='networkDrained', **bridge.drain.return_value))


if __name__ == '__main__':
    unittest.main()
