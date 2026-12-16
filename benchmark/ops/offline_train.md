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
- After a completed writer turn, `seal(work, scratch, branch, base, parent)`
  reads a clean single commit against the approved predecessor. It requires
  loose writer refs, copies object data into a fresh store, and never invokes
  Git with the writer's config. Compare the head, tree, SHA-256 of raw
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

`record` must acknowledge off-computer durability under the same Binding,
including each mutation intent before execution. Preserve `mirrorVerified`,
`revisionIntent`, `pullIntent`, `revisionVerified`, `mergeIntent` and
`mergeVerified` or `transferUnknown`. Fence new starts and writes with the
supervisor abort signal. Reconcile ambiguous outcomes independently, never
blind retry. Do not wait on release for remote closure. Keep all work, waits,
repairs, retries and model usage in one allocation and common clock, prove
local emptiness before relay drain, and match the final checkpoint. QA alone
runs full CI, hidden tests and the blind judge on the exact landed tree, under
the same grading and repair limits as every arm. Merge is not acceptance.
Missing evidence stays unknown; this adapter alone cannot qualify a trial.
