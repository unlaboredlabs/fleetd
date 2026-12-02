// The lead's agents line counts free slots as the cap less what runs and what queues: queued agents hold their
// slots, so "0 running of 64, 6 queued" leaves 58 free, never 0. The idle nudge still stays quiet while agents queue.
import { expect, test } from "bun:test";
import { IDLE_SLOTS_MINUTES, idleLine } from "../src/hub/leads/digest.ts";
import { type AgentsLine, agentsLineText } from "../src/hub/leads/events.ts";
import type { Workstream } from "../src/shared/contracts.ts";

const line = (a: Partial<AgentsLine>): AgentsLine => ({
  running: 0,
  cap: 64,
  queued: 0,
  source: "set",
  idleSinceMs: 0,
  idleMinutes: IDLE_SLOTS_MINUTES + 5,
  ...a,
});
const approved = [{ workstreamId: "W1", brief: { goal: "g" } } as unknown as Workstream];

test("agents queued elsewhere leave the bot's other slots free", () => {
  expect(agentsLineText(line({ running: 0, queued: 6 }))).toBe("agents: 0 running of 64 (set), 6 queued, 58 free");
  expect(agentsLineText(line({ cap: 12, running: 7, queued: 2 }))).toBe("agents: 7 running of 12 (set), 2 queued, 3 free");
});

test("free never goes below 0 when running and queued pass the cap", () => {
  expect(agentsLineText(line({ cap: 4, running: 3, queued: 5 }))).toBe("agents: 3 running of 4 (set), 5 queued, 0 free");
});

test("the idle nudge stays quiet while agents queue, and speaks when nothing does", () => {
  expect(idleLine(line({ queued: 6 }), approved, [], false)).toBeUndefined();
  expect(idleLine(line({}), approved, [], false)).toContain("64 slots have sat free");
});
