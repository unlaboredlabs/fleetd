"""Local half of the protected offline Bench revision callback. No network or node socket."""

from hashlib import sha256
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile


def require(condition):
    if not condition:
        raise ValueError('unverified offline Bench checkout')


def git(directory, *args, data=b''):
    return subprocess.run(
        ['/usr/bin/git', '-c', 'core.hooksPath=/dev/null', *args], cwd=directory,
        env={'PATH': '/usr/bin:/bin', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
             'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_ALLOW_PROTOCOL': '', 'GIT_TERMINAL_PROMPT': '0'},
        check=True, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout


def stage(work, pack, base, head, tags, branch=None):
    """Materialize only the controller's approved pack at a new, session-private path."""
    require(all(re.fullmatch('[a-f0-9]{40}', value) for value in (base, head)))
    require(branch is None or re.fullmatch('fleetd/T[1-9][0-9]*-bench', branch))
    work.mkdir(mode=0o700)
    git(work, 'init', '--template=', '-b', 'main')
    git(work, 'index-pack', '--stdin', '--strict', data=pack)
    git(work, 'merge-base', '--is-ancestor', base, head)
    git(work, 'update-ref', 'refs/heads/main', base)
    root = git(work, 'rev-list', '--max-parents=0', base).decode().strip()
    require(re.fullmatch('[a-f0-9]{40}', root))
    for tag in tags:
        require(re.fullmatch(r'refs/tags/[\w.-]+', tag))
        git(work, 'update-ref', tag, root)
    git(work, 'checkout', *(['-b', branch] if branch else ['--detach']), head)
    return receipt(head, git(work, 'ls-tree', '-rz', head), git(work, 'ls-tree', '-rz', base))


def keep(work, scratch, pack, base, head, owner, group):
    """The approved receipt again, for a turn that carries a failed one on in the work folder `stage` made. The folder is
    the workload's by now: it is neither changed nor trusted, so no Git runs in it and the receipt is the pack's alone."""
    require(all(re.fullmatch('[a-f0-9]{40}', value) for value in (base, head)))
    info = directory(work).lstat()
    require((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (owner, group, 0o2770))
    with tempfile.TemporaryDirectory(dir=scratch) as root:
        store = Path(root)
        git(store, 'init', '--bare', '--template=', '.')
        git(store, 'index-pack', '--stdin', '--strict', data=pack)
        git(store, 'merge-base', '--is-ancestor', base, head)
        return receipt(head, git(store, 'ls-tree', '-rz', head), git(store, 'ls-tree', '-rz', base))


def receipt(head, entries, initial):
    require([line for line in entries.split(b'\0') if line.startswith(b'160000 ')] ==
            [line for line in initial.split(b'\0') if line.startswith(b'160000 ')])
    return {'ok': True, 'head': head, 'treeDigest': sha256(entries).hexdigest(), 'gitlinksUnchanged': True}


def regular(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    return path


def directory(path):
    require(stat.S_ISDIR(path.lstat().st_mode))
    return path


def seal(work, scratch, branch, base, parent):
    """Only under verified quiescence. Never invoke Git in the workload's repository."""
    require(re.fullmatch('fleetd/T[1-9][0-9]*-bench', branch))
    require(all(re.fullmatch('[a-f0-9]{40}', value) for value in (base, parent)))
    source = directory(directory(work) / '.git')
    require(regular(source / 'HEAD').read_bytes() == f'ref: refs/heads/{branch}\n'.encode())
    refs = directory(directory(directory(source / 'refs') / 'heads') / 'fleetd')
    raw = regular(refs / branch.split('/')[1]).read_bytes()
    require(re.fullmatch(b'[a-f0-9]{40}\n', raw))
    head = raw[:-1].decode()
    with tempfile.TemporaryDirectory(dir=scratch) as root:
        store = Path(root)
        git(store, 'init', '--bare', '--template=', '.')
        for folder in directory(source / 'objects').iterdir():
            if not re.fullmatch('pack|[a-f0-9]{2}', folder.name):
                continue
            target = store / 'objects' / folder.name
            target.mkdir(exist_ok=True)
            pattern = r'pack-[a-f0-9]{40}\.(?:idx|pack)' if folder.name == 'pack' else '[a-f0-9]{38}'
            for item in directory(folder).iterdir():
                if re.fullmatch(pattern, item.name):
                    shutil.copyfile(regular(item), target / item.name)
        commit = git(store, 'cat-file', 'commit', head)
        tree = git(store, 'rev-parse', head + '^{tree}').decode().strip()
        prefix = f'tree {tree}\nparent {parent}\n'.encode()
        require(commit.startswith(prefix + b'author '))
        entries = git(store, 'ls-tree', '-rz', head)
        initial = git(store, 'ls-tree', '-rz', base)
        shutil.copyfile(regular(source / 'index'), store / 'index')
        checkout = f'--work-tree={work}'
        git(store, checkout, 'diff-index', '--cached', '--quiet', '--no-ext-diff', head, '--')
        (store / 'index').unlink()
        git(store, checkout, 'read-tree', head)
        git(store, checkout, 'diff', '--quiet', '--no-ext-diff', '--ignore-submodules=all', head, '--')
        require(not git(store, checkout, 'ls-files', '--others', '--exclude-standard', '-z'))
        pack = git(store, 'pack-objects', '--stdout', '--revs', data=raw)
        return {**receipt(head, entries, initial), 'tree': tree, 'metadataSha256': sha256(commit[len(prefix):]).hexdigest()}, pack
