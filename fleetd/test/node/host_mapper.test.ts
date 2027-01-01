// Replays recorded Claude Code transcripts (test/fixtures/runner) through the session host's stream mapper.
// "in" lines drive fleetd's side (send, answer, interrupt) and
// must come out as recorded; "out" and "stderr" lines are fed; the "meta" exit ends the process. The classifier is a
// recorder, so these tests pin the evidence the real classifier receives.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ItemStatus, PermissionDecision, RunFailure, SendMode, ThreadItem } from "../../src/shared/sessions.ts";
import type { ExitInfo, RunnerEvent, RunOutcome } from "../../src/node/runner/host/events.ts";
import { classify, type FailureEvidence } from "../../src/node/runner/host/failure.ts";
import { StreamMapper, type Classify, type Now } from "../../src/node/runner/host/mapper.ts";
import { claudeDriver } from "../../src/node/runner/host/session.ts";
import { routineGroup } from "../../src/shared/lead_groups.ts";
import { decode, type Input, type Line } from "../../src/node/runner/host/protocol.ts";
import type { SpanWire } from "../../src/node/runner/host/spans.ts";
import { reviewUsage } from "../../src/hub/workspace_usage/read.ts";

export const FIXTURES = join(import.meta.dir, "../fixtures/runner");
const AT = "2026-10-18T10:00:00.000Z";
/** The recorded line's time: fixtures carry ms since the process started. */
const nowAt = (ms = 0): Now => ({ at: AT, ms: 1_792_000_000_000 + ms });
const now = () => nowAt(0);

test("Claude's background Bash task is a visible wait and its native notice starts only one turn", () => {
  const host = claudeDriver(new StreamMapper("worker", classify));
  const feed = (message: object) => host.line(JSON.stringify(message), now())!;
  host.send("first", "test", "plain");
  feed({ type: "command_lifecycle", command_uuid: "first", state: "started" });
  feed({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "check", name: "Bash", input: { command: "bun test", run_in_background: true } }] } });
  const job = feed({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "check", content: "running" }] }, tool_use_result: { backgroundTaskId: "task" } });
  expect(job.events).toMatchObject([{ Item: { id: "check", status: "completed", kind: { background: true, waitForExit: true } } }]);
  feed({ type: "result", subtype: "success", is_error: false, result: "Done", user_message_uuid: "first" });
  const notice = feed({ type: "system", subtype: "task_notification", status: "completed", tool_use_id: "check" });
  expect(notice.events).toEqual([{ WatchEnded: { tool_use_id: "check" } }]);
  expect(notice.wake).toBeUndefined();
  const reply = feed({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Passed" }] } });
  expect(reply.events.filter(event => "RunStarted" in event)).toHaveLength(1);
});

test("plain Claude lead messages cannot join unrelated turns, nor starve a waiting person or wake", () => {
  const host = claudeDriver(new StreamMapper("lead", classify));
  const send = (id: string, group?: string) => host.send(id, id, "plain", undefined, group).replies;
  const finish = (id: string) => host.line(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", user_message_uuid: id }), now())?.replies;
  expect(send("first")).toMatchObject([{ uuid: "first" }]);
  expect(send("person", "ada")).toEqual([]);
  for (const id of ["wake", "later", "last"]) expect(send(id)).toEqual([]);
  for (const id of ["two", "three", "four", "five"]) expect(send(id, id)).toEqual([]);
  const order = ["first", "person", "two", "three", "four", "wake", "five", "later", "last"];
  for (const [index, id] of order.entries()) {
    host.line(JSON.stringify({ type: "command_lifecycle", command_uuid: id, state: "started" }), now());
    const next = order[index + 1];
    expect(finish(id)).toMatchObject(next ? [{ uuid: next }] : []);
  }
  expect(host.hasOpenRun()).toBe(false);
});

test("a person's message joins a background turn that is theirs or nobody's at once, and never another person's", () => {
  const lead = () => {
    const host = claudeDriver(new StreamMapper("lead", classify));
    const send = (id: string, group?: string, mode: SendMode = "plain") => host.send(id, id, mode, undefined, group).replies;
    const start = (id: string) => void host.line(JSON.stringify({ type: "command_lifecycle", command_uuid: id, state: "started" }), now());
    const finish = (id: string) => host.line(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", user_message_uuid: id }), now())?.replies;
    return { send, start, finish };
  };
  for (const wake of [routineGroup(), routineGroup("ada")]) {
    const { send, start, finish } = lead();
    send("wake", wake);
    start("wake");
    for (const id of ["1", "2", "3", "4", "5"]) expect(send(id, "ada", "boundary")).toMatchObject([{ uuid: id }]);
    // The turn is Ada's now: no later wake and no other person joins it, and a turn of its own stays one.
    expect(send("wake2", routineGroup())).toEqual([]);
    expect(send("bo", "bo", "boundary")).toEqual([]);
    expect(finish("5")).toEqual([]);
  }
  for (const wake of [routineGroup("bo"), undefined]) {
    const { send, start } = lead();
    send("wake", wake);
    start("wake");
    expect(send("1", "ada", "boundary")).toEqual([]);
  }
  const { send, start } = lead();
  send("wake", routineGroup());
  start("wake");
  expect(send("own", "ada", "plain")).toEqual([]);
});

test("a waiting person's message goes into a waiting wake's turn as soon as that starts", () => {
  const host = claudeDriver(new StreamMapper("lead", classify));
  const line = (message: object) => host.line(JSON.stringify(message), now())!;
  host.send("bo", "bo", "boundary", undefined, "bo");
  line({ type: "command_lifecycle", command_uuid: "bo", state: "started" });
  host.send("wake", "wake", "plain", undefined, routineGroup("ada"));
  for (const id of ["1", "2", "3", "4"]) expect(host.send(id, id, "boundary", undefined, "ada").replies).toEqual([]);
  const out = line({ type: "result", subtype: "success", is_error: false, result: "done", user_message_uuid: "bo" });
  expect(out.replies).toMatchObject([{ uuid: "1" }, { uuid: "2" }, { uuid: "3" }, { uuid: "4" }]);
});

test("Claude targets each startup interrupt on its queued receipt unless withdrawn or stopped", () => {
  const host = claudeDriver(new StreamMapper("worker", classify));
  const life = (id: string, state: string) => host.line(JSON.stringify({ type: "command_lifecycle", command_uuid: id, state }), now())!;
  host.send("brief", "task", "plain");
  for (const id of ["one", "withdrawn", "two", "stopped"]) {
    expect(host.send(id, id, "now").replies).toMatchObject([{ uuid: id }]);
  }
  host.withdraw("withdrawn");
  life("brief", "started");
  expect(life("one", "queued").replies).toMatchObject([{ request: { send_now: true, message_uuid: "one" } }]);
  expect(life("withdrawn", "queued").replies).toEqual([]);
  expect(life("withdrawn", "cancelled").events).toContainEqual({ Withdrawn: { run_id: "withdrawn", cancelled: true, by_stop: false } });
  expect(life("two", "queued").replies).toMatchObject([{ request: { send_now: true, message_uuid: "two" } }]);
  host.stop();
  expect(life("stopped", "queued").replies).toEqual([]);
  expect(life("stopped", "cancelled").events).toContainEqual({ Withdrawn: { run_id: "stopped", cancelled: true, by_stop: true } });
});

for (const stopped of [true, false]) test(`Send Now interrupts a cold compaction without joining its held wake (stopped: ${stopped})`, () => {
  const host = claudeDriver(new StreamMapper("lead", classify, () => {}, { minTokens: 100_000, ttlMs: 3_600_000 }, { ms: 0, context: 150_000 }));
  const line = (message: object) => host.line(JSON.stringify(message), now())!;
  const start = (uuid: string) => line({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
  const compact = host.send("wake", "routine", "plain").replies[0] as { uuid: string };
  start(compact.uuid);
  const interrupt = host.send("human", "direct", "now", [], "ada");
  expect(interrupt.replies).toMatchObject([{ request: { subtype: "interrupt" } }]);
  const requestId = (interrupt.replies[0] as { request_id: string }).request_id;
  const turn = stopped ? "stopped" : "nothing_waiting";
  expect(line({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { turn } } }).events)
    .toMatchObject([{ SendNow: { run_id: "human", outcome: turn } }]);
  const finish = (uuid: string) => line({ type: "result", subtype: "success", is_error: false, result: "done", user_message_uuid: uuid });
  const after = finish(compact.uuid);
  if (stopped) {
    expect(after.events).toContainEqual(expect.objectContaining({ RunEnded: expect.objectContaining({ run_id: "wake", outcome: "Interrupted" }) }));
    expect(after.replies).toMatchObject([{ uuid: "human" }]);
  } else {
    expect(after.replies).toMatchObject([{ uuid: "wake" }]);
    start("wake");
    expect(finish("wake").replies).toMatchObject([{ uuid: "human" }]);
  }
  expect(start("human").events).toContainEqual({ RunStarted: { run_id: "human" } });
});

type Replay = {
  /** Everything but the time spans, which are in `spans`. */
  events: RunnerEvent[];
  spans: SpanWire[];
  evidence: FailureEvidence[];
  /** (recorded stdin line, the line the mapper wrote for it) */
  inputs: [unknown, unknown][];
  replies: Input[];
  /** Recorded stdin lines the mapper writes itself as replies (a `send_now` on its message's `queued`). */
  expectedReplies: unknown[];
  sent: string[];
};

const fixtures = () => readdirSync(FIXTURES).sort();
const fileOf = (name: string) => (name.endsWith(".jsonl") ? name : `claude-2.1.302-${name}.jsonl`);
const records = (name: string): any[] =>
  readFileSync(join(FIXTURES, fileOf(name)), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const json = (v: unknown) => JSON.parse(JSON.stringify(v));

/** `beforeExit` runs just before the recorded exit, e.g. to mark the node as stopping. */
function replay(name: string, beforeExit: (m: StreamMapper) => void = () => {}): Replay {
  const evidence: FailureEvidence[] = [];
  const recorder: Classify = (e) => {
    evidence.push(e);
    const f: RunFailure = { class: "other", message: e.text || "no text", retries: 0 };
    if (e.apiErrorStatus !== undefined) f.apiStatus = e.apiErrorStatus;
    return f;
  };
  const mapper = new StreamMapper("s", recorder);
  const out: Replay = { events: [], spans: [], evidence, inputs: [], replies: [], expectedReplies: [], sent: [] };
  // The steer probe's fixtures name their steer, and which mode sent it.
  let steer: [string, string] | undefined;
  for (const rec of records(name)) {
    const msg = rec.msg;
    const ms = typeof rec.ms === "number" ? rec.ms : 0;
    if (rec.dir === "meta" && msg.steer !== undefined) steer = [msg.steer, msg.scenario];
    else if (rec.dir === "in") {
      let ours: Input;
      if (msg.type === "user") {
        const runId: string = msg.uuid;
        out.sent.push(runId);
        const mode: SendMode = steer?.[0] !== runId ? "plain" : steer[1] === "steer-send-now" ? "now" : steer[1] === "steer-joined" ? "boundary" : "plain";
        const lines = mapper.send(runId, msg.message.content, mode);
        expect(lines.length).toBe(1);
        ours = lines[0]!;
      } else if (msg.type === "control_request" && msg.request.send_now === true) {
        out.expectedReplies.push(msg);
        continue;
      } else if (msg.type === "control_request" && msg.request.subtype === "cancel_async_message") {
        ours = mapper.withdraw(msg.request.message_uuid)!;
        expect(ours).toBeDefined();
      } else if (msg.type === "control_request" && msg.request.subtype === "interrupt") {
        ours = mapper.interrupt();
      } else if (msg.type === "control_request") {
        // `initialize` is the conformance probe's, not a session's.
        continue;
      } else if (msg.type === "control_response") {
        const answer = msg.response.response;
        const decision: PermissionDecision = answer.behavior === "allow" ? { behavior: "allow" } : { behavior: "deny", message: answer.message };
        ours = mapper.answer(msg.response.request_id, decision, "human", nowAt(ms))!;
        expect(ours).toBeDefined();
      } else throw new Error(`${name}: unexpected stdin line ${msg.type}`);
      out.inputs.push([msg, json(ours)]);
    } else if (rec.dir === "out") {
      const line = decode(msg);
      expect(line).toBeDefined();
      const mapped = mapper.feed(line!, nowAt(ms));
      out.events.push(...mapped.events);
      out.replies.push(...mapped.replies);
    } else if (rec.dir === "stderr") mapper.stderr(String(rec.raw).replace(/\n+$/, ""));
    else if (rec.dir === "meta" && msg.exit !== undefined) {
      beforeExit(mapper);
      const signal = msg.signal === "SIGKILL" ? 9 : msg.signal === "SIGTERM" ? 15 : null;
      const exit: ExitInfo = { code: typeof msg.exit === "number" ? msg.exit : null, signal, stderr_tail: mapper.stderrTail() };
      out.events.push(...mapper.exited(exit, nowAt(ms)));
    }
  }
  const events = out.events;
  out.events = [];
  for (const e of events) {
    if (typeof e === "object" && "Spans" in e) out.spans.push(...e.Spans);
    else out.events.push(e);
  }
  return out;
}

const runEnds = (events: RunnerEvent[]): [string, RunOutcome][] =>
  events.flatMap((e) => (typeof e === "object" && "RunEnded" in e ? [[e.RunEnded.run_id, e.RunEnded.outcome] as [string, RunOutcome]] : []));
const items = (events: RunnerEvent[]): ThreadItem[] => events.flatMap((e) => (typeof e === "object" && "Item" in e ? [e.Item] : []));
const texts = (events: RunnerEvent[]): string[] => events.flatMap((e) => (typeof e === "object" && "AssistantText" in e ? [e.AssistantText.text] : []));
const line = (v: unknown): Line => decode(v)!;
const none: Classify = () => undefined;

test("Claude Code 2.1.358 runs Bash and remembers its answer across a cold resume", () => {
  const first = replay("claude-2.1.358-allowlisted-tool.jsonl");
  const resumed = replay("claude-2.1.358-resume.jsonl");
  expect(items(first.events)).toContainEqual(expect.objectContaining({ status: "completed", kind: expect.objectContaining({ type: "command" }) }));
  for (const turn of [first, resumed]) expect(runEnds(turn.events).map(([, outcome]) => outcome)).toEqual([{ Completed: { text: "apricot" } }]);
});

test("the stdin writer reproduces every recorded input line", () => {
  let checked = 0;
  for (const name of fixtures()) {
    for (const [recorded, ours] of replay(name).inputs) {
      expect(ours, name).toEqual(recorded);
      checked++;
    }
  }
  // A user message per fixture, plus the permission answers and the interrupt.
  expect(checked).toBeGreaterThanOrEqual(22);
});

test("every sent run ends exactly once and the exit comes last", () => {
  for (const name of fixtures()) {
    const r = replay(name);
    const ends = runEnds(r.events);
    for (const runId of r.sent) expect(ends.filter(([id]) => id === runId).length, `${name}: ${runId}`).toBe(1);
    const last = r.events.at(-1);
    expect(typeof last === "object" && "Exited" in last, name).toBe(true);
    const status = new Map<string, ItemStatus>();
    for (const item of items(r.events)) status.set(item.id, item.status);
    expect([...status.values()].includes("running"), name).toBe(false);
    expect(json(r.replies), `${name}: replies`).toEqual([...r.expectedReplies, ...(STOPS_SINCE[name] ?? [])]);
  }
});

/** Replies fleetd sends now that the recording, made before, has none of; what claude did next is in it all the same. */
const STOPS_SINCE: Record<string, unknown[]> = {
  // A refused sign-in stops the run at its first retry (W791).
  "claude-2.1.302-auth-expired-401.jsonl": [{ type: "control_request", request_id: "fleetd-int-1", request: { subtype: "interrupt" } }],
};

test("api errors become failure evidence and never the agent's reply", () => {
  const cases: [string, string | undefined, number | undefined, string][] = [
    ["invalid-model", "unknown", 400, "API Error: 400 unknown provider for model"],
    ["not-logged-in", "authentication_failed", undefined, "Not logged in · Please run /login"],
    ["auth-expired-401", "authentication_failed", 401, "Failed to authenticate. API Error: 401"],
    ["overloaded-529", "server_error", 529, "API Error: 529 Overloaded."],
    ["server-500", "server_error", 500, "API Error: 500 Internal server error."],
    ["network-refused", "server_error", undefined, "API Error: Connection refused"],
    ["rate-limit-429", "rate_limit", 429, "API Error: Request rejected (429)"],
    ["usage-429-api-key", "rate_limit", 429, "API Error: Request rejected (429)"],
    ["usage-limit-subscription.documented", "rate_limit", 429, "You've hit your limit"],
  ];
  for (const [name, error, status, text] of cases) {
    const r = replay(name);
    expect(r.evidence.length, name).toBe(1);
    const e = r.evidence[0]!;
    expect(e.assistantError, name).toBe(error);
    expect(e.apiErrorStatus, name).toBe(status);
    expect(e.text.startsWith(text), `${name}: ${e.text}`).toBe(true);
    expect(e.terminalReason, name).toBe("api_error");
    expect(e.exit, name).toBeUndefined();
    expect(texts(r.events), `${name}: error text emitted as a reply`).toEqual([]);
    // The failure is an item too, right before the run ends, so actions_list shows it.
    const third = r.events.at(-3)!;
    expect(typeof third === "object" && "Item" in third && third.Item.kind.type === "error", name).toBe(true);
  }
  // claude's stderr for the run goes to the classifier, which puts it under claude's text.
  const invalid = replay("invalid-model");
  expect(invalid.evidence[0]!.isError).toBe(true);
  expect(invalid.evidence[0]!.stderr).toBe('[claude-code:unrecognized_model] {"model":"claude-does-not-exist-9","query_source":"sdk"}');
});

test("a control request fleetd does not handle is refused so claude never waits", () => {
  const mapper = new StreamMapper("s", none);
  const mapped = mapper.feed(line({ type: "control_request", request_id: "h1", request: { subtype: "hook_callback" } }), now());
  expect(mapped.events).toEqual([]);
  expect(json(mapped.replies)).toEqual([{ type: "control_response", response: { subtype: "error", request_id: "h1", error: "fleetd does not handle hook_callback" } }]);
});

test("a prompt claude withdraws is cancelled and can no longer be answered", () => {
  const mapper = new StreamMapper("s", none);
  mapper.feed(
    line({ type: "control_request", request_id: "p1", request: { subtype: "can_use_tool", tool_name: "Write", tool_use_id: "t1", input: { file_path: "/w/a.txt", content: "x" } } }),
    now(),
  );
  const mapped = mapper.feed(line({ type: "control_cancel_request", request_id: "p1" }), now());
  expect(mapped.events.length).toBe(1);
  const item = (mapped.events[0] as { Item: ThreadItem }).Item;
  expect([item.id, item.status]).toEqual(["p1", "cancelled"]);
  expect(item.kind).toEqual({ type: "permission", requestId: "p1", toolName: "Write", summary: "/w/a.txt" });
  expect(mapper.answer("p1", { behavior: "allow" }, undefined, now())).toBeUndefined();
});

const request = (input: Input) => (input as { request: unknown }).request;

// W791: a refused sign-in (401) is refused on every retry, and claude retried it for about 3 minutes before the lead's
// line said where to fix the key. The first 401 is claude's own to fix (it refreshes a claude.ai login's token and
// tries again, T5744's review); a second in a row, after that refresh, stops the run, which fails as a sign-in.
test("a sign-in still refused after claude's own refresh stops the run and fails it as a sign-in", () => {
  const started = () => {
    const m = new StreamMapper("s", classify);
    m.send("task", "work", "plain");
    m.feed(line({ type: "command_lifecycle", command_uuid: "task", state: "started" }), now());
    return m;
  };
  const retry = (attempt: number, status: number) => ({ type: "system", subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 600, error_status: status, error: "authentication_failed" });
  const mapper = started();
  // The first: claude refreshes its token and tries again; nothing is stopped.
  expect(mapper.feed(line(retry(1, 401)), now()).replies).toEqual([]);
  expect(mapper.feed(line(retry(2, 401)), now()).replies.map(request)).toEqual([{ subtype: "interrupt" }]);
  // One stop is enough: a third retry before it lands asks nothing again.
  expect(mapper.feed(line(retry(3, 401)), now()).replies).toEqual([]);
  const end = mapper.feed(line({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", user_message_uuid: "task" }), now());
  const [[run, outcome]] = runEnds(end.events) as [[string, RunOutcome]];
  expect(run).toBe("task");
  expect(typeof outcome === "object" && "Failed" in outcome ? [outcome.Failed.class, outcome.Failed.apiStatus] : outcome).toEqual(["auth", 401]);
  // A refresh that worked: claude answers, and a later 401 is a fresh first one.
  const refreshed = started();
  refreshed.feed(line(retry(1, 401)), now());
  refreshed.feed(line({ type: "assistant", message: { id: "a1", content: [{ type: "text", text: "On it." }] }, parent_tool_use_id: null }), now());
  expect(refreshed.feed(line(retry(1, 401)), now()).replies).toEqual([]);
  // Overloaded or rate-limited, between 401s too, is worth claude's retries: nothing is stopped.
  const busy = started();
  expect(busy.feed(line(retry(1, 529)), now()).replies).toEqual([]);
  expect(busy.feed(line(retry(1, 401)), now()).replies).toEqual([]);
  expect(busy.feed(line(retry(2, 429)), now()).replies).toEqual([]);
  expect(busy.feed(line(retry(3, 401)), now()).replies).toEqual([]);
});

test("a turn the model refused fails as refused, from the stream's stop reason, and never as the agent's reply", () => {
  const r = replay("claude-2.1.332-refusal.documented.jsonl");
  expect(r.evidence.length).toBe(1);
  const e = r.evidence[0]!;
  // claude's synthetic error says `invalid_request`; the API's stop reason and category say what happened.
  expect(e.assistantError).toBe("invalid_request");
  expect(e.refusal).toBe("reasoning_extraction");
  expect(classify(e)?.class).toBe("refused");
  expect(texts(r.events)).toEqual([]);
  const [[runId, outcome]] = runEnds(r.events) as [[string, RunOutcome]];
  expect(runId).toBe("00000000-0000-4000-8000-0000000000c1");
  expect(typeof outcome === "object" && "Failed" in outcome).toBe(true);
});

test("multi-turn and resumed Claude sessions emit per-run costUsd deltas so Usage Review never double-counts cumulative total_cost_usd", () => {
  // Real 2-turn recorded fixture (total_cost_usd 0.00013609 then cumulative 0.00037812).
  const steer = replay("claude-2.1.302-steer-send-now.jsonl");
  const steerRunSpans = steer.spans.filter((s) => s.kind === "run");
  expect(steerRunSpans.map((s) => s.extra?.costUsd)).toEqual([0.000136, 0.000242]);
  const steerUsage = reviewUsage(
    steerRunSpans.map((s) => ({
      model: s.extra?.model ?? "claude-haiku-5-5",
      profile: null,
      ms: s.endMs - s.startMs,
      extra: JSON.stringify(s.extra),
    })),
  );
  expect(steerUsage?.costUsd).toBe(0.000378);

  // Two turns in one review session (e.g. nudged reviewer): running totals 1.0 then 1.5 -> per-run deltas 1.0 and 0.5 -> Usage Review total 1.5 (not 2.5).
  const mapper = new StreamMapper("rev-1", () => undefined);
  mapper.feed(decode({ type: "system", subtype: "init", model: "claude-opus-5-5", cwd: "/w", session_id: "s1" })!, nowAt(100));
  const runTurn = (m: StreamMapper, id: string, start: number, end: number, extra: Record<string, unknown>) => {
    m.send(id, "review", "plain", nowAt(start));
    m.feed(decode({ type: "command_lifecycle", command_uuid: id, state: "started" })!, nowAt(start + 10));
    return m.feed(
      decode({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        user_message_uuid: id,
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        ...extra,
      })!,
      nowAt(end),
    );
  };
  const t1 = runTurn(mapper, "r1", 200, 1200, { total_cost_usd: 1.0 });
  const t2 = runTurn(mapper, "r2", 1300, 2300, { total_cost_usd: 1.5 });
  const spans = [...t1.events, ...t2.events].flatMap((e) => (typeof e === "object" && "Spans" in e ? e.Spans : [])).filter((s) => s.kind === "run");
  expect(spans.map((s) => s.extra?.costUsd)).toEqual([1, 0.5]);
  const summary = reviewUsage(spans.map((s) => ({ model: s.extra?.model ?? null, profile: null, ms: s.endMs - s.startMs, extra: JSON.stringify(s.extra) })));
  expect(summary?.costUsd).toBe(1.5);

  // Resumed session WITH model_usage_since_last_result: reports exact per-turn cost (0.5) on turn 1 even though total_cost_usd is 1.5.
  const resumedExact = new StreamMapper("rev-2", () => undefined, () => {}, undefined, undefined, true);
  resumedExact.feed(decode({ type: "system", subtype: "init", model: "claude-opus-5-5", cwd: "/w", session_id: "s2" })!, nowAt(100));
  const rExact = runTurn(resumedExact, "r1", 200, 1200, {
    total_cost_usd: 1.5,
    model_usage_since_last_result: { "claude-opus-5-5": { costUSD: 0.5 } },
  });
  const exactSpan = rExact.events.flatMap((e) => (typeof e === "object" && "Spans" in e ? e.Spans : [])).find((s) => s.kind === "run");
  expect(exactSpan?.extra?.costUsd).toBe(0.5);

  // Resumed session WITHOUT model_usage_since_last_result: omits cumulative 1.5 on turn 1 (no double-count), emits delta 0.35 on turn 2.
  const resumedLegacy = new StreamMapper("rev-3", () => undefined, () => {}, undefined, undefined, true);
  resumedLegacy.feed(decode({ type: "system", subtype: "init", model: "claude-opus-5-5", cwd: "/w", session_id: "s3" })!, nowAt(100));
  const rLeg1 = runTurn(resumedLegacy, "r1", 200, 1200, { total_cost_usd: 1.5 });
  const rLeg2 = runTurn(resumedLegacy, "r2", 1300, 2300, { total_cost_usd: 1.85 });
  const legSpans = [...rLeg1.events, ...rLeg2.events].flatMap((e) => (typeof e === "object" && "Spans" in e ? e.Spans : [])).filter((s) => s.kind === "run");
  expect(legSpans[0]?.extra?.costUsd).toBeUndefined();
  expect(legSpans[1]?.extra?.costUsd).toBe(0.35);
});

test("a Claude run cut before its result keeps the tokens its messages told, a long request's apart", () => {
  const mapper = new StreamMapper("cut-1", () => undefined);
  mapper.feed(decode({ type: "system", subtype: "init", model: "claude-haiku-5-5", cwd: "/w", session_id: "s1" })!, nowAt(100));
  mapper.send("r1", "work", "plain", nowAt(200));
  mapper.feed(decode({ type: "command_lifecycle", command_uuid: "r1", state: "started" })!, nowAt(210));
  const message = (id: string, read: number, output: number, at: number) => {
    const event = (e: Record<string, unknown>) => mapper.feed(decode({ type: "stream_event", event: e })!, nowAt(at));
    event({ type: "message_start", message: { id, usage: { input_tokens: 1_000, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: 500 } } });
    event({ type: "message_delta", usage: { output_tokens: output } });
  };
  message("m1", 10_000, 40, 300);
  message("m2", 200_000, 60, 400);
  const run = mapper.exited({ code: 137 } as never, nowAt(500)).flatMap((e) => (typeof e === "object" && "Spans" in e ? e.Spans : [])).find((s) => s.kind === "run");
  expect(run?.extra).toMatchObject({
    inputTokens: 2_000, cacheReadTokens: 210_000, cacheWriteTokens: 1_000, runOutputTokens: 100,
    longInputTokens: 1_000, longCacheReadTokens: 200_000, longCacheWriteTokens: 500, longOutputTokens: 60,
  });
  expect(run?.extra?.costUsd).toBeUndefined();
});

test("a Claude run counts every call it made: its compaction's, a cold wake's before it, and claude's own turn's for a notice", () => {
  const model = (inputTokens: number, outputTokens: number, cacheReadInputTokens: number, cacheCreationInputTokens: number, costUSD: number) => ({ inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, costUSD });
  const mainLoop = (input_tokens: number, output_tokens: number, cache_read_input_tokens: number, cache_creation_input_tokens: number) => ({ input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens });
  const spanOf = (events: RunnerEvent[]) => events.flatMap((e) => (typeof e === "object" && "Spans" in e ? e.Spans : [])).find((s) => s.kind === "run")?.extra;
  const minute = 60_000;
  const mapper = new StreamMapper("whole-1", () => undefined, () => {}, { ttlMs: 5 * minute, minTokens: 1_000 }, { ms: nowAt(0).ms, context: 200_000 });
  const feed = (v: Record<string, unknown>, at: number) => mapper.feed(decode(v)!, nowAt(at));
  const result = (v: Record<string, unknown>, at: number) => feed({ type: "result", subtype: "success", is_error: false, result: "done", ...v }, at).events;

  // The cold wake: its `/compact` goes first, and claude gives that turn's main loop as zeroes.
  const [compact] = mapper.send("r1", "work", "plain", nowAt(10 * minute)) as { uuid: string }[];
  feed({ type: "command_lifecycle", command_uuid: compact!.uuid, state: "started" }, 10 * minute);
  expect(spanOf(result({ user_message_uuid: compact!.uuid, usage: mainLoop(0, 0, 0, 0), model_usage_since_last_result: { "claude-opus-5-5": model(100, 10, 1_000, 200, 0.25) } }, 11 * minute))).toBeUndefined();
  // Claude's own turn for a background notice, ahead of the message's.
  expect(spanOf(result({ origin: { kind: "task-notification" }, usage: mainLoop(1, 2, 30, 4), model_usage_since_last_result: { "claude-opus-5-5": model(1, 2, 30, 4, 0.125) } }, 12 * minute))).toBeUndefined();
  // The message's own turn, which compacted midway: only the per-model figures hold that call.
  feed({ type: "command_lifecycle", command_uuid: "r1", state: "started" }, 12 * minute);
  const first = result({ user_message_uuid: "r1", usage: mainLoop(2, 20, 5_000, 300), model_usage_since_last_result: { "claude-opus-5-5": model(9_002, 520, 6_000, 700, 0.5), "claude-haiku-5-5": model(5, 1, 0, 0, 0.0625) } }, 13 * minute);
  expect(spanOf(first)).toMatchObject({ inputTokens: 9_108, runOutputTokens: 533, cacheReadTokens: 7_030, cacheWriteTokens: 904, costUsd: 0.9375 });

  // Counted once: the next run has its own alone, and a claude without the per-model figures its main loop's.
  mapper.send("r2", "more", "plain", nowAt(13 * minute));
  feed({ type: "command_lifecycle", command_uuid: "r2", state: "started" }, 13 * minute);
  expect(spanOf(result({ user_message_uuid: "r2", usage: mainLoop(3, 4, 50, 6) }, 14 * minute))).toMatchObject({ inputTokens: 3, runOutputTokens: 4, cacheReadTokens: 50, cacheWriteTokens: 6 });
});

test("a Claude without per-turn figures counts a cold wake's compaction by what its running totals grew, a resumed session's earlier turns aside", () => {
  // Recorded in one session: a resumed process's first result, then its `/compact`, whose own `usage` is all zeroes.
  const recorded = (name: string) => readFileSync(join(FIXTURES, `claude-2.1.302-${name}.jsonl`), "utf8").trim().split("\n")
    .map((l) => (JSON.parse(l) as { msg: Record<string, unknown> }).msg).find((m) => m.type === "result")!;
  const resume = recorded("resume");
  const compacted = recorded("compact-manual");
  const minute = 60_000;
  const wake = (withTotals: boolean) => {
    const given = (v: Record<string, unknown>) => (withTotals ? v : { ...v, modelUsage: undefined });
    const mapper = new StreamMapper("old-1", () => undefined, () => {}, { ttlMs: 5 * minute, minTokens: 100_000 }, undefined, true);
    const feed = (v: Record<string, unknown>, at: number) =>
      mapper.feed(decode(v)!, nowAt(at)).events.flatMap((e) => (typeof e === "object" && "Spans" in e ? e.Spans : [])).find((s) => s.kind === "run")?.extra;
    const start = (uuid: string, at: number) => feed({ type: "command_lifecycle", command_uuid: uuid, state: "started" }, at);
    mapper.send("r1", "first", "plain", nowAt(0));
    start("r1", 0);
    feed({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 150_000 } } } }, 1);
    const first = feed(given({ ...resume, user_message_uuid: "r1" }), 2);
    const [compact] = mapper.send("r2", "next", "plain", nowAt(6 * minute)) as { uuid: string }[];
    start(compact!.uuid, 6 * minute);
    feed(given({ ...compacted, user_message_uuid: compact!.uuid }), 7 * minute);
    start("r2", 7 * minute);
    // Its own turn: 3 in, 5 out, 7 read, 11 written.
    const totals = (compacted.modelUsage as Record<string, Record<string, number>>)["claude-haiku-5-5"]!;
    const grown = { ...totals, inputTokens: totals.inputTokens! + 3, outputTokens: totals.outputTokens! + 5, cacheReadInputTokens: totals.cacheReadInputTokens! + 7, cacheCreationInputTokens: totals.cacheCreationInputTokens! + 11 };
    const usage = { input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 11 };
    const next = feed(given({ ...resume, user_message_uuid: "r2", usage, modelUsage: { "claude-haiku-5-5": grown }, total_cost_usd: (compacted.total_cost_usd as number) + 0.001 }), 8 * minute);
    return { first, next };
  };
  const { first, next } = wake(true);
  expect(first).toMatchObject({ inputTokens: 2, runOutputTokens: 10, cacheReadTokens: 27_201, cacheWriteTokens: 74 });
  expect(first?.costUsd).toBeUndefined();
  // The compaction's 2 in, 178 out and 29,689 written, and its value.
  expect(next).toMatchObject({ inputTokens: 5, runOutputTokens: 183, cacheReadTokens: 7, cacheWriteTokens: 29_700 });
  expect(next?.costUsd).toBeCloseTo(0.007027, 9);
  // Without running token totals its tokens aren't known, but its value still is.
  const untold = wake(false).next;
  expect(untold).toMatchObject({ inputTokens: 3, runOutputTokens: 5, cacheReadTokens: 7, cacheWriteTokens: 11 });
  expect(untold?.costUsd).toBeCloseTo(0.007027, 9);
});
