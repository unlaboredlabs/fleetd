"""Cumulative v8 submission from a quiescent work tree, under the separate QA UID."""

import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

CHANGED = 'submodule_link_changed'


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
        def links(tree):
            return [entry for entry in git('ls-tree', '-rz', tree).split(b'\0') if entry.startswith(b'160000 ')]

        if git('cat-file', '-t', base) != b'commit\n':
            raise ValueError('unsupported lifecycle base')
        initial = links(base)
        paths = [entry.split(b'\t', 1)[1] for entry in initial]
        git('read-tree', base)
        inspect(work, work, paths)
        # A link's folder has no files or is gone, so `add` passes it by and the link stays as it was.
        git('add', '-A', '--', '.', *(b':(exclude,literal)' + path for path in paths))
        tree = git('write-tree')
        if links(tree.decode().strip()) != initial:
            raise ValueError(CHANGED)
        output.write(tree)
        output.flush()
        git('diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames',
            base, '--', target=output)


def inspect(work, directory, links):
    for path in directory.iterdir():
        if path.name == '.git':
            # Another repository inside the checkout is a submodule link in the making.
            if directory != work:
                raise ValueError(CHANGED)
            continue
        mode = path.lstat().st_mode
        name = os.fsencode(path.relative_to(work))
        if stat.S_ISDIR(mode):
            inspect(work, path, links)
        elif any((link + b'/').startswith(name + b'/') or name.startswith(link + b'/') for link in links):
            # Something in a link's place, above it or inside its folder. Folders alone are nothing to Git.
            raise ValueError(CHANGED)
        elif not (stat.S_ISREG(mode) or stat.S_ISLNK(mode)):
            raise ValueError('unsupported checkout entry')


if __name__ == '__main__':
    collect(Path(__file__).resolve().parent, sys.argv[1], sys.stdout.buffer)
