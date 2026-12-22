# Offline native Bench: private controller evidence v4

**Conditional staging only.** This supersedes [v3](artifact:offline-bench-train-interface@3) for `offline-native-train-v1` only and incorporates its mirror, assignment, policy, privacy, integrity, reconciliation and fairness requirements unchanged. No live hookup, rollout, spend, trial, mirror access or scoring. The protected controller transport (including journal lookup, authenticated callback and durable sink) and **positive independent preflight of every mirror through merge** remain external prerequisites. Neither the fixture nor this interface qualifies a runtime. No changes to ordinary bots or the v4 runner.

The only allowed destination is the assigned private `unlabored-bench/bench-{fixture|dev}-{slot}-{six lowercase hex}` (`slot` matches `[0-9a-z]+`) at its pinned numeric ID, `main`, root commit/tree, snapshot tag set and assigned writer branch. No workflows, extra feedback, checks or statuses, including `fleetd/train`. Verify **both** empty collections on the initial main, every head and landing, including all check runs. Missing reads, 403/404 or policy ambiguity are holds. No weakening protections or changing inputs. One dedicated control-only hub, one allocation, original budget and clock including all retries and repairs. No GitHub credentials in the workload. Keep all evidence, verdicts and repair feedback private. Only the sealed revision and fixed control metadata go to GitHub. QA independently grades the exact verified landed tree. Merge is submission, not acceptance. [Job contract](artifact:bench-job-contract@6) and [integrity conditions](artifact:bench-integrity@9) apply.

## Two private sources

1. The protected job journal is the contiguous, hash-linked `bench.<seq>` stream of `{binding,seq,previous,record}`. Preserve raw bytes and verify the original binding, custody, model/relay, handoff, exec, isolation, usage, failure, fence, drain, recursive emptiness and terminal checkpoint evidence separately. A turn is not proof of inference or success.
2. The trusted hub's `BenchSupervisor.record` receives `{...Assignment,event,...payload}` for **every** controller row, in order. Store the complete ordered prefix durably off-computer, acknowledge only after commit, never collapse duplicates. No controller `seq` field is implied; the sink must preserve order and integrity. `Assignment = {profile,trialId,binding,project,order,deadlineMs,slug,repositoryId,base,baseTree,snapshotTags}`; `binding = {workspaceId,botId,attemptRef,jobId,allocationId,manifestSha256}`, `project = {machineId,projectId}`, `botId` is compact JSON `[machineId,projectId]`. Compare the whole assignment, including the approved policy and trial mapping via the manifest; do not join across jobs by short IDs.

The external adapter must validate protected identity, writer custody, exact approved stage, metadata, lineage and checks, not trust workload claims. For each required lookup under that assignment `BenchSupervisor.witness` must return **all** matches in the durable journal, never a latest or best guess. Require exactly one coherent launch, exec, ready, thread config and accepted turn on the same dispatch, then one qualifying completion (writer, keyed by `dispatchId`) or submission (reviewer, keyed by `callId`, same `turnId`). Return the flattened union of `Dispatch`, `Turn`, launch digests/port, `profile,binding` and either `event:"turnCompleted",status:"completed"` or `event:"reviewSubmitted",callId`. Contradictory or duplicate source records are not a single candidate. A missing, ambiguous, stale, reused or inconsistent join is a hold. On error preserve the prefix, including `transferUnknown {revision}` when possible (last verified revision, initially 0), fence the trial and reconcile independently; never replay a mutation or resume a hub that lost its control state. Unmatched observations, gaps or missing receipts remain unknown, not negative results.

## Identity and digests

- `Dispatch = {trialId,projectId,repoId,role,writer,review,head,treeDigest,taskId,attempt,generation,dispatchId,sessionId,runId,alias}`. `head,treeDigest` here are the **staged input**. Task and positive integer attempt can be null only for non-writer/non-review sessions. `Turn = {taskId,attempt,sessionId,generation,dispatchId,runId,alias,threadId,requestId,turnId,inputSha256}`. Both writer and reviewer joins require non-null task and attempt. `sessionId` is the fleetd session (the broker's thread); `threadId` in `Turn` is Codex's private protocol thread. `requestId` is the integer `turn/start` RPC ID on that host.
- **`runId`** names a logical fleetd send. The first run may create the checkout. Wakes/repairs may use the same session and checkout generation with a different logical run and task attempt. The node's own retry of a failed turn reuses its logical run; a turn that goes on after a usage limit is a new one, with alias null. See [a failed model turn](bench_control.md#a-failed-model-turn). **`dispatchId`** is a fresh BenchTurn UUID per dispatch, *including* a retry. **`alias`** is a fresh retry send UUID or explicit null; `clientUserMessageId = alias ?? runId`. **`turnId`** is Codex's accepted turn ID, witnessed only by the matching successful RPC response. Use all four in each controller `turn`; never infer a unique turn from run, session, generation or task alone.
- `removed` / `retained` closes `(sessionId,generation,path)` once when inactive, with the **last pending intent's identity**, including dispatch, logical run, alias and attempt. Its `runId` can differ from the original checkout run or a prior accepted review; it is neither the BenchTurn ID nor proof of a send. No synthetic review, turn or usage credit for teardown. A restore creating a new generation does not close an older one.
- All `*Sha256` are lowercase hex. Launch and input digests use `SHA256(json.dumps(value, separators=(',', ':'), sort_keys=True, allow_nan=False).encode() + b'\n')` with Python's default ASCII escaping. `argsSha256` covers the argv array. `nodeConfigSha256` covers the expanded planned `thread/start.params.config` **before** the protected provider is added. `configSha256` covers the full object with `model_providers={"fleetd":provider}`. The provider has `name:"fleetd",wire_api:"responses",supports_websockets:false,request_max_retries:0,stream_max_retries:0,base_url:"http://127.0.0.1:<listenerPort>/v1"` and `env_key:"BENCH_MODEL"` only for an attached relay. Port 0 means no relay. Record the selected port and both hashes; verify policy and listener assignment independently. No key, config body, input, findings or verdict text in the feed.
- `inputSha256` covers **only the final input array**, including text elements, settled conversation prefix if present, carried context, or the continue text, which is the whole input of a dispatch that carries a failed one on. Not the original task prompt, developer context, a previous send or a log transcript. The trusted node supplies its plan before it starts RPCs; the protected host independently measures the actual request. `verdictSha256` instead covers **exact UTF-8 bytes of retained `review_verdicts.data`**, no extra LF, no decoding and re-encoding. Preserve the private row for QA; do not digest the broker payload, notification or scoped findings instead.

## Ordering and controller payloads

Ordering is per dispatch and per revision; unrelated dispatches can interleave. For `revision` callback operations `launchIntent` and `sendIntent`, verify the full gate identity and staged plan and call `BenchTrain.pin(dispatch,{op,...pinFields})`. Return exactly `{ok:true,op,dispatchId,...pinFields}` only after durable acknowledgement. These are not agent APIs.

1. `mirrorVerified {}`. For **every** dispatch, after gate handoff and stage, pin `launchIntent {dispatch,argsSha256,nodeConfigSha256,configSha256,listenerPort}` after port selection and **before exec**. Compare to journal `harnessExec.argsSha256` and `threadConfig.{nodeConfigSha256,configSha256,listenerPort}`. After durable `ready`, pin `sendIntent {dispatch,inputSha256}` before any RPC reaches Codex. A dispatch that carries a failed one on adds `continues`, the failed `dispatchId`, to its `launchIntent`; its generation, head and tree stay that dispatch's. Reject divergent config/input before forwarding. Compare to `turnAccepted.inputSha256`; never pin retroactively from observed acceptance. A failed dispatch retains its own pins; no publication from it.
2. After quiescence and durable writer `turnCompleted(status=completed)`, independently verify seal/pack and current writer. Before any push, `revisionIntent {seal,turn,branch,number}`. `seal = {taskId,attempt,sessionId,runId,alias,generation,dispatch,revision,previous,head,tree,treeDigest,metadataSha256,checks}`. `seal.dispatch = turn.dispatchId`. `head,tree` here are **output** full OIDs. `previous` is null then the exact prior head; `revision` starts at 1; `checks` is `passed` or `not-configured` with positive proof. `treeDigest` hashes raw `git ls-tree -rz HEAD`, `metadataSha256` the raw commit bytes after the tree and parent lines. Lease the exact branch, verify readback. `number` is 0 until the initial PR is created: only then use `pullIntent {revision,head,branch}` before creation. `revisionVerified {revision,...Published}` after mirror verification, `Published = {branch,number,head,tree,treeDigest,metadataSha256}`. A repair updates the same PR and requires the prior joined review chain.
3. After reviewer `turnAccepted`, the protected broker allocates `callId` (`cli-<pid>-<uuid>`), durably journals `reviewSubmitted {…identity,turnId,callId}` **before** forwarding. This is not acceptance. The node carries that ID, not the agent's original ID or link request ID. The hub associates it privately with the retained row `reportId = review_verdicts.n`, leaving stored verdict format unchanged. Only the real train validating and binding the assigned slot emits `reviewAccepted {revision,number,changeId,patchId,head,round,reportId,callId,turn,verdictSha256,disposition}` once. `head` is the exact staged reviewed PR head. `round` = last persisted council round + 1 at slot acceptance (first = 1; peers may still be pending). `disposition` is `blocked` for a scoped blocking finding or open resolution, `approved` otherwise. This is not whole-council approval. The reviewer may not yet have completed its turn. A refused, invalid or merely retained call is **not** `reviewAccepted`.
4. `mergeIntent {...Published,method,chain}` then recheck the normal gates and exact head. After verifying actual landing, `mergeVerified {...Published,method,chain,merged,parents}`. `method` = `squash` (parents `[base]`) or `merge` (`[base,head]`). `chain` is the ordered list of `{revision,head,dispatch,reportIds}`; each dispatch references its writer intent, each report ID exactly one accepted disposition for that revision in acceptance order. Verify all retained rows including earlier blockers and all settled final reviewer slots. No inheritance by patch ID alone. `merged` is the actual landed commit with the final verified tree. Preserve failed attempts separately even if they have no link in the landed chain.

## Synthetic retry → repair → landing replay

Run the following with Python 3, no network. It emits JSON `{feed,journalProjection}` with exact controller payload shapes and just the relevant journal fields (not a signed journal, valid mirror, runtime fixture or grading evidence). Synthetic IDs, OIDs, config, inputs and verdict bytes are placeholders; the script computes real digests. The failed repair send and retry have the same logical run and distinct dispatch, accepted turn and input; only the retry publishes. There is also one call with no train acceptance. To test holds, remove a matching `turnAccepted`, duplicate a `reviewSubmitted`, alter a digest, or substitute the failed dispatch in the final chain. For the real train with a local fake mirror run `cd fleetd && bun test test/offline_bench_train.test.ts`.

```python
import hashlib, json, uuid
raw = lambda data: hashlib.sha256(data).hexdigest()
compact = lambda obj: json.dumps(obj, separators=(',', ':'), sort_keys=True, allow_nan=False)
sha = lambda obj: raw((compact(obj) + '\n').encode())
uid = lambda n: str(uuid.UUID(int=n, version=4))
binding = dict(workspaceId='fixture', botId='["devbox","demo"]', attemptRef='trial-1', jobId='job',
               allocationId='alloc', manifestSha256='a'*64)
base = '1'*40
assignment = dict(profile='offline-native-train-v1', trialId='trial', binding=binding,
                  project=dict(machineId='devbox', projectId='demo'), order='W1', deadlineMs=2000000000000,
                  slug='unlabored-bench/bench-fixture-p-abcdef', repositoryId=7, base=base, baseTree='2'*40, snapshotTags=[])
feed, journal, chain = [], [], []
def emit(event, **fields):
    feed.append(dict(assignment, event=event, **fields))
emit('mirrorVerified')
prior, staged = None, sha('base')
for index, writer, revision in [(1,True,1),(2,False,1),(3,True,2),(4,True,2),(5,False,2)]:
    task = 1 if writer else 50 + revision
    key = dict(taskId=f'T{task}', attempt=revision if writer else 1, generation=uid(100+task),
               sessionId=f's{task}', dispatchId=uid(index), runId=f'run-{task}-{revision}',
               alias=uid(200) if index == 4 else None)
    dispatch = dict(key, trialId='trial', projectId='demo', repoId='repo', role='worker',
                    writer=writer, review=not writer, head=prior or base, treeDigest=staged)
    def observe(event, **fields):
        journal.append(dict(binding=binding, record=dict(dispatch, event=event, **fields)))
    node = dict(agents=dict(enabled=False), web_search='disabled')
    port = 12000 + index
    provider = dict(name='fleetd',wire_api='responses',supports_websockets=False,request_max_retries=0,
                    stream_max_retries=0,base_url=f'http://127.0.0.1:{port}/v1',env_key='BENCH_MODEL')
    config = dict(node,model_providers=dict(fleetd=provider))
    launch = dict(nodeConfigSha256=sha(node), configSha256=sha(config), listenerPort=port)
    args = sha(['app-server'])
    emit('launchIntent', dispatch=dispatch, argsSha256=args, **launch, **(dict(continues=uid(3)) if index == 4 else {}))
    observe('harnessExec', argsSha256=args)
    observe('ready')
    text = 'Continue where you left off.' if index == 4 else f'message-{index}'
    pin = sha([dict(type='text',text=text,text_elements=[])])
    emit('sendIntent', dispatch=dispatch, inputSha256=pin)
    observe('threadConfig', **launch)
    accepted = dict(threadId=uid(303 if index == 4 else 300+index), requestId=3, turnId=uid(400+index), inputSha256=pin)
    observe('turnAccepted', **accepted)
    turn = dict(key, **accepted)
    if writer:
        observe('turnCompleted', turnId=turn['turnId'], **(dict(status='failed', error=dict(kind='httpConnectionFailed', status=503))
                if index == 3 else dict(status='completed')))
        if index == 3:
            continue
        output = dict(head=str(2*revision+1)*40, tree=str(2*revision+2)*40, treeDigest=sha(['tree',revision]),
                      metadataSha256=sha(['metadata',revision]))
        seal = dict(key, revision=revision, previous=prior, checks='not-configured', **output)
        seal['dispatch'] = seal.pop('dispatchId')
        branch = 'fleetd/T1-bench'
        emit('revisionIntent', seal=seal, turn=turn, branch=branch, number=1 if prior else 0)
        if not prior:
            emit('pullIntent', revision=revision, head=output['head'], branch=branch)
        published = dict(output, branch=branch, number=1)
        emit('revisionVerified', revision=revision, **published)
        prior, staged = output['head'], output['treeDigest']
        chain.append(dict(revision=revision,head=prior,dispatch=key['dispatchId'],reportIds=[]))
    else:
        if index == 2:
            observe('reviewSubmitted', turnId=turn['turnId'], callId='cli-42-'+uid(500))
        call = 'cli-42-'+uid(500+index)
        observe('reviewSubmitted', turnId=turn['turnId'], callId=call)
        emit('reviewAccepted', revision=revision, number=1, changeId='X1', patchId=str(revision)*40,
             head=prior, round=revision, reportId=revision, callId=call, turn=turn,
             verdictSha256=raw(f'synthetic-retained-row-{revision}'.encode()),
             disposition='blocked' if revision == 1 else 'approved')
        chain[-1]['reportIds'].append(revision)
        observe('turnCompleted', turnId=turn['turnId'], status='completed')
    if not writer or index == 4:
        observe('retained', gitlinks=False)
emit('mergeIntent', method='squash', chain=chain, **published)
emit('mergeVerified', method='squash', chain=chain, merged='7'*40, parents=[base], **published)
assert [item['dispatch'] for item in chain] == [uid(1),uid(4)]
assert [item['reportIds'] for item in chain] == [[1],[2]]
print(compact(dict(feed=feed, journalProjection=journal)))
```
