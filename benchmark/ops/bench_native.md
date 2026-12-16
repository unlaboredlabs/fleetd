# Offline native Bench (staging only)

`offline-native-train-v1` is a separate profile, not ordinary fleetd or the v4
Bench gate. **No production admission, relay credentials, mirror access or
qualification are provided here.** The v4 runner must continue refusing
integrity requests. There is no new user or agent launch API.

## Protected caller

`bench_native.run_native(cgroup, manifest, journal, deadline, cancelled,
authorization=None)` is the entry point for an independently approved root
caller. Use a fresh Linux allocation for one trial only, an isolated Python
3.12+ import path containing only pinned modules, unified cgroup v2 with
`cgroup.kill`, pidfds, namespace/mount support, restricted ptrace, iproute2,
mount and libseccomp. `cgroup` is an **absent** direct child of the protected
allocation cgroup, not the supervisor's own cgroup. The runner must enforce the
original size, absolute monotonic deadline and cancellation independently;
`cancelled` is a threading event. Never grant another allocation or wait for
evidence before release. Missing prerequisites or an exception mean unknown;
retain the durable prefix and do not retry as ordinary native.

The caller independently matches all v6 manifest fields, ordered inputs and
six journal binding fields to the assigned job, allocation and QA policy. Pass
a fresh native `Journal` (from `fleetd/src/node/jobs/bench_journal.py`) with an
absolute root-private spool and the existing off-machine acknowledgment path.
The only connected variant takes the pinned QA relay and a separate protected
bridge authorization. With `relayId: null`, omit `relay` and authorization;
there is no bridge, assignment or model service. This is for model-free
fixtures, not a way to run model work.

## Provisioning contract

* Preinstall `/etc/fleetd-bench.json` with exactly `profile` and `projects`,
  mapping one project ID to `{trialId,repoId}`. Under `/opt/fleetd-bench`
  install `bench_native.py`, `bench_native_host.py`, `bench_native_linux.py`,
  `fleetd`, `stage`, `driver`, `verify`, `revision`, `policy.json` and `image/`.
  Connected trials also need `bench_duplex.py`, `bench_model_http.py` and their
  pinned dependencies. All must be root-owned and non-writable by others.
  Start without `/run/fleetd-bench`; the supervisor creates it. No user
  services, alternative launchers, external work or previous node state.
* Pin `profile`, `trialId`, `sessionUids`, `args` (the node's exact Codex
  app-server argument list), `revisionSha256` and `toolImageSha256` in the
  independently approved policy alongside the controller assignment. Use
  `bench_native_linux.image_digest` on the minimal staged tool tree and
  `bench_native.measured_network(relayId)` on the installed policy code. Bind
  those pins via the manifest, not measurements chosen by the workload.
* `image/` contains only root-owned directories and regular files, including
  real `bin/codex` and `bin/fleetd` binaries, their runtime dependencies,
  staged tools, empty `work/`, `tmp/`, `home/`, `proc/`, and empty mount targets `dev/null`,
  `dev/zero`, `dev/random`, `dev/urandom`, `run/broker.sock`. No ambient
  sockets, credentials, writable harness configuration, host `/proc`, service
  managers or nested mounts. Each dispatch gets a private PID namespace with
  read-only process-only procfs and a writable home on a separate tmpfs from
  `/tmp`. The private protocol uses sockets, not pipes reopenable via procfs.
  Configure Git for the shared `/work` checkout
  in the pinned tool tree. Do not copy host Git or Codex configuration.
* Provide separate `fleetd-bench` (node), `fleetd-qa` (trusted setup and
  checks) and `fleetd-driver` accounts and dedicated unused UID/GID pairs for
  session generations. Preprovision `sessions/<uid>/work` below the protected
  base, QA-owned with that session group and mode `2770`, parent root-owned.
  No control account or session identity has cgroup delegation. The root
  supervisor alone starts the node, with home `<fleetd-bench home>/.bench-vm-node`.
* The pinned `stage` and `driver` executables are trusted control programs,
  **not** task code. Stage approved dependencies, private pre-enrollment and
  protected local snapshots before any session. Use one fresh control-only hub
  and the assigned private mirror only. The driver dispatches the trial and
  waits for the real reviews, repairs and merge; exit zero only after all work
  and remote effects are reconciled. No workflows, checks, statuses, added CI,
  extra feedback or weakening of existing policy. Hold if not independently
  verified. No GitHub secret or order token belongs on the node or in `/work`.
* `verify` accepts the existing gate checkout request. For checkout transfer
  `revision` receives one JSON object on stdin, `op: stage|publish`, the verified gate identity
  (including generation, dispatch, run, alias, task and attempt), role,
  writer/review flags, UID, verified head and tree digest, `path` (trusted
  node checkout) and `workPath` (independent session store). Publish also
  receives the observed exec identity. Both return one JSON object on stdout
  with `ok: true`, full `head`, `treeDigest` and `gitlinksUnchanged: true`.
  Stage must reproduce the verified tree, with no ambient mounts, host links,
  service sockets or `.codex` overrides. Publish only after dispatch quiescence;
  the controller must verify protected Git metadata, assignment, clean commit,
  lineage, checks, tree and immutable transfer, and reconcile the trusted
  snapshot for the next turn. Never run workload code in these callbacks.
  **Controller transport and preflight are external prerequisites**, not a
  generic push or fetch route.
* The same trusted `revision` callback must also handle `launchIntent` before
  exec and `sendIntent` before forwarding any RPC. These receive the gate
  identity, role, writer/review flags, staged head and tree digest, plus the
  pin fields in [offline_train.md](offline_train.md). Acknowledge **only**
  after `BenchTrain.pin` succeeds, returning exactly `{ok:true, op, dispatchId,
  ...pinFields}`. A missing or different receipt stops dispatch. Neither
  callback receives the prompt, history, config, verdict text or model key.

## Evidence and limits

Each dispatch starts a fresh protected host for Codex `gpt-6.3-astra` at
`medium`, including wakes and repairs; the node supplies settled conversation
context from the same session. Only an assigned reviewer can submit a fixed
`review_verdict` to its own trial. The actual node socket is not served.
`ready` is acknowledged before send. `harnessExec` records kernel readback;
`threadConfig` and `turnAccepted` must agree with the separate pre-send pins.
The host journals `reviewSubmitted` with its own call ID before forwarding;
only the train can produce `reviewAccepted`. Writer `turnCompleted` must be
durable after quiescence and before publication. Disposition (`retained` or
`removed`) must match the latest intent for that session, generation and path,
not necessarily the run that created the checkout.
`turnAccepted` requires a matching successful `turn/start` on the private
protocol, not output, a queued send or `RunStarted`. Acceptance does not
prove inference, usage or success. The parent stays fenced through recursive
empty, relay drain and terminal checkpoint. The protected bridge observer
outlives workload processes for that proof. A local seal does not prove remote
cleanup or replace independent QA reconciliation of expected dispatches,
interval, usage, timing, revisions, final checkpoint and exact merged tree.

Focused tests: `python3 -B -m unittest -v test_bench_native` here and
`bun test test/node/bench_gate.test.ts` in `fleetd/`. To also exercise local
initialization, set `BENCH_TEST_CODEX` and `BENCH_TEST_FLEETD` to absolute
paths of the trusted test binaries. These are fixtures,
not an end-to-end privileged allocation or model trial.
