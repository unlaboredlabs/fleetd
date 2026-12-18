# Disposable private Git controller

For `offline-native-private-git-v1` only. This is not a normal workspace hub,
a grant to start a trial, or a way to certify a run. Repack the node and
`bench_native.py` and `bench_native_host.py`, recompute the module, network,
image and manifest pins, and obtain separate approval before connecting.

## Two principals

The independent owner calls `startPrivateTrial` from `fleetd/src/bench_witness/index.ts`.
It owns the loopback destination, root pack, custody, authenticated evidence
and QA callbacks. Its protected service must outlive the controller and guest.
Bind each fresh owner and private origin to **one** approved reservation. Never
restart or reuse one after failure. Export only the operations in `trial.scoped`
as authenticated, trial-bound RPCs; keep `signal` as a local abort signal driven
by independent cancellation, loss of the owner link, seal or expiry. Do not
expose the trial object, observer, credentials, sink, filesystem, grade, cleanup
or host control to the hub. An operator must enforce this separation outside
the hub process and administrative boundary.

Use `serveBenchScope` and `openBenchScope` from `fleetd/src/bench_control/scope.ts`
in the two Bun processes. The owner awaits `serveBenchScope(path, open)` in a
fresh private `0700` directory. Use an absent absolute socket path (at most 103
bytes). Its `open(identity, signal)` must independently check the reservation,
including the cloud binding and deadline, **before** starting the trial. Return
only `trial.scoped`, with any required turn-completion barrier before `reconcile`.
Keep the owner running through independent closeout. `close()` stops the listener
or cancels an active link, not an accepted retirement.

Bind-mount only the resulting `0600` socket read-only into the isolated controller
under the same effective UID. This private mount is the capability: no other
process may have access. Set the controller's `open` to `(identity, signal) =>
openBenchScope(mountedPath, identity, signal)`. The first connection consumes the
listener. A lost connection aborts both sides until retirement is accepted; never
retry or reconnect. The controller shutdown signal cancels opening only.

In a disposable Bun process import `serveBenchControl` from
`fleetd/src/bench_control/index.ts`. The operator passes:

- `home`: an absolute, **nonexistent** private `FLEETD_HOME` on disposable storage.
  `listen: {host,port}`, `origin` (HTTPS origin only) and `tls: {cert,key}` for
  this trial. No normal hub server, user API, cloud workspace, or extra runner.
- `approval`: `assignment` from the [private Git contract](private_git/README.md)
  without the cloud-issued `binding` and `deadlineMs`, exact cloud `expectation`,
  manifest `repoId`, `originalPrompt`, and the ordered, unique `sessionUids` from
  native policy. Pin a workstream such as `W1`, writer branch `fleetd/T1-bench`,
  and the single Astra medium reviewer roster. Each dispatch needs a fresh UID.
- `bootstrap`: fresh high-entropy single-trial bearer (32–256 base64url characters),
  never shared with the model issuer, guest evidence broker or any other trial.
  Deliver all private inputs out of band, not in command lines or logs.
- `observation`: `address` is the RFC1918 IPv4 pinned at packing, on the hub's
  private link to the independent owner, never the guest. The controller dials
  that address directly, no DNS, with SNI and SAN `observe.qa.bench.invalid`,
  port 8443, `POST /bench/v1/observe`. Supply a fresh trial-only CA `ca`, client
  leaf `cert` and `key` as PEM and `caSha256` and `clientSha256` as lowercase
  SHA-256 of DER. QA authenticates and pins the same client leaf.
- `open(identity,signal)` returns only the scoped publisher and supervisor proxies
  for that assignment. The signal cancels opening, **not** owner retirement.
  The owner must independently enforce the original deadline, custody and
  non-reuse. `acknowledge(row)` retains access and callback receipts and returns
  the canonical hash. An ambiguous call must abort, never retry a mutation.

Only `POST /bench/v1/enroll`, `POST /bench/v1/control` and the signed node link
`/node/link` are exposed. A nonce-bound pristine QA read and active custody precede
the one-use join ticket. The broker binds all control requests to the original
job, trial and deadline and supplies a fresh UUID per call. Stage the group-shared
checkout at `/var/lib/fleetd-bench-trial/repo` without checking out the writer
branch. Install published Git objects before the publish callback, without moving
refs. The node advances the next clean checkout, including the verified squash
on a new submission. Only stage and revision stage return packs.

## Evidence and shutdown

The private native supervisor sends scope, durable ACKs, actual accepted input
and both recursive emptiness observations directly to QA through the protected
`evidence.sock`, not through these routes. The owner joins `delivered(dispatchId)`
to that measured input. `reconcile(dispatchId, checks)` must return true after the
durable turn and both `fresh` and `handoff` checks (`reason,head,treeDigest`);
it must not wait for driver exit or seal. After fencing and retaining `change-N`,
`readback-N` and `snapshot-N`, `readback()` returns the timestamp of completed
independent verification. Only then can `grade(request,pack,signal)` authorize
another submission. See the [landing and replay requirements](private_git/README.md).

On final disposition `wait` releases the driver. The controller revokes the node
and callbacks, closes the server and database, and requests owner retirement.
`cancel()` fences an interrupted run. `stopped` means controller shutdown only.
`captureLedger(bytes)` must durably retain and return the SHA-256 of the exact raw
ledger through the synced destroy intent before removal. Destruction, independent
guest seal/checkpoint, storage and credential cleanup (including controller home),
usage reconciliation and final closeout remain separate owner-side evidence.
