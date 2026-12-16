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
   `codex`. The connected lifecycle launcher may assign only `chat` or `codex`;
   the bridge's separate Messages fixture grants no such approval.
   Discovery is local. `revoke(session_id, dispatch_id)` closes the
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

## Connected lifecycle chat fixture

From `benchmark/ops`, run `python3 -m unittest -v test_bench_duplex.RelayTest.test_lifecycle_approved_chat`
for the isolated loopback relay, in-memory readback, assigned chat, plain and
streaming exchanges, retirement, closure and shutdown. No provider is involved.
`fixtures/chat/` contains the exact synthetic requests and replies. Use the
stream request with `cancel.response.sse` and disconnect after that prefix;
`responseEnd` without the cancel is a failed interval. Each raw line of
`refused.requests.jsonl` must return local 403 with no relay request. Do not
parse and reserialize those lines: one deliberately repeats a key.

Only assigned `POST /v1/chat/completions` is admitted. All objects below are
exact, with no extras or nulls unless specified. `?` denotes an optional key.
The normal HTTP, 8 MiB request, duplicate-key, finite-number and wire limits
apply. The bridge sends the original request bytes, not a reconstruction.

- Require `{model:'gpt-6.3-astra',reasoning_effort:'medium',messages:[Message,...],stream:bool,stream_options?,tools?,tool_choice?}`.
  Streaming requires `stream_options:{include_usage:true}`; plain forbids it.
- Message is `{role:'system'|'developer'|'user'|'assistant',content:Text}`,
  `{role:'assistant',content?:Text|null,tool_calls:[Call,...]}` or
  `{role:'tool',tool_call_id:ID,content:Text}`. Text is a string or a nonempty
  array of `{type:'text',text:string}`. Call is
  `{id:ID,type:'function',function:{name:Name,arguments:string}}`.
  IDs for tool calls and function names match `[A-Za-z0-9_-]{1,128}` in full.
- `tools` has 1..128 unique names, each declaration
  `{type:'function',function:{name:Name,description?:string,parameters?:object,strict?:bool}}`.
  Description and compact JSON parameters use the Responses limits (16384
  and 65536 UTF-8 bytes). `tool_choice` requires tools: `auto`, `none`,
  `required` or `{type:'function',function:{name:Name}}` naming one of them.

Require HTTP 200 and `application/json` (plain) or `text/event-stream`
(streaming). Each JSON envelope has `id` (nonempty string), `created` (Count),
`model` (same pinned model), `object`, `choices` and `usage`. IDs and creation
times stay constant. Count is a nonnegative JSON integer. Usage is exactly
`{prompt_tokens:Count,completion_tokens:Count,total_tokens:Count,completion_tokens_details?:{reasoning_tokens:Count}}`;
total is prompt plus completion and reasoning cannot exceed completion.

- Plain `chat.completion` has Usage and one choice
  `{index:0,message,finish_reason,logprobs?:null}`. Message is
  `{role:'assistant',content:string,refusal?:null,tool_calls?:[Call,...]}`;
  content may be null with calls. Finish is `tool_calls` iff there are calls,
  otherwise `stop` or `length`.
- Each SSE event is `data: ` and one `chat.completion.chunk` JSON line,
  then a blank line (LF or CRLF). Until the usage chunk, require `usage:null`
  and one choice as above with `delta` instead of `message`. Before finish,
  `finish_reason:null` and delta has `role:'assistant'` on the first event only,
  `content?:string|null`, `refusal?:null`, `tool_calls?` (nonempty array).
  Noninitial output needs string content or calls. New calls add `index` to
  Call, consecutive from zero; continuations are `{index:existing,function:{arguments:string}}`.
  After text or calls require one finish with `delta:{}`, then `choices:[]`
  with Usage, then `data: [DONE]` and a blank line, no further bytes.

The bridge checks plain bodies before releasing them and SSE events as they
arrive, independent of frame boundaries. Invalid responses break coverage;
only an actual stream cancellation permits an incomplete response.
