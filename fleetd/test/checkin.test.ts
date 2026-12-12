// The daily check-in (src/hub/watchers/checkin.ts): off until a person switches it on, quiet on a day with nothing to
// offer, and an offer with buttons that starts nothing until the person taps one. Sessions are fakes on a fake clock.
import { turnFor as chatTurn } from "./lead-input.ts";
import { afterEach, expect, test } from "bun:test";
import type { Hub } from "../src/hub/api/hub.ts";
import { answer } from "../src/hub/automations/calls.ts";
import { automations, type NewAutomation } from "../src/hub/automations/index.ts";
import { intake } from "../src/hub/leads/workstreams.ts";
import type { LeadCall, LeadCaller } from "../src/hub/leads/seams.ts";
import {
  CHECKIN_WATCH,
  STALL_MS,
  watchers,
  type WatcherPorts,
} from "../src/hub/watchers/index.ts";
import type { ChatMessage } from "../src/shared/contracts.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const START = Date.parse("2026-11-24T08:00:00Z");

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

function setup() {
  const t = testHub(START);
  cleanup = t.done;
  const launched: { prompt: string; onlyTools?: string[] }[] = [];
  const said = new Map<string, string>();
  const ports: WatcherPorts = {
    launch: async (_m, input, options) => {
      launched.push({ prompt: input.prompt, ...(options.onlyTools ? { onlyTools: options.onlyTools } : {}) });
      return `th-${launched.length}`;
    },
    stop: async () => {},
    text: async (thread) => said.get(thread.threadId),
    cost: async () => 0.004,
    github: async () => ({ ok: false, status: 404, message: "Not Found" }),
  };
  watchers(t.hub).port = ports;
  return { ...t, launched, said };
}

const checkIn: NewAutomation = { projectRef: PROJECT, name: "", prompt: "", schedule: { tz: "Europe/Berlin" }, webhook: false, by: "human", confirmed: true, watch: CHECKIN_WATCH };

async function settle(hub: Hub): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Bun.sleep(2);
    await automations(hub).settled();
    await watchers(hub).settled();
  }
}

const messages = (hub: Hub) =>
  hub.db
    .all<{ data: string }>("SELECT data FROM chat_messages WHERE machine_id = ? AND project_id = ? ORDER BY seq", [PROJECT.machineId, PROJECT.projectId])
    .map((r) => JSON.parse(r.data) as ChatMessage);

const orders = (hub: Hub) => hub.db.all<{ n: number }>("SELECT n FROM workstreams").length;

/** An order opened now, whose work then stops moving. */
const openOrder = (hub: Hub, text = "Fix the login page") =>
  intake(hub).intake({ projectRef: PROJECT, text, clientRequestId: `o-${text}`, channel: "chat", by: "human" }).workstreamId;

test("a bot has no check-in until a person switches it on, and the lead can't switch it on", async () => {
  const { hub, clock, launched } = setup();
  openOrder(hub);
  clock.ms += 3 * STALL_MS;
  expect(automations(hub).list(PROJECT).filter((a) => a.watch?.kind === "checkin")).toEqual([]);
  automations(hub).signal();
  await settle(hub);
  expect(launched).toEqual([]);
  expect(messages(hub)).toEqual([]);

  chatTurn(hub, PROJECT);
  const lead: LeadCaller = { projectRef: PROJECT, by: `lead:${PROJECT.machineId}/${PROJECT.projectId}`, agent: { kind: "lead" } };
  const call = { op: "automation_create", name: "Daily check-in", prompt: "x", watch: CHECKIN_WATCH } as unknown as LeadCall;
  await expect(answer(hub, lead, call)).rejects.toThrow("Only the person switches the daily check-in on.");

  // Switched on by the person: daily at 09:00 in their zone, one per bot.
  const [a] = automations(hub).create(checkIn);
  expect([a.name, a.schedule?.cron, a.schedule?.tz, a.webhook]).toEqual(["Daily check-in", "0 9 * * *", "Europe/Berlin", false]);
  expect(() => automations(hub).create(checkIn)).toThrow("already has a Daily check-in watcher");
  expect(() => automations(hub).update(a.automationId, { name: "Other" }, "human")).toThrow("is a preset");
  // The lead may pause it for the person, never resume or change it.
  await expect(answer(hub, lead, { op: "automation_update", automationId: a.automationId, paused: false } as unknown as LeadCall)).rejects.toThrow(
    "Only the person changes the daily check-in.",
  );
  await answer(hub, lead, { op: "automation_update", automationId: a.automationId, paused: true } as unknown as LeadCall);
  expect(automations(hub).get(a.automationId)?.paused).toBe(true);
});

test("a quiet day starts no session and posts nothing", async () => {
  const { hub, launched } = setup();
  // An order still moving is not stalled, and a promise-free chat promises nothing.
  openOrder(hub);
  const [a] = automations(hub).create(checkIn);
  const run = await automations(hub).run(a.automationId, { kind: "schedule", dueMs: hub.clock.now() });
  await settle(hub);
  expect(run.state).toBe("running");
  expect(automations(hub).runs(a.automationId, 1)[0]).toMatchObject({ state: "done", why: "Nothing waits today.", costUsd: 0 });
  expect(launched).toEqual([]);
  expect(messages(hub)).toEqual([]);
  expect(orders(hub)).toBe(1);
});

