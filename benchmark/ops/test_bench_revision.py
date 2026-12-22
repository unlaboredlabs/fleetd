from pathlib import Path
import subprocess
import tempfile
import unittest

from bench_revision import git, keep, seal, stage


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
        (work / 'file').write_text('dirty')
        with self.assertRaises(subprocess.CalledProcessError):
            seal(work, root, branch, base, base)
        (work / '.git/HEAD').unlink()
        (work / '.git/HEAD').symlink_to(source / '.git/HEAD')
        with self.assertRaises(ValueError):
            seal(work, root, branch, base, base)
