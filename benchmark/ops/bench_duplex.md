# Bench duplex v4 (offline staging only)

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

`PauseTest` makes real pauses and packet losses of up to 32 s and takes about a minute.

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

## Silence and pauses

The connection may be silent for less than 30 s. A heartbeat gap or an
unacknowledged message of 30 s, or an opening that takes 30 s, breaks the
interval for good. A pause never extends the job's deadline.

After a pause TCP waits up to about as long again before it retries, so 15 s
without a network can cost close to 30 s of silence. The bridge therefore caps
its retry wait at 2 s with `TCP_RTO_MAX_MS` (option 44, Linux 6.15 or later),
before the socket connects, so the TLS and WebSocket opening is covered too. It
also allows 20 connection tries (`TCP_SYNCNT`): at 2 s apart, the usual 6 would
give up after 13 s.
The referee sets the same cap wherever the public connection ends, since each
side retries its own data. On an older kernel the bridge goes on without it; a
15 s pause then usually survives but isn't guaranteed. `hello` says which it
was, in `tcpRtoMaxMs`: `2000`, or `null` where the kernel has no such option.
The referee keeps it with its record of `hello`. It is evidence about the
connection, not a proof: no journal record or signed body carries it.

Retries 2 s apart would use up the kernel's usual 15 in about 28 s, so the
kernel would end a connection before the 30 s limit does. The bridge sets
`TCP_USER_TIMEOUT` to 60 s, which replaces that count. The referee must do the
same at its end, or raise `tcp_retries2`, since either end can give up. Nothing
else changes: the socket has no keepalive, and a message still unacknowledged
after 30 s has already broken the interval.
A total loss of packets surely survives only up to just under 27 s: 30 s less a
heartbeat (1 s), as the silence starts before the loss, and a retry gap (2 s),
as it ends after it. A longer one may survive or not; 30 s never does.

## Model errors and broken answers

Every API and both arms follow the same rules. The attempt goes on after any
error the model provider returned; a fault of the relay ends it as unknown.

| Message to the bridge | Exact `data` |
|---|---|
| `response` | `{id, status, contentType, retryAfter}` |
| `body` | `{id, bytes}`, 1 to 32768 raw bytes in base64 |
| `responseEnd` | `{id, end}`, `end` one of `complete`, `broken`, `cancelled` |

- `status` is 200 to 299 (chat: 200) or 400 to 599. `contentType` is
  `application/json` or `text/event-stream` on success, `application/json` or
  `text/plain` on an error. `retryAfter` is null or, on an error only, whole
  seconds from 0 to 86400. No other upstream header is forwarded.
- 401, 402, 403 and 407 concern the referee's own account, so they break the
  interval, as does any other status, key or type.
- `complete` ends a whole answer. A success is checked as below, usage included.
- `broken` means the provider's answer broke off. The tool gets the whole events
  so far, then a connection closed without its final chunk; with no `response`
  before it, one closed without a reply. A partial event is dropped.
- `cancelled` answers the bridge's own `cancel` only.
- For its own fault the relay closes the WebSocket. It never sends `broken`.

An error body is rebuilt as `{"error":{"message","type","code","param"}}`.
`type` and `code` pass if they are lowercase letters and underscores, `param` if
it is a field path such as `input[2].id`, otherwise they are null. `message`
passes unchanged unless it is over 2048 characters or holds anything that looks
like an account, project, key or request identifier, an email, a URL or an
unbroken run of 16 letters and digits. Then the whole message is replaced by the
status and its standard phrase. So is the message of a body that isn't JSON, is
over 64 KiB or broke off; the tool still gets the status and a whole reply.
If a replaced message held a plain wait, such as `try again in 6.2s`, `450ms` or
`20 seconds`, the fixed text ends with that wait and nothing else of the message.
Errors inside a 200 answer (`error`, `response.failed`, and chat's `error`
object, after which chat ends `broken`) are cleaned the same way. For `codex` and
`messages`, an event with no `data:` line, or whose data isn't a JSON object,
passes unchanged; if it mentions an error and holds such an identifier, it is dropped.
Successful answers pass unchanged, with the answer's own ID.

Each forwarded request has the next `id`, from 1, and exactly one `responseEnd`,
so the referee's log proves every try. After 64 tries of the attempt that had an
error status or ended `broken`, the bridge answers 429 itself and forwards
nothing. A turn still running then may finish. For a turn that failed, the native
host reads the count once, after the turn's process is gone and all its calls have
ended and been counted; if the tries are spent, the turn isn't carried on and the
attempt ends (`turn_tries_spent`).
An error inside a stream that ended `complete` isn't one of the 64;
only the job's deadline and its signed compute cost bound those. No token count
ends an attempt. Tokens are the referee's to count: a try without usage is
unknown, never zero.

## Connected lifecycle chat fixture

From `benchmark/ops`, run `python3 -m unittest -v test_bench_duplex.RelayTest.test_lifecycle_approved_chat`
for the isolated loopback relay, in-memory readback, assigned chat, plain and
streaming exchanges, retirement, closure and shutdown. No provider is involved.
`fixtures/chat/` contains the exact synthetic requests and replies. Use the
stream request with `cancel.response.sse` and disconnect after that prefix;
a `complete` end without the cancel is a failed interval. Each raw line of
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

A success is HTTP 200 and `application/json` (plain) or `text/event-stream`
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
arrive, independent of frame boundaries. A success that is invalid breaks
coverage; only an actual cancellation or a `broken` end permits an incomplete one.
