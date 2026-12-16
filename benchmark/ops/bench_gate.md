# Verified native Bench starts

This is an opt-in for a privately staged, dedicated Linux VM, not a way to
verify an existing live agent or an attached checkout after the fact. No
changes to scoring, job runs, or ordinary node enrollment. Do not admit a
trial on the strength of the project setup log or a session row.

## Before admission

- Pin the node and supervisor as root-owned, non-writable by either service
  account: `/opt/fleetd-bench/fleetd` and `/opt/fleetd-bench/bench_gate.py`.
  Configure `/etc/fleetd-bench.json` as root, readable by the node, with
  `{"projects":{"<node projectId>":{"trialId":"…","repoId":"…"}}}`.
  List **every** checkout of the bot. A missing file or unlisted project is
  ordinary, not verified. QA must independently check opt-in and coverage.
- Provision separate unprivileged `fleetd-bench` (node and agents) and
  `fleetd-qa` (supervisor after startup, verifier) accounts. The verifier
  `/opt/fleetd-bench/verify` and durable directory `/var/lib/fleetd-bench`
  belong to `fleetd-qa`, mode 0700. Keep its policy and dependencies private.
  Grant it access to measure the checkout and install files-only overlays.
- Stage the initial mirror with the node stopped. Pin its real path, allowed
  worktree parents, approved starting OID/lineage and manifests in QA policy.
  Use trusted Git configuration (including filters and remotes), no other
  writers or persistent background agents. Restrict ptrace, prevent privilege
  escalation, and protect the running node and its state. The hold excludes
  competing fleetd dispatch, setup and removal, **not** arbitrary processes
  sharing the node UID. Without these VM controls do not admit the trial.
- After private enrollment into `~fleetd-bench/.bench-vm-node`, **instead of**
  starting the node directly, run `python3 -I /opt/fleetd-bench/bench_gate.py`
  as root under a service manager that stops the whole group. The supervisor
  starts the pinned child unprivileged, drops privileges to `fleetd-qa`, and
  checks the kernel peer PID against its still-live child on every connection
  to `/run/fleetd-bench/gate.sock`. The ordinary `vm_node.py link` start alone
  is not sufficient. No fallback to a user-owned socket, journal or setup.

## Verifier and evidence

For a supervised job the root lifecycle owner calls the pinned module's
`supervised(fd)` entry point instead of `main`. The inherited private Linux
sequenced-packet socket is not passed to the node or verifier. The gate sends
`{node: pid}` after dropping privileges, then `{record: entry}` in fsync order,
then `{stopped: true}` after node exit and worker drain, one JSON packet each.
Only `ok` authorizes progress. The owner must wait for an off-computer durable
checkpoint matching the exact sequence and digest of `ready` before replying;
socket failure or refusal is fatal to the supervised trial. The local journal
and the standalone invocation alone provide no such durability guarantee.

One JSON line on stdin, cwd `/`, clean environment, 30 seconds. Fields:
`trialId`, `repoId`, `projectId`, `path` (absolute checkout), `generation`
(UUID), `taskId`, `attempt` (integer), `parentTaskId`, `sessionId`, `runId`,
`reason` (`fresh|reuse|restore|takeover|handoff`), `head` (full actual OID).
Absent task fields including attempt and absent run are JSON null. Validate
path, common Git directory, generation and HEAD against QA policy before any
writes. Preserve prior edits or refuse. Require unchanged gitlinks and measure
actual root and dependency manifests. Only exit zero and one JSON object
`{"ok":true,"head":"<same OID>","gitlinksUnchanged":true,"treeDigest":"<64 lowercase hex SHA-256>"}`
approve. The node re-reads HEAD. Setup follows initial approval; `handoff`
checks again after setup, including reuse of an idle host. A busy checkout is
refused, not verified while an agent is working. Speculative starts wait for
the first send.

The supervisor appends and fsyncs `/var/lib/fleetd-bench/launch.jsonl` before
acknowledging events. Join by trial, repo, generation, session and run, not by
title. `intent` precedes checkout, `check` includes the authenticated request
before QA runs, `verified` records the accepted HEAD and digest, `ready` means
ready for handoff, not proof the agent ran or finished. `failed` and `aborted`
are not removal. Only `removed` or `retained` (including `gitlinks` true,
false or null if unreadable) reports observed disposition. Missing evidence
is **unknown**. Preserve this journal separately from the disposable home.
