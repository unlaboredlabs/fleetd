// A lead never posts a turn it made up for the person (`Human: …`), and its next turn is told the person never wrote
// it (W787). The shape replayed is the lead's on 2026-11-22: a fresh session's first reply was that turn alone.
import { expect, test } from "bun:test";
import { quiet, type Trigger } from "../src/hub/api/lead_lines.ts";
import { mirror } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const FAKE = `Human: [W760] I just checked the docs site - there's still a whole page about "Bring your own sandbox (E2B, Daytona)". thought we removed that?`;

/** A hub with a lead, its chat read, and the wakes its lead gets. */
async function lead() {
  const t = testHub();
  leads(t.hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-11-08T10:00:00Z", sessionGeneration: 1 });
  await chat(t.hub).readHistory(PROJECT, () => []);
  const woken: Trigger[] = [];
  leads(t.hub).wakes.trigger = (_r, trigger) => void woken.push(trigger);
  const appended: string[] = [];
  chat(t.hub).subscribe((d) => appended.push(d.append));
  return { ...t, woken, appended };
}

/** The lead's session holding `text` as its turn's reply, said now, and the mirror that lands it. */
function holds(t: Awaited<ReturnType<typeof lead>>, text: string) {
  const reply = { id: "a", role: "assistant", text, createdAt: new Date(t.clock.ms).toISOString() };
  Object.assign(executors(t.hub).views, { messages: async () => [reply], runs: async () => [] });
  return () => mirror(t.hub, PROJECT, { machineId: PROJECT.machineId, threadId: "lead-1" });
}

test("a reply that is only a made-up turn posts nothing, and the lead's next wake says so", async () => {
  const t = await lead();
  const { hub, done, woken, appended } = t;
  const land = holds(t, FAKE);
  await land();
  await land();
  expect(chat(hub).bySource(PROJECT, "lead:lead-1:a")).toBeUndefined();
  expect(appended.join("")).not.toContain("Human:");
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.some((m) => m.text.includes("Human:"))).toBe(false);
  // Once, and a wake of its own: the session still holds the turn, which its next turn would read as the person's.
  expect(woken).toHaveLength(1);
  expect(woken[0]).toMatchObject({ kind: "line", line: "made_up" });
  expect(quiet(woken[0]!)).toBe(false);
  const told = (woken[0] as { text: string }).text;
  expect(told).toContain('"Human: [W760] I just checked the docs site');
  expect(told).toContain("The person never wrote it");
  done();
});

