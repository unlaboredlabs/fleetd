"""Offline replay of the synthetic qualification projections, never live evidence."""

import hashlib
import json
import sys
from pathlib import Path


PINS = json.loads(Path(__file__).with_name('synthetic.json').read_bytes())
TIPS = {
    '86d6ac4bb1933c7c355f45fa57d1206fc7e02cd6f48b9e070e03186d00e6bf47',
    '59aa9fca1215314574a427e82b25b2fac59055aed541f1e29ebdd8c2395d51c9',
    'c2406d800408bb0a20a07b2b087b04065285e2439ce756c80599e113e0153800',
    'eac9ccc44450cfb83c483b82f914d87ec4bd4e1832ea28913193e0f45918ff41',
    '924c14416098cec2d33b0527a0481110b61cdc75d25934de76a593ec2205fa55',
    '270e9868e5aff180f5572425dadee220e63b69a13f4421bfb15caa59ccdd2857',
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
                turn['turnId'] not in used, 'turn')
        used.add(turn['turnId'])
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
