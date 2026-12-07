// When fleetd's sessions compact, and what a compaction keeps (src/node/runner/claude/compact.ts): the role's
// auto-compact window, the hooks that tell claude's summary what to keep and bring an agent's brief back whole, and a
// cold wake's `/compact` first (src/node/runner/host/mapper.ts, host/cold.ts).
import { expect, test } from "bun:test";
import { COLD_COMPACT_MIN_TOKENS } from "../../src/node/runner/claude/compact.ts";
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
