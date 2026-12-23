# Offline native Bench (staging only)

`offline-native-train-v1` and `offline-native-private-git-v1` are separate
profiles, not ordinary fleetd or the v4 Bench gate. **No production admission, relay credentials, mirror access or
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
  mapping one project ID to `{trialId,repoId}`. Under `/usr/lib/fleetd-bench`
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
  staged tools, empty `work/`, `tmp/`, `home/`, `proc/`, `dev/pts/`, and empty mount targets `dev/null`,
  `dev/zero`, `dev/random`, `dev/urandom`, `dev/ptmx`, `run/broker.sock`. No ambient
  sockets, credentials, writable harness configuration, host `/proc`, service
  managers or nested mounts. Each dispatch gets a private PID namespace with
  read-only process-only procfs and a writable home on a separate tmpfs from
  `/tmp`. Each dispatch mounts a new devpts instance at `/dev/pts` and binds
  its `ptmx` over `/dev/ptmx`, never a host terminal or a symlink.
  The private protocol uses sockets, not pipes reopenable via procfs.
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
  service sockets or `.codex` overrides. A stage with `continues`, the failed
  dispatch this one carries on, finds the folder that dispatch worked in: answer
  with `keep` ([offline_train.md](offline_train.md)) and change nothing there.
  Without it, an existing folder is a second writer: refuse. The supervisor adds
  `dispatchId` to every `verify` request, and takes both from its own record,
  never from the guest. Publish only after dispatch quiescence;
  the controller must verify protected Git metadata, assignment, the one sealed commit,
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

## Private Git tool image

For `offline-native-private-git-v1` only, build **offline**, not in the guest.
Use a reviewed, immutable Debian-family Linux x86-64 builder snapshot with
Python 3.12+, Bash, Dash, Git, ripgrep, GNU coreutils, grep, sed, findutils,
diffutils and their libraries. Pin the snapshot by digest, the ops archive
and the two approved Linux ELF files by SHA-256. The builder asks the
snapshot's glibc loader to list dependencies, so never pass untrusted code.
From `benchmark/ops` with an absent destination and a clean environment:

```sh
/usr/bin/python3 -BS bench_native_image.py "$trial/image" "$codex" "$trial/fleetd" > "$outside/image-files.json"
BENCH_TEST_CODEX="$codex" BENCH_TEST_FLEETD="$trial/fleetd" /usr/bin/python3 -B -m unittest -v \
  test_bench_native.Protected.test_private_git_chroot_runs_practice
```

Require a pass, **not a skip**, on the same inputs with user namespaces and
libseccomp. This checks the read-only chroot, Git in a shared checkout, a
Python edit/test/diff, and initialization of both binaries. It is not a
model run. The builder is not an installed supervisor module.

* The output inventory is a path-sorted array of `{path,size,executable,sha256}`
  for **every** regular file, including `image/bin/fleetd`. Compact sorted-key
  ASCII JSON, one trailing LF. Review and pin its exact SHA-256 outside the
  bundle; a repeat build on the pinned snapshot must match byte for byte.
  Reject extra, changed or absent entries. The only directories are their
  parents and empty `home`, `proc`, `tmp`, `work`, `dev/pts`. No links or special files.
  Install root:root, 0755 directories and executables, 0644 other files.
* Executables: `bin/{codex,fleetd,bash,sh}` (Dash as `sh`),
  `lib64/ld-linux-x86-64.so.2` and `usr/bin/` with exactly `TOOLS` and
  `COREUTILS` from [the builder](bench_native_image.py). Copy the distro
  CPython minor's `libpython3.X-minimal` and `libpython3.X-stdlib` package
  files under `usr/lib/python3.X/` ending in `.py`, `.json` or `.so`, except
  `sitecustomize.py`. Include the transitive `ld.so --list` libraries of all
  programs and Python extensions by SONAME in `usr/lib/x86_64-linux-gnu/`.
  Only other files: the six empty mount targets above and fixed
  `etc/gitconfig` (`GIT_CONFIG` in `bench_native_linux.py`, safe only for
  `/work`). No host tool mounts, site packages, host config or network tools
  are required. The session disables Python bytecode writes and uses UTC.
* For QA's projected image hash, use the installed tree **including both
  binaries**, GID 0, and the unchanged `image_digest` traversal. Pin it as
  `toolImageSha256`, `integrity.imageSha256` and the expectation's `imageSha256`.
  The installer and runner remeasure it. The inventory hash, raw bundle
  hash and image hash are different. Re-pin changed runner module hashes,
  `gateSha256` and `networkSha256` as well.
* **Wire only:** emit the inventory files except `image/bin/fleetd`; send
  top-level `fleetd` once. Require the cloud private Git preflight and
  installer that accept this omission and copy verified `fleetd` back to
  `image/bin/fleetd` before measurement. Both copies must match `nodeSha256`.
  Never omit it from the image hash or substitute a host binary. Keep the
  complete image file sum ≤480 MiB (includes one fleetd). Allow at least
  32 MiB for everything else. Check the actual raw stream ≤512 MiB, including
  header with LF ≤1 MiB, wheels, callbacks, modules and inputs. Refuse on
  overflow. Do not apply this packing rule to train or lifecycle.

## Evidence and limits

Each dispatch starts a fresh protected host for Codex `gpt-6.3-astra` at
`medium`, including wakes and repairs; the node supplies settled conversation
context from the same session. A turn that carries a failed one on resumes that
turn's Codex thread instead. For it the generation's home and `/tmp` are kept as
root-private tmpfs mounts from a failed dispatch to the next, and dropped once one
ends any other way or the trial ends. Of `.codex` only `sessions/` is kept. No
process of the failed dispatch survives. Only an assigned reviewer can submit a fixed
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

A failed turn's `turnCompleted` carries `error: {kind,status}`: Codex's own name
for the error and its HTTP status, each null where Codex gives none, never its
message. The `intent` of the dispatch that carries it on carries `continues`, the
failed `dispatchId`. The supervisor refuses one unless that dispatch is the latest
of the same generation, session, path, task and attempt, completed as failed, and
isn't carried on already. Every dispatch, failed or not, has its own full set of
lines, including `workStaged`.

Three journal lines say when things ended. Their `…Ms` fields are whole
milliseconds since boot, rounded up: the clock of `start` in `harnessExec`,
which counts 1/100 s.

* `turnEnded`: the identity fields of `harnessExec`, plus `turnId`, `status`,
  `completedMs` and `goneMs`. `completedMs` is when the runner read Codex's
  "turn completed", its last message. `goneMs` is when every process of the
  turn was gone, the moment a lifecycle `commandExited` marks for another tool.
  Both are upper bounds on the real end. The line precedes the turn's
  retirement at the relay. A turn that breaks off has none.
* `nodeStopping`: `{signal, atMs}`, written before the runner sends the node
  that signal: 15 for a normal stop, 9 when the attempt is being ended.
* `nodeExited`: `{exitCode, signal, stopSent, atMs}`, once, when the runner
  sees the exit; one of `exitCode` and `signal` is null. `stopSent` is false if
  the node was already gone when the runner last looked before signalling. The
  instant between that look and the signal stays open; after `nodeStopping` 9,
  anything but `signal: 9` still means the node ended by itself.

The node lines never hold up ending an attempt, so on a broken journal they are
missing, and missing means unknown. Lifecycle journals have none of the three:
there, a round's last two lines stay `commandStarted` and `commandExited`, which
carry the same start (`startTicks`) and end (`goneMs`).

## Files left to an export (opt-in)

A caller that exports the tools' files mounts a root-only tmpfs at `/run/fleetd-export`
before the job, holding the folders `live/` and `done/` and an empty file `secrets`. The
mount has its own small size and inode limit, so a full export takes no room from the
trial's stores and sockets in `/run`. Without that mount, or once `secrets` is gone,
nothing here changes. With it, native and lifecycle alike:

* Each session's home and `/tmp` are the tmpfs mounts `home` and `tmp` of
  `live/session-<n>.<name>`, `<n>` counting up from 1 and `<name>` the generation
  here, the dispatch in a lifecycle. When the session has ended the store moves to
  `done/` with one rename. The supervisor never waits for a copy.
* From then on the store is the caller's: it copies what it wants, then unmounts
  `home` and `tmp` (`umount --lazy`) and removes the folder. Until it does, those files stay
  charged to the trial's memory, so a caller that falls behind drops the store
  uncopied. What is still in `live/` at the end belongs to a session that never ended.
* A store that can't be made or moved never fails the trial: the session gets one of
  its own, and an empty folder in `live/` says its files are missing. When no folder
  can be made to say so, `secrets` is removed.
* The per-dispatch relay token is appended to `secrets` before it is used, one per
  line. If it can't be, `secrets` is removed, and the caller must then export nothing.

A `failed` result then also carries `evidenceFailure: {kind, limit, observed, slot}`
when evidence hit a limit: `journalLines` (4,096), `lineBytes` (64 KiB) or
`journalBytes` (4 MiB) of the journal, without `slot`; `evidenceBytes` of a round's
`stdout`, `stderr`, `transcript` or `log`; `patchBytes` of its `patch`. For
`stdout`, `stderr` and `patch` collection stops at the limit, so `observed` is a
lower bound.

Focused tests: `python3 -B -m unittest -v test_bench_native` here (also as root on a throwaway Linux machine with
cgroup v2, for the test under separate user ids) and
`bun test test/node/bench_gate.test.ts` in `fleetd/`. To also exercise local
initialization, set `BENCH_TEST_CODEX` and `BENCH_TEST_FLEETD` to absolute
paths of the trusted test binaries. These are fixtures,
not an end-to-end privileged allocation or model trial.
