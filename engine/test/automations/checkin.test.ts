// The daily check-in (src/automations/checkin.ts, the hub's watchers/checkin.ts) through `/mcp`: off until a person
// switches it on, one per bot, at 09:00 in their zone. A quiet day starts no session and posts nothing; a day with
// stalled work gets one offer from a session with no tools, as the lead's message with buttons; it never opens an
// order, and a tap on a button is the person's reply to the offer. A lead can't switch it on, only pause it.
import { turn as leadTurn } from "../leads/turn.ts";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { AutomationCreateOutput } from "fleetd/contracts";
import type { LaunchInput, LaunchOptions } from "fleetd/hub/executor/launch_call";
import { MERGE_READY_SOURCE } from "fleetd/hub/chat/rules";
import { checkInFacts } from "../../src/automations/checkin.ts";
import { leadCalls } from "../../src/automations/lead_calls.ts";
import { area as chatArea } from "../../src/chat/area.ts";
import { add } from "../../src/chat/messages.ts";
import { END, LAUNCH, LOOK, type WatchPorts } from "../../src/automations/watchers.ts";
import { watchReads } from "../../src/github/watch_reads.ts";
import type { Instance } from "../../src/instance.ts";
import { STOP } from "../../src/tasks/follow.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster } from "../harness.ts";
import { area, type Seen, standIns } from "./stand_ins.ts";

/** Saturday 22 November 2025, 10:00 UTC. */
const START = Date.UTC(2025, 10, 22, 10, 0);
let now = START;
const clock = { now: () => now };

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Refused = { refused: { code: string; message: string } };
const fake = { launched: [] as { input: LaunchInput; options: LaunchOptions }[], said: new Map<string, string>() };
const ports: WatchPorts = {
  ...watchReads(async () => ({ ok: false, status: 404, message: "Not Found" })),
  async launch(_service, _team, _machineId, input, options) {
    fake.launched.push({ input, options });
    return `th-${fake.launched.length}`;
  },
  text: async (_service, _team, thread) => fake.said.get(thread.threadId),
  cost: async () => 0.002,
  public: async () => false,
  direct: async () => {
    throw new Error("no look with no computer here");
  },
};

const seen: Seen = { orders: [], started: [] };
let db: TestDb;
let one: Instance;
let a: string;
let person: Client;
const ref = { machineId: "m1", projectId: "p1" };
const lead = { threadId: "lead", projectRef: ref, by: "lead:m1/p1", agent: { kind: "lead" as const } };

async function ask<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const out = await client.call<T | Refused>(name, args);
  if (out !== null && typeof out === "object" && "refused" in out) throw new Error((out as Refused).refused.message);
  return out as T;
}
const asTeam = <T>(work: (tx: Bun.SQL) => Promise<T>) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    return await work(tx as unknown as Bun.SQL);
  });
const switchOn = () =>
  ask<AutomationCreateOutput>(person, "automation_create", { projectRef: ref, name: "x", prompt: "x", schedule: { tz: "Europe/Paris" }, watch: { kind: "checkin", every: "day" }, clientRequestId: crypto.randomUUID() });


beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock, areas: [area(seen, { watch: ports }), chatArea] });
  person = await mcpClient([one.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true }));
  await project(db, a, "m1", "p1");
  await asTeam((tx) => tx`update projects set data = jsonb_set(data, '{title}', '"Ship the shop"')`);
});
afterAll(() => stopCluster(db, one));
beforeEach(async () => {
  now = START;
  fake.launched = [];
  fake.said.clear();
  await asTeam(async (tx) => {
    for (const t of ["automation_runs", "automations", "chat_messages", "events", "workstreams", "lead_triggers"]) await tx.unsafe(`delete from ${t}`);
    await tx`delete from jobs where kind = any (string_to_array(${[LOOK, LAUNCH, END, STOP].join(",")}, ','))`;
  });
});

test("a lead can't switch the check-in on or change it; it may pause it", async () => {
  const calls = leadCalls(() => standIns(seen, { watch: ports }));
  await expect(calls.automation_create?.(one.service, a, lead, { name: "x", prompt: "x", watch: { kind: "checkin", every: "day" } }) ?? Promise.resolve()).rejects.toThrow(
    "Only the person switches the daily check-in on.",
  );
  const { automation: c } = await switchOn();
  await expect(calls.automation_update?.(one.service, a, lead, { automationId: c.automationId, paused: false }) ?? Promise.resolve()).rejects.toThrow("Only the person changes the daily check-in.");
  await expect(calls.automation_update?.(one.service, a, lead, { automationId: c.automationId, paused: true, watch: { kind: "checkin", every: "day", profile: "x" } }) ?? Promise.resolve()).rejects.toThrow(
    "Only the person changes the daily check-in.",
  );
  await one.service.db.transaction(a, async (tx) => {
    await tx`insert into people (person_id, name, role, created_ms) values ('p_owner','Owner','owner',0)`;
    await leadTurn(tx, ref, lead.threadId, { kind: "steer", personId: "p_owner" });
  });
  const paused = (await calls.automation_update?.(one.service, a, lead, { automationId: c.automationId, paused: true })) as { automation: { paused: boolean } };
  expect(paused.automation.paused).toBe(true);
});

test("what fleetd itself says of a change that is ready is no promise of the lead's, whatever the change's title says", async () => {
  const promised = await one.service.db.transaction(a, async (tx) => {
    await add(tx, clock, ref, { author: "lead", text: "I'll check back tomorrow." });
    await add(tx, clock, ref, { author: "lead", text: "“Remind you of a cart” is ready to merge: it passed review.", source: `${MERGE_READY_SOURCE}c1:p1` });
    return (await checkInFacts(tx, now, ref)).promised;
  });
  expect(promised.map((p) => p.text)).toEqual(["I'll check back tomorrow."]);
});
