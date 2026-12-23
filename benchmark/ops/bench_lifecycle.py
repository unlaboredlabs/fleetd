"""Opt-in connected lifecycle profile for the protected staging supervisor only."""

from contextlib import suppress
import hashlib
from itertools import count
import json
import os
from pathlib import Path
import pwd
import re
import subprocess
import time
import uuid

from bench_duplex import Bridge
from bench_lifecycle_linux import ENTRY, launch
from bench_model_http import NATIVE, parse
from bench_native_linux import (Parent, boot_ms, digest, export_store, image_digest, leave_store, require, service,
                                session_store, stop, trusted)


PROFILE = 'connected-lifecycle-v1'
ROUNDS = 'connected-lifecycle-rounds-v1'
ROUND_MODULES = ('bench_lifecycle_rounds.py', 'bench_lifecycle_revision.py')
BASE = Path('/usr/lib/fleetd-bench')
IMAGE = BASE / 'image'
WORK = BASE / 'work'
MODULES = ('bench_lifecycle.py', 'bench_lifecycle_linux.py', 'bench_native_linux.py',
           'bench_duplex.py', 'bench_model_http.py')


def sha(value):
    raw = json.dumps(value, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode()
    return hashlib.sha256(raw).hexdigest()


def measured_network(relay_id, profile=PROFILE):
    modules = MODULES + ROUND_MODULES if profile == ROUNDS else MODULES
    return sha(dict(profile=profile, relayId=relay_id, interfaces=['lo'],
                    code={name: digest(BASE / name) for name in modules}))


def arguments(args):
    return isinstance(args, list) and all(isinstance(arg, str) and '\0' not in arg for arg in args)


def approve(manifest, plan):
    integrity = manifest['integrity']
    require(manifest['mode'] == 'lifecycle' and manifest['projects'] == [] and
            not {'runtime', 'gateSha256', 'nodeSha256', 'policySha256', 'verifierSha256'}.intersection(manifest) and
            isinstance(integrity['relayId'], str) and integrity['relayId'] and integrity['relay'],
            'connected lifecycle manifest required')
    dynamic = plan['profile'] == ROUNDS
    fields = {'profile', 'trialId', 'uid', 'sessionId', 'api', 'model', 'effort', 'dispatches'}
    if dynamic:
        fields.update(('base', 'args', 'originalPrompt', 'patchFormat', 'promptTemplate'))
        require(re.fullmatch('[a-f0-9]{40}', plan['base']) and arguments(plan['args']) and
                plan['patchFormat'] == 'git-binary-v1' and plan['promptTemplate'] == 'repair-v1' and
                isinstance(plan['originalPrompt'], str) and '\0' not in plan['originalPrompt'] and
                0 < len(plan['originalPrompt'].encode()) <= 1 << 20, 'invalid round plan')
    require(sha(plan) == manifest['commandSha256'] and plan.keys() == fields and
            plan['profile'] in (PROFILE, ROUNDS) and plan['trialId'] == manifest['trialId'] and
            isinstance(plan['sessionId'], str) and plan['sessionId'] and type(plan['uid']) is int and plan['uid'] > 0 and
            plan['api'] in ('chat', 'codex') and (plan['model'], plan['effort']) == NATIVE[1:] and
            isinstance(plan['dispatches'], list) and plan['dispatches'], 'unapproved lifecycle command')
    seen = set()
    for turn in plan['dispatches']:
        dispatch = turn['dispatchId']
        require(turn.keys() == ({'dispatchId', 'kind'} if dynamic else {'dispatchId', 'kind', 'args'}) and
                str(uuid.UUID(dispatch)) == dispatch and
                dispatch not in seen and turn['kind'] == ('repair' if seen else 'first') and
                (dynamic or arguments(turn['args'])),
                'invalid lifecycle dispatch')
        seen.add(dispatch)


class Trial:
    def __init__(self, parent, manifest, plan, journal, deadline, cancelled, bridge):
        self.parent, self.manifest, self.plan = parent, manifest, plan
        self.journal, self.deadline, self.cancelled, self.bridge = journal, deadline, cancelled, bridge
        self.made = count(1)

    def budget(self):
        if self.cancelled.is_set() or time.monotonic() >= self.deadline:
            raise TimeoutError('lifecycle trial interrupted')
        self.parent.confirm()

    def check(self):
        self.budget()
        self.bridge.check()

    def barrier(self, record):
        self.journal.emit(record)
        self.journal.wait(self.deadline, self.check)
        return self.journal.seq

    def stage(self, account):
        self.budget()
        child = service(self.parent.path / 'stage', account, Path('/'), [BASE / 'stage'], False, self.budget)
        while child.poll() is None:
            self.budget()
            self.cancelled.wait(.05)
        require(child.returncode == 0, 'lifecycle stage failed')
        stop(self.parent.path / 'stage', self.deadline)
        info = WORK.lstat()
        require(WORK.resolve(strict=True) == WORK and WORK.is_dir() and info.st_uid == account.pw_uid and
                info.st_gid == self.plan['uid'] and info.st_mode & 0o7777 == 0o2770, 'unprotected lifecycle checkout')
        self.journal.emit(dict(event='setup', outcome='succeeded'))

    def store(self, dispatch):
        """A home and /tmp that outlive the tool, when its files are exported. Without one it has its own, as ever."""
        store = export_store(f'session-{next(self.made)}.{dispatch}')
        try:
            if store:
                session_store(store, self.plan['uid'], self.plan['uid'])
            return store
        except (OSError, subprocess.SubprocessError):
            return None

    def dispatch(self, turn, lock, attempt=None):
        self.check()
        session, dispatch, api = self.plan['sessionId'], turn['dispatchId'], self.plan['api']
        leaf = self.parent.path / 'work' / dispatch
        leaf.mkdir()
        seq = self.barrier(dict(event='modelAssigned', sessionId=session, dispatchId=dispatch,
                                api=api, model=self.plan['model'], effort=self.plan['effort']))
        listener = self.parent.network(listener=True)
        url = f'http://127.0.0.1:{listener.getsockname()[1]}/v1'
        token = self.bridge.serve(listener, session, dispatch, api, self.plan['model'], seq)
        integrity = self.manifest['integrity']
        plan = dict(uid=self.plan['uid'], gid=self.plan['uid'], root=str(IMAGE), checkout=str(WORK),
                    args=self.plan['args'] if attempt else turn['args'], sha256=integrity['entrypointSha256'],
                    env=dict(OPENAI_BASE_URL=url, OPENAI_API_KEY=token))
        identity = dict(sessionId=session, dispatchId=dispatch, kind=turn['kind'])

        def started(observed):
            self.check()
            require('pid' not in identity and observed.keys() == {'pid', 'startTicks', 'uid', 'leaf', 'mountNsIno',
                    'pidNsIno', 'netnsIno', 'checkoutIno', 'argvSha256'} and
                    observed['leaf'] == dispatch and observed['uid'] == plan['uid'] and
                    observed['netnsIno'] == lock['scope']['netnsIno'], 'unexpected lifecycle witness')
            identity.update(pid=observed.pop('pid'), startTicks=observed.pop('startTicks'))
            argv = observed.pop('argvSha256')
            extra = {}
            if attempt:
                require(observed['checkoutIno'] == attempt.checkout, 'different round checkout')
                extra = dict(round=attempt.number, promptSha256=attempt.prompt_digest)
            self.journal.emit(dict(event='commandStarted', **identity, **lock, **observed,
                                   commandSha256=self.manifest['commandSha256'], entrypointSha256=plan['sha256'],
                                   imageSha256=integrity['imageSha256'], argvSha256=argv, **extra))

        self.check()
        launch_args = (leaf, self.parent.net, plan, self.check, started)
        store = self.store(dispatch)
        if store:
            plan['store'] = str(store)
        try:
            code = launch(*launch_args, attempt=attempt) if attempt else launch(*launch_args)
            gone = boot_ms()
        finally:
            if store:
                with suppress(OSError, subprocess.SubprocessError):
                    leave_store(store)
        require('pid' in identity and type(code) is int and 0 <= code <= 255, 'missing lifecycle exec or exit')
        self.journal.emit(dict(event='commandExited', **identity, exitCode=code, processesGone=True,
                               goneMs=gone))
        self.bridge.revoke(session, dispatch)
        return code, token

    def run(self, account):
        self.stage(account)
        self.budget()
        integrity = self.manifest['integrity']
        ready = self.bridge.ready(self.parent.scope)
        require(ready['relayId'] == integrity['relayId'], 'different relay')
        lock = dict(trialId=self.manifest['trialId'], mode='lifecycle', scope=self.parent.scope,
                    networkSha256=integrity['networkSha256'], relayId=ready['relayId'],
                    bridgeId=ready['bridgeId'], intervalId=ready['intervalId'])
        self.bridge.activate(self.barrier(dict(lock, attestation=ready['attestation'], event='networkLocked')))
        if self.plan['profile'] == ROUNDS:
            from bench_lifecycle_rounds import run_rounds
            run_rounds(self, account, lock, BASE)
        else:
            for turn in self.plan['dispatches']:
                self.dispatch(turn, lock)
        self.check()
        self.parent.fenced = True
        self.journal.emit(dict(lock, event='fence'))
        self.bridge.fence()
        stop(self.parent.path, self.deadline)
        self.journal.emit(dict(lock, event='stop'))
        self.parent.prove_empty()
        drained = self.bridge.drain(self.barrier(dict(lock, event='empty', populated=0)))
        require(all(drained[key] == lock[key] for key in ('relayId', 'bridgeId', 'intervalId')), 'interval changed')
        self.journal.emit(dict(lock, attestation=drained['attestation'], event='networkDrained'))
        self.parent.prove_empty()
        self.budget()
        self.journal.seal('exit', 'complete', self.deadline, self.budget)
        return self.journal.checkpoint()


def run_lifecycle(cgroup, manifest, journal, deadline, cancelled, authorization):
    require(os.geteuid() == 0 and Path(__file__).resolve() == BASE / 'bench_lifecycle.py' and
            int(Path('/proc/sys/kernel/yama/ptrace_scope').read_text()) >= 1 and
            0 < deadline - time.monotonic() <= manifest['timeoutSec'] and not cancelled.is_set() and authorization,
            'fresh protected lifecycle allocation required')
    trusted(journal.directory)
    require(journal.mode == 'lifecycle' and journal.seq == 0 and journal.directory.is_absolute() and
            not journal.directory.stat().st_mode & 0o077 and sha(manifest) == journal.binding['manifestSha256'],
            'wrong lifecycle journal or binding')
    for name in (*MODULES, 'command.json', 'stage', 'image', 'image/bin/tool'):
        trusted(BASE / name)
    for target in ('dev/null', 'dev/random', 'dev/urandom', 'dev/zero', 'work', 'tmp', 'home', 'proc'):
        trusted(IMAGE / target)
    plan = parse((BASE / 'command.json').read_text(encoding='utf-8'))
    approve(manifest, plan)
    if plan['profile'] == ROUNDS:
        for name in (*ROUND_MODULES, 'base.git', 'base.git/objects'):
            trusted(BASE / name)
    account = pwd.getpwnam('fleetd-qa')
    integrity = manifest['integrity']
    require(0 not in (account.pw_uid, account.pw_gid) and plan['uid'] not in (account.pw_uid, account.pw_gid) and
            digest(BASE / 'stage') == manifest['setupSha256'] and image_digest(IMAGE) == integrity['imageSha256'] and
            digest(IMAGE / ENTRY[1:]) == integrity['entrypointSha256'] and
            measured_network(integrity['relayId'], plan['profile']) == integrity['networkSha256'],
            'unapproved lifecycle staging')
    return supervise(Parent(cgroup), manifest, plan, journal, deadline, cancelled, authorization, account)


def supervise(parent, manifest, plan, journal, deadline, cancelled, authorization, account):
    integrity = manifest['integrity']
    bridge = None
    try:
        factory = Bridge
        if plan['profile'] == ROUNDS:
            from bench_lifecycle_rounds import RoundBridge
            factory = RoundBridge
        bridge = factory(binding=journal.binding, trial_id=manifest['trialId'], mode='lifecycle',
                         network_sha256=integrity['networkSha256'], relay_id=integrity['relayId'],
                         bridge_id=str(uuid.uuid4()), relay=integrity['relay'], authorization=authorization,
                         deadline=deadline, on_break=cancelled.set, spool=journal.directory,
                         lifecycle={plan['sessionId']: plan['api']})
        if plan['profile'] == ROUNDS:
            bridge.cancelled = cancelled
        return Trial(parent, manifest, plan, journal, deadline, cancelled, bridge).run(account)
    finally:
        try:
            parent.fenced = True
            parent.confirm()
            (parent.path / 'cgroup.kill').write_text('1')
        finally:
            if bridge:
                bridge.close()
            parent.close()
