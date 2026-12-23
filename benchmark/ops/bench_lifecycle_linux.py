"""One protected lifecycle exec. The helper, never the tool, reports wait status."""

import ctypes
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import select
import signal
import socket
import subprocess
import sys

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from bench_native_linux import (ENV, EvidenceLimit, digest, drop, empty, group, mount, observe, require, restrict,
                                session_mounts)


ENTRY = '/bin/tool'
MAX_EVIDENCE = 16 << 20
PTRACE_TRACEME = 0
PTRACE_DETACH = 17


def trace(request, pid=0):
    require(ctypes.CDLL(None).ptrace(request, pid, 0, 0) == 0, 'cannot witness lifecycle exec')


def workload(plan):
    root = Path(plan['root'])
    os.unshare(os.CLONE_NEWNS | os.CLONE_NEWIPC | os.CLONE_NEWUTS)
    socket.sethostname('devbox')
    mount('--make-rprivate', '/')
    mount('--bind', root, root)
    mount('-o', 'remount,bind,ro,nosuid,nodev', root)
    mount('--bind', plan['checkout'], root / 'work')
    mount('-o', 'remount,bind,nosuid,nodev', root / 'work')
    session_mounts(root, plan['uid'], plan['gid'], plan.get('store'))
    for name in ('null', 'zero', 'random', 'urandom'):
        mount('--bind', '/dev/' + name, root / 'dev' / name)
    trace(PTRACE_TRACEME)
    restrict()
    os.chroot(root)
    os.chdir('/work')
    drop(plan['uid'], plan['gid'])
    exec_tool(plan)


def exec_tool(plan):
    if plan['rounds']:
        os.umask(0o022)
    os.execve(ENTRY, [ENTRY, *plan['args']], dict(ENV, HOME='/home', TMPDIR='/tmp', **plan['env']))


def witness(pid, channel):
    _, status = os.waitpid(pid, 0)
    require(os.WIFSTOPPED(status), 'missing lifecycle exec stop')
    try:
        require(os.WSTOPSIG(status) == signal.SIGTRAP, 'missing lifecycle exec trap')
        channel.sendall(str(pid).encode())
        require(channel.recv(1) == b'+', 'lifecycle exec not released')
        trace(PTRACE_DETACH, pid)
    except BaseException:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        raise
    _, status = os.waitpid(pid, 0)
    require(os.WIFEXITED(status), 'missing lifecycle exit')
    channel.sendall(json.dumps([pid, os.WEXITSTATUS(status)]).encode())


def verify_exec(pid, binary, pin, argv):
    proc = Path(f'/proc/{pid}')
    actual = (proc / 'cmdline').read_bytes()
    require((proc / 'exe').samefile(binary) and digest(proc / 'exe') == pin and
            actual == b''.join(value.encode() + b'\0' for value in argv), 'wrong lifecycle entrypoint or argv')
    return hashlib.sha256(actual).hexdigest()


def prompt_input(prompt):
    with os.fdopen(os.memfd_create('prompt'), 'wb') as source:
        source.write(prompt)
        source.flush()
        os.fchmod(source.fileno(), 0o400)
        return open(f'/proc/self/fd/{source.fileno()}', 'rb')


def collect(streams, stream):
    slot, data = streams[stream]
    chunk = os.read(stream.fileno(), 65536)
    if not chunk:
        del streams[stream]
        return
    data.extend(chunk)
    if len(data) > MAX_EVIDENCE:
        raise EvidenceLimit('lifecycle evidence overflow', 'evidenceBytes', MAX_EVIDENCE, len(data), slot)


def launch(leaf, net, plan, check, started, attempt=None):
    local, child = socket.socketpair(type=socket.SOCK_SEQPACKET)
    streams = {}

    def receive():
        while True:
            ready = select.select([local, *streams], [], [], .05)[0]
            check()
            if local in ready:
                return local.recv(128)
            for stream in ready:
                collect(streams, stream)

    with local, child, ExitStack() as stack:
        source = stack.enter_context(prompt_input(attempt.prompt)) if attempt else subprocess.DEVNULL
        target = subprocess.PIPE if attempt else subprocess.DEVNULL
        process = subprocess.Popen([sys.executable, '-I', __file__, leaf, str(child.fileno()), str(net)], env=ENV,
                                   pass_fds=(child.fileno(), net), stdin=source, stdout=target, stderr=target,
                                   start_new_session=True)
        child.close()
        try:
            if attempt:
                streams[stack.enter_context(process.stdout)] = 'stdout', attempt.stdout
                streams[stack.enter_context(process.stderr)] = 'stderr', attempt.stderr
            local.sendall(json.dumps(dict(plan, rounds=attempt is not None)).encode())
            pid = int(receive())
            pidfd = os.pidfd_open(pid)
            try:
                observed = observe(pid, pidfd, leaf, net, plan)
                argv = verify_exec(pid, Path(plan['root']) / ENTRY[1:], plan['sha256'], [ENTRY, *plan['args']])
                observed['startTicks'] = observed.pop('start')
                started(dict(observed, argvSha256=argv))
                check()
                local.sendall(b'+')
                exited, code = json.loads(receive())
                require(exited == pid and select.select([pidfd], [], [], 0)[0] and process.wait(timeout=1) == 0 and
                        empty(leaf), 'incomplete lifecycle exit or populated leaf')
                while streams:
                    check()
                    collect(streams, next(iter(streams)))
                return code
            finally:
                os.close(pidfd)
        finally:
            if process.poll() is None:
                (leaf / 'cgroup.kill').write_text('1')
                process.kill()
                process.wait(timeout=1)


if __name__ == '__main__':
    directory, handle, network = sys.argv[1:]
    leaf = Path(directory)
    (leaf / 'cgroup.procs').write_text('0')
    require(group('self') == leaf, 'wrong lifecycle leaf')
    os.setns(int(network), os.CLONE_NEWNET)
    os.close(int(network))
    with socket.socket(fileno=int(handle)) as control:
        plan = json.loads(control.recv(65536))
        os.unshare(os.CLONE_NEWPID)
        pid = os.fork()
        if not pid:
            control.close()
            workload(plan)
        witness(pid, control)
