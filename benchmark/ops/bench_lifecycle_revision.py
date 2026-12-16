"""Cumulative v8 submission from a quiescent work tree, under the separate QA UID."""

import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile


def collect(root, base, output):
    if not re.fullmatch('[a-f0-9]{40}', base):
        raise ValueError('invalid lifecycle base')
    work = root / 'work'
    with tempfile.TemporaryDirectory(dir=root / 'scratch') as directory:
        store = Path(directory)
        env = dict(PATH='/usr/bin:/bin', GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null',
                   GIT_NO_REPLACE_OBJECTS='1', GIT_ALLOW_PROTOCOL='', GIT_ATTR_NOSYSTEM='1',
                   GIT_ALTERNATE_OBJECT_DIRECTORIES=str(root / 'base.git/objects'))

        def git(*args, target=subprocess.PIPE):
            return subprocess.run(['/usr/bin/git', '-c', 'core.hooksPath=/dev/null', *args], env=env,
                                  cwd=store, check=True, stdout=target).stdout

        git('init', '--bare', '--template=', '-b', 'main', '.')
        env.update(GIT_DIR=directory, GIT_WORK_TREE=str(work))
        (store / 'info').mkdir(exist_ok=True)
        (store / 'info/attributes').write_bytes(b'* -filter -text -crlf -ident !working-tree-encoding\n')
        if git('cat-file', '-t', base) != b'commit\n' or any(
                entry.startswith(b'160000 ') for entry in git('ls-tree', '-rz', base).split(b'\0')):
            raise ValueError('unsupported lifecycle base')
        git('read-tree', base)
        inspect(work, work)
        git('add', '-A', '--', '.')
        output.write(git('write-tree'))
        output.flush()
        git('diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames',
            base, '--', target=output)


def inspect(work, directory):
    for path in directory.iterdir():
        if path.name == '.git':
            if directory != work:
                raise ValueError('nested repository')
            continue
        mode = path.lstat().st_mode
        if stat.S_ISDIR(mode):
            inspect(work, path)
        elif not (stat.S_ISREG(mode) or stat.S_ISLNK(mode)):
            raise ValueError('unsupported checkout entry')


if __name__ == '__main__':
    collect(Path(__file__).resolve().parent, sys.argv[1], sys.stdout.buffer)
