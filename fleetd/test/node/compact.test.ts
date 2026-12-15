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
