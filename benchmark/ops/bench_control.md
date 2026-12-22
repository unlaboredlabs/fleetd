# Disposable private Git controller

For `offline-native-private-git-v1` only. This is not a normal workspace hub,
a grant to start a trial, or a way to certify a run. Repack the node and
`bench_native.py` and `bench_native_host.py`, recompute the module, network,
image and manifest pins, and obtain series approval before connecting.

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

The owner imports `serveBenchScopeTLS` from `fleetd/src/bench_control/scope.ts`
and awaits `serveBenchScopeTLS({address,ca,caSha256,cert,key,clientSha256,deadlineMs}, open)`.
Bind `address` to the assigned local interface with explicit `:8444`. Here `cert` and `key`
are the **server** leaf (SAN `scope.qa.bench.invalid`) and its private key.
`deadlineMs` is QA's upper bound for the slot. The first pinned mTLS client
consumes the listener. It carries the same bounded scoped RPC frames as the
local Unix socket, not HTTP, a tunnel, a host mount or a selectable destination.

`open(identity, signal)` must independently check the signed reservation, pins,
cloud binding and actual deadline **before** starting the trial. Return only
`trial.scoped`, with any required turn-completion barrier before `reconcile`.
`acknowledge(row)` retains access and callback receipts and returns the canonical
hash. Loss of either end fences both until retirement is accepted. Never reconnect
or retry a mutation. Keep the owner running through independent closeout. Call
`close()` to stop listening or cancel an active link, not an accepted retirement.

## Controller box

From `fleetd/` with the pinned Bun release:

```sh
bun install --frozen-lockfile
bun build --target=bun --outfile=dist/bench-controller.js src/bench_control/guest.ts
bun --version
sha256sum dist/bench-controller.js
```

Pin both outputs. Copy only that JS bundle into the fresh controller image
with Bun and `/usr/bin/git`. Run `bun bench-controller.js` as a dedicated
unprivileged user in a clean environment. No host mounts or management access.
Allow inbound hub traffic only from QA's TLS edge and allow established replies.
Default-deny outbound except TCP to `observation.address` on 8443 and
`scope.address` on 8444. Use the approved IPs directly or map the fixed names
in a read-only hosts file. Otherwise allow only the assigned DNS resolver
(UDP/TCP 53) and restrict the two TCP destinations independently of DNS.
The guest never dials Git, the cloud, the node, the issuer, evidence or relay.
Use a private writable temporary directory for SQLite and scratch Git objects,
an unprivileged listen port and a clock synchronized with QA before launch.
The controller allows two seconds of clock skew at the cloud-issued start and
around each observation request. This covers small offsets between synchronized
VMs while staying short relative to a 60-second lease. It moves an outlying
observation time only to the nearest request boundary, keeps the granted
duration, and never moves the absolute deadline or TLS validity bounds.

**Set `notBefore` five minutes back on the CA and every leaf QA makes.** Neither the
controller nor Bun's TLS handshake allows any skew there. Measured on Bun 1.4.3:
a leaf starting 0.6 to 4.4 s ahead of the checking computer's clock is refused with
`CERT_NOT_YET_VALID`, both as the server's leaf (checked by `tls.connect` and
`https.request`) and as the client's (checked by `tls.createServer` and `Bun.serve`).
A CA starting ahead is refused the same way.

Send **one private JSON object on stdin, then EOF**. Do not pass keys in files,
arguments, environment variables or logs. QA issues a new bootstrap secret and
new hub, scope-server and client keys for each attempt, never reused. The series
CA signing key never leaves QA. Each leaf must already be valid and expire no
later than the actual attempt deadline (also checked against the slot ceiling).
The input fields are:

- `trial.origin`, `trial.evidence.origin`, `issuer.url` (origin plus exactly
  `/bench/v1/issue`) and `integrity.relay.origin`: four distinct fixed portless
  HTTPS origins from the approved policy. Pass only these nested fields, not
  the rest of the manifest or any other role's credentials.
- `listen: {host,port}` (guest IPv4 and port) and `tls: {cert,key}` (PEM hub
  leaf with the `trial.origin` hostname SAN and its key). QA terminates public
  TLS on 443 with the pinned public identity and verifies the assigned internal
  hub leaf on the second TLS hop. Preserve `Host`, paths, WSS upgrades and body
  lengths. No transforms, caching, redirects, retries or short idle timeout on
  driver wait. Allow 43 MiB envelopes for 32 MiB raw packs, and the separate
  evidence service must carry 17 MiB accepted-input requests plus its framing.
- `approval`: `assignment` from the [private Git contract](private_git/README.md)
  without the cloud-issued `binding` and `deadlineMs`, exact `expectation` from
  the signed reservation covered by the series commitment,
  manifest `repoId`, `originalPrompt`, and the ordered, unique `sessionUids` from
  native policy. Pin a workstream such as `W1`, writer branch `fleetd/T1-bench`,
  and the single Astra medium reviewer roster. Each launch needs a fresh UID.
- `bootstrap`: fresh high-entropy single-trial bearer (32–256 base64url characters),
  never shared with the model issuer, guest evidence broker or any other trial.
  Deliver all private inputs out of band, not in command lines or logs.
- `observation`: `address` is the approved `host:8443` for `POST /bench/v1/observe`.
  SNI and SAN remain `observe.qa.bench.invalid` regardless of the dial address.
  Supply the QA CA certificate `ca`, client
  leaf `cert` and `key` as PEM and `caSha256` and `clientSha256` as lowercase
  SHA-256 of DER. QA authenticates and pins the same client leaf on both ports.
- `scope`: `address` is the approved `host:8444` and `serverSha256` is the
  lowercase SHA-256 of the DER server leaf. SNI and SAN remain
  `scope.qa.bench.invalid`. Both addresses require a DNS name, IPv4 or bracketed
  IPv6 and the explicit port. They may use the same host. DNS grants no trust.

The entry starts `serveBenchControl` in a new private temporary home. `ready`
on stdout means listening, not proof of admission. SIGTERM or SIGINT cancels.
After shutdown and home removal it prints `stopped`; exit 0 means driver release,
not success or independent retirement. Any other exit or lost reply requires
independent fencing and reconciliation. Destroy the box even after a crash.

### Refusals and the journal

Between `ready` and `stopped`, stdout carries one line per event, a UTC time then a
fixed text. No line or answer holds a token, key, request body or raw error:

- `enrollment received`, `enrollment issued`, `enrollment refused: <code>`
- `node join received`, `node join refused: <code>`, `node enrolled`
- `ticket unused: expired`, or `closed` when the trial ended first
- `start refused: certificate`, instead of `ready`, for an own leaf or CA it cannot use
- `verify refused` or `revision refused`: a request the trial may not make now, such as a
  second dispatch while the first still runs. It gets a 403, the record gets
  `callbackRefused {intent}`, and the attempt goes on
- `controller stopped: <code>`, once, when the attempt ends early: `cancelled`, `deadline`,
  `node_refused`, `node_unlinked`, `scope_lost`, `client_disconnected`, `request_refused`,
  `trial_failed`, or a code from the next section

A refused `publish`, a replayed request ID, a request in the wrong phase and a failed owner
or record still end the attempt.

A refused enrollment answers 403 with `{"refused":"<code>"}` to the holder of the
bootstrap bearer only. Anyone else gets a bare 403. The code names the check, or
the step under way when the attempt was cancelled:

| Code | Refused by |
| --- | --- |
| `body` | Content type, length, encoding or JSON form |
| `assignment_mismatch` | Any difference from the approval, or a cloud start over 2 s ahead (with `differenceMs`) |
| `deadline_too_close` | A deadline that has passed, or ends before the controller's own certificates |
| `scope_connection`, `scope_certificate` | The scope link, or its server's certificate |
| `observe_receipt`, `observe_certificate` | The observer's receipt, or its server's certificate |
| `receipt_clock` | A receipt over 2 s outside the request (with `differenceMs`) |
| `supervisor_verification`, `record_acknowledgement` | The owner's `verify` or `acknowledge` |
| `already_used` | The bootstrap was used before; this alone does not cancel the attempt |

Clock refusals add `differenceMs` (the other clock minus the controller's) and
`allowedMs`. When a peer refuses the controller's own client certificate, the
controller sees only a closed connection: `scope_connection` or `observe_receipt`.

Join codes are `wrong_address` (Host or URL), `not_open`, `not_websocket`, `trial_ended`, `hello`, `protocol`,
`signature`, `ticket_unknown`, `ticket_expired`, `machine_mismatch`,
`reserved_id` (the node asked to join as `hosted`), `no_ticket`, `node_identity`,
`record_acknowledgement` and `other`. Anyone can dial the link, so join lines stop at
100 per trial.

### A failed model turn

The product's own code carries it on, with its waits and its words. Codex's own two retry
settings stay 0. The new turn is a new dispatch in the same session, checkout, generation,
UID and Codex thread (`thread/resume`), and its only input is the text below.

| Failure | Carried on by | Waits | Run | Input |
| --- | --- | --- | --- | --- |
| 503 and other overload, network, a broken stream | The node | 15 s, 30 s, 1 min, then every 2 min, each ±10%, 30 times in one run | Same `runId`, new `alias` | `Continue where you left off.` |
| 429 | The controller's usage part | Until the reset Codex names, else 1, 2, 5, 10, then every 15 min | New `runId`, null `alias` | `Continue where you left off; the usage limit has reset.` |
| OpenAI at capacity: a 503 past the node's 30 retries, or "Selected model is at capacity" | The hub's own recovery | 1, 2, 4, 8, then every 15 min, each ±10%, without end; again from 1 min after a run of 5 min or more | New `runId`, null `alias` | The `task.recover` note |
| The network or another overload past the node's 30 retries | The hub's own recovery | 15 min, then 60 min, each ±10% | The same | The same |
| The content filter, once | The hub's own recovery | None | The same | The same |

Codex 0.179.0 passes a `Retry-After` header on in words only, so it isn't a reset it names.
One 429 parks its own session. Two sessions that hit a limit within ten minutes hold back
every new turn until one that started afterwards completes, as in the product. The wait
starts once the failed dispatch is retired at the relay.

The hub's own recovery is the one that ordinary tasks use (`hub/tasks/recovery.ts`), with its
three recoveries per writer or reviewer, over all its turns; an outage at capacity uses none.
A resumed run that a network failure ends within 5 minutes uses two. A second failure is the
same one again when its cause is, and for the network the last action too, however long the
work between them went well; only a new prompt to the writer (a repair, the next submission)
starts that over, though not the recoveries used. A stop by the content filter goes on in the same thread because Codex has
kept the flagged input by then. The note is
`task.recover` in the product's default words, around a `cause`, what the turn was `doing`
last and the recoveries `used`. The owner accepts exactly the text those three make.

The gate lets a dispatch follow only one that was sent, ended failed, published nothing and
is confirmed over by the owner's `reconcile`. Its first check is `reuse`; head, tree, uid and
generation must be the same. The record gets `dispatchFailed {dispatchId,runId,class,
apiStatus,next,tries}` for every failed turn: `next` is `retry`, `limit`, `recover` or `end`, `tries` the
dispatches so far. With `recover` it also has `note {cause,doing,used}`. A carried-on dispatch's `stage` and `launchIntent` name the failed one in
`continues`.

Any other failure ends the attempt at once, with `attemptEnded {code}` in the record:

| Code | When |
| --- | --- |
| `turn_auth`, `turn_invalid_request`, `turn_refused`, `turn_other` | The product doesn't carry it on either. Codex names no kind for a plain 400, so that is `turn_other` |
| `turn_tries_spent` | A turn failed after the runner had counted [64 failed tries](bench_duplex.md). 30 retries are 31 failed calls, so a lasting outage ends here, in the third run, before the product's own recovery gives up. By most of the 64 it scores `unknown` (408, 429, 499, 5xx or broken answers) or `failed` (other 4xx), the same for every tool |
| `review_no_verdict` | A reviewer's turn completed without a verdict |
| `turn_recoveries_spent` | The product's own recovery gives up too: a second stop by the content filter, a third time the same network failure, or no recoveries left |
| `turn_no_commit` | A writer's turn completed and its commits change nothing: none (also when the branch was moved back to an older commit), an empty one, or a change and its revert. Nothing is published |
| `publish_refused` | A limit of the trial: the commit changes a submodule link or `.fleetd/pre-push.json`. Nothing is published |
| `turn_private_unsupported` | The product would go on in a way the trial can't: after Codex or the runner's process for it exits (also when the owner's revision program fails on a publish), after a stall, in a new or compacted thread, or after a turn that never started. A writer's turn that completes with nothing published ends so too, but the runner publishes first or stops, so only a fault in it gets there. One exception is the writer's doing: it renamed or deleted its assigned branch. The signed journal then has `revisionRefused` with `code: turn_branch_gone`, for that case only, and the attempt scores `failed`; if the controller sees the node's link drop first, its code is `node_unlinked` |

A reviewer whose verdict is in is done, but its turn goes on to its end, as in the product.
One that breaks off now isn't carried on: every 5 s the controller asks the node whether it
kept the turn to try again, and interrupts it if so. That never waits for the owner, who is
asked to `reconcile` the dispatch only once its turn has ended.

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
`evidence.sock`, not through these routes. The scope link also carries round
records: timestamped dispatch and callback receipts, launch and input hashes,
turn and review identifiers, review dispositions and verdict hashes, revision
and merge records, checkout reconciliation and Git packs. It is not a transcript
feed or an independent clock. The owner joins `delivered(dispatchId)`
to that measured input. `reconcile(dispatchId, checks)` must return true after the
durable turn and both its checks, `fresh` (`reuse` for a carried-on dispatch) and `handoff`
(`reason,head,treeDigest`). It is asked only about a turn that has ended, and for a failed
dispatch too, before its successor; it must not wait for driver exit or seal. After fencing and retaining `change-N`,
`readback-N` and `snapshot-N`, `readback()` returns the timestamp of completed
independent verification. Only then can `grade(request,pack,signal)` authorize
another submission. See the [landing and replay requirements](private_git/README.md).

Each `reviewAccepted` carries two lowercase SHA-256 hex digests, both over UTF-8
without a trailing newline. `argsSha256` hashes the RFC 8785 (JCS) serialization
of the parsed `report` arguments as received, excluding only the CLI's routing
field `op`. `verdictSha256` hashes the exact stored `review_verdicts.data` bytes
after the hub validates, normalizes and stamps the verdict.

On final disposition `wait` releases the driver. The controller revokes the node
and callbacks, closes the server and database, and requests owner retirement.
`cancel()` fences an interrupted run. `stopped` means controller shutdown only.
`captureLedger(bytes)` must durably retain and return the SHA-256 of the exact raw
ledger through the synced destroy intent before removal. Destruction, independent
guest seal/checkpoint, storage and credential cleanup (including controller home),
usage reconciliation and final closeout remain separate owner-side evidence.
