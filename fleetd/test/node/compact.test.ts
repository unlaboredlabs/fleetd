// When fleetd's sessions compact, and what a compaction keeps (src/node/runner/claude/compact.ts): the role's
// auto-compact window, the hooks that tell claude's summary what to keep and bring an agent's brief back whole, and a
// cold wake's `/compact` first (src/node/runner/host/mapper.ts, host/cold.ts).
import { expect, test } from "bun:test";
import { BUILT_IN } from "../../src/cli/agent_mcp/tools.ts";
import { COLD_COMPACT_MIN_TOKENS, coldCompactEnv, compactAt, compactHooks, compactInstructions, HOOK_OUTPUT_MAX, LEAD_SUMMARY_MAX, QUIET_COMPACT_MIN_TOKENS } from "../../src/node/runner/claude/compact.ts";
import { coldOf } from "../../src/node/runner/host/cold.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { StreamMapper, systemNow, type Classify, type Now } from "../../src/node/runner/host/mapper.ts";
import { decode, type Input, type Line } from "../../src/node/runner/host/protocol.ts";
import { claudeDriver } from "../../src/node/runner/host/session.ts";

const T0 = 1_792_000_000_000;
const at = (ms: number): Now => ({ at: new Date(T0 + ms).toISOString(), ms: T0 + ms });
const line = (v: unknown): Line => decode(v)!;
const none: Classify = () => undefined;
const MIN = 60_000;

/** A mapper for an agent (5-minute cache) whose last model call sent `context` tokens at T0. */
const agent = (context: number) => new StreamMapper("s", none, () => {}, { ttlMs: 5 * MIN, minTokens: COLD_COMPACT_MIN_TOKENS }, { ms: T0, context });
const users = (replies: Input[]) => replies.flatMap((r) => (r.type === "user" ? [[r.uuid, r.message.content]] : []));
const lifecycle = (uuid: string, state: string) => line({ type: "command_lifecycle", command_uuid: uuid, state });
const result = (uuid: string, extra: Record<string, unknown> = {}) =>
  line({ type: "result", subtype: "success", is_error: false, result: "", user_message_uuid: uuid, ...extra });
const shape = (events: RunnerEvent[]) =>
  events.flatMap((e): string[] => {
    if (typeof e !== "object") return [];
    if ("RunStarted" in e) return [`started ${e.RunStarted.run_id}`];
    if ("RunEnded" in e) return [`ended ${e.RunEnded.run_id} ${JSON.stringify(e.RunEnded.outcome)}`];
    if ("Item" in e && e.Item.kind.type === "compaction") return [`compacted ${e.Item.kind.trigger}`];
    return [];
  });

test("a stop during the compaction ends its runs, and their messages never go", () => {
  const m = agent(300_000);
  const [[uuid]] = users(m.send("r1", "one", "plain", at(10 * MIN))) as [[string, string]];
  const started = m.feed(lifecycle(uuid, "started"), at(10 * MIN));
  m.send("r2", "two", "plain", at(10 * MIN));
  m.stop();
  const out = m.feed(result(uuid, { subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" }), at(10 * MIN));
  expect(out.replies).toEqual([]);
  expect(shape([...started.events, ...out.events])).toEqual(["started r1", 'ended r1 "Interrupted"', 'ended r2 "Interrupted"']);
  expect(m.hasOpenRun()).toBe(false);
  // claude's bookkeeping after it is no run of fleetd's.
  expect(shape(m.feed(lifecycle(uuid, "completed"), at(10 * MIN)).events)).toEqual([]);
});

/** A lead whose turn just read `context` tokens, as its session's host drives it. */
function lead(context: number, quiet = true) {
  const mapper = new StreamMapper("s", none, () => {}, { ttlMs: 60 * MIN, minTokens: COLD_COMPACT_MIN_TOKENS, ...(quiet ? { quietTokens: QUIET_COMPACT_MIN_TOKENS } : {}) });
  const driver = claudeDriver(mapper);
  const sent: Input[] = [];
  const events: RunnerEvent[] = [];
  const take = (out: { events: RunnerEvent[]; replies: unknown[] } | undefined) => {
    events.push(...(out?.events ?? []));
    const replies = (out?.replies ?? []) as Input[];
    sent.push(...replies);
    return replies.map((r) => (r.type === "user" ? String(r.message.content) : r.type === "control_request" ? String(r.request.subtype) : r.type));
  };
  const feed = (v: unknown) => take(driver.line(JSON.stringify(v), systemNow()));
  const life = (uuid: string, state: string) => feed({ type: "command_lifecycle", command_uuid: uuid, state });
  const over = (uuid: string) => feed({ type: "result", subtype: "success", is_error: false, result: "", user_message_uuid: uuid });
  const send = (id: string, group: string, mode: "plain" | "boundary" | "now" = "boundary") => take(driver.send(id, id, mode, [], group));
  return {
    mapper, driver, events, feed, life, over, send,
    /** A whole turn of `id`, whose model call read `read` tokens; what the host writes as it ends. */
    turn(id: string, read = context) {
      if (!sent.some((s) => s.type === "user" && s.uuid === id)) send(id, "routine");
      life(id, "started");
      feed({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: read } } } });
      return over(id);
    },
    /** The uuid of the last `/compact` written. */
    compact: () => users(sent).findLast(([, text]) => text === "/compact")![0]!,
    ended: () => shape(events).filter((e) => e.startsWith("ended")),
  };
}

test("a lead summarizes a big context after its turn, and background work waits for it", () => {
  const l = lead(QUIET_COMPACT_MIN_TOKENS);
  expect(l.turn("wake-1")).toEqual(["/compact"]);
  // The session is idle meanwhile: no run of its own.
  expect(l.driver.hasOpenRun()).toBe(false);
  l.life(l.compact(), "started");
  expect(l.send("wake-2", "routine", "plain")).toEqual([]);
  l.feed({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", post_tokens: 9_000 } });
  expect(l.over(l.compact())).toEqual(["wake-2"]);
  expect(l.turn("wake-2", 30_000)).toEqual([]);
  expect(l.ended()).toEqual(['ended wake-1 {"Completed":{"text":""}}', 'ended wake-2 {"Completed":{"text":""}}']);
});

test("a person's message stops that summary and goes ahead of the background work it held", () => {
  const l = lead(QUIET_COMPACT_MIN_TOKENS);
  l.turn("wake-1");
  l.life(l.compact(), "started");
  l.send("wake-2", "routine", "plain");
  expect(l.send("hi", "ana")).toEqual(["interrupt"]);
  // One stop is enough, however many messages come.
  expect(l.send("hello?", "ana")).toEqual([]);
  expect(l.over(l.compact())).toEqual(["hi", "hello?"]);
  l.life(l.compact(), "cancelled");
  expect(l.ended()).toHaveLength(1);
  // Not tried again until the context has grown.
  l.life("hi", "started");
  l.life("hello?", "started");
  expect(l.over("hi")).toEqual(["wake-2"]);
  expect(l.turn("wake-2")).toEqual([]);
  expect(l.turn("wake-3", QUIET_COMPACT_MIN_TOKENS + 20_000)).toEqual(["/compact"]);
});

test("a message that comes before the summary started stops it as it starts", () => {
  const l = lead(QUIET_COMPACT_MIN_TOKENS);
  l.turn("wake-1");
  expect(l.send("hi", "ana")).toEqual([]);
  expect(l.life(l.compact(), "started")).toEqual(["interrupt"]);
  expect(l.over(l.compact())).toEqual(["hi"]);
});

test("no summary while work waits, after a stop, under the size, before claude's own turn, or without the size set", () => {
  const busy = lead(QUIET_COMPACT_MIN_TOKENS);
  busy.send("wake-1", "routine");
  busy.life("wake-1", "started");
  busy.send("ana's", "ana", "plain");
  expect(busy.turn("wake-1")).toEqual(["ana's"]);

  const stopped = lead(QUIET_COMPACT_MIN_TOKENS);
  stopped.send("wake-1", "routine");
  stopped.life("wake-1", "started");
  stopped.feed({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 290_000 } } } });
  expect(stopped.feed({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", user_message_uuid: "wake-1" })).toEqual([]);

  expect(lead(QUIET_COMPACT_MIN_TOKENS - 1).turn("wake-1")).toEqual([]);
  expect(lead(290_000, false).turn("wake-1")).toEqual([]);

  const watching = lead(QUIET_COMPACT_MIN_TOKENS);
  watching.send("wake-1", "routine");
  watching.life("wake-1", "started");
  watching.feed({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 290_000 } } } });
  watching.feed({ type: "system", subtype: "task_notification", status: "completed", tool_use_id: "monitor-1" });
  expect(watching.over("wake-1")).toEqual([]);
});

test("only leads summarize in quiet moments, and never against a size the person set", () => {
  const quiet = (role: "worker" | "lead" | "assistant" | "plain", env = {}) => coldOf({ CLAUDE_CODE_PROMPT_CACHE_TTL: "1h", ...coldCompactEnv(role, env) })?.quietTokens;
  expect(["lead", "assistant", "worker", "plain"].map((r) => quiet(r as "lead"))).toEqual([QUIET_COMPACT_MIN_TOKENS, QUIET_COMPACT_MIN_TOKENS, undefined, undefined]);
  expect(quiet("lead", { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "500000" })).toBeUndefined();
  expect(QUIET_COMPACT_MIN_TOKENS).toBeLessThan(compactAt("lead")!);
});

/** A lead whose turn `wake-1` ended and whose quiet summary took 100 tokens, and every run span it told since. */
function summarized() {
  const l = lead(QUIET_COMPACT_MIN_TOKENS);
  l.turn("wake-1");
  const { startMs } = runSpans(l.events)[0]!;
  l.events.length = 0;
  l.life(l.compact(), "started");
  l.feed({ type: "result", subtype: "success", is_error: false, result: "", user_message_uuid: l.compact(), usage: { input_tokens: 100, output_tokens: 0 } });
  expect(runSpans(l.events)).toEqual([]);
  return { l, startMs };
}
const spansOf = (events: RunnerEvent[]) => events.flatMap((e) => (typeof e === "object" && "Spans" in e ? e.Spans : []));
const runSpans = (events: RunnerEvent[]) => spansOf(events).filter((s) => s.kind === "run");

test("a summary's tokens are told as the process exits before the next turn, once and with no work time", () => {
  const { l, startMs } = summarized();
  const events = l.mapper.exited({ code: 0 } as never, at(0));
  expect(events.map((e) => Object.keys(e)[0])).toEqual(["Spans", "Exited"]);
  expect(spansOf(events)).toMatchObject([{ kind: "run", runId: "wake-1-leftover", startMs, endMs: startMs, exclMs: 0, status: "ok", extra: { inputTokens: 100 } }]);
  // Not the turn's own key or id: the hub keeps one span a key, and the hosted runner makes the key from the id.
  expect(spansOf(events)[0]!.key).toBe("s/wake-1-leftover/run");
  expect(spansOf(l.mapper.exited({ code: 0 } as never, at(1)))).toEqual([]);
});

test("a summary's tokens are the next turn's when one follows, and not told again at the exit", () => {
  const { l } = summarized();
  l.send("wake-2", "routine");
  l.life("wake-2", "started");
  l.feed({ type: "result", subtype: "success", is_error: false, result: "", user_message_uuid: "wake-2", usage: { input_tokens: 2, output_tokens: 0 } });
  expect(runSpans(l.events).map((s) => [s.runId, s.extra?.inputTokens])).toEqual([["wake-2", 102]]);
  expect(spansOf(l.mapper.exited({ code: 0 } as never, at(0)))).toEqual([]);
});

test("claude's own turn for a notice is told at the exit too, in a process that ran nothing else", () => {
  const m = agent(0);
  m.feed(line({ type: "result", subtype: "success", is_error: false, result: "", origin: { kind: "task-notification" }, usage: { input_tokens: 100, output_tokens: 0 } }), at(1));
  const [span, ...rest] = spansOf(m.exited({ code: 0 } as never, at(MIN)));
  expect(rest).toEqual([]);
  expect(span).toMatchObject({ kind: "run", startMs: T0 + MIN, endMs: T0 + MIN, exclMs: 0, extra: { inputTokens: 100 } });
  expect(span!.key).toBe(`s/${T0 + MIN}-leftover/run`);
});

test("a lead's summary has a size, in place of claude's own sections", () => {
  expect(LEAD_SUMMARY_MAX).toBeLessThanOrEqual(10_000);
  for (const role of ["lead", "assistant"] as const) {
    const keep = compactInstructions(role)!;
    expect(keep).toContain(`at most ${LEAD_SUMMARY_MAX.toLocaleString("en-US")} characters in all`);
    expect(keep).toContain("This replaces the sections asked for elsewhere: only the <summary> block");
    // Each summary carried the last one forward, and grew by it.
    expect(keep).toContain("An earlier summary above is material, not text to copy");
    expect(keep.length).toBeLessThan(HOOK_OUTPUT_MAX);
  }
});

test("a lead's summary keeps what fleetd can't hand out again, and shortens that last", () => {
  const keep = compactInstructions("lead")!;
  const sections = keep.split("\n").filter((l) => l.startsWith("- "));
  expect(sections.map((l) => l.slice(2).split(":")[0])).toEqual(["Open questions", "Promises", "Corrections and rules", "Open orders", "Follow-ups", "Next"]);
  expect(sections[0]).toContain("yours to the person and theirs to you, and agents' questions to you");
  expect(sections[2]).toContain("in their words, however old");
  expect(sections[2]).toContain("Everything they cancelled, stopped or put on hold belongs here too, each by name and id");
  expect(sections[3]).toContain("the next step, and what it waits for");
  expect(keep).toContain('shorten "Open orders" first, never the three before it');
});

test("what a lead's summary leaves out is behind a tool a lead has", () => {
  const keep = compactInstructions("lead")!;
  const named = [...keep.slice(keep.indexOf("Leave out what you can look up again")).matchAll(/\(([a-z_, ]+)\)/g)].flatMap((m) => m[1]!.split(", "));
  expect(named.length).toBeGreaterThan(5);
  const lead = new Set(BUILT_IN.tools.filter((t) => t.lead).map((t) => t.name));
  expect(named.filter((n) => !lead.has(n))).toEqual([]);
  // No lead tool reads a brief back, and an edit replaces the whole of it.
  expect(lead.has("brief_read")).toBe(false);
  expect(keep).toContain("Before editing an order's brief, find its last text in the transcript");
});

test("the hook prints the instructions to claude as they are", () => {
  const [{ hooks: [hook] }] = compactHooks("lead").PreCompact as [{ hooks: [{ command: string }] }];
  const out = Bun.spawnSync(["sh", "-c", hook.command]).stdout.toString();
  expect(out).toBe(`${compactInstructions("lead")}\n`);
});
