// The lead's automation calls, as the leads area dispatches them, alternating between two instances: kept to the
// caller's project, a schedule without a zone in the person's, and never marking the person's go-ahead.
import { turn as leadTurn } from "../leads/turn.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Automation, AutomationCreateOutput } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { leadCalls } from "../../src/automations/lead_calls.ts";
import { area as chatArea } from "../../src/chat/area.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster } from "../harness.ts";
import { area, type Seen, standIns } from "./stand_ins.ts";

/** Monday 6 January 2025, 12:00 UTC. */
let now = Date.UTC(2025, 0, 6, 12, 0);
const clock = { now: () => now };
const seen: Seen = { orders: [], started: [] };
const calls = leadCalls(() => standIns(seen));
let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let turn = 0;
const lead = (machineId: string, projectId: string): LeadCaller => ({ threadId: `lead-${projectId}`, projectRef: { machineId, projectId }, by: `lead:${machineId}/${projectId}`, agent: { kind: "lead" } });
const mine = lead("m1", "p1");

/** One call on the next instance in turn. */
async function call(teamId: string, caller: LeadCaller, op: string, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const on = turn++ % 2 === 0 ? one : two;
  return await (calls[op] as NonNullable<(typeof calls)[string]>)(on.service, teamId, caller, input);
}

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas: [area(seen), chatArea] });
  two = await instance(db, "two", { clock, areas: [area(seen), chatArea] });
  await project(db, a, "m1", "p1");
  await project(db, a, "m1", "p2");
  await project(db, b, "m1", "p1");
  for (const projectId of ["p1", "p2"]) await one.service.db.transaction(a, (tx) => leadTurn(tx, { machineId: "m1", projectId }, `lead-${projectId}`, { kind: "steer", personId: "p_owner" }));
  // The team's owner lives in New York.
  await db.admin`insert into people (team_id, person_id, name, role, created_ms, tz) values (${a}, 'p_owner', 'Owner', 'owner', 0, 'America/New_York')`;
});
afterAll(() => stopCluster(db, one, two));

test("a lead's schedule without a zone runs in its person's, and the person's go-ahead isn't the lead's to give", async () => {
  await one.service.db.transaction(a, async (tx) => {
    await tx`insert into people (person_id, name, role, created_ms, tz) values ('p_other','Other','member',1,'Europe/Paris')`;
    await tx`insert into chat_messages (machine_id, project_id, seq, created_ms, data) values ('m1','p1',1,1,'{"author":"human","person":{"personId":"p_other"}}')`;
  });
  const made = (await call(a, mine, "automation_create", { name: "Digest", prompt: "Sum up the day.", schedule: { cron: "0 18 * * *" } })) as { automation: Automation; next: string };
  expect(made.automation).toMatchObject({ schedule: { cron: "0 18 * * *", tz: "America/New_York" }, nextRunAt: "2025-01-06T23:00:00.000Z", confirmed: false, createdBy: "lead:m1/p1", webhook: false });
  expect(made.next).toBe(
    "Its first run is at 2025-01-06T23:00:00.000Z; each run opens an order for you. A webhook trigger is added by a person in the app (Settings › Bots › this bot › Automations), where its secret URL is shown once.",
  );
  const id = made.automation.automationId;
  // Marked by the person, then a lead's change to what it runs unsets the mark.
  await db.admin`update automations set data = jsonb_set(data, '{confirmed}', 'true') where team_id = ${a} and automation_id = ${id}`;
  expect(((await call(a, mine, "automation_confirm", { automationId: id })) as { automation: Automation }).automation.confirmed).toBe(true);
  const edited = (await call(a, mine, "automation_update", { automationId: id, prompt: "Sum up the week.", paused: true })) as { automation: Automation; next: string };
  expect(edited.automation).toMatchObject({ prompt: "Sum up the week.", confirmed: false, paused: true });
  expect(edited.next).toBe("Paused: its schedule and webhook start nothing until you resume it.");
  expect(((await call(a, mine, "automation_list")) as { automations: Automation[] }).automations.map((x) => x.automationId)).toEqual([id]);
});

test("a schedule keeps the time zone it was made in when the person writes from another zone, and the bot can move it", async () => {
  // Saturday 17 Oct 2026, 10:00 UTC (Amsterdam CEST UTC+2, New York EDT UTC-4).
  now = Date.UTC(2026, 9, 17, 10, 0);
  const p2 = lead("m1", "p2");
  const ref2 = { machineId: "m1", projectId: "p2" };
  await db.admin`insert into people (team_id, person_id, name, role, created_ms, tz) values (${a}, 'p_ada', 'Ada', 'admin', 2, 'Europe/Amsterdam')`;
  const ada = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "ada", { role: "admin", human: true, person: "p_ada" }));
  await one.service.db.transaction(a, (tx) => leadTurn(tx, ref2, "lead-p2", { kind: "steer", personId: "p_ada" }));

  // Person writes from Europe/Amsterdam.
  await ada.call("chat_send", { projectRef: ref2, text: "Remind me every Monday at 9", clientRequestId: "tz-m1", tz: "Europe/Amsterdam" });

  const recurring = ((await call(a, p2, "automation_create", {
    name: "Monday standup",
    prompt: "Post reminder",
    schedule: { cron: "0 9 * * 1" },
  })) as { automation: Automation }).automation;
  const once = ((await call(a, p2, "automation_create", {
    name: "Call dentist",
    prompt: "Remind to call dentist",
    schedule: { at: "2026-10-19T09:00" },
  })) as { automation: Automation }).automation;
  const watcher = ((await call(a, p2, "automation_create", {
    name: "Check site",
    prompt: "Check https://example.test",
    watch: { kind: "other", every: "day" },
  })) as { automation: Automation }).automation;
  const directWatcher = (await ada.call<AutomationCreateOutput>("automation_create", {
    projectRef: ref2,
    name: "Direct watch",
    prompt: "Check status",
    watch: { kind: "other", every: "day" },
    clientRequestId: "tz-w1",
  })).automation;
  const checkin = (await ada.call<AutomationCreateOutput>("automation_create", {
    projectRef: ref2,
    name: "Daily check-in",
    prompt: "x",
    schedule: { tz: "Europe/Amsterdam" },
    watch: { kind: "checkin", every: "day" },
    clientRequestId: "tz-ci1",
  })).automation;

  expect(recurring).toMatchObject({ schedule: { cron: "0 9 * * 1", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-19T07:00:00.000Z" });
  expect(once).toMatchObject({ schedule: { at: "2026-10-19T09:00", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-19T07:00:00.000Z" });
  expect(watcher).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-18T07:00:00.000Z" });
  expect(directWatcher).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-18T07:00:00.000Z" });
  expect(checkin).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-18T07:00:00.000Z" });

  // Same person writes from a browser in UTC: their person zone updates, but NO schedule moves.
  await ada.call("chat_send", { projectRef: ref2, text: "checking in from browser", clientRequestId: "tz-m2", tz: "UTC" });
  const [personRow] = await db.admin<{ tz: string | null }[]>`select tz from people where team_id = ${a} and person_id = 'p_ada'`;
  expect(personRow?.tz).toBe("UTC");
  const listed = ((await call(a, p2, "automation_list")) as { automations: Automation[] }).automations;
  const byId = (id: string) => listed.find((x) => x.automationId === id);
  expect(byId(recurring.automationId)).toMatchObject({ schedule: { cron: "0 9 * * 1", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-19T07:00:00.000Z" });
  expect(byId(once.automationId)).toMatchObject({ schedule: { at: "2026-10-19T09:00", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-19T07:00:00.000Z" });
  expect(byId(watcher.automationId)).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-18T07:00:00.000Z" });
  expect(byId(directWatcher.automationId)).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-18T07:00:00.000Z" });
  expect(byId(checkin.automationId)).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-18T07:00:00.000Z" });

  // Editing the time without naming a zone keeps the schedule's own zone even while the person's device is in UTC.
  const retimed = ((await call(a, p2, "automation_update", { automationId: recurring.automationId, schedule: { cron: "0 10 * * 1" } })) as { automation: Automation }).automation;
  expect(retimed).toMatchObject({ schedule: { cron: "0 10 * * 1", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-19T08:00:00.000Z" });
  await call(a, p2, "automation_update", { automationId: recurring.automationId, schedule: { cron: "0 9 * * 1" } });

  // Asked in chat ("I'm in New York now, move my reminders"), the bot moves them with automation_update({ schedule: { tz } }).
  const movedRecurring = ((await call(a, p2, "automation_update", { automationId: recurring.automationId, schedule: { tz: "America/New_York" } })) as { automation: Automation }).automation;
  expect(movedRecurring).toMatchObject({ schedule: { cron: "0 9 * * 1", tz: "America/New_York" }, nextRunAt: "2026-10-19T13:00:00.000Z" });

  const movedOnce = ((await call(a, p2, "automation_update", { automationId: once.automationId, schedule: { tz: "America/New_York" } })) as { automation: Automation }).automation;
  expect(movedOnce).toMatchObject({ schedule: { at: "2026-10-19T09:00", tz: "America/New_York" }, nextRunAt: "2026-10-19T13:00:00.000Z" });

  const movedWatcher = ((await call(a, p2, "automation_update", { automationId: watcher.automationId, schedule: { tz: "America/New_York" } })) as { automation: Automation }).automation;
  expect(movedWatcher).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "America/New_York" }, nextRunAt: "2026-10-17T13:00:00.000Z" });

  const movedCheckin = ((await call(a, p2, "automation_update", { automationId: checkin.automationId, schedule: { tz: "America/New_York" } })) as { automation: Automation }).automation;
  expect(movedCheckin).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "America/New_York" }, nextRunAt: "2026-10-17T13:00:00.000Z" });
  await expect(call(a, p2, "automation_update", { automationId: checkin.automationId, schedule: { cron: "0 10 * * *", tz: "America/New_York" } })).rejects.toThrow("Only the person changes the daily check-in.");
});

test("daylight saving keeps 09:00 in the schedule's own zone across spring forward and fall back", async () => {
  const p2 = lead("m1", "p2");
  // Europe/Amsterdam: spring forward 2026-03-29 (CET UTC+1 -> CEST UTC+2), fall back 2026-10-25 (CEST -> CET).
  now = Date.UTC(2026, 2, 28, 6, 0);
  const ams = ((await call(a, p2, "automation_create", {
    name: "Amsterdam daily",
    prompt: "Morning check",
    schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" },
  })) as { automation: Automation }).automation;
  expect(ams.nextRunAt).toBe("2026-03-28T08:00:00.000Z");
  now = Date.UTC(2026, 2, 28, 8, 1);
  expect(((await call(a, p2, "automation_update", { automationId: ams.automationId, schedule: { tz: "Europe/Amsterdam" } })) as { automation: Automation }).automation.nextRunAt).toBe(
    "2026-03-29T07:00:00.000Z",
  );
  now = Date.UTC(2026, 9, 24, 6, 0);
  expect(((await call(a, p2, "automation_update", { automationId: ams.automationId, schedule: { tz: "Europe/Amsterdam" } })) as { automation: Automation }).automation.nextRunAt).toBe(
    "2026-10-24T07:00:00.000Z",
  );
  now = Date.UTC(2026, 9, 24, 7, 1);
  expect(((await call(a, p2, "automation_update", { automationId: ams.automationId, schedule: { tz: "Europe/Amsterdam" } })) as { automation: Automation }).automation.nextRunAt).toBe(
    "2026-10-25T08:00:00.000Z",
  );

  // America/New_York: spring forward 2026-03-08 (EST UTC-5 -> EDT UTC-4), fall back 2026-11-01 (EDT -> EST).
  now = Date.UTC(2026, 2, 7, 12, 0);
  const nyc = ((await call(a, p2, "automation_create", {
    name: "New York daily",
    prompt: "Morning check",
    schedule: { cron: "0 9 * * *", tz: "America/New_York" },
  })) as { automation: Automation }).automation;
  expect(nyc.nextRunAt).toBe("2026-03-07T14:00:00.000Z");
  now = Date.UTC(2026, 2, 7, 14, 1);
  expect(((await call(a, p2, "automation_update", { automationId: nyc.automationId, schedule: { tz: "America/New_York" } })) as { automation: Automation }).automation.nextRunAt).toBe(
    "2026-03-08T13:00:00.000Z",
  );
  now = Date.UTC(2026, 9, 31, 12, 0);
  expect(((await call(a, p2, "automation_update", { automationId: nyc.automationId, schedule: { tz: "America/New_York" } })) as { automation: Automation }).automation.nextRunAt).toBe(
    "2026-10-31T13:00:00.000Z",
  );
  now = Date.UTC(2026, 9, 31, 13, 1);
  expect(((await call(a, p2, "automation_update", { automationId: nyc.automationId, schedule: { tz: "America/New_York" } })) as { automation: Automation }).automation.nextRunAt).toBe(
    "2026-11-01T14:00:00.000Z",
  );
});
