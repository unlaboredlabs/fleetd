from pathlib import Path
import subprocess
import tempfile
import unittest

from bench_revision import git, seal, stage


class Revision(unittest.TestCase):
    def test_isolated_stage_and_quiescent_export(self):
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
        branch = 'fleetd/T1-bench'
        tags = ['refs/tags/v3.2.0.dev0']
        stage(work, pack, base, base, tags, branch)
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
