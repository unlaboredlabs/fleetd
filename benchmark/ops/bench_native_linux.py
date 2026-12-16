"""Linux primitives for the protected offline-native-train-v1 supervisor (Python 3.12+)."""

import ctypes
import errno
import hashlib
import json
import os
from pathlib import Path
import select
import socket
import stat
import subprocess
import sys
import time


CGROUP = Path('/sys/fs/cgroup')
ENV = {'PATH': '/usr/sbin:/usr/bin:/bin', 'LANG': 'C.UTF-8'}
HELPER = [sys.executable, '-I', str(Path(__file__).resolve())]


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(path):
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def trusted(path):
    for part in (path, *path.parents):
        stat = part.lstat()
        require(not part.is_symlink() and stat.st_uid == 0 and not stat.st_mode & 0o022, 'untrusted path')


def image_digest(root):
    trusted(root)
    tree = hashlib.sha256()

    def measure(directory):
        for path in sorted(directory.iterdir()):
            info = path.lstat()
            mode = info.st_mode
            require(info.st_uid == 0 and not mode & 0o6022 and (stat.S_ISDIR(mode) or stat.S_ISREG(mode)),
                    'unprotected tool image')
            content = digest(path) if stat.S_ISREG(mode) else None
            tree.update(json.dumps([str(path.relative_to(root)), mode, info.st_gid, content]).encode() + b'\n')
            if content is None:
                measure(path)

    measure(root)
    return tree.hexdigest()


def group(pid):
    line = Path(f'/proc/{pid}/cgroup').read_text().strip()
    require(line.startswith('0::/') and '\n' not in line, 'unified cgroup v2 required')
    return CGROUP / line[4:]


def empty(path):
    return [line for line in (path / 'cgroup.events').read_text().splitlines()
            if line.startswith('populated ')] == ['populated 0']


def stop(path, deadline):
    (path / 'cgroup.kill').write_text('1')
    with (path / 'cgroup.events').open() as events:
        poll = select.poll()
        poll.register(events, select.POLLPRI)
        while True:
            events.seek(0)
            events.read()
            if empty(path):
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not poll.poll(remaining * 1000):
                raise TimeoutError('trial processes remain')


class Parent:
    def __init__(self, path):
        require(os.geteuid() == 0 and CGROUP in path.parents and path.resolve() == path, 'need root cgroup v2')
        trusted(path.parent)
        require((path.parent / 'cgroup.controllers').exists(), 'no cgroup v2 delegation')
        path.mkdir(mode=0o755)
        trusted(path / 'cgroup.procs')
        self.path = path
        self.fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
        self.fenced = False
        require(empty(path) and not group('self').is_relative_to(path), 'observer must be outside trial')
        for name in ('stage', 'driver', 'node', 'gate', 'bridge', 'work'):
            (path / name).mkdir()
        self.net = self.network()
        stat = os.fstat(self.fd)
        self.scope = dict(parentDev=str(stat.st_dev), parentIno=str(stat.st_ino),
                          bootId=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
                          netnsIno=str(os.fstat(self.net).st_ino))

    def network(self, listener=False):
        require(not self.fenced, 'network admission closed')
        local, child = socket.socketpair()
        with local, child:
            inherited = (child.fileno(), self.net) if listener else (child.fileno(),)
            subprocess.run([*HELPER, 'listener' if listener else 'network', self.path / 'bridge', *map(str, inherited)],
                           env=ENV, check=True, timeout=5, pass_fds=inherited)
            child.close()
            _, handles, _, _ = socket.recv_fds(local, 1, 1)
            require(len(handles) == 1, 'no private network')
            return socket.socket(fileno=handles[0]) if listener else handles[0]

    def confirm(self):
        require(os.path.samestat(self.path.stat(), os.fstat(self.fd)), 'trial parent changed')
        trusted(self.path)

    def prove_empty(self):
        self.confirm()
        require(self.fenced and empty(Path(f'/proc/self/fd/{self.fd}')), 'trial is not empty and fenced')

    def close(self):
        os.close(self.net)
        os.close(self.fd)


def network():
    os.unshare(os.CLONE_NEWNET)
    subprocess.run(['ip', 'link', 'set', 'lo', 'up'], env=ENV, check=True)
    require([name for _, name in socket.if_nameindex()] == ['lo'], 'unexpected interface')


def restrict():
    library = ctypes.CDLL('libseccomp.so.2')
    library.seccomp_init.restype = ctypes.c_void_p
    ctx = ctypes.c_void_p(library.seccomp_init(0x7fff0000))
    require(ctx.value, 'seccomp unavailable')

    class Compare(ctypes.Structure):
        _fields_ = [('arg', ctypes.c_uint), ('op', ctypes.c_uint),
                    ('value', ctypes.c_uint64), ('mask', ctypes.c_uint64)]

    def deny(name, *conditions, error=errno.EPERM):
        number = library.seccomp_syscall_resolve_name(name.encode())
        require(number >= 0 and library.seccomp_rule_add_array(ctx, 0x50000 | error, number, len(conditions),
                                                            (Compare * len(conditions))(*conditions)) == 0,
                'cannot install workload filter')

    for name in ('ptrace', 'process_vm_writev', 'process_vm_readv', 'pidfd_getfd', 'unshare', 'setns',
                 'mount', 'umount2', 'io_uring_setup', 'keyctl', 'add_key', 'request_key'):
        deny(name)
    deny('clone3', error=errno.ENOSYS)
    deny('clone', Compare(0, 7, os.CLONE_NEWUSER, os.CLONE_NEWUSER))
    for family in range(0, 11):
        if family not in (socket.AF_UNIX, socket.AF_INET, socket.AF_INET6):
            deny('socket', Compare(0, 4, family, 0))
    deny('socket', Compare(0, 6, 11, 0))
    require(library.seccomp_load(ctx) == 0, 'workload filter refused')
    library.seccomp_release(ctx)


def drop(uid, gid):
    require(uid > 0 and gid > 0, 'unprivileged identity required')
    require(ctypes.CDLL(None).prctl(38, 1, 0, 0, 0) == 0, 'no_new_privs required')
    os.setgroups([])
    os.setgid(gid)
    os.setuid(uid)


def mount(*args):
    subprocess.run(['mount', *args], env=ENV, stdin=subprocess.DEVNULL, check=True)


def workload(control, net):
    plan = json.loads(control.recv(65536))
    root = Path(plan['root'])
    os.setns(net, os.CLONE_NEWNET)
    os.close(net)
    os.unshare(os.CLONE_NEWNS | os.CLONE_NEWIPC | os.CLONE_NEWUTS)
    socket.sethostname('devbox')
    mount('--make-rprivate', '/')
    mount('--bind', root, root)
    mount('-o', 'remount,bind,ro,nosuid,nodev', root)
    mount('--bind', plan['checkout'], root / 'work')
    mount('-o', 'remount,bind,nosuid,nodev', root / 'work')
    mount('-t', 'tmpfs', '-o', 'mode=1777,nosuid,nodev', 'tmpfs', root / 'tmp')
    mount('--bind', plan['broker'], root / 'run/broker.sock')
    for name in ('null', 'zero', 'random', 'urandom'):
        mount('--bind', '/dev/' + name, root / 'dev' / name)
    restrict()
    os.chroot(root)
    os.chdir('/work')
    drop(plan['uid'], plan['gid'])
    control.set_inheritable(False)
    control.sendall(b'!')
    require(control.recv(1) == b'+', 'launch not released')
    os.execve('/bin/codex', ['codex', *plan['args']], {**ENV, 'HOME': '/tmp', 'CODEX_HOME': '/tmp/codex',
              'SHELL': '/bin/bash', 'TMPDIR': '/tmp', **plan['env']})


def observe(process, pidfd, leaf, net, plan, executable=False):
    proc = Path(f'/proc/{process.pid}')
    status = dict(line.split(':', 1) for line in (proc / 'status').read_text().splitlines() if ':' in line)
    for key in ('Uid', 'Gid'):
        require(status[key].split() == [str(plan[key.lower()])] * 4, 'wrong workload identity')
    require(status['NoNewPrivs'].strip() == '1' and status['Seccomp'].strip() == '2' and
            int(status['CapEff'], 16) == 0 and not status['Groups'].strip(), 'unconfined workload')
    require(group(process.pid) == leaf and proc.joinpath('cwd').samefile(plan['checkout']) and
            proc.joinpath('root').samefile(plan['root']), 'workload placement changed')
    require(os.path.samestat((proc / 'ns/net').stat(), os.fstat(net)), 'wrong network')
    mount_ns = (proc / 'ns/mnt').stat().st_ino
    require(mount_ns != Path('/proc/self/ns/mnt').stat().st_ino, 'shared mount namespace')
    if executable:
        binary = Path(plan['root']) / 'bin/codex'
        require((proc / 'exe').samefile(binary) and digest(proc / 'exe') == plan['sha256'], 'wrong harness exec')
    start = (proc / 'stat').read_text().rsplit(')', 1)[1].split()[19]
    require(not select.select([pidfd], [], [], 0)[0], 'harness exited')
    return dict(pid=process.pid, start=start, uid=plan['uid'], leaf=leaf.name, mountNsIno=str(mount_ns),
                netnsIno=str(os.fstat(net).st_ino), checkoutIno=str((proc / 'cwd').stat().st_ino))


def launch(leaf, net, plan, check):
    local, child = socket.socketpair(type=socket.SOCK_SEQPACKET)
    with local, child:
        local.settimeout(8)
        process = subprocess.Popen([*HELPER, 'workload', leaf, str(child.fileno()), str(net)], env=ENV,
                                   pass_fds=(child.fileno(), net), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, bufsize=0, start_new_session=True)
        child.close()
        pidfd = os.pidfd_open(process.pid)
        try:
            local.sendall(json.dumps(plan).encode())
            require(local.recv(1) == b'!', 'workload did not stop')
            before = observe(process, pidfd, leaf, net, plan)
            check()
            local.sendall(b'+')
            require(local.recv(1) == b'', 'bad exec barrier')
            require(before == observe(process, pidfd, leaf, net, plan, True), 'changed process identity')
            return process, pidfd, before
        except BaseException:
            os.close(pidfd)
            process.kill()
            process.wait(timeout=1)
            raise


def service(leaf, user, home, command, pipe, check):
    local, child = socket.socketpair()
    with local, child:
        local.settimeout(4)
        process = subprocess.Popen([*HELPER, 'service', leaf, str(child.fileno()), str(user.pw_uid), str(user.pw_gid),
                                    home, *command], env=dict(ENV, HOME=str(home)), cwd='/', pass_fds=(child.fileno(),),
                                   stdin=subprocess.PIPE if pipe else subprocess.DEVNULL,
                                   stdout=subprocess.PIPE if pipe else subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   start_new_session=True)
        child.close()
        try:
            require(local.recv(1) == b'!' and group(process.pid) == leaf, 'service outside trial')
            check()
            local.sendall(b'+')
            return process
        except BaseException:
            process.kill()
            process.wait(timeout=1)
            raise


if __name__ == '__main__':
    action, directory, *arguments = sys.argv[1:]
    leaf = Path(directory)
    (leaf / 'cgroup.procs').write_text('0')
    require(group('self') == leaf, 'wrong trial leaf')
    if action == 'service':
        handle, uid, gid, cwd, *command = arguments
        drop(int(uid), int(gid))
        os.chdir(cwd)
        with socket.socket(fileno=int(handle)) as barrier:
            barrier.sendall(b'!')
            require(barrier.recv(1) == b'+', 'service not released')
        os.execv(command[0], command)
    with socket.socket(fileno=int(arguments[0])) as channel:
        if action == 'network':
            network()
            socket.send_fds(channel, [b'+'], [os.open('/proc/self/ns/net', os.O_RDONLY)])
        elif action == 'listener':
            os.setns(int(arguments[1]), os.CLONE_NEWNET)
            with socket.socket() as listener:
                listener.bind(('127.0.0.1', 0))
                socket.send_fds(channel, [b'+'], [listener.fileno()])
        elif action == 'workload':
            workload(channel, int(arguments[1]))
