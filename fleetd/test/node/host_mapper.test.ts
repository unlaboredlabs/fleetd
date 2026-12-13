// Replays the recorded claude 2.1.302 transcripts (test/fixtures/runner) through the session host's stream mapper.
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
import { decode, type Input, type Line } from "../../src/node/runner/host/protocol.ts";
import type { SpanWire } from "../../src/node/runner/host/spans.ts";
import { sessionInUse } from "../../src/node/runner/claude.ts";
import { reviewUsage } from "../../src/hub/workspace_usage/read.ts";

export const FIXTURES = join(import.meta.dir, "../fixtures/runner");
const AT = "2026-10-18T10:00:00.000Z";
/** The recorded line's time: fixtures carry ms since the process started. */
const nowAt = (ms = 0): Now => ({ at: AT, ms: 1_792_000_000_000 + ms });
const now = () => nowAt(0);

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

test("Claude keeps same-person delivery and immediate interrupts, without releasing withdrawn work", () => {
  const host = claudeDriver(new StreamMapper("lead", classify));
  host.send("first", "first", "plain", [], "ada");
  host.line(JSON.stringify({ type: "command_lifecycle", command_uuid: "first", state: "started" }), now());
  expect(host.send("wake", "wake", "plain").replies).toEqual([]);
  expect(host.send("clarify", "more", "plain", [], "ada").replies).toMatchObject([{ uuid: "clarify" }]);
  expect(host.send("other", "other", "plain", [], "bo").replies).toEqual([]);
  expect(host.withdraw("other")?.events[0]).toMatchObject({ Withdrawn: { cancelled: true, by_stop: false } });
  expect(host.send("now", "now", "now", [], "bo").replies[0]).toMatchObject({ request: { subtype: "interrupt" } });
  const stop = host.stop();
  expect(stop.replies[0]).toMatchObject({ request: { subtype: "interrupt" } });
  expect(stop.events).toContainEqual({ Withdrawn: { run_id: "wake", cancelled: true, by_stop: true } });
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
        const mode: SendMode = msg.priority === "now" ? "boundary" : steer && steer[0] === runId && steer[1] === "steer-send-now" ? "now" : "plain";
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

test("recorded failures land in their class", () => {
  const cases: [string, string][] = [
    ["invalid-model", "invalid_request"],
    ["not-logged-in", "auth"],
    ["auth-expired-401", "auth"],
    ["overloaded-529", "overloaded"],
    ["server-500", "overloaded"],
    ["network-refused", "network"],
    ["rate-limit-429", "rate_limit"],
    ["claude-2.1.310-proxy-cooldown-429.jsonl", "rate_limit"],
    ["usage-limit-subscription.documented", "usage_limit"],
    ["sigkill-mid-tool", "process_exited"],
    ["sigterm-mid-tool", "process_exited"],
    ["session-id-in-use", "process_exited"],
  ];
  for (const [name, cls] of cases) {
    const classified = classify(replay(name).evidence[0]!);
    expect(classified?.class, `${name}: ${classified?.message}`).toBe(cls as RunFailure["class"]);
  }
  expect(classify(replay("session-id-in-use").evidence[0]!)!.message).toContain("is already in use");
});

test("a refused start ends the run with claude's words", () => {
  const r = replay("session-id-in-use");
  const ends = runEnds(r.events);
  expect(ends.length === 1 && typeof ends[0]![1] === "object" && "Failed" in ends[0]![1]).toBe(true);
  const last = r.events.at(-1)!;
  const exit = typeof last === "object" && "Exited" in last ? last.Exited : undefined;
  expect(exit?.stderr_tail).toBe("Error: Session ID 289edad3-c10d-43bc-9a66-699588cecfc8 is already in use.");
  expect(r.evidence[0]!.exit).toEqual(exit!);
  // What the session service reads to send the run again to a resumed process.
  const failure = classify(r.evidence[0]!)!;
  expect(failure.class).toBe("process_exited");
  expect(sessionInUse(failure.message)).toBe(true);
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

/** The probe's task run and its steer, from the fixture's meta line. */
function taskAndSteer(name: string): [string, string] {
  const recs = records(name);
  return [recs.find((r) => r.dir === "in" && r.msg.type === "user").msg.uuid, recs[0].msg.steer];
}

function itemStatus(events: RunnerEvent[], id: string): [ItemStatus, string | undefined] | undefined {
  const item = items(events)
    .reverse()
    .find((i) => i.id === id);
  return item && [item.status, item.runId];
}

test("a boundary steer supersedes the running turn after its tool and gets its own turn", () => {
  const r = replay("steer-boundary");
  const [task, steer] = taskAndSteer("steer-boundary");
  expect(runEnds(r.events)).toEqual([
    [task, { Superseded: { by: steer } }],
    [steer, { Completed: { text: "REDIRECTED" } }],
  ]);
  // The running tool was not cut: its result is kept.
  expect(itemStatus(r.events, "toolu_01JE4mGrY2TaxcDU99QyXGUR")).toEqual(["completed", task]);
  expect(r.events).toContainEqual({ RunStarted: { run_id: steer } });
});

test("a send-now steer stops the running tool and names it", () => {
  const r = replay("steer-send-now");
  const [task, steer] = taskAndSteer("steer-send-now");
  const sendNow = r.events.flatMap((e) => (typeof e === "object" && "SendNow" in e ? [e.SendNow] : []))[0];
  expect(sendNow).toEqual({ run_id: steer, outcome: "stopped", stopped_tool: "Sleep 5 seconds then echo one" });
  expect(itemStatus(r.events, "toolu_01CWvUjo2u8omdJKzvvJu3qq")).toEqual(["cancelled", task]);
  const ends = runEnds(r.events);
  expect(ends[0]).toEqual([task, { Superseded: { by: steer } }]);
  expect(ends[1]).toEqual([steer, { Completed: { text: "REDIRECTED" } }]);
});

function midTurn(capabilities: string[]): StreamMapper {
  const mapper = new StreamMapper("s", none);
  mapper.send("task", "work", "plain");
  for (const l of [
    { type: "command_lifecycle", command_uuid: "task", state: "started" },
    { type: "system", subtype: "init", capabilities },
  ])
    mapper.feed(line(l), now());
  return mapper;
}

const request = (input: Input) => (input as { request: unknown }).request;

test("a person's stop ends the turn interrupted and withdraws the waiting steer", () => {
  const mapper = midTurn(["interrupt_receipt_v1", "msg_lifecycle_v1"]);
  mapper.send("steer", "do this instead", "boundary");
  expect(mapper.stop().map(request)).toEqual([{ subtype: "interrupt" }, { subtype: "cancel_async_message", message_uuid: "steer" }]);
  const events: RunnerEvent[] = [];
  for (const l of [
    { type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools", user_message_uuid: "task" },
    { type: "command_lifecycle", command_uuid: "steer", state: "cancelled" },
    { type: "control_response", response: { subtype: "success", request_id: "fleetd-withdraw-1", response: { cancelled: true } } },
  ])
    events.push(...mapper.feed(line(l), now()).events);
  expect(runEnds(events)).toEqual([
    ["task", "Interrupted"],
    ["steer", "Interrupted"],
  ]);
  expect(events.filter((e) => typeof e === "object" && "Withdrawn" in e)).toEqual([{ Withdrawn: { run_id: "steer", cancelled: true, by_stop: true } }]);
});

/** Seen live on a resumed lead: claude first runs its own turn for a background task's notice left from the previous
 * process (a `result` with an `origin` and no `user_message_uuid`), then the message fleetd sent. */

/** A Monitor fired after the agent's turn ended: claude runs a turn of its own for the notice, with no run of fleetd's
 * open. It runs as a run of the mapper's, which its `result` ends, and a message sent meanwhile runs after it. */

/** As T4888's turn ended on 2026-11-22: its Monitor ended within a second, while the model wrote the turn's last answer.
 * No request of that turn carried the notice, so claude gives it in a turn of its own after the `result`: the run's end
 * says so, where a notice a later request of the turn carried says nothing. */

/** A command claude runs on in the background (`run_in_background`, or one it backgrounded as it ran long) ends its
 * Bash call at once, naming the task whose notice tells of its end: the node waits on it as on a Monitor. */

/** Every recorded stdout line decodes, and none of the types fleetd reads falls through to `other` (protocol.rs). */
test("every fixture line decodes", () => {
  let lines = 0;
  for (const name of fixtures()) {
    records(name).forEach((rec, n) => {
      if (rec.dir !== "out") return;
      const decoded = decode(rec.msg);
      expect(decoded, `${name}:${n + 1}`).toBeDefined();
      if (decoded!.type === "other") expect(["system", "assistant", "user", "result", "control_request"], `${name}:${n + 1}`).not.toContain(rec.msg.type);
      lines++;
    });
  }
  expect(lines).toBeGreaterThan(100);
});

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
  // Real 2-turn recorded fixture (total_cost_usd 0.00012009 then cumulative 0.00032223).
  const steer = replay("claude-2.1.302-steer-boundary.jsonl");
  const steerRunSpans = steer.spans.filter((s) => s.kind === "run");
  expect(steerRunSpans.map((s) => s.extra?.costUsd)).toEqual([0.00012, 0.000202]);
  const steerUsage = reviewUsage(
    steerRunSpans.map((s) => ({
      model: s.extra?.model ?? "claude-haiku-5-5",
      profile: null,
      ms: s.endMs - s.startMs,
      extra: JSON.stringify(s.extra),
    })),
  );
  expect(steerUsage?.costUsd).toBe(0.000322);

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

test("a Claude run tells how many tool calls its model made, as the ACP runners' runs do", () => {
  for (const name of ["allowlisted-tool", "permission-allow", "init-partial-two-turns"]) {
    const r = replay(name);
    // The tools the recording's own turns called (a subagent's calls are its own), each once however often it is sent.
    const called = new Set<string>();
    for (const rec of records(name)) {
      if (rec.dir !== "out" || rec.msg.type !== "assistant" || rec.msg.parent_tool_use_id) continue;
      for (const b of rec.msg.message.content) if (b.type === "tool_use") called.add(b.id);
    }
    const told = r.events.flatMap((e) => (typeof e === "object" && "RunEnded" in e ? [e.RunEnded.tool_calls ?? -1] : []));
    expect(told.every((n) => n >= 0), name).toBe(true);
    expect(told.reduce((a, b) => a + b, 0), name).toBe(called.size);
  }
  expect(replay("allowlisted-tool").events.some((e) => typeof e === "object" && "RunEnded" in e && e.RunEnded.tool_calls! > 0)).toBe(true);
});
