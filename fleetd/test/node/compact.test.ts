// When fleetd's sessions compact, and what a compaction keeps (src/node/runner/claude/compact.ts): the role's
// auto-compact window, the hooks that tell claude's summary what to keep and bring an agent's brief back whole, and a
// cold wake's `/compact` first (src/node/runner/host/mapper.ts, host/cold.ts).
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AUTO_COMPACT_WINDOW, briefAfterCompact, COLD_COMPACT_ENV, COLD_COMPACT_MIN_TOKENS, coldCompactEnv, compactAt, compactEnv, compactHooks, compactInstructions, HOOK_OUTPUT_MAX,
} from "../../src/node/runner/claude/compact.ts";
import { coldOf, coldStart, lastCallIn, ttlMs } from "../../src/node/runner/host/cold.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { StreamMapper, type Classify, type Now } from "../../src/node/runner/host/mapper.ts";
import { decode, type Input, type Line } from "../../src/node/runner/host/protocol.ts";
import { settingsOverlay } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";

const T0 = 1_792_000_000_000;
const at = (ms: number): Now => ({ at: new Date(T0 + ms).toISOString(), ms: T0 + ms });
const line = (v: unknown): Line => decode(v)!;
const none: Classify = () => undefined;
const MIN = 60_000;

/** What claude 2.1.332 does with a hook command: runs it in a shell and reads its stdout. */
const run = (command: string) => spawnSync("sh", ["-c", command], { encoding: "utf8" }).stdout;
const hookCommand = (hooks: Record<string, unknown[]>, event: string) => (hooks[event]![0] as { hooks: { command: string }[] }).hooks[0]!.command;

test("agents compact at 200k and leads at 300k, through claude's auto-compact window; the person's own setting wins", () => {
  expect(compactAt("worker")).toBe(200_000);
  expect(compactAt("lead")).toBe(300_000);
  expect(compactAt("assistant")).toBe(300_000);
  expect(compactAt("plain")).toBeUndefined();
  // claude compacts at its window less 20k of output room and its 13k buffer.
  expect(compactEnv("worker", {})).toEqual({ [AUTO_COMPACT_WINDOW]: "233000" });
  expect(compactEnv("lead", {})).toEqual({ [AUTO_COMPACT_WINDOW]: "333000" });
  expect(compactEnv("plain", {})).toEqual({});
  expect(compactEnv("worker", { [AUTO_COMPACT_WINDOW]: "500000" })).toEqual({});
  expect(compactEnv("worker", { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" })).toEqual({});
  expect(compactEnv("lead", { DISABLE_AUTO_COMPACT: "1" })).toEqual({});
  expect(compactEnv("worker", { [AUTO_COMPACT_WINDOW]: "" })).toEqual({ [AUTO_COMPACT_WINDOW]: "233000" });
});

test("the summary is told what each role works from, and an agent's brief comes back whole after it", () => {
  const brief = "You are fleetd agent T1 (write).\n\n## Task\nIt's 100% done when `make` passes: don't skip 'quotes' or $HOME.";
  const hooks = compactHooks("worker", brief);
  // PreCompact: its stdout is the summary's custom instructions, under claude's 10,000-character cut.
  const keep = run(hookCommand(hooks, "PreCompact")).trim();
  expect(keep).toBe(compactInstructions("worker")!);
  expect(keep.length).toBeLessThan(10_000);
  for (const must of ["brief", "done-when", "PR", "Review findings", "wait_ci", "Decisions", "Next step:"]) expect(keep).toContain(must);
  // SessionStart on `compact` only: the first message, word for word, as context after the summary.
  const start = hooks.SessionStart![0] as { matcher: string };
  expect(start.matcher).toBe("compact");
  const out = JSON.parse(run(hookCommand(hooks, "SessionStart")));
  expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
  expect(out.hookSpecificOutput.additionalContext).toEndWith(`\n\n${brief}`);

  // A lead keeps its orders, the person's words and its promises; its rules and memory are its system prompt's.
  const lead = compactHooks("lead", "the digest");
  const leadKeep = run(hookCommand(lead, "PreCompact")).trim();
  for (const must of ["person's messages", "open question", "Decisions", "open order", "done-when", "promised", "Next:"]) expect(leadKeep).toContain(must);
  expect(leadKeep.length).toBeLessThan(10_000);
  expect(lead.SessionStart).toBeUndefined();
  expect(compactHooks("assistant")).toEqual({ PreCompact: lead.PreCompact! });
  expect(compactHooks("plain", "x")).toEqual({});
  expect(compactHooks("worker", "  ")).toEqual({ PreCompact: hooks.PreCompact! });
});

test("a brief too long for a hook's output is cut where brief_read takes over", () => {
  const long = "x".repeat(20_000);
  const kept = briefAfterCompact(long);
  expect(kept.length).toBeLessThanOrEqual(HOOK_OUTPUT_MAX);
  expect(kept).toContain("brief_read");
  const short = briefAfterCompact("  the brief \n");
  expect(short).toEndWith("\n\nthe brief");
});

test("the settings overlay carries the compaction hooks beside fleetd's own", () => {
  const overlay = JSON.parse(settingsOverlay({ [AUTO_COMPACT_WINDOW]: "233000" }, {}, "m", [], false, false, "hold", undefined, compactHooks("worker", "brief")));
  expect(Object.keys(overlay.hooks).sort()).toEqual(["PreCompact", "PreToolUse", "SessionStart"]);
  expect(overlay.env[AUTO_COMPACT_WINDOW]).toBe("233000");
  expect(Object.keys(JSON.parse(settingsOverlay({}, {}, "m", [], false, false, "hold")).hooks)).toEqual(["PreToolUse"]);
});

test("the cache's life comes from the variable fleetd sets, and a resume's last call from its transcript", () => {
  expect(ttlMs("5m")).toBe(300_000);
  expect(ttlMs("1h")).toBe(3_600_000);
  expect(ttlMs("90s")).toBe(90_000);
  expect(ttlMs("soon")).toBeUndefined();
  expect(ttlMs(undefined)).toBeUndefined();
  // Only agents and leads are marked for it: a person's own thread never compacts a wake first, whatever its cache.
  expect(coldCompactEnv("worker")).toEqual({ [COLD_COMPACT_ENV]: "100000" });
  expect(coldCompactEnv("lead")).toEqual({ [COLD_COMPACT_ENV]: "100000" });
  expect(coldCompactEnv("assistant")).toEqual({ [COLD_COMPACT_ENV]: "100000" });
  expect(coldCompactEnv("plain")).toEqual({});
  const marked = { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m", ...coldCompactEnv("worker") };
  expect(coldOf(marked)).toEqual({ ttlMs: 300_000, minTokens: COLD_COMPACT_MIN_TOKENS });
  expect(coldOf({ CLAUDE_CODE_PROMPT_CACHE_TTL: "1h", ...coldCompactEnv("plain") })).toBeUndefined();
  // Unknown, it never guesses: no send compacts first.
  expect(coldOf(coldCompactEnv("worker"))).toBeUndefined();

  const assistant = (ts: string, usage: Record<string, number>, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "assistant", timestamp: ts, message: { id: ts, model: "claude-opus-5-5", usage }, ...extra });
  const usage = { input_tokens: 3, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 2_000 };
  const lines = [
    assistant("2026-12-01T10:00:00.000Z", usage),
    JSON.stringify({ type: "user", timestamp: "2026-12-01T10:00:05.000Z", message: { content: "ok" } }),
    assistant("2026-12-01T10:00:06.000Z", { input_tokens: 1 }, { isSidechain: true }),
    assistant("2026-12-01T10:00:07.000Z", { input_tokens: 1 }, { message: { model: "<synthetic>", usage: { input_tokens: 1 } } }),
    '{"type":"assistant", "truncated',
  ];
  expect(lastCallIn(lines.join("\n"))).toEqual({ ms: Date.parse("2026-12-01T10:00:00.000Z"), context: 152_003 });
  // A compaction after the last call leaves a small context: nothing to compact again.
  const compacted = [...lines, JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: "2026-12-01T10:01:00.000Z" })];
  expect(lastCallIn(compacted.join("\n"))).toEqual({ ms: Date.parse("2026-12-01T10:01:00.000Z"), context: 0 });
  expect(lastCallIn("")).toBeUndefined();

  // claude files a session under its config dir, by its working directory.
  const home = tempHome();
  const cwd = join(home.dir, "work");
  mkdirSync(cwd, { recursive: true });
  const dir = join(home.dir, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sess-1.jsonl"), `${lines.join("\n")}\n`);
  const env = { HOME: home.dir, ...marked };
  expect(coldStart(env, ["-p", "--resume", "sess-1"], cwd)).toEqual([{ ttlMs: 300_000, minTokens: COLD_COMPACT_MIN_TOKENS }, { ms: Date.parse("2026-12-01T10:00:00.000Z"), context: 152_003 }]);
  expect(coldStart(env, ["-p", "--session-id", "sess-1"], cwd)).toEqual([{ ttlMs: 300_000, minTokens: COLD_COMPACT_MIN_TOKENS }, undefined]);
  expect(coldStart(env, ["-p", "--resume", "gone"], cwd)[1]).toBeUndefined();
  expect(coldStart({ HOME: home.dir }, ["-p", "--resume", "sess-1"], cwd)).toEqual([undefined, undefined]);
  expect(coldStart({ HOME: home.dir, CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }, ["-p", "--resume", "sess-1"], cwd)).toEqual([undefined, undefined]);
});

/** A mapper for an agent (5-minute cache) whose last model call sent `context` tokens at T0. */
const agent = (context: number) => new StreamMapper("s", none, () => {}, { ttlMs: 5 * MIN, minTokens: COLD_COMPACT_MIN_TOKENS }, { ms: T0, context });
const callStart = (context: number) =>
  line({ type: "stream_event", event: { type: "message_start", message: { id: `m${context}`, usage: { input_tokens: 2, cache_read_input_tokens: context - 1_002, cache_creation_input_tokens: 1_000 } } } });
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

test("each model call's context is tracked from its stream", () => {
  const m = new StreamMapper("s", none, () => {}, { ttlMs: 5 * MIN, minTokens: COLD_COMPACT_MIN_TOKENS });
  expect(m.lastCall()).toBeUndefined();
  m.send("r0", "go", "plain", at(0));
  m.feed(lifecycle("r0", "started"), at(0));
  m.feed(callStart(120_000), at(1_000));
  m.feed(line({ type: "stream_event", parent_tool_use_id: "toolu_1", event: { type: "message_start", message: { id: "sub", usage: { input_tokens: 9 } } } }), at(2_000));
  expect(m.lastCall()).toEqual({ ms: T0 + 1_000, context: 120_000 });
  m.feed(result("r0"), at(3_000));
  expect(users(m.send("r1", "later", "plain", at(10 * MIN)))[0]![1]).toBe("/compact");
});

test("a wake after the cache lapsed compacts first, inside the message's own run", () => {
  const m = agent(180_000);
  expect(m.lastCall()).toEqual({ ms: T0, context: 180_000 });
  const sent = m.send("r1", "CI you waited on finished", "plain", at(6 * MIN));
  const [[uuid, text]] = users(sent) as [[string, string]];
  expect(text).toBe("/compact");
  expect(uuid).not.toBe("r1");
  const events: RunnerEvent[] = [];
  const replies: Input[] = [];
  const feed = (l: Line, ms = 6 * MIN) => {
    const out = m.feed(l, at(ms));
    events.push(...out.events);
    replies.push(...out.replies);
  };
  feed(lifecycle(uuid, "queued"));
  feed(lifecycle(uuid, "started"));
  feed(line({ type: "system", subtype: "status", status: "compacting" }));
  feed(line({ type: "system", subtype: "compact_boundary", uuid: "b1", compact_metadata: { trigger: "manual", pre_tokens: 180_000, post_tokens: 9_000 } }), 7 * MIN);
  expect(replies).toEqual([]);
  feed(result(uuid, { local_command: "compact" }), 7 * MIN);
  // The message goes now, as its own send.
  expect(users(replies)).toEqual([["r1", "CI you waited on finished"]]);
  feed(lifecycle(uuid, "completed"), 7 * MIN);
  feed(lifecycle("r1", "queued"), 7 * MIN);
  feed(lifecycle("r1", "started"), 7 * MIN);
  // After it, the summary is what the call reads.
  expect(m.lastCall()).toEqual({ ms: T0 + 7 * MIN, context: 9_000 });
  feed(callStart(60_000), 7 * MIN + 2_000);
  feed(result("r1", { result: "done" }), 8 * MIN);
  feed(lifecycle("r1", "completed"), 8 * MIN);
  expect(shape(events)).toEqual(["started r1", "compacted manual", 'ended r1 {"Completed":{"text":"done"}}']);
  // A later wake with a small context doesn't compact again.
  expect(users(m.send("r2", "next", "plain", at(30 * MIN)))).toEqual([["r2", "next"]]);
});

test("a warm cache, a small context, a slash command, a turn under way or an unknown cache life sends as it is", () => {
  expect(users(agent(180_000).send("r1", "hi", "plain", at(4 * MIN)))).toEqual([["r1", "hi"]]);
  expect(users(agent(COLD_COMPACT_MIN_TOKENS - 1).send("r1", "hi", "plain", at(60 * MIN)))).toEqual([["r1", "hi"]]);
  expect(users(agent(180_000).send("r1", "/compact", "plain", at(60 * MIN)))).toEqual([["r1", "/compact"]]);
  expect(users(agent(180_000).send("r1", "hi", "plain"))).toEqual([["r1", "hi"]]);
  const busy = agent(180_000);
  busy.send("r0", "first", "plain", at(1 * MIN));
  expect(users(busy.send("r1", "hi", "plain", at(60 * MIN)))).toEqual([["r1", "hi"]]);
  const unknown = new StreamMapper("s", none, () => {}, undefined, { ms: T0, context: 500_000 });
  expect(users(unknown.send("r1", "hi", "plain", at(60 * MIN)))).toEqual([["r1", "hi"]]);
  // A resumed claude's last call, from its transcript.
  const resumed = new StreamMapper("s", none, () => {}, { ttlMs: 5 * MIN, minTokens: COLD_COMPACT_MIN_TOKENS }, { ms: T0, context: 250_000 });
  expect(users(resumed.send("r1", "hi", "plain", at(20 * MIN)))[0]![1]).toBe("/compact");
});

test("sends during the compaction follow its message in order; a failed compaction still sends them", () => {
  const m = agent(300_000);
  const [[uuid]] = users(m.send("r1", "one", "plain", at(10 * MIN))) as [[string, string]];
  m.feed(lifecycle(uuid, "started"), at(10 * MIN));
  expect(m.send("r2", "two", "now", at(10 * MIN))).toEqual([]);
  // Held, claude doesn't have it: nothing to withdraw yet.
  expect(m.withdraw("r2")).toBeUndefined();
  expect(m.hasOpenRun()).toBe(true);
  const out = m.feed(result(uuid, { is_error: true, subtype: "error_during_execution", result: "Not enough messages to compact." }), at(11 * MIN));
  expect(users(out.replies)).toEqual([
    ["r1", "one"],
    ["r2", "two"],
  ]);
  expect(shape(out.events)).toEqual([]);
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

test("claude exiting during the compaction ends its message's runs with the exit", () => {
  const m = agent(300_000);
  const [[uuid]] = users(m.send("r1", "one", "plain", at(10 * MIN))) as [[string, string]];
  m.feed(lifecycle(uuid, "started"), at(10 * MIN));
  const events = m.exited({ code: 1, signal: null, stderr_tail: "" }, at(10 * MIN));
  expect(events.filter((e) => typeof e === "object" && "RunEnded" in e).map((e) => (e as { RunEnded: { run_id: string } }).RunEnded.run_id)).toEqual(["r1"]);
  expect(m.hasOpenRun()).toBe(false);
});
