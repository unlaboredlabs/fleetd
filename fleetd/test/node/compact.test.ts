// When fleetd's sessions compact, and what a compaction keeps (src/node/runner/claude/compact.ts): the role's
// auto-compact window, the hooks that tell claude's summary what to keep and bring an agent's brief back whole, and a
// cold wake's `/compact` first (src/node/runner/host/mapper.ts, host/cold.ts).
import { expect, test } from "bun:test";
import { COLD_COMPACT_MIN_TOKENS, coldCompactEnv } from "../../src/node/runner/claude/compact.ts";
import { coldOf } from "../../src/node/runner/host/cold.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import { StreamMapper, type Classify, type Now } from "../../src/node/runner/host/mapper.ts";
import { decode, type Input, type Line } from "../../src/node/runner/host/protocol.ts";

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

const waiting = (context: number) =>
  new StreamMapper("s", none, () => {}, { ttlMs: 5 * MIN, minTokens: COLD_COMPACT_MIN_TOKENS, whenIdle: true }, { ms: T0, context });
const boundary = line({ type: "system", subtype: "compact_boundary", uuid: "b", compact_metadata: { trigger: "manual", pre_tokens: 150_000, post_tokens: 8_000 } });
const DUE = 4.5 * MIN;

test("an idle agent compacts shortly before its cache lapses, and what wakes it goes in at once", () => {
  const m = waiting(150_000);
  expect(m.idleCompactAt()).toBe(T0 + DUE);
  expect(m.idleCompact(at(DUE - 1))).toEqual([]);
  const [[uuid, text]] = users(m.idleCompact(at(DUE))) as [[string, string]];
  expect(text).toBe("/compact");
  const events = [lifecycle(uuid, "queued"), lifecycle(uuid, "started"), boundary, result(uuid), lifecycle(uuid, "completed")].flatMap((l) => m.feed(l, at(DUE)).events);
  // No run of fleetd's: the agent isn't shown at work.
  expect(shape(events)).toEqual(["compacted manual"]);
  expect(m.hasOpenRun()).toBe(false);
  expect(m.idleCompactAt()).toBeUndefined();
  expect(users(m.send("r1", "one", "plain", at(20 * MIN)))).toEqual([["r1", "one"]]);
});

test("an agent that is no agent of ours, at work, short, or past its cache's life doesn't compact while idle", () => {
  expect(agent(150_000).idleCompactAt()).toBeUndefined();
  expect(waiting(99_999).idleCompactAt()).toBeUndefined();
  const working = waiting(150_000);
  working.send("r1", "one", "plain", at(MIN));
  expect(working.idleCompactAt()).toBeUndefined();
  // The machine slept past the cache: the message that comes compacts first, as before.
  const late = waiting(150_000);
  expect(late.idleCompact(at(6 * MIN))).toEqual([]);
  expect(late.idleCompactAt()).toBeUndefined();
  expect(users(late.send("r1", "one", "plain", at(6 * MIN)))[0]![1]).toBe("/compact");
});

for (const started of [true, false]) test(`messages during an idle compaction go in once, in order, after it (begun before them: ${started})`, () => {
  const m = waiting(150_000);
  const [[uuid]] = users(m.idleCompact(at(DUE))) as [[string, string]];
  const events: RunnerEvent[] = [];
  const feed = (l: Line) => {
    const out = m.feed(l, at(DUE));
    events.push(...out.events);
    return users(out.replies);
  };
  if (started) feed(lifecycle(uuid, "started"));
  for (const id of ["r1", "r2"]) {
    expect(m.send(id, id, "plain", at(DUE))).toEqual([]);
    events.push(...m.begun());
  }
  if (!started) feed(lifecycle(uuid, "started"));
  expect(feed(boundary)).toEqual([]);
  expect(feed(result(uuid))).toEqual([["r1", "r1"], ["r2", "r2"]]);
  feed(lifecycle(uuid, "completed"));
  for (const id of ["r1", "r2"]) for (const l of [lifecycle(id, "started"), result(id), lifecycle(id, "completed")]) expect(feed(l)).toEqual([]);
  const done = '{"Completed":{"text":""}}';
  expect(shape(events)).toEqual(["started r1", "compacted manual", `ended r1 ${done}`, "started r2", `ended r2 ${done}`]);
  expect(m.hasOpenRun()).toBe(false);
});

test("a stop during an idle compaction ends the message it held, and one that failed is not tried again", () => {
  const cut = waiting(150_000);
  const [[uuid]] = users(cut.idleCompact(at(DUE))) as [[string, string]];
  cut.feed(lifecycle(uuid, "started"), at(DUE));
  cut.send("r1", "one", "plain", at(DUE));
  expect(shape(cut.begun())).toEqual(["started r1"]);
  expect(cut.stop()).toMatchObject([{ request: { subtype: "interrupt" } }]);
  const out = cut.feed(result(uuid, { subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" }), at(DUE));
  expect(out.replies).toEqual([]);
  expect(shape(out.events)).toEqual(['ended r1 "Interrupted"']);

  const failed = waiting(150_000);
  const [[id]] = users(failed.idleCompact(at(DUE))) as [[string, string]];
  failed.feed(lifecycle(id, "started"), at(DUE));
  // claude's words for the failure are no turn it woke into.
  const words = line({ type: "assistant", error: "rate_limit", message: { id: "e", role: "assistant", content: [{ type: "text", text: "limit" }] } });
  expect(shape(failed.feed(words, at(DUE)).events)).toEqual([]);
  expect(shape(failed.feed(result(id, { is_error: true }), at(DUE)).events)).toEqual([]);
  expect(failed.idleCompactAt()).toBeUndefined();
  expect(users(failed.send("r1", "one", "plain", at(10 * MIN)))[0]![1]).toBe("/compact");
});

test("only agents compact while idle, never a lead or a person's own thread", () => {
  const cold = (role: "worker" | "lead" | "plain") => coldOf({ CLAUDE_CODE_PROMPT_CACHE_TTL: "5m", ...coldCompactEnv(role) });
  expect(cold("worker")).toMatchObject({ whenIdle: true });
  expect(cold("lead")).toMatchObject({ whenIdle: false });
  expect(cold("plain")).toBeUndefined();
});
