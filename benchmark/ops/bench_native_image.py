"""Offline private Git tool image builder. Run only on reviewed Debian-family inputs."""

import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

from bench_native_linux import ENV, GIT_CONFIG, LOADER, digest, private_runtime, require


TOOLS = 'git python3 rg grep sed find xargs diff'.split()
COREUTILS = 'env cat ls mkdir rm cp mv head tail sort wc chmod cut tr touch basename dirname uniq tee'.split()
LIB = Path('/usr/lib/x86_64-linux-gnu')


def dependencies(binary):
    report = subprocess.check_output(['/' + LOADER, '--list', binary], env=ENV, text=True)
    for line in report.splitlines():
        if ' => ' in line:
            name, _, source, *_ = line.split()
            path = Path(source).resolve(strict=True)
            require(re.fullmatch(r'[A-Za-z0-9_.+-]+', name) and path.parent == LIB, 'unexpected shared library')
            yield LIB.relative_to('/') / name, path


def runtime(codex, fleetd):
    files = {Path('bin/codex'): codex, Path('bin/fleetd'): fleetd,
             Path('bin/bash'): Path('/usr/bin/bash'), Path('bin/sh'): Path('/usr/bin/dash')}
    for name in TOOLS + COREUTILS:
        source = Path('/usr/bin') / name
        gnu = source.with_name('gnu' + name)
        files[Path('usr/bin') / name] = gnu if name in COREUTILS and gnu.exists() else source
    python = files[Path('usr/bin/python3')].resolve(strict=True).name
    require(re.fullmatch(r'python3\.\d+', python), 'need distro CPython')
    library = Path('/usr/lib') / python
    paths = subprocess.check_output(['dpkg-query', '-L', 'lib' + python + '-minimal', 'lib' + python + '-stdlib'],
                                    env=ENV, text=True)
    for source in map(Path, paths.splitlines()):
        if source.is_relative_to(library) and source.suffix in ('.py', '.so', '.json') and source.name != 'sitecustomize.py':
            require(source.resolve(strict=True).is_relative_to(library), 'unexpected Python source')
            files[source.relative_to('/')] = source
    for target, binary in list(files.items()):
        if target.suffix not in ('.py', '.json'):
            for name, source in dependencies(binary):
                require(files.setdefault(name, source) == source, 'conflicting shared libraries')
    files[Path(LOADER)] = Path('/') / LOADER
    return files


def build(root, codex, fleetd):
    files = runtime(codex, fleetd)
    root.mkdir()
    for directory in ('home', 'proc', 'tmp', 'work', 'dev/pts', 'dev/shm'):
        (root / directory).mkdir(parents=True)
    for name in ('dev/null', 'dev/zero', 'dev/random', 'dev/urandom', 'dev/ptmx', 'run/broker.sock'):
        files[Path(name)] = b''
    files[Path('etc/gitconfig')] = GIT_CONFIG
    records = []
    for target, source in sorted(files.items(), key=lambda item: str(item[0])):
        require(all(re.fullmatch(r'[A-Za-z0-9_.+@-]{1,255}', part) and part not in ('.', '..')
                    for part in target.parts), 'invalid image path')
        path = root / target
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(source, bytes):
            path.write_bytes(source)
        else:
            shutil.copyfile(source, path)
        executable = target.parent in (Path('bin'), Path('usr/bin')) or str(target) == LOADER
        path.chmod(0o755 if executable else 0o644)
        records.append(dict(path='image/' + str(target), size=path.stat().st_size,
                            executable=executable, sha256=digest(path)))
    for directory in [root, *root.rglob('*')]:
        if directory.is_dir():
            directory.chmod(0o755)
    private_runtime(root)
    require(sum(record['size'] for record in records) <= 480 << 20, 'image payload exceeds 480 MiB')
    return records


if __name__ == '__main__':
    image, codex, fleetd = map(Path, sys.argv[1:])
    print(json.dumps(build(image, codex, fleetd), sort_keys=True, separators=(',', ':')))
