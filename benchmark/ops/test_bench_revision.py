from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from bench_native_host import writer_head
from bench_revision import git, keep, seal, stage

BRANCH = 'fleetd/T1-bench'
AFTER = {'file': 'after\n'}
EDIT = 'echo after > file; git commit -qam edit'
# What a writer ran on its branch -> the files published, every other one as it was.
PUBLISHED = {
    'one commit': (EDIT, AFTER),
    'a file replaced': ('sed -i s/before/after/ file; git commit -qam edit', AFTER),
    'packed refs': (f'{EDIT}; git pack-refs --all', AFTER),
    'gc after': (f'{EDIT}; git gc -q', AFTER),
    'gc before': (f'git gc -q; {EDIT}', AFTER),
    'two commits': (f'{EDIT}; echo second > file; git commit -qam second', {'file': 'second\n'}),
    'a merge': (f'git switch -qc side; {EDIT}; git switch -q {BRANCH}; git merge -q --no-ff side -m merge', AFTER),
    'an uncommitted edit': (f'{EDIT}; echo dirt > file', AFTER),
    'an untracked file': (f'{EDIT}; echo extra > extra', AFTER),
    'an ignored file': (f'mkdir __pycache__; echo x > __pycache__/x.pyc; {EDIT}', AFTER),
    'another branch checked out': (f'{EDIT}; git switch -qc other; echo other > file; git commit -qam other', AFTER),
    'a detached HEAD': (f'{EDIT}; git checkout -q --detach; echo other > file; git commit -qam other', AFTER),
    'a new file': ('echo new > new; git add new; git commit -qm new', {'new': 'new\n'}),
    'an amended commit': (f'{EDIT}; echo again > file; git commit -qa --amend -m again', {'file': 'again\n'}),
    'an amended base': ('echo again > file; git commit -qa --amend -m again', {'file': 'again\n'}),
    'a rebase': (f'{EDIT}; git rebase -q --force-rebase main', AFTER),
    'a workflow file': ('mkdir -p .github/workflows; echo on > .github/workflows/ci.yml; git add .github; git commit -qm ci',
                        {'.github/workflows/ci.yml': 'on\n'}),
}
UNCHANGED = {
    'no commit': ':',
    'only an uncommitted edit': 'echo after > file',
    'an empty commit': 'git commit -q --allow-empty -m nothing',
    'a change and its revert': f'{EDIT}; git revert --no-edit HEAD',
    'only on another branch': f'git switch -qc other; {EDIT}',
}
# With root, as on a benchmark computer: QA and the writer are two users who share no group.
QA, WRITER = (999, 61001) if os.geteuid() == 0 else (None, None)
SEAL = """import json, sys
from pathlib import Path
from bench_revision import seal
work, scratch, *names = sys.argv[1:]
proof, pack = seal(Path(work), Path(scratch), *names)
(Path(scratch) / 'pack').write_bytes(pack)
print(json.dumps(proof))
"""


def run(user, umask, *args, **options):
    ids = {} if user is None else dict(user=user, group=user, extra_groups=[])
    return subprocess.run(args, check=True, capture_output=True, umask=umask, **ids, **options).stdout


class Writers(unittest.TestCase):
    """What becomes of the ways a writer can leave its repository."""

    @classmethod
    def setUpClass(cls):
        cls.addClassCleanup(os.umask, os.umask(0o022))
        cls.root = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        cls.root.chmod(0o755)
        source = cls.root / 'source'
        source.mkdir()
        git(source, 'init', '--template=', '-b', 'main')
        for name, text in {'file': 'before\n', 'kept': 'kept\n', '.gitignore': '__pycache__\n'}.items():
            (source / name).write_text(text)
        git(source, 'add', '.')
        git(source, '-c', 'user.name=Base', '-c', 'user.email=base@example.invalid', 'commit', '-m', 'base')
        cls.base = git(source, 'rev-parse', 'HEAD').decode().strip()
        cls.approved = git(source, 'pack-objects', '--stdout', '--revs', data=b'HEAD\n')

    def left(self, script):
        """The sealed commit of what the writer's `script` leaves, its pack, and the writer's own commit."""
        root = Path(tempfile.mkdtemp(dir=self.root))
        root.chmod(0o755)
        work, scratch = root / 'work', root / 'scratch'
        self.staged = stage(work, self.approved, self.base, self.base, [], BRANCH)
        git(work, 'config', 'core.sharedRepository', 'group')
        scratch.mkdir()
        for path in (work, *work.rglob('*')):
            if QA:
                os.chown(path, QA, WRITER)
            path.chmod(0o2770 if path.is_dir() else 0o660)
        if QA:
            os.chown(scratch, QA, QA)
        run(WRITER, 0o022, '/usr/bin/bash', '-ec', script, cwd=work, env={
            'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_COUNT': '1',
            'GIT_CONFIG_KEY_0': 'safe.directory', 'GIT_CONFIG_VALUE_0': '*',
            **{f'GIT_{who}_{key}': value for who in ('AUTHOR', 'COMMITTER')
               for key, value in (('NAME', 'Writer'), ('EMAIL', 'writer@example.invalid'))}})
        proof = run(QA, 0o077, sys.executable, '-B', '-c', SEAL, work, scratch, BRANCH, self.base, self.base,
                    cwd=Path(__file__).parent)
        return json.loads(proof), (scratch / 'pack').read_bytes(), writer_head(work, 'T1'), work

    def test_the_branchs_last_commit_is_published_as_one_on_the_approved_one(self):
        for name, (script, files) in PUBLISHED.items():
            with self.subTest(name):
                proof, pack, writer, work = self.left(script)
                following = work.parent / 'next'
                receipt = stage(following, pack, self.base, proof['head'], [], BRANCH)
                self.assertEqual(receipt, {key: proof[key] for key in receipt})
                self.assertEqual(set(proof), {*receipt, 'tree', 'metadataSha256'})
                self.assertNotEqual(proof['treeDigest'], self.staged['treeDigest'])
                # The next turn starts on the sealed commit, with none of what was left uncommitted.
                self.assertEqual(git(following, 'rev-parse', 'HEAD', 'HEAD^{tree}').decode().split(), [proof['head'], proof['tree']])
                self.assertEqual({str(path.relative_to(following)): path.read_text() for path in following.rglob('*')
                                  if path.is_file() and '.git' not in path.relative_to(following).parts},
                                 {'file': 'before\n', 'kept': 'kept\n', '.gitignore': '__pycache__\n', **files})
                # Exactly one parent, and no commit of the writer's other than the sealed one.
                self.assertEqual(git(following, 'rev-list', '--parents', '-1', 'HEAD').decode().split(), [proof['head'], self.base])
                listed = git(following, 'cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectname)')
                self.assertEqual({line[7:] for line in listed.decode().splitlines() if line.startswith('commit ')}, {proof['head'], self.base})
                raw = git(following, 'cat-file', 'commit', 'HEAD')
                self.assertEqual(sha256(raw[raw.index(b'author '):]).hexdigest(), proof['metadataSha256'])
                squashed = name in ('two commits', 'a merge', 'an amended base')
                self.assertEqual(writer != proof['head'], squashed)

    def test_a_branch_that_changes_nothing_seals_to_the_approved_tree(self):
        for name, script in UNCHANGED.items():
            with self.subTest(name):
                self.assertEqual(self.left(script)[0]['treeDigest'], self.staged['treeDigest'])

    def test_a_changed_submodule_link_is_reported(self):
        link = f'git update-index --add --cacheinfo 160000,{"a" * 40},vendor; git commit -qm vendor'
        self.assertIs(self.left(link)[0]['gitlinksUnchanged'], False)


class Revision(unittest.TestCase):
    def staged(self, branch, tags):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        source = root / 'source'
        source.mkdir()
        git(source, 'init', '--template=', '-b', 'main')
        identity = ['-c', 'user.name=Writer', '-c', 'user.email=writer@example.invalid']
        (source / 'file').write_text('base')
        git(source, 'add', 'file')
        git(source, *identity, 'commit', '-m', 'base')
        base = git(source, 'rev-parse', 'HEAD').decode().strip()
        pack = git(source, 'pack-objects', '--stdout', '--revs', data=b'HEAD\n')
        work = root / 'writer'
        stage(work, pack, base, base, tags, branch)
        return root, source, identity, base, pack, work

    def test_a_repair_undoes_reviewed_work_only_by_a_commit_of_its_own(self):
        root, _, identity, base, _, first = self.staged(BRANCH, [])
        (first / 'file').write_text('reviewed')
        git(first, *identity, 'commit', '-am', 'first revision')
        reviewed, pack = seal(first, root, BRANCH, base, base)
        back = ['reset', '--soft', 'HEAD^']
        for name, commands, text in (
                ('no commit', [], 'reviewed'),
                ('moved back', [back], 'reviewed'),
                ('moved back with the files', [['reset', '--hard', 'main']], 'reviewed'),
                ('an amended revision', [['commit', '-a', '--amend', '-m', 'again']], 'repaired'),
                ('moved back and committed', [back, ['commit', '-am', 'again']], 'repaired'),
                ('an undo committed', [['revert', '--no-edit', 'HEAD']], 'base')):
            with self.subTest(name):
                work, reader = root / name, root / f'{name}, read'
                staged = stage(work, pack, base, reviewed['head'], [], BRANCH)
                if text == 'repaired':
                    (work / 'file').write_text(text)
                for command in commands:
                    git(work, *identity, *command)
                proof, output = seal(work, root, BRANCH, base, reviewed['head'])
                self.assertEqual(proof['treeDigest'] == staged['treeDigest'], text == 'reviewed')
                stage(reader, output, base, proof['head'], [])
                self.assertEqual((reader / 'file').read_text(), text)
                self.assertEqual(git(reader, 'rev-parse', 'HEAD^').decode().strip(), reviewed['head'])

    def test_a_failed_turns_uncommitted_work_is_still_there_in_the_next_one(self):
        root, _, identity, base, pack, work = self.staged('fleetd/T1-bench', [])
        owner = work.stat().st_uid, work.stat().st_gid
        approved = stage(root / 'before', pack, base, base, [])
        work.chmod(0o2770)
        (work / 'file').write_text('changed')
        (work / 'draft').write_text('new')
        # Git never runs in the folder, which the workload has had: a config it broke changes nothing.
        (work / '.git/config').rename(root / 'config')
        (work / '.git/config').write_text('invalid config')
        self.assertEqual(keep(work, root, pack, base, base, *owner), approved)
        self.assertEqual(((work / 'file').read_text(), (work / 'draft').read_text()), ('changed', 'new'))
        (root / 'config').rename(work / '.git/config')
        git(work, *identity, 'commit', '-am', 'the failed turn got this far')
        self.assertEqual(keep(work, root, pack, base, base, *owner), approved)
        with self.assertRaises(ValueError):
            keep(work, root, pack, base, base, owner[0] + 1, owner[1])
        work.chmod(0o770)
        with self.assertRaises(ValueError):
            keep(work, root, pack, base, base, *owner)

    def test_isolated_stage_and_quiescent_export(self):
        branch = 'fleetd/T1-bench'
        tags = ['refs/tags/v3.2.0.dev0']
        root, source, identity, base, pack, work = self.staged(branch, tags)
        (work / 'file').write_text('revision')
        with self.assertRaises(FileExistsError):
            stage(work, pack, base, base, tags, branch)
        git(work, *identity, 'commit', '-am', 'revision')
        (work / '.git/config').write_text('invalid config')
        proof, output = seal(work, root, branch, base, base)
        reader = root / 'review'
        self.assertEqual(stage(reader, output, base, proof['head'], tags)['treeDigest'], proof['treeDigest'])
        self.assertEqual((reader / 'file').read_text(), 'revision')
        self.assertEqual(git(reader, 'rev-parse', tags[0]).decode().strip(), base)
        repair = root / 'repair'
        stage(repair, output, proof['head'], proof['head'], tags, branch)
        self.assertEqual(git(repair, 'rev-parse', 'main').decode().strip(), proof['head'])
        self.assertEqual(git(repair, 'rev-parse', tags[0]).decode().strip(), base)
        ref = work / '.git/refs/heads' / branch
        ref.rename(root / 'ref')
        ref.symlink_to(root / 'ref')
        with self.assertRaises(ValueError):
            seal(work, root, branch, base, base)
