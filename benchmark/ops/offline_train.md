# Offline native Bench train (staging only)

`offline-native-train-v1` is an explicit **controller API**, not a switch for
ordinary bots. No agent RPC, shared hub, job admission or live transport installs
it. Never run a trial merely because the fixture passes.

On a fresh, dedicated control-only hub, before starting its ordinary train,
trusted setup calls `installBenchTrain` (`fleetd/src/hub/train/bench.ts`). It
must supply the independently approved assignment, supervisor and existing
mirror-scoped credential provider. No fallback login. Discard the hub on any
failed installation or lost state. Pin the same hub, train and review policy;
record setup, resources and teardown separately. It supplies no agent, test or
build compute. The controller dispatches the writer. Only an assigned reviewer's
`report` crosses the agent broker. Findings and repairs remain in the private
hub records, not GitHub. Retain them for QA before disposing of the hub.

`BenchSupervisor.verify` is a mandatory protected observation, **not** a
workload assertion. Before admission and through merge, verify the approved
manifest, job Binding, project, allocation, trial, order, original deadline,
exclusive repository custody, absence of outside automation and feedback,
staged files-only inputs, session isolation and uninterrupted relay evidence.
Each writer seal also needs a live matching dispatch, attempt, generation,
approved metadata digest and the independently witnessed existing pre-push
result for that tree (or positive proof none is configured). Refuse missing
evidence. The mirror must be private under `unlabored-bench`, identified by
exact ID and `bench-{fixture|dev}-{slot}-{six lowercase hex}` name (slot
`[0-9a-z]+`), with only the approved root `main` and listed full snapshot
tag refs at that commit. Every trial needs fresh authenticated checks. Failed
or incomplete reads (including plan-limit 403s) hold admission. Any check run,
including Dependabot or one named `fleetd/train`, is external. This profile
omits even the optional train commit status. No workflow, required status, extra CI,
outside review, stack, rebase or node-side regeneration is supported.

## Protected revision callback

Only the protected supervisor may invoke this callback. No live adapter is
installed. Bind `op`, gate identity, `dispatchId`, `path` (node checkout),
`workPath` (private session checkout) and `head` against the protected plan;
never take paths, pins or destinations from an agent. Require approved parent
directories, private mounts, no outside writers, no shared Git administration,
bounded scratch, unprivileged execution and the original budget. Hold the
verified freeze across observation and sealing. `bench_revision.py` is the
local library for the callback, not a network service:

- `stage(work, pack, base, head, tags, branch)` materializes the controller's
  verified reachable objects into a **new** private checkout. Omit the branch
  for reviewers. Keep earlier reviewed heads in the approved lineage. On
  reuse gate the retained checkout again; never overwrite it. The separate
  verifier checks both checkout identity and the required overlays.
- `keep(work, scratch, pack, base, head, owner, group)` stands in for `stage` when
  the request names a failed dispatch in `continues`. The checkout, with whatever the
  failed turn left uncommitted, stays as it is. The receipt comes from the approved pack
  alone: no Git runs in that folder, which must be a real directory of that owner and
  group with mode `2770`.
- After a completed writer turn, `seal(work, scratch, branch, base, parent)`
  makes one commit of what the writer committed, on the approved predecessor
  `parent`. The writer's own commit stays when it is that already; otherwise it is
  a new one of the last commit's tree, author and message, and the pack has none
  of the writer's. A branch at `parent` or a commit before it has no commit of the
  writer's, and seals to the parent's tree. It reads only the assigned branch (loose or packed) and the
  objects, so uncommitted files and other branches don't count, and never invokes
  Git with the writer's config. It reports a changed submodule link instead of
  failing: forward that seal too, as the controller ends the attempt with
  `publish_refused`, and with `turn_no_commit` when the tree is the parent's. The
  supervisor adds the branch's own commit to its `revisionPublished` line as
  `writerHead`. When the writer renamed or deleted that branch, the supervisor
  journals `revisionRefused` with `code: turn_branch_gone` and ends without
  asking for the seal.
  Compare the head, tree, SHA-256 of raw
  `git ls-tree -rz HEAD`, gitlinks and metadata (commit bytes after the tree
  and parent lines) with independent approval. Keep the pack and seal private.
- Before reporting completion, trusted control calls `BenchTrain.publish` with
  the bound seal and pack. It verifies again in isolated storage and leases
  only `fleetd/<writer task>-bench`. Subsequent repairs update the same PR.
  `reviewFile` reads only verified local snapshots for the previous/current
  review. The train uses its real review and no-CI gates. Its fixed merge is
  pinned to the approved head and verified against actual parents and tree.
  No status is needed. The callback returns only `ok`, `head`, `treeDigest`
  and `gitlinksUnchanged` to the supervisor after successful verification.

## Private controller evidence

`record` must acknowledge off-computer durability under the same Binding,
including each mutation intent before execution. Keep the entire ordered
prefix from `mirrorVerified`, including `transferUnknown` on failure. Never
resume from a partial feed or lost hub state. The trusted adapter must verify
the callback against its protected assignment and plan, not agent input.

- Call `BenchTrain.pin(dispatch, {op, ...pinFields})` for every launch and
  send. Use `BenchDispatch` in `fleetd/src/hub/train/bench_evidence.ts`; the
  head and tree digest are the **staged input**, not a writer's output.
  `launchIntent` pins `argsSha256`, `nodeConfigSha256` (expanded node config),
  `listenerPort` (0 without relay) and `configSha256` (exact config with the
  supervisor's provider and that port). `sendIntent` pins `inputSha256` over
  the planned final input array, before the first RPC: settled history and the
  message, or only the continue text of a turn that carries a failed one on. Such a
  launch also pins `continues`. Compare to the independently observed `harnessExec`,
  `threadConfig` and `turnAccepted`. These hashes use `bench_native_host.sha`:
  sorted compact ASCII-escaped JSON, no NaNs, with a final LF.
- `BenchSupervisor.witness` must read the durable protected journal under
  the exact Binding. Return **all** `BenchWitness` matches, not a best or
  latest row. Join one dispatch's launch, exec, ready, thread config and
  accepted turn, then its completed writer (`dispatchId` lookup) or the
  protected `reviewSubmitted` (`callId` lookup). Reject gaps, contradictions,
  duplicates or reuse. A broker call can precede reviewer completion.
- `revisionIntent` includes the validated `turn` beside the sealed output
  (including explicit nullable `alias`); `seal.dispatch` is `turn.dispatchId`.
  Await durability before push. `pullIntent` is first publication only;
  `revisionVerified` confirms the PR, head and tree on each revision.
- The broker's generated `callId` follows the retained row's `reportId`
  (`review_verdicts.n`) in private control state. Only the train's validation
  and binding of a slot emits `reviewAccepted`, once per report. Its round is
  the next council round, including while peers are pending. Its disposition
  is the scoped lane result, not a waiver or the whole council's decision.
  `verdictSha256` hashes exact UTF-8 `review_verdicts.data` bytes, **no LF**,
  not the call, notification, reserialized JSON or a finding summary.
- `mergeIntent` and `mergeVerified` reference the ordered `chain` of
  `{revision, head, dispatch, reportIds}`. Reconcile all retained reports,
  including earlier blockers, and every final assigned slot on the exact head.
  A repair never inherits approval by patch equivalence.

Fence new starts and writes with the
supervisor abort signal. Reconcile ambiguous outcomes independently, never
blind retry. Do not wait on release for remote closure. Keep all work, waits,
repairs, retries and model usage in one allocation and common clock, prove
local emptiness before relay drain, and match the final checkpoint. QA alone
runs full CI, hidden tests and the blind judge on the exact landed tree, under
the same grading and repair limits as every arm. Merge is not acceptance.
Missing evidence stays unknown; this adapter alone cannot qualify a trial.
