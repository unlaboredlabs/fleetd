# Bench duplex v3 (offline staging only)

`bench_duplex.Bridge` is an opt-in dependency of the protected supervisor,
not an ordinary node relay or a job admission path. No production credentials,
provider discovery, network policy or authorization are provisioned here.
For `relayId: null` do not construct it or expose a model endpoint. A journal
alone is not qualification.

Run the local synthetic TLS fixture in `benchmark/ops` with Python 3.11+ and
the packages in `requirements-duplex.txt` installed in an isolated environment:

```sh
python3 -m unittest -v test_bench_duplex
```

## Protected caller contract

Load the modules and dependencies only from trusted, pinned paths outside the
trial. Keep the supervisor, TLS socket, journal directory and pinned cgroup and
network namespace handles outside workload control through drain. The supervisor
provides the independently approved binding, manifest policy, measured scope,
fresh bridge identity, one-use authorization, absolute monotonic job deadline
and a nonblocking `on_break()` that immediately signals irreversible stop.
`cafile` allows a private fixture CA; hostname and SPKI checks still apply.
Never log the authorization or put it in a workload environment.

Serialize these calls and journal barriers; the bridge keeps sequencing and
heartbeats running on its own thread. A barrier means freeze appends, emit one
record in the protected spool, wait for the holder's exact durable `bench.ack`
using `check()` while waiting, then pass that journal sequence to the bridge.
It rechecks the record and hashes the actual raw line including LF.

1. After locking policy, before workload exec, call `ready(scope)`. Include its
   returned fields in `networkLocked` alongside `trialId`, `mode`,
   `networkSha256` and `scope`. Require the verified lock barrier, then
   `activate(seq)` before execution. Keep checking policy and `check()`.
2. Before **each** dispatch, including the first, commit exactly
   `{event:'modelAssigned',sessionId,dispatchId,api,model,effort:'medium'}`.
   Pass `serve(listener, session_id, dispatch_id, api, model, seq)` a fresh
   IPv4 stream socket bound to `127.0.0.1` in the protected workload network
   namespace. The supervisor supplies and verifies that namespace; the bridge
   takes ownership of the socket. Only after independent QA readback and echo
   does it return the dispatch-local bearer token. Supply that token and the
   listener's `/v1` base URL only to the assigned harness. Never forward its
   headers to QA. The assignment is not the post-send turn witness.
3. Only `gpt-6.3-astra` with explicit medium effort. Native `codex` uses
   Responses, no compact. Lifecycle additionally requires the protected
   `lifecycle` mapping of approved tool session IDs to `chat`, `messages` or
   `codex`. Discovery is local. `revoke(session_id, dispatch_id)` closes the
   endpoint, settles streams and waits for QA retirement before a successor.
4. Fence starts and writes, call `fence()` to retire remaining assignments,
   stop all trial work and verify recursive `populated 0` on the same parent.
   Commit `empty` with `populated:0`, the lock identities and scope. Only then
   `drain(seq)` sends the reference, waits for QA's independent prefix check,
   requests drain and verifies the unchanged v6 attestation. Include its
   returned fields in `networkDrained` before seal and reconciliation.
5. Always `close()` in cleanup. A break, lost observer, policy change, missing
   proof, error or deadline means stop and coverage unknown. Never reconstruct
   a bridge for the attempt or delay cancellation/release for evidence.
