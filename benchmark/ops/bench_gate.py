"""Linux only: python3 -I /usr/lib/fleetd-bench/bench_gate.py as root after private enrollment."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import pwd
import signal
import socket
import struct
import subprocess
import threading
import time


BASE = Path('/usr/lib/fleetd-bench')
SOCKET = Path('/run/fleetd-bench/gate.sock')
JOURNAL = Path('/var/lib/fleetd-bench/launch.jsonl')
ENV = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'}
WRITING = threading.Lock()
OWNER = None


def confirm(message):
    if OWNER is None:
        return
    try:
        OWNER.sendall(json.dumps(message, allow_nan=False).encode())
        if OWNER.recv(16) != b'ok':
            raise OSError('Bench owner refused event')
    except (OSError, ValueError):
        OWNER.close()
        raise


def record(path, event):
    with WRITING:
        try:
            entry = {**event, 'atNs': str(time.time_ns())}
            line = json.dumps(entry, allow_nan=False).encode() + b'\n'
            with path.open('ab') as out:
                out.write(line)
                out.flush()
                os.fsync(out.fileno())
            directory = os.open(path.parent, os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
            confirm({'record': entry})
        except (OSError, ValueError, TypeError):
            if OWNER is not None:
                OWNER.close()
            raise


def verify(request, executable, timeout=30):
    with subprocess.Popen([executable], cwd='/', env=ENV, start_new_session=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        try:
            output, _ = child.communicate(json.dumps(request).encode() + b'\n', timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
            return {'ok': False}
        return json.loads(output) if child.returncode == 0 else {'ok': False}


def serve(conn, node, journal=JOURNAL, executable=BASE / 'verify', *, saturated=False):
    with conn:
        peer = struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if peer[0] != node.pid or node.poll() is not None:
            return
        conn.settimeout(5)
        try:
            with conn.makefile('rb') as stream:
                event = json.loads(stream.readline(65536))
            record(journal, event)
            answer = {'ok': True}
            if event['event'] == 'check':
                answer = {'ok': False} if saturated else verify(event['request'], executable)
            conn.sendall(json.dumps(answer, allow_nan=False).encode() + b'\n')
        except (ValueError, KeyError, TypeError, OSError):
            return


def admit(workers, available, conn, node, journal=JOURNAL):
    if not available.acquire(blocking=False):
        serve(conn, node, journal, saturated=True)
        return
    workers.submit(serve, conn, node, journal).add_done_callback(lambda _: available.release())


def main():
    node_user = pwd.getpwnam('fleetd-bench')
    verifier = pwd.getpwnam('fleetd-qa')
    if not verifier.pw_uid or not node_user.pw_uid or verifier.pw_uid == node_user.pw_uid:
        raise RuntimeError('separate, unprivileged Bench accounts required')
    if int(Path('/proc/sys/kernel/yama/ptrace_scope').read_text()) < 1:
        raise RuntimeError('restricted ptrace required')
    for path in (BASE.parent, BASE, BASE / 'fleetd', Path('/etc/fleetd-bench.json')):
        if path.is_symlink() or path.stat().st_uid or path.stat().st_mode & 0o022:
            raise RuntimeError(f'untrusted: {path}')
    for path in (BASE / 'verify', JOURNAL.parent):
        if path.is_symlink() or path.stat().st_uid != verifier.pw_uid or path.stat().st_mode & 0o077:
            raise RuntimeError(f'not private to fleetd-qa: {path}')
    if JOURNAL.is_symlink() or (JOURNAL.exists() and (JOURNAL.stat().st_uid != verifier.pw_uid or JOURNAL.stat().st_mode & 0o077)):
        raise RuntimeError('untrusted Bench journal')
    if not json.loads(Path('/etc/fleetd-bench.json').read_text())['projects']:
        raise RuntimeError('no Bench projects')
    os.umask(0o077)
    home = Path(node_user.pw_dir) / '.bench-vm-node'
    with socket.socket(socket.AF_UNIX) as server:
        SOCKET.parent.mkdir(mode=0o755, exist_ok=True)
        if SOCKET.parent.is_symlink() or SOCKET.parent.stat().st_uid or SOCKET.parent.stat().st_mode & 0o022:
            raise RuntimeError('untrusted socket directory')
        SOCKET.parent.chmod(0o755)
        SOCKET.unlink(missing_ok=True)
        server.bind(str(SOCKET))
        os.chown(SOCKET, 0, node_user.pw_gid)
        SOCKET.chmod(0o660)
        server.listen()
        server.settimeout(1)
        with subprocess.Popen([BASE / 'fleetd', 'node', 'run'], cwd=home, stdin=subprocess.DEVNULL,
                              env={**ENV, 'HOME': str(home), 'PATH': f'{BASE}:/usr/local/bin:/usr/bin:/bin'}, user=node_user.pw_uid,
                              group=node_user.pw_gid, extra_groups=[]) as node:
            os.setgroups([])
            os.setgid(verifier.pw_gid)
            os.setuid(verifier.pw_uid)
            confirm({'node': node.pid})
            available = threading.BoundedSemaphore(4)
            with ThreadPoolExecutor(max_workers=4) as workers:
                while node.poll() is None:
                    try:
                        conn, _ = server.accept()
                    except TimeoutError:
                        continue
                    admit(workers, available, conn, node)
            confirm({'stopped': True})
            return node.returncode


def supervised(fd):
    global OWNER
    with socket.socket(fileno=fd) as OWNER:
        OWNER.set_inheritable(False)
        OWNER.settimeout(25)
        return main()


if __name__ == '__main__':
    raise SystemExit(main())
