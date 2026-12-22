"""One protected Codex host per dispatch. Only the observer speaks on the node channel."""

import hashlib
import json
import os
from pathlib import Path
import re
import select
import selectors
import socket
import stat
import struct
import time
import uuid

from bench_native_linux import boot_ms, group, launch, observe, require, stop


MODEL = 'gpt-6.3-astra'
EFFORT = 'medium'
MAX_FRAME = 16 << 20
RESUME = {'threadId', 'excludeTurns', 'model', 'modelProvider', 'cwd', 'serviceTier', 'approvalPolicy',
          'approvalsReviewer', 'sandbox', 'config'}
MAX_REVIEW = 256 << 10


def encoded(value):
    return json.dumps(value, separators=(',', ':'), sort_keys=True, allow_nan=False).encode() + b'\n'


def sha(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def text(value, limit):
    return type(value) is str and 0 < len(value) <= limit


def review(frame, assignment):
    require(assignment['review'] is True and assignment['role'] == 'worker' and assignment['taskId'] and
            set(frame) == {'t', 'threadId', 'id', 'cwd', 'call'} and frame['t'] == 'lead_call' and
            frame['threadId'] == assignment['sessionId'] and frame['cwd'] == '/work' and text(frame['id'], 128),
            'not this reviewer')
    call = frame['call']
    require(set(call) <= {'op', 'summary', 'findings', 'resolved'} and call['op'] == 'review_verdict' and
            text(call['summary'], 4000) and len(call['summary']) >= 40 and isinstance(call['findings'], list) and
            len(call['findings']) <= 50, 'not a review verdict')
    for finding in call['findings']:
        require(set(finding) <= {'severity', 'claim', 'path', 'line', 'endLine', 'evidence', 'outOfScope', 'repro'} and
                finding['severity'] in ('blocking', 'nonBlocking') and text(finding['claim'], 1000), 'invalid finding')
        for field in ('line', 'endLine'):
            if field in finding:
                require(type(finding[field]) is int and finding[field] > 0, 'invalid line')
        for field, limit in [('path', 500), ('evidence', 4000)]:
            require(field not in finding or text(finding[field], limit), 'invalid finding text')
        require(type(finding.get('outOfScope', False)) is bool, 'invalid scope')
        if 'repro' in finding:
            repro = finding['repro']
            require(set(repro) <= {'command', 'output', 'test'} and text(repro['command'], 2000) and
                    text(repro['output'], 4000) and ('test' not in repro or text(repro['test'], 8000)), 'invalid repro')
    resolved = call.get('resolved', [])
    require(isinstance(resolved, list) and len(resolved) <= 5000, 'invalid resolutions')
    for item in resolved:
        require(set(item) <= {'id', 'status', 'why'} and text(item['id'], 40) and
                item['status'] in ('fixed', 'open', 'note') and ('why' not in item or text(item['why'], 1000)),
                'invalid resolution')
    return dict(frame, id=f'cli-{os.getpid()}-{uuid.uuid4()}')


def broker_call(peer, assignment, uid, leaf):
    pid, user, _ = struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    require(user == uid and pid > 1, 'not a workload peer')
    handle = os.pidfd_open(pid)
    try:
        require(group(pid) == leaf, 'wrong leaf')
        peer.settimeout(2)
        with peer.makefile('rb') as stream:
            frame = stream.readline(MAX_REVIEW + 2)
        require(frame.endswith(b'\n') and len(frame) <= MAX_REVIEW + 1, 'invalid broker frame')
        original = json.loads(frame)
        message = review(original, assignment)
        require(group(pid) == leaf and Path(f'/proc/{pid}').stat().st_uid == uid and
                not select.select([handle], [], [], 0)[0], 'stale peer')
        return original['id'], message
    finally:
        os.close(handle)


def failure(error):
    """What Codex says a turn failed of: its kind of error, and the HTTP status where it has one."""
    info = error.get('codexErrorInfo') if type(error) is dict else None
    kind, detail = next(iter(info.items())) if type(info) is dict and len(info) == 1 else (info, None)
    status = detail.get('httpStatusCode') if type(detail) is dict else None
    return dict(kind=kind if text(kind, 64) else None, status=status if type(status) is int else None)


class Witness:
    def __init__(self, assignment, resumes=None):
        self.assignment = assignment
        self.resumes = resumes
        self.request = self.thread = self.turn = None

    def sending(self, message):
        method = message.get('method')
        require(method in (None, 'initialize', 'initialized', 'thread/resume' if self.resumes else 'thread/start', 'turn/start', 'turn/interrupt'),
                'unsupported Codex method')
        if method == 'turn/start':
            params = message['params']
            require(self.request is None and type(message['id']) is int and text(params['threadId'], 256) and
                    params['clientUserMessageId'] == (self.assignment['alias'] or self.assignment['runId']) and
                    self.resumes in (None, params['threadId']) and params['effort'] == EFFORT and params['input'], 'unbound turn')
            self.thread = params['threadId']
            self.request = message['id']
            self.input = params['input']
            self.input_digest = sha(self.input)

    def received(self, message):
        if 'method' not in message and self.request is not None and message.get('id') == self.request:
            require(not self.turn and type(message['id']) is int and 'error' not in message, 'failed or repeated turn')
            turn = message['result']['turn']['id']
            require(text(turn, 256) and turn.strip(), 'no accepted turn ID')
            self.turn = turn
            return dict(event='turnAccepted', threadId=self.thread, requestId=self.request, turnId=turn,
                        inputSha256=self.input_digest)
        if message.get('method') == 'turn/completed':
            params = message['params']
            require(self.turn and params['threadId'] == self.thread and params['turn']['id'] == self.turn,
                    'unwitnessed completion')
            status = params['turn']['status']
            return dict(event='turnCompleted', turnId=self.turn, status=status,
                        **(dict(error=failure(params['turn'].get('error'))) if status == 'failed' else {}))


def exchange(trial, connection, process, server, assignment, leaf, plan, identity, recheck, provider):
    dispatch = assignment['dispatchId']
    resumes = trial.turns[dispatch].get('resumes')
    witness = Witness(assignment, resumes)
    planned = configured = None
    pending = None
    buffers = {connection: b'', process.stdout: b''}

    def send(**frame):
        connection.sendall(encoded(dict(frame, dispatchId=dispatch)))

    with selectors.DefaultSelector() as selector:
        for source in (*buffers, server):
            selector.register(source, selectors.EVENT_READ)
        send(pid=identity['pid'])
        try:
            while True:
                trial.check()
                for key, _ in selector.select(max(0, trial.deadline - time.monotonic())):
                    source = key.fileobj
                    if source is server:
                        peer, _ = server.accept()
                        try:
                            require(witness.turn and pending is None, 'broker not accepting calls')
                            original, message = broker_call(peer, assignment, plan['uid'], leaf)
                        except (OSError, ValueError, TypeError, KeyError):
                            peer.close()
                            continue
                        trial.check()
                        trial.emit(dict(identity, event='reviewSubmitted', turnId=witness.turn,
                                        callId=message['id']), durable=True)
                        send(broker=message)
                        pending = (peer, original, message['id'])
                        continue
                    part = os.read(source.fileno(), 65536)
                    read = boot_ms()
                    require(part, 'protected dispatch interrupted')
                    buffers[source] += part
                    require(len(buffers[source]) <= MAX_FRAME, 'oversized protocol frame')
                    while b'\n' in buffers[source]:
                        line, buffers[source] = buffers[source].split(b'\n', 1)
                        packet = json.loads(line)
                        trial.check()
                        if source is connection:
                            require(dispatch in trial.ready, 'send before durable ready')
                            if 'plannedInput' in packet:
                                require(planned is None and packet['plannedInput'], 'repeated or empty send plan')
                                planned = sha(packet['plannedInput'])
                                trial.pin('sendIntent', identity, inputSha256=planned)
                                continue
                            require(planned is not None, 'missing send plan')
                            if 'result' in packet:
                                require(pending and pending[2] == packet['result']['id'], 'unexpected broker response')
                                with pending[0] as peer:
                                    peer.sendall(encoded(dict(packet['result'], id=pending[1])))
                                pending = None
                                continue
                            message = packet['rpc']
                            if message.get('method') in ('thread/start', 'thread/resume'):
                                params = message['params']
                                if resumes:
                                    require(params.keys() == RESUME and params['threadId'] == resumes and
                                            params['excludeTurns'] is True, 'different Codex thread')
                                else:
                                    require(params['allowProviderModelFallback'] is False, 'wrong Codex assignment')
                                require(configured is None and params['config'] == assignment['config'] and
                                        params['model'] == MODEL and params['modelProvider'] == 'fleetd' and
                                        params['cwd'] == '/work' and params['approvalPolicy'] == 'untrusted' and
                                        params['approvalsReviewer'] == 'user' and params['config']['web_search'] == 'disabled'
                                        and params['serviceTier'] is None
                                        and params['config']['mcp_servers'] == assignment['config']['mcp_servers']
                                        and params['config']['shell_environment_policy'] == dict(inherit='all', exclude=['BENCH_MODEL'])
                                        and params['config']['agents'] == dict(enabled=False)
                                        and all(value is False for value in params['config']['features'].values()),
                                        'wrong Codex assignment')
                                node_config = sha(params['config'])
                                params['config']['model_providers'] = {'fleetd': provider}
                                configured = sha(params['config'])
                                require(configured == identity['configSha256'], 'different thread config')
                                trial.emit(dict(identity, event='threadConfig', configSha256=configured,
                                                nodeConfigSha256=node_config, listenerPort=identity['listenerPort']))
                            if message.get('method') == 'turn/start':
                                require(configured and sha(message['params']['input']) == planned, 'different turn input')
                                recheck()
                            witness.sending(message)
                            data = memoryview(encoded(message))
                            while data:
                                written = process.stdin.write(data)
                                require(written, 'harness input closed')
                                data = data[written:]
                        else:
                            event = witness.received(packet)
                            if event:
                                recheck()
                                if event['event'] == 'turnCompleted':
                                    require(not pending, 'unsettled broker call')
                                    return packet, event, read
                                trial.turns[dispatch]['thread'] = event['threadId']
                                trial.emit({**identity, **event}, accepted=witness.input)
                                witness.input = None
                            send(rpc=packet, **({'turnId': witness.turn} if event else {}))
        finally:
            if pending:
                pending[0].close()


class BranchGone(ValueError):
    """The writer renamed or deleted its assigned branch."""


def writer_head(work, task):
    """The commit the writer's branch names once its dispatch is gone, loose or packed. The folder is the workload's: no
    Git runs in it and no link in it is followed. BranchGone only when a whole repository has no such branch."""
    names = ('.git', 'refs', 'heads', 'fleetd', f'{task}-bench')
    ref = work.joinpath(*names)
    require(not any(folder.is_symlink() for folder in ref.parents if folder != work and folder.is_relative_to(work)), 'linked refs')
    require(all(stat.S_ISDIR(work.joinpath(*names[:depth]).lstat().st_mode) for depth in (1, 2, 3)), 'no repository')
    # A folder in its place holds branches named below it, never the branch itself.
    packed = not os.path.lexists(ref) or stat.S_ISDIR(ref.lstat().st_mode)
    if packed:
        ref = work / '.git/packed-refs'
        if not os.path.lexists(ref):
            raise BranchGone('no writer branch')
    with open(os.open(ref, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
        require(stat.S_ISREG(os.fstat(file.fileno()).st_mode), 'no plain ref')
        text = file.read(1 << 20)
        whole = not file.read(1)
    name = b' ' + '/'.join(names[1:]).encode() if packed else b''
    if packed and whole and not re.search(name + b'$', text, re.M):
        raise BranchGone('no writer branch')
    heads = re.findall(b'^([a-f0-9]{40})' + name + b'$', text, re.M)
    require(len(heads) == 1, 'no writer head')
    return heads[0].decode()


def complete(trial, assignment, identity, event, work):
    with trial.transport:
        trial.check()
        trial.emit({**identity, **event}, durable=assignment['writer'] or assignment['review'])
        if assignment['writer'] and event['status'] == 'completed':
            trial.revision('publish', identity, work)
    trial.turns[identity['dispatchId']]['status'] = event['status']
    trial.completed.add(identity['dispatchId'])


def host(trial, connection, assignment, identity, work, user):
    dispatch = identity['dispatchId']
    session = identity['sessionId']
    generation = identity['generation']
    continues = trial.turns[dispatch].get('continues')
    leaf = trial.parent.path / 'work' / dispatch
    broker = trial.runtime / f'{dispatch}.sock'
    require(assignment['model'] == MODEL and assignment['effort'] == EFFORT and
            assignment['role'] in ('lead', 'worker', 'assistant') and
            not (assignment['writer'] and assignment['review']), 'unsupported dispatch')
    plan = dict(uid=user, gid=user, root=str(trial.image), checkout=str(work), broker=str(broker),
                args=assignment['args'], sha256=trial.manifest['integrity']['entrypointSha256'], env={})
    servers = assignment['config']['mcp_servers']
    require(plan['args'] == trial.policy['args'] and set(servers) == {'fleetd'} and
            servers['fleetd']['args'] == ['agent-mcp', '--role', 'worker' if assignment['role'] == 'worker' else 'lead'] and
            servers['fleetd']['command'] == '/bin/fleetd' and servers['fleetd']['env'] ==
            dict(FLEETD_THREAD_ID=session, FLEETD_NODE_SOCK='/run/broker.sock'), 'unapproved Codex command')
    plan['store'] = str(trial.store(generation, user, kept=continues is not None))
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(str(broker))
        os.chown(broker, user, user)
        broker.chmod(0o600)
        server.listen(4)
        leaf.mkdir()
        provider = dict(name='fleetd', wire_api='responses', supports_websockets=False,
                        request_max_retries=0, stream_max_retries=0,
                        base_url='http://127.0.0.1:0/v1')
        process = event = None
        port = 0
        try:
            if trial.bridge:
                with trial.transport, trial.records:
                    trial.check()
                    seq = trial.emit(dict(event='modelAssigned', sessionId=session, dispatchId=dispatch,
                                          api='codex', model=MODEL, effort=EFFORT), durable=True)
                    listener = trial.parent.network(listener=True)
                    port = listener.getsockname()[1]
                    provider.update(env_key='BENCH_MODEL', base_url=f'http://127.0.0.1:{port}/v1')
                    plan['env']['BENCH_MODEL'] = trial.bridge.serve(listener, session, dispatch, 'codex', MODEL, seq)
            config = dict(assignment['config'], model_providers={'fleetd': provider})
            identity = dict(identity, configSha256=sha(config), listenerPort=port)
            trial.pin('launchIntent', identity, argsSha256=sha(plan['args']), configSha256=identity['configSha256'],
                      nodeConfigSha256=sha(assignment['config']), listenerPort=port,
                      **(dict(continues=continues) if continues else {}))
            with trial.admission:
                trial.check()
                process, pidfd, observed = launch(leaf, trial.parent.net, plan, trial.check)
            try:
                def recheck():
                    require(observe(observed['pid'], pidfd, leaf, trial.parent.net, plan, True) == observed,
                            'harness changed during handoff')
                identity = {**identity, **observed, 'entrypointSha256': plan['sha256']}
                trial.emit(dict(identity, event='harnessExec', argsSha256=sha(plan['args'])))
                trial.turns[dispatch]['state'] = 'exec'
                packet, event, read = exchange(trial, connection, process, server, assignment, leaf, plan, identity,
                                               recheck, provider)
            finally:
                os.close(pidfd)
                process.stdin.close()
                process.stdout.close()
        finally:
            broker.unlink(missing_ok=True)
            stop(leaf, trial.deadline)
            if process:
                process.wait(timeout=1)
            if event:
                trial.emit(dict(identity, event='turnEnded', turnId=event['turnId'], status=event['status'],
                                completedMs=read, goneMs=boot_ms()))
            if trial.bridge:
                with trial.transport:
                    if not trial.parent.fenced:
                        trial.bridge.revoke(session, dispatch)
        complete(trial, assignment, identity, event, work)
        failed = event['status'] == 'failed'
        if not failed:
            trial.release(generation)
        # Every call of this dispatch is over and counted, so no turn that may still finish is cut short.
        return dict(dispatchId=dispatch, rpc=packet, **(dict(spent=True) if failed and trial.bridge and trial.bridge.spent else {}))
