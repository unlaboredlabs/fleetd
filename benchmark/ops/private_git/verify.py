"""Offline replay of the synthetic qualification projections, never live evidence."""

import hashlib
import json
import sys
from pathlib import Path


PINS = json.loads(Path(__file__).with_name('synthetic.json').read_bytes())
TIPS = {
    '9fa0fc01df3848638de60f6bb01fcf00048e3d651d4823267a66937766cc78e7',
    '2ebbd5538d134eeb1bceb5b198324ad727f5ec06168f0659962d52b4da93e3c5',
    '9513e2e904478a48cbabd6d075e7dd29b3a588fb2ba1b1a1be420689523a9f8e',
    '08ef3a46deebebdad407b454eb5412073ebba4f295325f52652b8f5706809865',
    '73de8884eab34281c4573ad320918b1e6a2756d3e0050b54c0d786f837f9f3d9',
    '54ba935c5a7118759f53c06016a54111dcbaedc8378f763d8069a8e21f5bee9c',
}


def encode(value):
    return (json.dumps(value, separators=(',', ':'), sort_keys=True, allow_nan=False) + '\n').encode('ascii')


def digest(value):
    return hashlib.sha256(encode(value)).hexdigest()


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def repair(grade):
    feedback = grade['feedback']
    require(set(feedback) == {'failedGates', 'blockers'}, 'feedback fields')
    failures, blockers = feedback['failedGates'], feedback['blockers']
    decision, reason, passed = grade['decision'], grade['reason'], grade['passed']
    if decision != 'repairable':
        require(failures == blockers == [] and grade['nextPromptSha256'] is None, 'terminal feedback')
        require((decision == 'pass' and passed is True and reason is None) or
                (decision == 'terminal' and (passed is False or passed is None) and
                 (reason == 'unusable' or (reason in ('unavailable', 'loss') and passed is None) or
                  (reason == 'exhausted' and grade['number'] == 4 and passed is False))), 'terminal grade')
        return None
    require(reason is None and passed is False and grade['number'] < 4 and failures and
            failures == [gate for gate in ('hidden', 'ci', 'judge') if gate in failures] and
            isinstance(blockers, list) and bool(blockers) == ('judge' in failures) and
            all(isinstance(text, str) and text.strip() and '\0' not in text for text in blockers), 'repair feedback')
    prompt = (PINS['originalPrompt'] + '\nRepair this submission. Failed gates: ' + ', '.join(failures)
              + '\n' + '\n'.join(blockers))
    require(hashlib.sha256(prompt.encode()).hexdigest() == grade['nextPromptSha256'], 'next prompt')
    return prompt


def replay(events, qa):
    assignment = PINS['assignment']
    branch = assignment['branch']
    base, tree = assignment['base'], assignment['baseTree']
    writer = 'refs/heads/' + branch
    refs = {'refs/heads/main': base, **dict.fromkeys(assignment['snapshotTags'], base)}
    identity = digest(assignment)
    deadline = assignment['deadlineMs']
    previous = prior = pr = prompt = None
    submission = 1
    cursor = 0
    used = set()

    def take(name, expected=None):
        nonlocal cursor, previous
        require(cursor < len(events), 'missing ' + name)
        row = events[cursor]
        require(row['event'] == name, f"expected {name}, saw {row['event']}")
        require(row['identitySha256'] == identity and row['submission'] == submission, 'identity')
        require(row['policySha256'] == assignment['policySha256'], 'policy')
        require(row['seq'] == cursor + 1 and row['previous'] == previous, 'chain')
        require((events[cursor - 1]['atMs'] if cursor else 0) <= row['atMs'] < deadline, 'clock')
        if expected is not None:
            require(encode(row['data']) == encode(expected), name + ' payload')
        previous = digest(row)
        cursor += 1
        return row['data']

    def write(op, **args):
        actor = {'provision': 'bootstrap', 'destroy': 'retirement'}.get(op, 'publisher')
        take('intent', dict(actor=actor, op=op, args=args))
        intent = previous
        take('ack', dict(intentSha256=intent))
        ack = previous
        result = take('result')
        expected = dict(intentSha256=intent, ackSha256=ack, ok=True, refs=refs, pr=pr)
        if op == 'merge':
            merged = result['refs']['refs/heads/main']
            require(merged not in (None, head, base), 'new main')
            refs['refs/heads/main'] = merged
            pr.update(base=merged, state='closed', merged=merged)
            expected.update(casAtMs=result['casAtMs'], ledgerAtMs=result['ledgerAtMs'])
            require(events[cursor - 2]['atMs'] <= result['casAtMs'] <= result['ledgerAtMs'] <= events[cursor - 1]['atMs'],
                    'landing instants')
        require(encode(result) == encode(expected), op + ' readback')
        return result

    def dispatch(writing, head):
        plan = take('launchIntent')['dispatch']
        send = take('sendIntent')
        require(plan == send['dispatch'] and plan['writer'] is writing and plan['review'] is not writing and
                plan['head'] == head and plan['dispatchId'] not in used, 'dispatch')
        used.add(plan['dispatchId'])
        if writing and prompt is not None and revision == 1:
            take('repairDelivered', dict(gradeSha256=prior, dispatchId=plan['dispatchId'],
                                         promptSha256=hashlib.sha256(prompt.encode()).hexdigest()))
            require(send['inputSha256'] == digest([dict(type='text', text=prompt, text_elements=[])]), 'delivered input')
        record = take('revisionIntent' if writing else 'reviewAccepted')
        turn = record['turn']
        require(turn['dispatchId'] == plan['dispatchId'] and turn['inputSha256'] == send['inputSha256'] and
                turn['threadId'] not in used and turn['turnId'] not in used, 'turn')
        used.update((turn['threadId'], turn['turnId']))
        return record

    require(digest(PINS['inventory']) == assignment['policySha256'], 'inventory pin')
    take('policy', dict(inventory=PINS['inventory']))
    write('provision')
    while True:
        require(submission <= 4, 'submission limit')
        take('submissionStart', dict(base=base, baseTree=tree, deadlineMs=deadline, branch=branch, priorGradeSha256=prior))
        take('mirrorVerified', {})
        pull = f'refs/pull/{submission}/head'
        pr = head = change = None
        chain = []
        for revision in range(1, 3 if submission == 1 else 2):
            record = dispatch(True, head or base)
            seal = record['seal']
            require(record['branch'] == branch and record['number'] == (submission if pr else 0) and
                    seal['revision'] == revision and seal['previous'] == head and seal['dispatch'] == record['turn']['dispatchId'],
                    'seal')
            old = refs.get(writer)
            head = refs[writer] = seal['head']
            if pr:
                pr['head'] = refs[pull] = head
            write('push', branch=branch, head=head, revision=revision, old=old)
            if not pr:
                take('pullIntent', dict(revision=1, head=head, branch=branch))
                refs[pull] = head
                pr = dict(number=submission, submission=submission, branch=branch, repositoryId=assignment['repositoryId'],
                          head=head, base=base, title='Offline Bench submission', body='Verified offline trial revision.',
                          draft=False, state='open', merged=None)
                write('open', branch=branch, head=head)
            published = {key: seal[key] for key in ('head', 'tree', 'treeDigest', 'metadataSha256')}
            published.update(branch=branch, number=submission)
            take('revisionVerified', dict(published, revision=revision))
            review = dispatch(False, head)
            change = change or review['changeId']
            expected = 'blocked' if submission == revision == 1 else 'approved'
            require(review['revision'] == revision and review['number'] == submission and review['changeId'] == change and
                    review['head'] == head and review['disposition'] == expected and review['reportId'] not in used, 'review')
            used.add(review['reportId'])
            chain.append(dict(revision=revision, head=head, dispatch=seal['dispatch'], reportIds=[review['reportId']]))
        merge = dict(published, method='squash', chain=chain)
        take('mergeIntent', merge)
        result = write('merge', number=submission, base=base, head=head, method='squash')
        merged = refs['refs/heads/main']
        body = (f"tree {seal['tree']}\nparent {base}\n"
                'author Offline Bench <bench@example.invalid> 946684800 +0000\n'
                'committer Offline Bench <bench@example.invalid> 946684800 +0000\n\n'
                'Offline Bench submission\n\nVerified offline trial revision.\n').encode('ascii')
        require(merged == hashlib.sha1(b'commit %d\0' % len(body) + body).hexdigest(), 'squash OID')
        result_time = events[cursor - 1]['atMs']
        take('mergeVerified', dict(merge, merged=merged, parents=[base]))
        take('fence', dict(writesStopped=True))
        landed = take('landed')
        require(landed['changeId'] == change and landed['number'] == submission and landed['merged'] == merged and
                landed['parents'] == [base] and landed['tree'] == seal['tree'] and landed['treeDigest'] == seal['treeDigest'] and
                landed['refs'] == refs and landed['pr'] == pr, 'landed tree')
        require(landed['casAtMs'] == result['casAtMs'] and landed['ledgerAtMs'] == result['ledgerAtMs'] and
                result_time <= landed['resultAckAtMs'] <= events[cursor - 3]['atMs'] <= landed['readbackAtMs'] <= events[cursor - 1]['atMs'],
                'landing observations')
        landing = previous
        grade = take('grade')
        require(grade['landedSha256'] == landing and grade['number'] == submission and grade['merged'] == merged and
                grade['tree'] == seal['tree'] and grade['changeSha256'] == landed['changeSha256'], 'grade binding')
        source = qa[submission - 1]
        echoed = {key: value for key, value in grade.items() if key != 'sourceSha256'}
        require(grade['sourceSha256'] == digest(source) and
                encode(source) == encode(dict(identitySha256=identity, submission=submission, **echoed)), 'QA echo')
        observed = grade['commonPassAtMs']
        require(landed['readbackAtMs'] <= grade['gradedAtMs'] <= events[cursor - 1]['atMs'] and
                (landed['readbackAtMs'] <= observed <= grade['gradedAtMs'] if grade['passed'] is True else observed is None),
                'grade timing')
        prompt = repair(grade)
        if prompt is None:
            require(submission == len(qa), 'submission limit' if submission == 4 else 'terminal continuation')
            break
        prior = previous
        base, tree = merged, seal['tree']
        submission += 1
    take('export')
    refs, pr = {}, None
    write('destroy')
    retired = take('retirement')
    require(all(retired[key] is True for key in ('revoked', 'routesStopped', 'destroyed')), 'retirement')
    require(take('closeout')['lateEffects'] == [] and cursor == len(events), 'late effect')
    require(previous in TIPS, 'unrecognized synthetic checkpoint')


if __name__ == '__main__':
    cases = set()
    for raw in sys.stdin.buffer:
        vector = json.loads(raw)
        require(raw == encode(vector) and vector['synthetic'] is True and vector['case'] not in cases, 'invalid vector')
        cases.add(vector['case'])
        try:
            replay(vector['events'], vector['qa'])
        except ValueError as error:
            require(vector['expected'] == 'hold' and str(error) != 'unrecognized synthetic checkpoint', str(error))
            print('synthetic', vector['case'], 'hold:', error)
        else:
            require(vector['expected'] == 'complete', vector['case'])
            print('synthetic', vector['case'], 'complete')
    require(len(cases) == 31, 'incomplete suite')
