"""Protected v8 handoff. No controller channel enters the workload."""

import asyncio
from hashlib import sha256
import os
from pathlib import Path
import re
import select
import stat
import sys

from bench_duplex import Bridge
from bench_lifecycle_linux import MAX_EVIDENCE
from bench_model_http import parse
from bench_native_linux import EvidenceLimit, empty, require, service


MAX_PATCH = 64 << 20


class RoundBridge(Bridge):
    def _call(self, operation, *args):
        if self.cancelled.is_set() or self.loop.is_closed():
            raise TimeoutError('lifecycle bridge interrupted')
        future = asyncio.run_coroutine_threadsafe(self._guard(operation(*args)), self.loop)
        while True:
            if self.cancelled.is_set():
                future.cancel()
                raise TimeoutError('lifecycle bridge interrupted')
            try:
                return future.result(timeout=.05)
            except TimeoutError:
                if future.done():
                    return future.result()


class Attempt:
    def __init__(self, number, checkout, prompt):
        self.number, self.checkout, self.prompt = number, checkout, prompt
        self.prompt_digest = sha256(prompt).hexdigest()
        self.stdout, self.stderr = bytearray(), bytearray()


def revision(trial, account, root, base):
    leaf = trial.parent.path / 'gate'
    command = [sys.executable, '-I', root / 'bench_lifecycle_revision.py', base]
    child = service(leaf, account, Path('/'), command, True, trial.check)
    try:
        child.stdin.close()
        data = bytearray()
        with child.stdout:
            while True:
                trial.check()
                if select.select([child.stdout], [], [], .05)[0]:
                    chunk = os.read(child.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    data.extend(chunk)
                    if len(data) > MAX_PATCH + 41:
                        raise EvidenceLimit('round patch overflow', 'patchBytes', MAX_PATCH, len(data) - 41, 'patch')
        while child.poll() is None:
            trial.check()
            trial.cancelled.wait(.025)
        require(child.returncode == 0 and empty(leaf) and re.fullmatch(b'[a-f0-9]{40}\n', data[:41]),
                'incomplete round revision')
        return data[:40].decode(), data[41:]
    finally:
        if child.poll() is None:
            (leaf / 'cgroup.kill').write_text('1')
            child.wait(timeout=1)


def read_private(path, limit, slot=None):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:
        info = os.fstat(source.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1 and
                not info.st_mode & 0o022, 'invalid private round file')
        if slot and info.st_size > limit:
            raise EvidenceLimit('invalid private round file', 'evidenceBytes', limit, info.st_size, slot)
        require(info.st_size <= limit, 'invalid private round file')
        data = source.read(limit + 1)
        require(len(data) == info.st_size, 'changed private round file')
        return data


def evidence(trial, prefix, attempt, patch, bearers):
    journal = trial.journal
    start, exit_line = (read_private(journal.directory / f'bench.{seq}', 65536)
                        for seq in (journal.seq - 1, journal.seq))
    require(sha256(exit_line).hexdigest() == journal.digest and
            sha256(start).hexdigest() == parse(exit_line.decode())['previous'], 'changed round evidence')
    files = dict(patch=patch, stdout=attempt.stdout, stderr=attempt.stderr, driver=start + exit_line)
    pins = {}
    for slot in (*files, 'transcript', 'log'):
        trial.check()
        path = journal.directory / (prefix + slot)
        if slot in files:
            data = files[slot]
        else:
            try:
                data = read_private(path, MAX_EVIDENCE, slot)
            except FileNotFoundError:
                pins[slot] = None
                continue
        for token in bearers:
            trial.check()
            if slot in ('stdout', 'stderr'):
                data = data.replace(token, b'[REDACTED]')
            else:
                require(token not in data, 'unscrubbed round evidence')
        if slot in files:
            with path.open('xb') as target:
                target.write(data)
        pins[slot] = dict(bytes=len(data), sha256=sha256(data).hexdigest())
    return pins


def feedback(plan, checkpoint, answer):
    require(answer.keys() == checkpoint.keys() | {'decision', 'reason', 'failures', 'blockers', 'nextPromptSha256'}
            and all(answer[key] == value for key, value in checkpoint.items())
            and type(answer['seq']) is int and type(answer['round']) is int, 'wrong round checkpoint')
    decision, reason = answer['decision'], answer['reason']
    failures, blockers = answer['failures'], answer['blockers']
    last = checkpoint['round'] == len(plan['dispatches'])
    if decision != 'repairable':
        require(((decision == 'pass' and reason is None) or
                 (decision == 'terminal' and (reason in ('unusable', 'unavailable') or
                                              (reason == 'exhausted' and last)))) and
                failures == blockers == [] and answer['nextPromptSha256'] is None, 'invalid round stop')
        return None
    require(not last and reason is None and isinstance(failures, list) and failures and
            failures == [gate for gate in ('hidden', 'ci', 'judge') if gate in failures] and
            isinstance(blockers, list) and (not blockers or 'judge' in failures) and
            all(isinstance(text, str) and text.strip() and '\0' not in text for text in blockers),
            'invalid repair feedback')
    prompt = (plan['originalPrompt'] + '\nRepair this submission. Failed gates: ' + ', '.join(failures) +
              '\n' + '\n'.join(blockers)).encode()
    require(len(prompt) <= 1 << 20 and answer['nextPromptSha256'] == sha256(prompt).hexdigest(),
            'wrong repair prompt')
    return prompt


def decide(trial, identity, path):
    journal = trial.journal
    checkpoint = dict(binding=journal.binding, **identity, seq=journal.seq, digest=journal.digest)
    while True:
        trial.check()
        try:
            raw = read_private(path, 65536)
            break
        except FileNotFoundError:
            trial.cancelled.wait(.025)
    require(b'\n' not in raw and b'\r' not in raw, 'invalid decision framing')
    answer = parse(raw.decode())
    prompt = feedback(trial.plan, checkpoint, answer)
    trial.check()
    trial.barrier(dict(event='roundDecision', **identity, submissionSeq=journal.seq, submissionDigest=journal.digest,
                       decision=answer['decision'], reason=answer['reason'], decisionSha256=sha256(raw).hexdigest(),
                       nextPromptSha256=answer['nextPromptSha256']))
    return prompt


def run_rounds(trial, account, lock, root):
    plan, journal = trial.plan, trial.journal
    work = root / 'work'
    checkout = work.lstat()
    prompt = plan['originalPrompt'].encode()
    bearers = []
    for number, turn in enumerate(plan['dispatches'], 1):
        trial.check()
        require(os.path.samestat(checkout, work.lstat()), 'round checkout changed')
        attempt = Attempt(number, str(checkout.st_ino), prompt)
        prefix = f'round.{number}.'
        path = journal.directory / (prefix + 'decision')
        require(not os.path.lexists(path), 'premature round decision')
        code, token = trial.dispatch(turn, lock, attempt)
        bearers.append(token.encode())
        journal.wait(trial.deadline, trial.check)
        require(os.path.samestat(checkout, work.lstat()), 'round checkout changed')
        tree, patch = revision(trial, account, root, plan['base'])
        pins = evidence(trial, prefix, attempt, patch, bearers)
        identity = dict(trialId=plan['trialId'], sessionId=plan['sessionId'], dispatchId=turn['dispatchId'], round=number)
        trial.check()
        require(not os.path.lexists(path), 'premature round decision')
        trial.barrier(dict(event='roundSubmitted', **identity, base=plan['base'], tree=tree, **pins, exitCode=code))
        prompt = decide(trial, identity, path)
        if prompt is None:
            return
    raise ValueError('missing final round decision')
