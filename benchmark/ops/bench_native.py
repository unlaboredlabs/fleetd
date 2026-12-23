"""Root-only, opt-in trial entry point for a trusted job runner. No production admission."""

from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import suppress
import hashlib
from itertools import count
import json
import os
from pathlib import Path
import pwd
import re
import signal
import socket
import struct
import subprocess
import threading
import time
import uuid

from bench_native_host import BranchGone, encoded, host, sha, writer_head
from bench_native_linux import (Parent, boot_ms, digest, export_store, group, image_digest, leave_store,
                                private_runtime, require, service, session_store, stop, trusted)


PROFILE = 'offline-native-train-v1'
PRIVATE_PROFILE = 'offline-native-private-git-v1'
BASE = Path('/usr/lib/fleetd-bench')
CONFIG = Path('/etc/fleetd-bench.json')
RUNTIME = Path('/run/fleetd-bench')
IDENTITY = ('trialId', 'projectId', 'repoId', 'generation', 'sessionId', 'taskId', 'attempt',
            'parentTaskId', 'runId', 'alias', 'dispatchId', 'path')


def native_profile(manifest, policy):
    profile = policy['profile']
    require((profile == PROFILE and 'profile' not in manifest) or
            (profile == PRIVATE_PROFILE and manifest.get('profile') == profile), 'wrong native profile')
    return profile


def measured_network(relay_id, profile=PROFILE):
    return sha(dict(profile=profile, relayId=relay_id, interfaces=['lo'],
                    code={name: digest(BASE / name) for name in ('bench_native_linux.py', 'bench_native_host.py',
                                                                'bench_native.py', *(['bench_duplex.py', 'bench_model_http.py'] if relay_id else []))}))


def approved(answer, head=None):
    require(answer['ok'] is True and answer['gitlinksUnchanged'] is True and
            re.fullmatch('[a-f0-9]{40}', answer['head']) and (head is None or head == answer['head']) and
            re.fullmatch('[a-f0-9]{64}', answer['treeDigest']), 'unverified checkout')
    return dict(head=answer['head'], treeDigest=answer['treeDigest'], gitlinksUnchanged=True)


def workspace(work, owner, uid):
    trusted(work.parent)
    stat = work.stat()
    require(work.resolve(strict=True) == work and work.is_dir() and stat.st_uid == owner and
            stat.st_gid == uid and stat.st_mode & 0o7777 == 0o2770, 'unprotected checkout')
    require(not os.path.lexists(work / '.codex'), 'project harness configuration not supported')


class Trial:
    def __init__(self, parent, manifest, policy, journal, deadline, cancelled, bridge):
        self.parent, self.manifest, self.policy, self.journal = parent, manifest, policy, journal
        self.deadline, self.cancelled, self.bridge = deadline, cancelled, bridge
        self.runtime, self.image = RUNTIME, BASE / 'image'
        self.admission, self.transport, self.records = threading.RLock(), threading.Lock(), threading.RLock()
        self.failed = threading.Event()
        self.phase = 'setup'
        self.node = None
        self.stop_sent = self.node_ended = False
        self.turns, self.active, self.generations = {}, {}, {}
        self.ready, self.completed = set(), set()
        self.accounts = {name: pwd.getpwnam(f'fleetd-{name}') for name in ('bench', 'qa', 'driver')}
        users = {account.pw_uid for account in self.accounts.values()}
        groups = {account.pw_gid for account in self.accounts.values()}
        require(0 not in users | groups and len(users) == len(groups) == len(self.accounts), 'separate control accounts required')
        self.users = iter(policy['sessionUids'])
        require(len(set(policy['sessionUids'])) == len(policy['sessionUids']) and
                all(type(uid) is int and uid > 0 and uid not in users | groups for uid in policy['sessionUids']), 'invalid session UIDs')
        self.sessions = {}
        self.stores, self.made = {}, count(1)
        self.lock = dict(trialId=manifest['trialId'], mode='native', scope=parent.scope,
                         networkSha256=manifest['integrity']['networkSha256'], relayId=manifest['integrity']['relayId'])

    def budget(self):
        if self.cancelled.is_set() or self.failed.is_set() or time.monotonic() >= self.deadline:
            raise TimeoutError('trial cancelled, interrupted or expired')

    def check(self):
        self.budget()
        require(not self.parent.fenced, 'trial fenced')
        self.parent.confirm()
        if self.bridge:
            self.bridge.check()

    def evidence(self, op, **request):
        if self.manifest.get('profile') != PRIVATE_PROFILE or not self.bridge:
            return
        self.budget()
        data = encoded(dict(op=op, request=request))
        require(len(data) <= (17 << 20 if op == 'accepted' else 65536), 'oversized protected observation')
        with socket.socket(socket.AF_UNIX) as peer:
            peer.settimeout(min(20, self.deadline - time.monotonic()))
            peer.connect('/run/fleetd-bench-control/evidence.sock')
            peer.sendall(data)
            with peer.makefile('rb') as stream:
                line = stream.readline(4097)
            require(len(line) <= 4096 and line.endswith(b'\n'), 'missing protected observation')
            receipt = json.loads(line)
            require(receipt == dict(ok=True, result=dict(recorded=True)) and receipt['ok'] is True and
                    receipt['result']['recorded'] is True, 'refused protected observation')
        self.budget()

    def emit(self, record, durable=False, accepted=None):
        with self.records:
            self.budget()
            self.journal.emit(record)
            if accepted is not None:
                require(record['event'] == 'turnAccepted' and sha(accepted) == record['inputSha256'], 'different accepted input')
                self.evidence('accepted', seq=self.journal.seq, digest=self.journal.digest,
                              dispatchId=record['dispatchId'], input=accepted)
            if durable:
                self.journal.wait(self.deadline, self.budget)
                self.evidence('ack', seq=self.journal.seq, digest=self.journal.digest)
            return self.journal.seq

    def last(self, record):
        """An attempt that is ending goes on ending, with this line or without it."""
        if self.records.acquire(timeout=.2):
            try:
                self.journal.emit(record)
            except Exception:
                pass
            finally:
                self.records.release()

    def watch_node(self, emit, stopping=None):
        """Journal which came first: the node's own end, or the signal the caller sends next."""
        if self.node is None or self.node_ended:
            return
        if stopping and self.node.poll() is None:
            emit(dict(event='nodeStopping', signal=int(stopping), atMs=boot_ms()))
        code = self.node.poll()
        if code is None:
            self.stop_sent = self.stop_sent or stopping is not None
        else:
            emit(dict(event='nodeExited', exitCode=code if code >= 0 else None, signal=-code if code < 0 else None,
                      stopSent=self.stop_sent, atMs=boot_ms()))
            self.node_ended = True

    def service(self, leaf, account, executable, *args, pipe=False):
        user = self.accounts[account]
        home = Path(user.pw_dir) / '.bench-vm-node' if leaf == 'node' else Path('/')
        with self.admission:
            check = self.budget if leaf == 'stage' else self.check
            check()
            require(not self.parent.fenced, 'services stopped')
            return service(self.parent.path / leaf, user, home, [BASE / executable, *args], pipe, check)

    def request(self, executable, request):
        child = self.service('gate', 'qa', executable, pipe=True)
        try:
            result, _ = child.communicate(encoded(request), timeout=min(30, self.deadline - time.monotonic()))
            require(child.returncode == 0 and len(result) <= 4096, 'control request failed')
            return json.loads(result)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=1)

    def store(self, generation, uid, kept):
        """The home and /tmp of a dispatch: the failed one's, when it carries that one on, else empty."""
        if not kept:
            self.release(generation)
            store = export_store(f'session-{next(self.made)}.{generation}', uid, uid)
            if not store:
                store = self.runtime / f'session-{generation}'
                session_store(store, uid, uid)
            self.stores[generation] = store
        require(generation in self.stores, 'nothing kept of the failed turn')
        return self.stores[generation]

    def release(self, generation):
        if generation in self.stores:
            leave_store(self.stores[generation])
            del self.stores[generation]

    def carried(self, event, identity, key):
        """The failed dispatch this one carries on, once, as the same turn of the same session."""
        dispatch = event['continues']
        failed = self.turns.get(dispatch, {})
        kept = lambda each: {field: value for field, value in each.items() if field not in ('dispatchId', 'runId', 'alias')}
        require(failed.get('status') == 'failed' and not failed.get('continued') and failed.get('thread') and
                self.generations.get(key) == failed['identity'] and kept(failed['identity']) == kept(identity),
                'no failed turn to carry on')
        failed['continued'] = True
        return dict(continues=dispatch, resumes=failed['thread'])

    def revision(self, op, identity, work, **carried):
        # QA seals one commit; the journal alone says which one the writer left, the same or not.
        try:
            left = {} if op == 'stage' else dict(writerHead=writer_head(work, identity['taskId']))
        except BranchGone:
            self.emit({**identity, 'event': 'revisionRefused', 'code': 'turn_branch_gone'})
            raise
        answer = self.request('revision', dict(identity, op=op, workPath=str(work), **carried))
        revision = approved(answer, identity['head'] if op == 'stage' else None)
        require(op != 'stage' or revision['treeDigest'] == identity['treeDigest'], 'different staged tree')
        self.emit({**identity, **revision, **left, 'event': 'workStaged' if op == 'stage' else 'revisionPublished'})
        return revision

    def pin(self, op, identity, **digests):
        request = {field: identity[field] for field in (*IDENTITY, 'role', 'writer', 'review', 'head', 'treeDigest')}
        answer = self.request('revision', dict(request, op=op, **digests))
        require(answer['ok'] is True and answer == dict(ok=True, op=op, dispatchId=identity['dispatchId'], **digests),
                'unconfirmed dispatch pin')
        self.check()

    def start_host(self, connection, event, turn):
        identity = turn['identity']
        generation = identity['generation']
        with self.admission:
            self.check()
            require(event['profile'] == native_profile(self.manifest, self.policy) and turn['state'] == 'handoff' and identity['runId'] and
                    generation not in self.active and identity['sessionId'] not in self.active.values() and
                    len(self.active) < 12, 'no verified handoff or host slot')
            self.active[generation] = identity['sessionId']
            turn['state'] = 'launch'
            if generation not in self.sessions:
                self.sessions[generation] = next(self.users)
            uid = self.sessions[generation]
        try:
            work = BASE / 'sessions' / str(uid) / 'work'
            identity = {**identity, **turn['verified'], 'uid': uid, 'role': event['role'],
                        'review': event['review'], 'writer': event['writer']}
            carried = {key: turn[key] for key in ('continues',) if key in turn}
            revision = self.revision('stage', identity, work, **carried)
            workspace(work, self.accounts['qa'].pw_uid, uid)
            result = host(self, connection, event, {**identity, **revision}, work, uid)
        finally:
            with self.admission:
                del self.active[generation]
        connection.sendall(encoded(result))

    def gate(self, connection, event):
        name = event['event']
        identity = {field: event[field] for field in IDENTITY}
        dispatch = identity['dispatchId']
        generation = identity['generation']
        require(str(uuid.UUID(dispatch)) == dispatch and str(uuid.UUID(generation)) == generation and
                identity['trialId'] == self.manifest['trialId'] and
                self.manifest['projects'] == [dict(projectId=identity['projectId'], repoId=identity['repoId'])],
                'different trial')
        key = (identity['sessionId'], generation, identity['path'])
        if name in ('removed', 'retained'):
            with self.admission:
                require(generation not in self.active and self.generations.get(key) == identity,
                        'unexpected checkout disposition')
                self.emit(event)
                del self.generations[key]
            return {'ok': True}
        self.check()
        if name == 'intent':
            with self.admission:
                require(dispatch not in self.turns and generation not in self.active and
                        identity['sessionId'] not in self.active.values(), 'busy or repeated dispatch')
                carried = self.carried(event, identity, key) if 'continues' in event else {}
                self.turns[dispatch] = dict(carried, state='intent', identity=identity)
                self.generations[key] = identity
            self.emit(event)
            return {'ok': True}
        turn = self.turns[dispatch]
        require(turn['identity'] == identity, 'dispatch changed')
        if name == 'launch':
            self.start_host(connection, event, turn)
            return None
        if name == 'check':
            request = event['request']
            reason = request['reason']
            require(all(request[field] == value for field, value in identity.items() if field not in ('dispatchId', 'alias'))
                    and ((turn['state'] == 'intent' and reason in ('fresh', 'reuse', 'takeover')) or
                         (turn['state'] == 'verified' and reason == 'handoff')), 'misordered verification')
            self.emit(event)
            answer = self.request('verify', dict(request, dispatchId=dispatch))
            turn.update(state='check', reason=reason, verified=approved(answer, request['head']))
            return answer
        if name == 'verified':
            require(turn['state'] == 'check' and turn['reason'] == event['reason'] and
                    all(event[field] == value for field, value in turn['verified'].items()), 'check changed')
            turn['state'] = 'handoff' if event['reason'] == 'handoff' else 'verified'
            self.emit(event)
        elif name == 'ready':
            require(turn['state'] == 'exec', 'no protected host')
            self.emit(event, durable=True)
            self.check()
            turn['state'] = 'ready'
            self.ready.add(dispatch)
        else:
            if name in ('aborted', 'failed'):
                self.emit(event)
            raise ValueError('incomplete or unsupported gate event')
        return {'ok': True}

    def serve(self, connection):
        with connection:
            pid, uid, _ = struct.unpack('3i', connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if pid != self.node.pid or uid != self.accounts['bench'].pw_uid or self.node.poll() is not None:
                return
            try:
                require(group(pid) == self.parent.path / 'node', 'unexpected node placement')
                connection.settimeout(5)
                with connection.makefile('rb') as stream:
                    line = stream.readline(65537)
                require(line.endswith(b'\n') and len(line) <= 65536, 'bad gate request')
                answer = self.gate(connection, json.loads(line))
                if answer is not None:
                    connection.sendall(encoded(answer))
            except Exception:
                self.failed.set()
                raise

    def lock_network(self):
        require(self.phase == 'setup' and not self.parent.fenced, 'network already locked or fenced')
        fields = self.bridge.ready(self.parent.scope) if self.bridge else {}
        if self.bridge:
            require(fields['relayId'] == self.lock['relayId'], 'different relay')
            self.lock.update({key: fields[key] for key in ('bridgeId', 'intervalId')})
        seq = self.emit(dict(self.lock, **fields, event='networkLocked'), durable=True)
        if self.bridge:
            self.bridge.activate(seq)
        self.phase = 'running'

    def fence(self):
        with self.transport:
            with self.admission:
                require(self.phase == 'running', 'not running')
                self.parent.fenced = True
                self.phase = 'fenced'
                self.emit(dict(self.lock, event='fence'))
            if self.bridge:
                self.bridge.fence()

    def stopped(self):
        require(self.phase == 'fenced', 'not fenced')
        self.emit(dict(self.lock, event='stop'))
        self.phase = 'stopped'

    def finish(self):
        require(self.phase == 'stopped', 'missing fence or stop')
        expected = {key for key, turn in self.turns.items() if turn['identity']['runId'] is not None}
        require(self.ready and self.ready == self.completed == expected and not self.generations and
                not self.active, 'missing dispatch, completion or disposition')
        self.parent.prove_empty()
        self.evidence('empty', scope=self.parent.scope, populated=0, phase='beforeDrain')
        self.phase = 'empty'
        seq = self.emit(dict(self.lock, event='empty', populated=0), durable=True)
        fields = self.bridge.drain(seq) if self.bridge else {}
        if self.bridge:
            require(all(fields[key] == self.lock[key] for key in ('relayId', 'bridgeId', 'intervalId')), 'interval changed')
        self.emit(dict(self.lock, **fields, event='networkDrained'))
        self.parent.prove_empty()
        self.evidence('empty', scope=self.parent.scope, populated=0, phase='afterDrain')
        self.journal.seal('exit', 'complete', self.deadline, self.budget)
        return self.journal.checkpoint()

    def run(self):
        workers = ThreadPoolExecutor(max_workers=16)
        pending = set()
        processes = []
        try:
            self.evidence('scope', scope=self.parent.scope)
            stage = self.service('stage', 'qa', 'stage')
            processes.append(stage)
            while stage.poll() is None:
                self.budget()
                self.cancelled.wait(.05)
            require(stage.returncode == 0, 'staging failed')
            stop(self.parent.path / 'stage', self.deadline)
            self.emit(dict(event='setup', outcome='succeeded'))
            self.lock_network()
            with socket.socket(socket.AF_UNIX) as server:
                self.runtime.mkdir(mode=0o755)
                self.runtime.chmod(0o755)
                path = self.runtime / 'gate.sock'
                server.bind(str(path))
                os.chown(path, 0, self.accounts['bench'].pw_gid)
                path.chmod(0o660)
                server.listen(16)
                server.settimeout(.1)
                home = Path(self.accounts['bench'].pw_dir) / '.bench-vm-node'
                self.node = self.service('node', 'bench', 'fleetd', 'node', 'run', '--home', home)
                processes.append(self.node)
                self.emit(dict(event='serviceStarted'))
                driver = self.service('driver', 'driver', 'driver')
                processes.append(driver)
                self.emit(dict(event='commandStarted'))
                while True:
                    self.check()
                    require(self.node.poll() is None, 'node lost')
                    if driver.poll() is not None:
                        break
                    try:
                        connection, _ = server.accept()
                    except TimeoutError:
                        continue
                    pending = {future for future in pending if not future.done()}
                    pending.add(workers.submit(self.serve, connection))
                self.fence()
                for leaf in ('work', 'driver'):
                    stop(self.parent.path / leaf, self.deadline)
                self.emit(dict(event='commandExited', exitCode=driver.returncode, processesGone=True))
                self.watch_node(self.emit, signal.SIGTERM)
                self.node.send_signal(signal.SIGTERM)
                while self.node.poll() is None:
                    self.budget()
                    try:
                        connection, _ = server.accept()
                    except TimeoutError:
                        continue
                    pending.add(workers.submit(self.serve, connection))
                self.watch_node(self.emit)
            require(not wait(pending, timeout=max(0, self.deadline - time.monotonic())).not_done, 'gate not drained')
            self.budget()
            for leaf in ('node', 'gate', 'bridge'):
                stop(self.parent.path / leaf, self.deadline)
            self.emit(dict(event='serviceStopped', processesGone=True))
            self.stopped()
            require(driver.returncode == 0 and self.node.returncode == 0, 'incomplete trial')
            return self.finish()
        finally:
            self.failed.set()
            with self.admission:
                self.parent.fenced = True
            workers.shutdown(wait=False, cancel_futures=True)
            self.parent.confirm()
            self.watch_node(self.last, signal.SIGKILL)
            (self.parent.path / 'cgroup.kill').write_text('1')
            if self.node and not self.node_ended:
                with suppress(subprocess.TimeoutExpired):
                    self.node.wait(timeout=1)
                self.watch_node(self.last)
            for process in processes:
                process.poll()
            for generation in list(self.stores):
                with suppress(Exception):
                    self.release(generation)


def run_native(cgroup, manifest, journal, deadline, cancelled, authorization=None):
    require(os.geteuid() == 0 and manifest['mode'] == 'native' and 'runtime' not in manifest and
            0 < deadline - time.monotonic() <= manifest['timeoutSec'] and journal.mode == 'native' and journal.seq == 0,
            'fresh protected native job required')
    trusted(journal.directory)
    require(int(Path('/proc/sys/kernel/yama/ptrace_scope').read_text()) >= 1, 'restricted ptrace required')
    require(journal.directory.is_absolute() and not journal.directory.stat().st_mode & 0o077,
            'root-private supervisor spool required')
    raw = json.dumps(manifest, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode()
    require(hashlib.sha256(raw).hexdigest() == journal.binding['manifestSha256'] and
            all(journal.binding[field] for field in ('workspaceId', 'botId', 'attemptRef', 'jobId', 'allocationId')),
            'wrong job manifest or binding')
    for path in (BASE, CONFIG, BASE / 'policy.json', BASE / 'image', BASE / 'image/bin/codex', BASE / 'image/bin/fleetd',
                 BASE / 'fleetd', BASE / 'stage', BASE / 'driver', BASE / 'bench_native.py',
                 BASE / 'verify', BASE / 'revision', BASE / 'bench_native_host.py', BASE / 'bench_native_linux.py'):
        trusted(path)
    for target in ('dev/null', 'dev/random', 'dev/urandom', 'dev/zero', 'run/broker.sock', 'work', 'tmp', 'home', 'proc'):
        trusted(BASE / 'image' / target)
    require(Path(__file__).resolve() == BASE / 'bench_native.py' and
            digest(BASE / 'policy.json') == manifest['policySha256'], 'wrong supervisor or policy')
    policy = json.loads((BASE / 'policy.json').read_bytes())
    config = json.loads(CONFIG.read_bytes())
    integrity = manifest['integrity']
    project, = manifest['projects']
    require((integrity['relayId'] is None and 'relay' not in integrity) or
            (type(integrity['relayId']) is str and integrity['relayId'] and integrity['relay']), 'wrong relay choice')
    profile = native_profile(manifest, policy)
    require(policy['trialId'] == manifest['trialId'] and
            config == dict(profile=profile, projects={project['projectId']: dict(repoId=project['repoId'],
                                                                               trialId=manifest['trialId'])}) and
            digest(BASE / 'fleetd') == manifest['nodeSha256'] == digest(BASE / 'image/bin/fleetd') and
            digest(BASE / 'bench_native.py') == manifest['gateSha256'] and
            digest(BASE / 'verify') == manifest['verifierSha256'] and digest(BASE / 'revision') == policy['revisionSha256'] and
            digest(BASE / 'stage') == manifest['setupSha256'] and digest(BASE / 'driver') == manifest['commandSha256'] and
            image_digest(BASE / 'image') == policy['toolImageSha256'] and
            digest(BASE / 'image/bin/codex') == integrity['entrypointSha256'] and
            measured_network(integrity['relayId'], profile) == integrity['networkSha256'] and
            (integrity['relayId'] is None) == (authorization is None), 'unapproved native configuration')
    if profile == PRIVATE_PROFILE:
        private_runtime(BASE / 'image')
    parent = Parent(cgroup)
    bridge = None
    try:
        if integrity['relayId'] is not None:
            trusted(BASE / 'bench_duplex.py')
            trusted(BASE / 'bench_model_http.py')
            from bench_duplex import Bridge
            bridge = Bridge(binding=journal.binding, trial_id=manifest['trialId'], mode='native',
                            network_sha256=integrity['networkSha256'], relay_id=integrity['relayId'],
                            bridge_id=str(uuid.uuid4()), relay=integrity['relay'], authorization=authorization,
                            deadline=deadline, on_break=cancelled.set, spool=journal.directory)
        return Trial(parent, manifest, policy, journal, deadline, cancelled, bridge).run()
    finally:
        if bridge:
            bridge.close()
        parent.close()
