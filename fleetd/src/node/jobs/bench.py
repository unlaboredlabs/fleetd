import pwd
import socket
import stat


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def validate_bench(job):
    binding = job['bench']['binding']
    manifest = job['bench']['manifest']
    fields = {'workspaceId', 'botId', 'attemptRef', 'jobId', 'allocationId', 'manifestSha256'}
    if set(binding) != fields or not all(isinstance(value, str) and value for value in binding.values()):
        raise ValueError('incomplete Bench binding')
    if hashlib.sha256(encoded(manifest)).hexdigest() != binding['manifestSha256']:
        raise ValueError('wrong Bench manifest')
    if 'profile' in manifest and (manifest['profile'] != 'offline-native-private-git-v1' or
                                  manifest['mode'] != 'native' or 'connected' not in job):
        raise ValueError('wrong Bench profile')
    if 'connected' in job:
        validate_connected(job, binding, manifest)
    elif 'grader' in job:
        if (manifest['mode'] != 'lifecycle' or 'integrity' not in manifest or
                job.get('runtime') != 'podman' or manifest.get('runtime') != 'podman'):
            raise ValueError('incomplete offline grader controls')
    elif 'runtime' in job or 'runtime' in manifest or 'integrity' in manifest:
        raise ValueError('unsupported Bench controls')
    inputs = [dict(name=item['name'], sha256=item['sha256']) for item in job.get('files', [])]
    if (manifest['inputs'] != inputs or manifest['commandSha256'] != hashlib.sha256(job['command'].encode()).hexdigest()
            or any(manifest[key] != job[key] for key in ('setupSha256', 'size', 'timeoutSec'))):
        raise ValueError('Bench job does not match approval')
    projects = {item['projectId']: dict(repoId=item['repoId'], trialId=manifest['trialId']) for item in manifest['projects']}
    if not manifest['trialId'] or len(projects) != len(manifest['projects']):
        raise ValueError('invalid Bench projects')
    pins = ('nodeSha256', 'gateSha256', 'verifierSha256', 'policySha256')
    if manifest['mode'] == 'native':
        if not projects or not all(re.fullmatch('[a-f0-9]{64}', manifest[key]) for key in pins):
            raise ValueError('incomplete native manifest')
    elif manifest['mode'] != 'lifecycle' or projects or any(key in manifest for key in pins):
        raise ValueError('invalid lifecycle manifest')
    return projects


def protected(path, uid=0, mask=0o022):
    info = path.lstat()
    if info.st_uid != uid or info.st_mode & mask or stat.S_ISLNK(info.st_mode):
        raise ValueError('unprotected Bench path')


def check_staging(manifest, projects):
    base = Path('/usr/lib/fleetd-bench')
    state = Path('/var/lib/fleetd-bench')
    config = Path('/etc/fleetd-bench.json')
    verifier = pwd.getpwnam('fleetd-qa').pw_uid
    node = pwd.getpwnam('fleetd-bench').pw_uid
    if len({verifier, node, 0, 65534}) != 4:
        raise ValueError('separate service accounts required')
    for process in Path('/proc').glob('[0-9]*'):
        try:
            if process.stat().st_uid in (node, verifier):
                raise ValueError('Bench service account already active')
        except FileNotFoundError:
            continue
    for path in (base.parent, base, base / 'fleetd', base / 'bench_gate.py', config, state.parent):
        protected(path)
    for path in (state, state / 'policy.json', base / 'verify'):
        protected(path, verifier, 0o077)
    if (state / 'launch.jsonl').exists() or json.loads(config.read_bytes()) != {'projects': projects}:
        raise ValueError('expected fresh Bench project mapping')
    for path, pin in ((base / 'fleetd', 'nodeSha256'), (base / 'bench_gate.py', 'gateSha256'),
                      (base / 'verify', 'verifierSha256'), (state / 'policy.json', 'policySha256')):
        if not path.is_file() or sha256_file(path) != manifest[pin]:
            raise ValueError('Bench pin mismatch')
    return base / 'bench_gate.py'


def bench_scope():
    group = Path('/proc/self/cgroup').read_text().strip()
    if not group.startswith('0::/') or '\n' in group or '..' in Path(group[3:]).parts:
        raise ValueError('cgroup v2 required')
    parent = Path('/sys/fs/cgroup' + group[3:])
    protected(parent)
    return parent


class Trial:
    def __init__(self):
        self.path = bench_scope() / f'bench-{os.getpid()}'
        self.path.mkdir(mode=0o700)
        for path in (self.path, self.path / 'setup', self.path / 'command', self.path / 'service'):
            if path != self.path:
                path.mkdir(mode=0o700)
            protected(path)
            for name in ('cgroup.procs', 'cgroup.kill', 'cgroup.events'):
                protected(path / name)

    def launch(self, group, argv, **kwargs):
        def enter():
            (self.path / group / 'cgroup.procs').write_text('0')
            if group != 'setup' and ctypes.CDLL(None).prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0):
                raise OSError()
            if group == 'command':
                os.setgroups([])
                os.setgid(65534)
                os.setuid(65534)

        return subprocess.Popen(argv, preexec_fn=enter, start_new_session=True, stdin=subprocess.DEVNULL, **kwargs)

    def drain(self, group, deadline):
        path = self.path / group
        (path / 'cgroup.kill').write_text('1')
        until = min(deadline, time.monotonic() + ACK_TIMEOUT)
        while 'populated 0' not in (path / 'cgroup.events').read_text().splitlines():
            if time.monotonic() >= until:
                return False
            time.sleep(.005)
        return True


class Service:
    def __init__(self, trial, journal, projects, deadline):
        self.trial = trial
        self.events = GateJournal(journal, projects)
        self.deadline = deadline
        self.gate = self.node = self.channel = None

    def start(self, manifest, check):
        gate = check_staging(manifest, self.events.projects)
        check()
        self.channel, peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with peer:
            invoke = "import runpy,sys; sys.exit(runpy.run_path(sys.argv[1])['supervised'](int(sys.argv[2])))"
            self.gate = self.trial.launch('service', ['/usr/bin/python3', '-I', '-c', invoke, gate, str(peer.fileno())],
                                          pass_fds=(peer.fileno(),), cwd='/', env={'PATH': '/usr/bin:/bin'},
                                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        while not select.select([self.channel], [], [], .05)[0]:
            check()
        check()
        pid = self.receive()['node']
        self.node = os.pidfd_open(pid)
        if str(pid) not in (self.trial.path / 'service/cgroup.procs').read_text().splitlines():
            raise ValueError('Bench node outside service')
        self.events.journal.emit(dict(event='serviceStarted'))
        self.channel.sendall(b'ok')

    def receive(self):
        raw = self.channel.recv(65537)
        if not raw or len(raw) > 65536:
            raise ValueError('lost Bench gate')
        return json.loads(raw)

    def check(self):
        if self.gate and self.gate.poll() is not None:
            raise OSError('Bench gate exited')
        if self.node is not None and select.select([self.node], [], [], 0)[0]:
            raise OSError('Bench node exited')

    def stop(self):
        try:
            if self.node is None:
                return False
            signal.pidfd_send_signal(self.node, signal.SIGTERM)
            until = min(self.deadline, time.monotonic() + 3)
            while time.monotonic() < until:
                if select.select([self.channel], [], [], .025)[0]:
                    message = self.receive()
                    if message == {'stopped': True}:
                        self.channel.sendall(b'ok')
                        self.gate.wait(timeout=max(0, until - time.monotonic()))
                        return self.events.complete()
                    self.events.accept(self.channel, message['record'], until, None, stopping=True)
            return False
        finally:
            if self.node is not None:
                os.close(self.node)
            if self.channel is not None:
                self.channel.close()


class Supervisor:
    def __init__(self, job, deadline, projects):
        self.deadline = deadline
        self.work_deadline = deadline - min(5, max(0, deadline - time.monotonic()) / 4)
        self.manifest = job['bench']['manifest']
        self.journal = Journal(job['bench']['binding'], self.manifest['mode'])
        self.trial = Trial()
        self.service = Service(self.trial, self.journal, projects, deadline) if projects else None
        self.next_beat = 0
        self.command_done = False

    def check(self, finishing=False):
        now = time.monotonic()
        if now >= (self.deadline if finishing else self.work_deadline):
            raise TimeoutError()
        if Path('bench.stop').exists():
            raise InterruptedError()
        if self.service:
            self.service.check()
        if now >= self.next_beat:
            Path('heartbeat').touch()
            acknowledge()
            self.next_beat = now + 4

    def execute(self, argv, directory, env, deadline, output, keep, umask=-1, command=False):
        self.check()
        if command:
            if self.service:
                self.service.start(self.manifest, self.check)
            digest = sha256_file(Path(argv[0]))
            self.check()
        group = 'command' if command else 'setup'
        child = self.trial.launch(group, argv, cwd=directory, env=env, umask=umask,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        try:
            if command:
                acknowledge(commandStartedAt=timestamp())
                ticks = Path(f'/proc/{child.pid}/stat').read_text().rsplit(')', 1)[1].split()[19]
                self.journal.emit(dict(event='commandStarted', pid=child.pid, startTicks=ticks,
                                       bootId=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
                                       scope=str(self.trial.path / group), entrypointSha256=digest,
                                       commandSha256=self.manifest['commandSha256']))
            self.collect(child, output, keep)
        finally:
            child.stdout.close()
            gone = self.trial.drain(group, self.deadline)
            if command:
                ACK['processesGone'] = gone
            if not gone:
                raise OSError('Bench group still populated')
        if command:
            acknowledge(commandExitedAt=timestamp(), commandExitCode=child.returncode)
            self.journal.emit(dict(event='commandExited', exitCode=child.returncode, processesGone=True))
            self.command_done = True
        else:
            self.journal.emit(dict(event='setup', outcome='succeeded' if child.returncode == 0 else 'failed'))
        return child.returncode

    def collect(self, child, output, keep):
        def before_handoff():
            self.check()
            if child.poll() is not None:
                raise OSError('driver exited before Bench handoff')

        stream = child.stdout.fileno()
        os.set_blocking(stream, False)
        channel = self.service.channel if self.service else None
        sources = [stream, channel] if channel else [stream]
        while True:
            self.check()
            finished = child.poll() is not None
            ready = select.select(sources, [], [], 0 if finished else min(.05, max(0, self.work_deadline - time.monotonic())))[0]
            if channel in ready and not finished:
                message = self.service.receive()
                self.service.events.accept(channel, message['record'], self.work_deadline, before_handoff)
            if stream in ready:
                chunk = os.read(stream, 65536)
                if not chunk:
                    sources.remove(stream)
                else:
                    output.extend(chunk)
                    del output[:-keep]
            if finished:
                return

    def finish(self, cause):
        complete = cause == 'exit' and self.command_done
        try:
            if self.service:
                try:
                    drained = self.service.stop()
                except Exception:
                    drained = False
                gone = self.trial.drain('service', self.deadline)
                self.journal.emit(dict(event='serviceStopped', processesGone=gone))
                complete = complete and drained and gone
                self.service = None
        finally:
            empty = self.trial.drain('', self.deadline)
        if empty:
            self.journal.emit(dict(event='trialEmpty', scope=str(self.trial.path), populated=False))
        coverage = 'complete' if complete and empty else 'unknown'
        self.journal.seal(cause, coverage, self.deadline, lambda: self.check(finishing=True))


def supervise(job, deadline):
    if not SPOOL or os.geteuid() != 0 or 'deadlineMs' not in job:
        raise ValueError('private hosted spool required')
    projects = validate_bench(job)
    if 'connected' in job:
        return supervise_connected(job, deadline)
    if 'grader' in job:
        return supervise_grader(job, deadline)
    owner = Supervisor(job, deadline, projects)
    cause = 'abort'
    answer = result('failed', None, 'Bench job refused.')
    try:
        answer = steps(job, owner.work_deadline, owner.execute)
        if owner.command_done:
            cause = 'exit'
    except InterruptedError:
        cause = 'cancel'
    except Exception:
        pass
    if not owner.command_done and cause != 'cancel' and time.monotonic() >= owner.work_deadline:
        cause = 'timeout'
        answer = result('timed_out', None, '')
    try:
        owner.finish(cause)
    except Exception:
        if answer['state'] == 'succeeded':
            answer = result('failed', None, 'Bench evidence incomplete.')
    answer['bench'] = owner.journal.checkpoint()
    return answer
