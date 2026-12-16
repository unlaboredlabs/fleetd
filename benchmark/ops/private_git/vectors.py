"""Emit synthetic, unscored private Git Bench histories as canonical JSON Lines."""

import copy
import hashlib
import json
from pathlib import Path
from uuid import UUID


FIXTURE = json.loads(Path(__file__).with_name('synthetic.json').read_bytes())
ASSIGNMENT = FIXTURE['assignment']


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False) + '\n'


def digest(value):
    return hashlib.sha256(canonical(value).encode('ascii')).hexdigest()


def uid(index):
    return str(UUID(int=index, version=4))


def squash(tree, base):
    person = 'Offline Bench <bench@example.invalid> 946684800 +0000'
    commit = (f'tree {tree}\nparent {base}\nauthor {person}\ncommitter {person}\n\n'
              'Offline Bench submission\n\nVerified offline trial revision.\n').encode('ascii')
    return hashlib.sha1(f'commit {len(commit)}\0'.encode('ascii') + commit).hexdigest()


def history(count, case):
    fault = case
    rows = []
    qa = []
    branch = ASSIGNMENT['branch']
    writer = 'refs/heads/' + branch
    main = 'refs/heads/main'
    base = ASSIGNMENT['base']
    base_tree = ASSIGNMENT['baseTree']
    staged = digest('root tree')
    refs = {main: base, 'refs/tags/snapshot': base}
    submission = 1
    prior = pr = prompt = None

    def clock():
        return 1900000000000 + len(rows) * 1000

    def emit(event, **data):
        row = dict(seq=len(rows) + 1, previous=digest(rows[-1]) if rows else None, atMs=clock(),
                   identitySha256=digest(ASSIGNMENT), policySha256=ASSIGNMENT['policySha256'],
                   submission=submission, event=event, data=copy.deepcopy(data))
        if event == 'mirrorVerified' and fault == 'policy-drift':
            row['policySha256'] = digest('changed')
        if event == 'mirrorVerified' and fault == 'foreign-identity':
            row['identitySha256'] = digest(dict(ASSIGNMENT, repositoryId=8))
        rows.append(row)
        return digest(row)

    def effect(op, **args):
        actor = {'provision': 'bootstrap', 'destroy': 'retirement'}.get(op, 'publisher')
        intent = emit('intent', actor=actor, op=op, args=args)
        ack = None if fault == 'missing-ack' and op == 'open' else emit('ack', intentSha256=intent)
        times = {}
        if op == 'merge':
            times = dict(casAtMs=clock() - 600, ledgerAtMs=clock() - 300)
            if fault == 'inverted-instants':
                times['casAtMs'] = clock() - 100
        emit('result', intentSha256=intent, ackSha256=ack, ok=True, refs=refs, pr=pr, **times)
        return times

    def dispatch(index, writing, head, tree_digest):
        session = 1 if writing else index
        task = f'T{session}'
        identity = dict(taskId=task, attempt=index if writing else 1, sessionId=f's{session}',
                        generation=uid(100 + session), dispatchId=uid(index), runId=f'run-{index}', alias=None)
        plan = dict(**identity, trialId='trial', projectId='demo', repoId='repo', role='worker',
                    writer=writing, review=not writing, head=head, treeDigest=tree_digest)
        emit('launchIntent', dispatch=plan, argsSha256=digest(['app-server']), listenerPort=12000 + index,
             nodeConfigSha256=digest(['node', index]), configSha256=digest(['config', index]))
        delivery = writing and submission > 1 and revision == 1
        text = prompt if delivery and prompt else f'Synthetic input {index}'
        if delivery and fault == 'wrong-input':
            text += ' '
        payload = digest([dict(type='text', text=text, text_elements=[])])
        emit('sendIntent', dispatch=plan, inputSha256=payload)
        if delivery:
            emit('repairDelivered', gradeSha256=prior, dispatchId=identity['dispatchId'],
                 promptSha256=hashlib.sha256(text.encode()).hexdigest())
        return dict(**identity, inputSha256=payload, threadId=uid(200 + session), requestId=3, turnId=uid(300 + index))

    emit('policy', inventory=FIXTURE['inventory'])
    effect('provision')
    for submission in range(1, count + 1):
        deadline = ASSIGNMENT['deadlineMs']
        if submission == 2 and fault == 'clock-reset':
            deadline += 60000
        if submission == 2 and fault == 'wrong-base':
            base = ASSIGNMENT['base']
        emit('submissionStart', base=base, baseTree=base_tree, branch=branch, deadlineMs=deadline, priorGradeSha256=prior)
        emit('mirrorVerified')
        pull = f'refs/pull/{submission}/head'
        change = f'X{submission}'
        previous = pr = None
        chain = []
        for revision in range(1, 3 if submission == 1 else 2):
            index = 2 * revision - 1 if submission == 1 else 2 * submission + 1
            turn = dispatch(index, True, previous or base, staged)
            head = digest(['commit', index])[:40]
            staged = digest(['tree', index])
            output = dict(head=head, tree=staged[:40], treeDigest=staged, metadataSha256=digest(['metadata', index]))
            seal = {key: turn[key] for key in ('taskId', 'attempt', 'sessionId', 'generation', 'runId', 'alias')}
            seal.update(output, dispatch=turn['dispatchId'], previous=previous, revision=revision, checks='not-configured')
            emit('revisionIntent', seal=seal, turn=turn, branch=branch, number=submission if previous else 0)
            old = refs.get(writer)
            refs[writer] = head
            if pr:
                pr['head'] = refs[pull] = head
            effect('push', branch=branch, revision=revision, old=None if fault == 'stale-lease' else old, head=head)
            if not previous:
                emit('pullIntent', revision=revision, branch=branch, head=head)
                refs[pull] = head
                pr = dict(number=submission, submission=submission, repositoryId=7, branch=branch, base=base,
                          head=head, title='Offline Bench submission', body='Verified offline trial revision.',
                          draft=False, state='open', merged=None)
                if fault == 'foreign-ref':
                    refs['refs/heads/extra'] = head
                effect('open', branch=branch, head=head)
                if fault == 'second-open-pr':
                    emit('pullIntent', revision=revision, branch=branch, head=head)
            published = dict(**output, branch=branch, number=submission)
            emit('revisionVerified', **published, revision=revision)
            review = dispatch(index + 1, False, head, staged)
            blocked = submission == revision == 1
            accepted = dict(revision=revision, number=submission, changeId=change, patchId=digest(['patch', index])[:40],
                            head=previous if fault == 'stale-approval' and previous else head, round=revision,
                            reportId=index, callId=f'cli-42-{uid(400 + index)}', turn=review,
                            verdictSha256=digest(['verdict', index]), disposition='blocked' if blocked else 'approved')
            emit('reviewAccepted', **accepted)
            chain.append(dict(revision=revision, head=head, dispatch=seal['dispatch'], reportIds=[index]))
            previous = head
        merge = dict(**published, method='squash', chain=chain)
        emit('mergeIntent', **merge)
        if fault == 'late-blocker':
            emit('reviewAccepted', **dict(accepted, disposition='blocked', reportId=99))
        if fault == 'cancellation':
            emit('cancelled')
        merged = refs[main] = squash(output['tree'], base)
        if fault != 'split-merge':
            pr.update(state='closed', merged=merged, base=merged)
        times = effect('merge', number=submission, head=head, base=base, method='squash')
        times['resultAckAtMs'] = clock() - 500
        emit('mergeVerified', **merge, merged=merged, parents=[base])
        emit('fence', writesStopped=True)
        cumulative = digest([ASSIGNMENT['base'], merged])
        landed = emit('landed', number=submission, changeId=change, merged=merged, parents=[base],
                      tree=output['tree'], treeDigest=staged, refs=refs, pr=pr, **times, readbackAtMs=clock(),
                      gitlinksSha256=hashlib.sha256(b'').hexdigest(), changeSha256=cumulative)
        passed = submission == count
        decision, reason = ('pass' if passed else 'repairable'), None
        if submission == 4 and case in ('failed-fourth', 'fifth-submission'):
            decision, reason, passed = 'terminal', 'exhausted', False
        if case == 'unknown-grade':
            decision, reason, passed = 'terminal', 'unavailable', None
        if case in ('unavailable-false', 'loss-false'):
            decision, reason, passed = 'terminal', case.split('-')[0], False
        if case == 'terminal-continuation' and submission == 1:
            decision, reason, passed = 'terminal', 'unusable', False
        failures, blockers = [], []
        prompt = None
        if decision == 'repairable':
            failures = ['hidden', 'ci']
            if case == 'judge-without-blockers':
                failures.append('judge')
            if case == 'blockers-without-judge':
                blockers = ['Synthetic blocker']
            if case == 'unicode-repair':
                failures.append('judge')
                blockers = ['Ligne 1\nRe\u0301parer \U0001f9ea', '確認']
            prompt = (FIXTURE['originalPrompt'] + '\nRepair this submission. Failed gates: ' + ', '.join(failures)
                      + '\n' + '\n'.join(blockers))
        feedback = dict(failedGates=failures, blockers=blockers)
        grade = dict(number=submission, merged=merged, tree=output['tree'], changeSha256=cumulative,
                     landedSha256=digest('other') if fault == 'grade-mismatch' else landed, passed=passed,
                     decision=decision, reason=reason, feedback=feedback, gradedAtMs=clock() - 300,
                     commonPassAtMs=clock() - 500 if passed else None,
                     nextPromptSha256=hashlib.sha256(prompt.encode()).hexdigest() if prompt else None)
        qa.append(dict(identitySha256=digest(ASSIGNMENT), submission=submission, **copy.deepcopy(grade)))
        if fault == 'extra-feedback':
            feedback['hint'] = 'Synthetic hint'
        if fault == 'changed-feedback':
            feedback['failedGates'] = ['ci']
        prior = emit('grade', sourceSha256=digest(qa[-1]), **grade)
        base, base_tree = merged, output['tree']
    emit('export', evidenceSha256=digest('evidence'), snapshotSha256=digest('snapshots'))
    refs, pr = {}, None
    effect('destroy')
    emit('retirement', revoked=True, routesStopped=True, destroyed=True, copiesSha256=digest('copies'))
    if fault != 'missing-closeout':
        emit('closeout', checkpointSha256=digest('checkpoint'), usageSha256=digest('usage'),
             historySha256=digest('history'), lateEffects=[])
    if fault == 'late-effect':
        effect('push', branch=branch, revision=3, old=head, head=digest('late')[:40])
    return dict(qa=qa, events=rows)


if __name__ == '__main__':
    for case, count in [('complete-1', 1), ('complete-2', 2), ('complete-4', 4), ('failed-fourth', 4),
                        ('unicode-repair', 2), ('unknown-grade', 1)]:
        print(canonical(dict(synthetic=True, case=case, expected='complete', **history(count, case))), end='')
    for fault in ('foreign-identity', 'foreign-ref', 'stale-lease', 'second-open-pr', 'missing-ack', 'policy-drift',
                  'extra-feedback', 'stale-approval', 'late-blocker', 'split-merge', 'cancellation', 'missing-closeout',
                  'late-effect', 'fifth-submission', 'clock-reset', 'wrong-base', 'grade-mismatch', 'inverted-instants',
                  'changed-feedback', 'wrong-input', 'terminal-continuation', 'judge-without-blockers',
                  'blockers-without-judge', 'unavailable-false', 'loss-false'):
        serial = ('clock-reset', 'wrong-base', 'extra-feedback', 'changed-feedback', 'wrong-input', 'terminal-continuation',
                  'judge-without-blockers', 'blockers-without-judge')
        count = 5 if fault == 'fifth-submission' else 2 if fault in serial else 1
        print(canonical(dict(synthetic=True, case=fault, expected='hold', **history(count, fault))), end='')
