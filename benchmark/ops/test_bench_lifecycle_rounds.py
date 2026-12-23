"""Synthetic v8 protected handoffs; no allocation, relay or grade service."""

import base64
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import MagicMock, Mock, patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

import bench_lifecycle as lifecycle
import bench_lifecycle_linux as linux
from bench_lifecycle_linux import prompt_input
from bench_lifecycle_revision import collect
import bench_lifecycle_rounds as rounds
from bench_native_linux import EvidenceLimit

ROOT = Path(__file__).resolve().parent
FIXTURE = ROOT / 'fixtures/rounds'
LINKS = ('top', 'vendor/[a]*', 'vendor/deep/lib', 'vendor/lib')
sys.path.insert(0, str(ROOT.parents[1] / 'fleetd/src/node/jobs'))
from bench_journal import Journal, encoded


class RunnerTest(unittest.TestCase):
    def test_isolated_runner_loads_both_pinned_round_modules(self):
        subprocess.run([sys.executable, '-IB', '-c', '''
import json, runpy, sys
from pathlib import Path
root = Path.cwd()
runner = runpy.run_path(str(root.parents[1] / 'fleetd/test/jobs/test_bench_runner.py'))['runner']
runner.BENCH_BASE = root
runner.protected = lambda path: None
approval = json.loads((root / 'lifecycle_approval_v8.json').read_bytes())
command = runner.encoded(approval['command']).decode()
names = ('bench_native_linux', 'bench_duplex', 'bench_model_http', 'bench_lifecycle_linux',
         'bench_lifecycle', 'bench_lifecycle_rounds', 'bench_lifecycle_revision')
pins = {name + '.py': runner.sha256_file(root / (name + '.py')) for name in names}
assert sys.flags.isolated and str(root) not in sys.path
launch = runner.connected_launcher(approval['manifest'], pins, command)
from bench_lifecycle_rounds import RoundBridge, run_rounds
from bench_lifecycle_revision import collect
assert launch.__name__ == 'run_lifecycle' and all(map(callable, (RoundBridge, run_rounds, collect)))
'''], cwd=ROOT, check=True)

    def test_only_round_tool_creates_collector_readable_files_and_spool_stays_private(self):
        self.addCleanup(os.umask, os.umask(0o077))
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for dynamic, mode in ((True, 0o644), (False, 0o600)):
            output = root / ('round' if dynamic else 'fixed')
            child = os.fork()
            if not child:
                try:
                    linux.ENTRY = sys.executable
                    args = ['-IB', '-c', 'import sys; open(sys.argv[1], "wb").close()', str(output)]
                    linux.exec_tool(dict(rounds=dynamic, args=args, env={}))
                finally:
                    os._exit(127)
            self.assertEqual(os.waitpid(child, 0), (child, 0))
            self.assertEqual(output.stat().st_mode & 0o777, mode)
        Journal({}, 'lifecycle', root).emit(dict(event='setup'))
        self.assertEqual((root / 'bench.1').stat().st_mode & 0o777, 0o600)


class RevisionTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.work = self.root / 'work'
        self.work.mkdir()
        (self.root / 'scratch').mkdir()
        self.store = self.root / 'base.git'
        subprocess.run(['sh', FIXTURE / 'base.sh', self.store], check=True)
        self.base = self.git('rev-parse', 'HEAD').decode().strip()

    def git(self, *args, data=b''):
        return subprocess.check_output(['/usr/bin/git', f'--git-dir={self.store}', f'--work-tree={self.work}', *args],
                                       cwd=self.root, input=data, env=dict(PATH='/usr/bin:/bin', GIT_CONFIG_NOSYSTEM='1',
                                       GIT_CONFIG_GLOBAL='/dev/null', GIT_AUTHOR_NAME='Fixture', GIT_COMMITTER_NAME='Fixture',
                                       GIT_AUTHOR_EMAIL='qa@example.invalid', GIT_COMMITTER_EMAIL='qa@example.invalid',
                                       GIT_AUTHOR_DATE='2000-01-01T00:00:00Z', GIT_COMMITTER_DATE='2000-01-01T00:00:00Z'))

    def submit(self):
        target = self.root / 'private'
        with target.open('wb') as output:
            collect(self.root, self.base, output)
        tree, patch_bytes = target.read_bytes().split(b'\n', 1)
        self.git('read-tree', self.base)
        self.git('apply', '--cached', '--allow-empty', '--whitespace=nowarn', '-', data=patch_bytes)
        self.assertEqual(self.git('write-tree'), tree + b'\n')
        return patch_bytes

    def test_exact_cumulative_fixture_patches(self):
        for number, content in enumerate((b'one\n', b'two\n'), 1):
            (self.work / 'answer').write_bytes(content)
            self.assertEqual(self.submit(), (FIXTURE / f'round.{number}.patch').read_bytes())

    def test_trusted_index_preserves_files_and_modes_without_tool_git(self):
        for name in ('deleted', 'mode', 'edited'):
            (self.work / name).write_bytes(b'old\n')
        self.git('add', '-A')
        self.base = self.git('commit-tree', self.git('write-tree').decode().strip(), '-m', 'base').decode().strip()
        private = self.work / '.git'
        (private / 'hooks').mkdir(parents=True)
        (private / 'HEAD').write_bytes(b'untrusted\n')
        (private / 'index').write_bytes(b'not an index')
        marker = self.root / 'unexpected'
        (private / 'config').write_text(f'[filter "tool"]\nclean = touch {marker}\nrequired = true\n')
        hook = private / 'hooks/post-index-change'
        hook.write_text(f'#!/bin/sh\ntouch {marker}\n')
        hook.chmod(0o755)
        (self.work / '.gitattributes').write_bytes(b'edited filter=tool text\n')
        (self.work / '.gitignore').write_bytes(b'ignored\n')
        (self.work / 'ignored').write_bytes(b'skip')
        (self.work / 'deleted').unlink()
        (self.work / 'mode').chmod(0o755)
        (self.work / 'edited').write_bytes(b'new\r\n')
        (self.work / 'new').write_bytes(b'binary\0bytes')
        patch_bytes = self.submit()
        self.assertFalse(marker.exists())
        self.assertIn(b'GIT binary patch', patch_bytes)
        self.assertIn(b'old mode 100644\nnew mode 100755', patch_bytes)
        self.assertEqual(self.git('show', ':edited'), b'new\r\n')
        self.assertEqual(self.git('show', ':new'), b'binary\0bytes')
        self.assertEqual(self.git('ls-files', '-z').split(b'\0'),
                         [b'.gitattributes', b'.gitignore', b'edited', b'mode', b'new', b''])

    def linked(self):
        """A base with several submodule links, and the checkout a tool is given: an empty folder for each."""
        shutil.rmtree(self.work)
        self.work.mkdir()
        (self.work / 'kept').write_bytes(b'kept\n')
        self.git('read-tree', '--empty')
        self.git('add', '-A')
        for number, path in enumerate(LINKS, 1):
            self.git('update-index', '--add', '--cacheinfo', f'160000,{str(number) * 40},{path}')
            (self.work / path).mkdir(parents=True)
        self.base = self.git('commit-tree', self.git('write-tree').decode().strip(), '-m', 'links').decode().strip()

    def links(self, tree):
        return [line for line in self.git('ls-tree', '-rz', tree).split(b'\0') if line.startswith(b'160000 ')]

    def test_unchanged_submodule_links_are_submitted_as_they_were(self):
        top, vendor = self.work / 'top', self.work / 'vendor'

        def edit():
            (self.work / 'kept').write_bytes(b'edited\n')
            (vendor / 'new').write_bytes(b'new\n')

        modules = b'[submodule "top"]\n\tpath = top\n\tignore = all\n'
        for name, tool, changed in (
                ('nothing', lambda: None, []),
                ('an edit', edit, ['kept', 'vendor/new']),
                ('an empty folder removed', lambda: top.rmdir(), []),
                ('a folder removed and an edit', lambda: ((vendor / '[a]*').rmdir(), edit()), ['kept', 'vendor/new']),
                ('every folder removed', lambda: (shutil.rmtree(vendor), top.rmdir()), []),
                ('empty folders in a folder and an edit', lambda: ((top / 'build/cache').mkdir(parents=True), edit()), ['kept', 'vendor/new']),
                ('other submodule settings', lambda: (self.work / '.gitmodules').write_bytes(modules), ['.gitmodules'])):
            with self.subTest(name):
                self.linked()
                tool()
                patch_bytes = self.submit()
                self.assertEqual(re.findall('^diff --git a/(.*) b/', patch_bytes.decode(), re.M), changed)
                self.assertNotIn(b'160000', patch_bytes)
                tree = self.git('write-tree').decode().strip()
                self.assertEqual(len(self.links(tree)), len(LINKS))
                self.assertEqual(self.links(tree), self.links(self.base))

    def test_any_other_submodule_link_is_refused_by_name(self):
        top, vendor = self.work / 'top', self.work / 'vendor'

        def repository(path):
            path.mkdir(exist_ok=True)
            subprocess.run(['/usr/bin/git', 'init', '-q', '--template=', path], check=True)
            subprocess.run(['/usr/bin/git', '-C', path, '-c', 'user.name=Tool', '-c', 'user.email=tool@example.invalid',
                            'commit', '-q', '--allow-empty', '-m', 'tool'], check=True)

        for name, tool in (
                ('added', lambda: repository(self.work / 'added')),
                ('changed', lambda: repository(top)),
                ('a file', lambda: (top.rmdir(), top.write_bytes(b'file\n'))),
                ('an ignored file', lambda: (top.rmdir(), top.write_bytes(b''), (self.work / '.gitignore').write_bytes(b'top\n'))),
                ('a symbolic link', lambda: (top.rmdir(), top.symlink_to('vendor'))),
                ('a folder with files', lambda: (top / 'file').write_bytes(b'file\n')),
                ('a folder with a file further down', lambda: ((top / 'build').mkdir(), (top / 'build/file').write_bytes(b'file\n'))),
                ('a folder with a symbolic link', lambda: (top / 'link').symlink_to('nowhere')),
                ('a folder with a repository further down', lambda: repository(top / 'build')),
                ('a parent that is a file', lambda: (shutil.rmtree(vendor), vendor.write_bytes(b'file\n'))),
                ('a parent that is a symbolic link', lambda: (vendor.rename(self.work / 'moved'), vendor.symlink_to('moved')))):
            with self.subTest(name):
                self.linked()
                tool()
                with self.assertRaisesRegex(ValueError, '^submodule_link_changed$'):
                    self.submit()
                self.assertEqual((self.root / 'private').read_bytes(), b'')


class RoundTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o077))
        self.approval = json.loads((ROOT / 'lifecycle_approval_v8.json').read_bytes())
        self.plan, self.manifest = self.approval['command'], self.approval['manifest']
        self.lines = (ROOT / 'lifecycle_journal_v8.jsonl').read_bytes().splitlines(keepends=True)
        self.records = [json.loads(line)['record'] for line in self.lines]
        self.private = json.loads((ROOT / 'lifecycle_rounds_v8.json').read_bytes())
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.journal = Journal(self.approval['binding'], 'lifecycle', self.root)
        self.journal.emit = self.persist
        self.cancelled = threading.Event()
        self.cancelled.wait = Mock(side_effect=AssertionError('unexpected wait'))
        self.clock = self.enterContext(patch('time.monotonic', return_value=100))
        self.parent = Mock(path=self.root, scope=self.approval['scope'], fenced=False)
        self.parent.network.return_value.getsockname.return_value = ('127.0.0.1', 1234)
        (self.root / 'work').mkdir()
        self.bridge = self.enterContext(patch.object(rounds, 'RoundBridge')).return_value
        self.bridge.serve.return_value = 'synthetic-bearer'
        for method, record in ((self.bridge.ready, self.records[1]), (self.bridge.drain, self.records[-2])):
            method.return_value = {key: record[key] for key in ('relayId', 'bridgeId', 'intervalId', 'attestation')}
        base = self.enterContext(patch.object(lifecycle, 'BASE', MagicMock()))
        (base / 'work').lstat.return_value = Mock(st_ino=105, st_dev=42)
        self.enterContext(patch.object(lifecycle.Trial, 'stage', side_effect=lambda account:
                                       self.journal.emit(dict(event='setup', outcome='succeeded'))))
        self.enterContext(patch.object(lifecycle, 'stop'))
        self.enterContext(patch.object(lifecycle, 'boot_ms', side_effect=lambda: self.records[self.journal.seq]['goneMs']))
        self.launch = self.enterContext(patch.object(lifecycle, 'launch', side_effect=self.execute))
        self.revision = self.enterContext(patch.object(rounds, 'revision', wraps=rounds.revision, side_effect=self.collect))
        self.submissions = []

    def persist(self, record):
        Journal.emit(self.journal, record)
        (self.root / 'bench.ack').write_bytes(encoded(dict(seq=self.journal.seq, digest=self.journal.digest)))
        if record['event'] == 'roundSubmitted':
            self.submissions.append(record)
            number = record['round']
            answer = self.private[number - 1]['decision']
            if answer is not None:
                (self.root / f'round.{number}.decision').write_bytes(encoded(answer))

    def execute(self, leaf, net, plan, check, started, attempt):
        self.assertEqual(self.journal.seq, 3 if attempt.number == 1 else 8)
        expected = self.records[self.journal.seq]
        self.assertEqual(leaf.name, expected['dispatchId'])
        self.assertEqual(plan['args'], ['--stdin'])
        self.assertEqual(plan['checkout'], str(lifecycle.WORK))
        self.assertEqual(set(plan['env']), {'OPENAI_BASE_URL', 'OPENAI_API_KEY'})
        data = self.private[attempt.number - 1]
        self.assertEqual(attempt.prompt, data['prompt'].encode())
        started({key: expected[key] for key in ('pid', 'startTicks', 'uid', 'leaf', 'mountNsIno', 'pidNsIno',
                                                'netnsIno', 'checkoutIno', 'argvSha256')})
        attempt.stdout.extend(data['stdout'].encode())
        attempt.stderr.extend(data['stderr'].encode())
        return self.records[self.journal.seq]['exitCode']

    def collect(self, trial, account, root, base):
        number = len(self.submissions) + 1
        self.assertEqual(trial.deadline, 200)
        self.assertEqual(base, self.plan['base'])
        self.assertEqual(self.bridge.revoke.call_count, number)
        patch_bytes = (FIXTURE / f'round.{number}.patch').read_bytes()
        self.assertEqual(patch_bytes, self.private[number - 1]['patch'].encode())
        return self.records[self.journal.seq]['tree'], patch_bytes

    def run_trial(self):
        lifecycle.approve(self.manifest, self.plan)
        return lifecycle.supervise(self.parent, self.manifest, self.plan, self.journal, 200, self.cancelled, 'test', None)

    def test_exact_lf_vector_repair_then_pass(self):
        self.assertEqual(lifecycle.sha(self.manifest), self.journal.binding['manifestSha256'])
        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(self.manifest['integrity']['relay']['publicKey']))
        for record in (self.records[1], self.records[-2]):
            signature = record['attestation']
            key.verify(base64.b64decode(signature['signature']), signature['body'].encode())
            self.assertEqual(json.loads(signature['body'])['binding'], self.journal.binding)
        self.assertEqual(self.run_trial(), self.approval['checkpoint'])
        self.assertEqual([(self.root / f'bench.{seq}').read_bytes() for seq in range(1, 18)], self.lines)
        self.assertEqual([record['exitCode'] for record in self.submissions], [1, 0])
        self.assertEqual(self.launch.call_count, 2)
        self.assertEqual((self.root / 'round.1.driver').read_bytes(), self.lines[3] + self.lines[4])
        self.assertEqual((FIXTURE / 'repair.stdin').read_bytes(), self.private[1]['prompt'].encode())
        self.assertEqual(self.private[1]['prompt'], 'Fix it.\nRepair this submission. Failed gates: hidden, ci\n')
        self.bridge.drain.assert_called_once_with(15)

    def stop(self, reason):
        self.private[0]['decision'].update(decision='terminal' if reason else 'pass', reason=reason,
                                           failures=[], blockers=[], nextPromptSha256=None)
        self.assertTrue(self.run_trial()['sealed'])
        self.assertEqual(self.launch.call_count, 1)
        self.assertEqual(self.submissions[0]['exitCode'], 1)
        self.assertEqual(json.loads((self.root / 'bench.7').read_bytes())['record']['reason'], reason)

    def test_pass_stops_despite_nonzero_exit(self):
        self.stop(None)

    def test_unusable_stops(self):
        self.stop('unusable')

    def test_unavailable_stops(self):
        self.stop('unavailable')

    def test_exhaustion_stops(self):
        self.private[1]['decision'].update(decision='terminal', reason='exhausted')
        self.assertTrue(self.run_trial()['sealed'])
        self.assertEqual(len(self.submissions), 2)

    def refused(self, error):
        with self.assertRaises(error):
            self.run_trial()
        self.assertFalse(self.journal.sealed)
        self.assertEqual(self.launch.call_count, 1)
        self.assertTrue(self.parent.fenced)
        self.assertEqual((self.root / 'cgroup.kill').read_text(), '1')
        self.bridge.drain.assert_not_called()
        self.bridge.close.assert_called_once()
        self.parent.close.assert_called_once()

    def test_abort_while_grading_releases_without_decision(self):
        self.private[0]['decision'] = None
        self.cancelled.wait.side_effect = lambda delay: self.cancelled.set()
        self.refused(TimeoutError)
        self.assertEqual(self.journal.seq, 6)
        self.cancelled.wait.assert_called_once()

    def test_missing_decision_uses_original_deadline(self):
        self.private[0]['decision'] = None
        self.cancelled.wait.side_effect = lambda delay: setattr(self.clock, 'return_value', 200)
        self.refused(TimeoutError)
        self.cancelled.wait.assert_called_once()

    def test_collection_failure_preserves_retired_attempt(self):
        self.revision.side_effect = ValueError('failed collection')
        self.refused(ValueError)
        self.assertEqual(self.journal.seq, 5)
        self.assertEqual((self.root / 'bench.5').read_bytes(), self.lines[4])

    def test_abort_during_collection_kills_collector_and_releases(self):
        self.revision.side_effect = None
        (self.root / 'gate').mkdir()
        child = Mock(stdin=Mock(), stdout=self.enterContext((self.root / 'output').open('w+b')))
        child.poll.return_value = None

        def cancel(*args):
            self.cancelled.set()
            return child

        with patch.object(rounds, 'service', side_effect=cancel):
            self.refused(TimeoutError)
        self.assertEqual((self.root / 'gate/cgroup.kill').read_text(), '1')
        self.assertEqual(self.journal.seq, 5)
        self.assertEqual([json.loads((self.root / f'bench.{seq}').read_bytes())['record']['event'] for seq in (4, 5)],
                         ['commandStarted', 'commandExited'])

    def test_mismatched_submission_refuses(self):
        self.private[0]['decision']['digest'] = '0' * 64
        self.refused(ValueError)

    def test_mismatched_prompt_refuses(self):
        self.private[0]['decision']['nextPromptSha256'] = '0' * 64
        self.refused(ValueError)

    def test_extra_diagnostics_refused(self):
        self.private[0]['decision']['diagnostics'] = 'private'
        self.refused(ValueError)

    def test_repair_after_cap_refused(self):
        answer = self.private[1]['decision']
        answer.update(decision='repairable', failures=['hidden', 'ci'],
                      nextPromptSha256=self.private[0]['decision']['nextPromptSha256'])
        with self.assertRaisesRegex(ValueError, 'invalid repair feedback'):
            self.run_trial()
        self.assertEqual(self.journal.seq, 11)
        self.assertFalse(self.journal.sealed)

    def test_bearer_scrubbed_and_optional_evidence_bound(self):
        self.private[0]['stdout'] = 'error: synthetic-bearer'
        (self.root / 'round.1.transcript').write_bytes(b'scrubbed')
        self.refused(ValueError)
        self.assertEqual((self.root / 'round.1.stdout').read_bytes(), b'error: [REDACTED]')
        self.assertEqual(self.submissions[0]['transcript'], dict(bytes=8, sha256=sha256(b'scrubbed').hexdigest()))
        self.assertIsNone(self.submissions[0]['log'])

    def limited(self, **failure):
        with self.assertRaises(EvidenceLimit) as caught:
            self.run_trial()
        self.assertEqual(caught.exception.failure, failure)
        self.assertFalse(self.journal.sealed)

    def test_an_oversized_transcript_says_so(self):
        self.enterContext(patch.object(rounds, 'MAX_EVIDENCE', 7))
        (self.root / 'round.1.transcript').write_bytes(b'scrubbed')
        self.limited(kind='evidenceBytes', limit=7, observed=8, slot='transcript')

    def test_too_much_output_says_so(self):
        for slot in ('stdout', 'stderr'):
            read, write = os.pipe()
            os.write(write, bytes(20))
            os.close(write)
            with self.subTest(slot=slot), os.fdopen(read, 'rb') as stream, patch.object(linux, 'MAX_EVIDENCE', 19), \
                    self.assertRaises(EvidenceLimit) as caught:
                linux.collect({stream: (slot, bytearray())}, stream)
            self.assertEqual(caught.exception.failure, dict(kind='evidenceBytes', limit=19, observed=20, slot=slot))

    def test_an_oversized_patch_says_so(self):
        self.enterContext(patch.object(rounds, 'MAX_PATCH', 1000))
        (self.root / 'gate').mkdir()
        self.revision.side_effect = None
        read, write = os.pipe()
        os.write(write, bytes(1100))
        os.close(write)
        child = Mock(stdin=Mock(), stdout=os.fdopen(read, 'rb'))
        child.poll.return_value = 0
        self.enterContext(patch.object(rounds, 'service', return_value=child))
        self.limited(kind='patchBytes', limit=1000, observed=1059, slot='patch')

    def test_only_current_ordered_blind_feedback_reaches_stdin(self):
        answer = self.private[0]['decision']
        checkpoint = {key: answer[key] for key in ('binding', 'trialId', 'sessionId', 'dispatchId', 'round', 'seq', 'digest')}
        prompt = b'Fix it.\nRepair this submission. Failed gates: ci, judge\nWrong count.\nMissing case.'
        answer.update(failures=['ci', 'judge'], blockers=['Wrong count.', 'Missing case.'],
                      nextPromptSha256=sha256(prompt).hexdigest())
        with prompt_input(rounds.feedback(self.plan, checkpoint, answer)) as source:
            self.assertEqual(source.read(), prompt)
            with self.assertRaises(OSError):
                os.write(source.fileno(), b'change')
        for changes in (dict(failures=[]), dict(failures=['ci']), dict(failures=['ci', 'hidden']),
                        dict(failures=['ci', 'ci']), dict(failures=['other']), dict(blockers=[{}]),
                        dict(round=True), dict(seq=6.0), dict(dispatchId='another'), dict(args=['--command'])):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                rounds.feedback(self.plan, checkpoint, {**answer, **changes})

    def test_per_turn_argv_not_allowed(self):
        self.plan['dispatches'][1]['args'] = ['different']
        self.manifest['commandSha256'] = lifecycle.sha(self.plan)
        with self.assertRaises(ValueError):
            self.run_trial()
        self.launch.assert_not_called()
