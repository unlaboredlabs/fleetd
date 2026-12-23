import hashlib
import json
import os
from pathlib import Path
import time


def encoded(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode()


JOURNAL_LIMITS = dict(journalLines=4096, lineBytes=65536, journalBytes=4 << 20)


class Journal:
    def __init__(self, binding, mode, directory=Path('.')):
        self.binding = binding
        self.mode = mode
        self.directory = directory
        self.seq = self.size = 0
        self.digest = None
        self.sealed = False
        self.coverage = 'unknown'
        self.broken = False
        self.failure = None

    def emit(self, record):
        if self.sealed or self.broken:
            raise ValueError('closed Bench journal')
        self.broken = True
        seq = self.seq + 1
        line = encoded(dict(binding=self.binding, seq=seq, previous=self.digest, record=record)) + b'\n'
        for kind, observed in dict(journalLines=seq, lineBytes=len(line), journalBytes=self.size + len(line)).items():
            if observed > JOURNAL_LIMITS[kind]:
                self.failure = dict(kind=kind, limit=JOURNAL_LIMITS[kind], observed=observed)
                raise ValueError('Bench journal overflow')
        pending = self.directory / 'bench.tmp'
        with pending.open('xb') as out:
            out.write(line)
        os.link(pending, self.directory / f'bench.{seq}')
        pending.unlink()
        self.digest = hashlib.sha256(line).hexdigest()
        self.seq = seq
        self.size += len(line)
        self.broken = False

    def wait(self, deadline, check):
        until = min(deadline, time.monotonic() + 20)
        while True:
            check()
            if time.monotonic() >= until:
                raise TimeoutError('missing durable Bench checkpoint')
            try:
                ack = json.loads((self.directory / 'bench.ack').read_bytes())
            except FileNotFoundError:
                ack = None
            if ack is not None:
                if type(ack['seq']) is not int or ack['seq'] > self.seq:
                    raise ValueError('invalid Bench cursor')
                if ack['seq'] == self.seq:
                    if ack['digest'] != self.digest:
                        raise ValueError('conflicting Bench checkpoint')
                    check()
                    return
            time.sleep(.025)

    def seal(self, cause, coverage, deadline, check):
        self.emit(dict(event='seal', mode=self.mode, cause=cause, coverage=coverage))
        self.broken = True
        self.wait(deadline, check)
        self.sealed = True
        self.broken = False
        self.coverage = coverage

    def checkpoint(self):
        return dict(seq=self.seq, digest=self.digest, count=self.seq, sealed=self.sealed,
                    coverage=self.coverage, mode=self.mode)


class GateJournal:
    def __init__(self, journal, projects):
        self.journal = journal
        self.projects = projects
        self.turns = {}
        self.seen = set()
        self.failed = False

    def accept(self, channel, record, deadline, check, stopping=False):
        event = record['event']
        try:
            self.observe(event, record)
            self.journal.emit(record)
            if stopping and event not in ('removed', 'retained', 'failed', 'aborted'):
                raise ValueError('Bench admission closed')
            if event == 'ready':
                self.journal.wait(deadline, check)
            channel.sendall(b'ok')
        except Exception:
            self.failed = True
            raise

    def observe(self, event, record):
        project = record['projectId']
        if self.projects[project] != dict(trialId=record['trialId'], repoId=record['repoId']):
            raise ValueError('wrong Bench trial')
        key = (project, record['sessionId'], record['generation'], record['path'])
        identity = (record['runId'], record['taskId'], record['attempt'], record['parentTaskId'])
        stage, current, pending = self.turns.get(key, (None, None, None))
        if event in ('failed', 'aborted'):
            self.failed = True
            return
        if event in ('retained', 'removed'):
            if stage != 'ready':
                self.failed = True
            self.turns.pop(key, None)
            return
        first_send = stage == 'verified' and pending is None and current[0] is None and identity[0] is not None
        if event == 'intent' and (stage in (None, 'ready') or first_send):
            self.turns[key] = ('intent', identity, None)
            return
        if identity != current:
            raise ValueError('wrong Bench turn')
        if event == 'check' and pending is None and stage in ('intent', 'verified'):
            request = record['request']
            reason = request['reason']
            expected = ('fresh', 'reuse', 'restore', 'takeover') if stage == 'intent' else ('handoff',)
            if reason in expected:
                self.turns[key] = (stage, identity, (reason, request['head']))
                return
        if event == 'verified' and pending == (record['reason'], record['head']):
            self.turns[key] = ('handoff' if stage == 'verified' else 'verified', identity, None)
            return
        if event == 'ready' and stage == 'handoff':
            self.seen.add(project)
            self.turns[key] = ('ready', identity, None)
            return
        raise ValueError('incomplete Bench turn')

    def complete(self):
        return not self.failed and not self.turns and self.seen == self.projects.keys()
