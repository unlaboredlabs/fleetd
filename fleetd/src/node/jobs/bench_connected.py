import threading
import types
from urllib.parse import urlsplit


BENCH_BASE = Path('/usr/lib/fleetd-bench')
BENCH_EXPORT = Path('/run/fleetd-export')


def require_connected(condition):
    if not condition:
        raise ValueError('Protected Bench job refused.')


def connected_modules(manifest, command):
    names = ['bench_native_linux']
    if manifest['integrity']['relayId'] is not None:
        names.extend(('bench_model_http', 'bench_duplex'))
    if manifest['mode'] == 'native':
        names.extend(('bench_native_host', 'bench_native'))
    else:
        plan = json.loads(command)
        require_connected(encoded(plan) == command.encode() and
                          plan['profile'] in ('connected-lifecycle-v1', 'connected-lifecycle-rounds-v1'))
        names.extend(('bench_lifecycle_linux', 'bench_lifecycle'))
        if plan['profile'] == 'connected-lifecycle-rounds-v1':
            names.extend(('bench_lifecycle_rounds', 'bench_lifecycle_revision'))
    return names


def validate_connected(job, binding, manifest):
    control = job['connected']
    approval = control['approval']
    require_connected(set(approval) == {'keyId', 'binding', 'deadlineMs', 'modules'} and
                      isinstance(control['keyId'], str) and control['keyId'].strip() and
                      control['keyId'] == approval['keyId'] and binding == approval['binding'] and
                      type(approval['deadlineMs']) is int and type(job['deadlineMs']) is int and
                      job['deadlineMs'] == approval['deadlineMs'])
    require_connected(not {'runtime', 'grader', 'secretBase64', 'setupSecretBase64'}.intersection(job) and
                      'runtime' not in manifest and 'integrity' in manifest and
                      hashlib.sha256(job['setup'].encode()).hexdigest() == manifest['setupSha256'])
    for item in job.get('files', []):
        data = base64.b64decode(item['data'], validate=True)
        require_connected(hashlib.sha256(data).hexdigest() == item['sha256'])

    integrity = manifest['integrity']
    native = manifest['mode'] == 'native'
    fields = {'entrypointSha256', 'networkSha256'}
    if not native or 'imageSha256' in integrity:
        fields.add('imageSha256')
    require_connected(all(re.fullmatch('[a-f0-9]{64}', integrity[field]) for field in fields))
    fields.add('relayId')
    if integrity['relayId'] is None:
        require_connected(native and set(control) == {'keyId', 'approval'})
    else:
        fields.add('relay')
        require_connected(set(control) == {'keyId', 'approval', 'authorization'} and
                          re.fullmatch(r'[A-Za-z0-9._~+/=-]+', control['authorization']) and
                          isinstance(integrity['relayId'], str) and integrity['relayId'].strip())
        relay = integrity['relay']
        origin = urlsplit(relay['origin'])
        pins = relay['tlsSpkiSha256']
        key = base64.b64decode(relay['publicKey'], validate=True)
        require_connected(set(relay) == {'origin', 'tlsSpkiSha256', 'publicKey'} and
                          origin.hostname and origin.username is None and relay['origin'] == 'https://' + origin.netloc and
                          isinstance(pins, list) and 1 <= len(pins) <= 2 and
                          all(re.fullmatch('[a-f0-9]{64}', pin) for pin in pins) and
                          len(key) == 32 and base64.b64encode(key).decode() == relay['publicKey'])
    modules = approval['modules']
    expected = connected_modules(manifest, job['command'])
    require_connected(set(integrity) == fields and set(modules) == {name + '.py' for name in expected})
    if native:
        require_connected(len(manifest['projects']) == 1 and modules['bench_native.py'] == manifest['gateSha256'])


def connected_launcher(manifest, pins, command):
    require_connected(sys.flags.isolated and sys.version_info >= (3, 12))
    for path in (BENCH_BASE.parent, BENCH_BASE):
        protected(path)
    if manifest['mode'] == 'native' and 'imageSha256' in manifest['integrity']:
        policy = BENCH_BASE / 'policy.json'
        protected(policy)
        require_connected(json.loads(policy.read_bytes())['toolImageSha256'] == manifest['integrity']['imageSha256'])
    sources = {}
    for name in connected_modules(manifest, command):
        path = BENCH_BASE / (name + '.py')
        protected(path)
        require_connected(name not in sys.modules and path.is_file())
        source = path.read_bytes()
        require_connected(hashlib.sha256(source).hexdigest() == pins[path.name])
        sources[name] = compile(source, str(path), 'exec')
    for name, code in sources.items():
        module = types.ModuleType(name)
        module.__file__ = code.co_filename
        sys.modules[name] = module
        exec(code, vars(module))
    mode = manifest['mode']
    return getattr(sys.modules['bench_' + mode], 'run_' + mode)


def connected_group(size):
    scope = bench_scope()
    cpu, memory = map(int, size.split('/'))
    limits = {'cpu.max': f'{cpu * 100000} 100000', 'memory.max': str(memory << 30), 'pids.max': '2048'}
    for name, expected in limits.items():
        path = scope / name
        protected(path)
        require_connected(path.read_text().strip() == expected)
    parent = scope / 'bench-trial'
    require_connected(not parent.exists())
    return parent


def watch_connected(directory, deadline, cancelled, finished):
    try:
        while not finished.is_set():
            if time.monotonic() >= deadline or (directory / 'bench.stop').exists():
                cancelled.set()
                return
            (directory / 'heartbeat').touch()
            finished.wait(1)
    except OSError:
        cancelled.set()


def supervise_connected(job, deadline):
    directory = Path.cwd()
    require_connected(PRIVATE_SPOOL and not any(path.name.startswith('bench.') for path in directory.iterdir()))
    manifest = job['bench']['manifest']
    control = job['connected']
    journal = Journal(job['bench']['binding'], manifest['mode'], directory)
    cancelled, finished = threading.Event(), threading.Event()
    watcher = threading.Thread(target=watch_connected, args=(directory, deadline, cancelled, finished), daemon=True)
    watcher.start()
    try:
        group = connected_group(job['size'])
        launch = connected_launcher(manifest, control['approval']['modules'], job['command'])
        require_connected(time.monotonic() < deadline and not cancelled.is_set() and not (directory / 'bench.stop').exists())
        checkpoint = launch(group, manifest, journal, deadline, cancelled, control.get('authorization'))
        require_connected(not cancelled.is_set() and not (directory / 'bench.stop').exists() and time.monotonic() < deadline and
                          journal.sealed and journal.coverage == 'complete' and checkpoint == journal.checkpoint())
        return dict(result('succeeded', None, ''), bench=checkpoint)
    except Exception as error:
        if time.monotonic() >= deadline:
            return result('timed_out', None, '')
        answer = result('failed', None, 'Protected Bench job refused.')
        failure = journal.failure or getattr(error, 'failure', None)
        return dict(answer, evidenceFailure=failure) if failure and BENCH_EXPORT.is_dir() else answer
    finally:
        finished.set()
