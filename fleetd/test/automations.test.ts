// Automations (src/hub/automations), after crates/fleetd/src/hub/automations/tests.rs: schedules on a fake clock, runs
// one at a time, kept webhook calls, the webhook route, the lead's calls and approvals' confirm hooks. Orders open and
// close through the leads area's own intake.
import { turnFor as chatTurn } from "./lead-input.ts";
import { afterEach, expect, test } from "bun:test";
import type { Hub } from "../src/hub/api/hub.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { approvals } from "../src/hub/approvals/index.ts";
import { answer } from "../src/hub/automations/calls.ts";
import { automations, type NewAutomation } from "../src/hub/automations/index.ts";
import { start } from "../src/hub/automations/loops.ts";
import { hook } from "../src/hub/automations/webhook.ts";
import type { RouteContext } from "../src/hub/http/route.ts";
import type { LeadCall, LeadCaller } from "../src/hub/leads/seams.ts";
import { ofPerson } from "../src/hub/leads/zone.ts";
import { workstreamGet } from "../src/hub/orders/workstreams.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { CHECKIN_WATCH } from "../src/hub/watchers/index.ts";
import type { AutomationSchedule, HubEventType, ProjectRef } from "../src/shared/contracts.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const MIN = 60_000;
const START = Date.parse("2026-10-17T10:00:00Z");

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

/** A hub at 10:00 UTC on 17 Oct 2026, its orders opened by the leads area's intake. */
function setup(at = START) {
  const t = testHub(at);
  cleanup = t.done;
  const advance = async (ms: number) => {
    t.clock.ms += ms;
    automations(t.hub).signal();
    await settle(t.hub);
  };
  return { ...t, advance };
}

async function settle(hub: Hub): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Bun.sleep(2);
    await automations(hub).settled();
  }
}

const schedule = (cron: string, tz: string): AutomationSchedule => ({ cron, tz });

const fresh = (r: ProjectRef, s: AutomationSchedule | undefined, webhook: boolean): NewAutomation => ({
  projectRef: r,
  name: "Nightly dependency check",
  prompt: "Check the dependencies for updates and open a PR for safe ones.",
  ...(s === undefined ? {} : { schedule: s }),
  webhook,
  by: "human",
  confirmed: true,
});

const eventsOf = (hub: Hub, type: HubEventType) => events(hub).page(0, [type]).events;

const lead: LeadCaller = { projectRef: PROJECT, by: `lead:${PROJECT.machineId}/${PROJECT.projectId}`, agent: { kind: "lead" } };
const call = (hub: Hub, op: string, args: Record<string, unknown>) => answer(hub, lead, { op, ...args } as LeadCall);

test("runs missed while the workspace was down run once, late", async () => {
  const { hub, clock } = setup();
  const [a] = automations(hub).create(fresh(PROJECT, schedule("0 * * * *", "UTC"), false));
  // Down from 10:00 to 13:20: the 11:00, 12:00 and 13:00 runs were missed.
  clock.ms += 200 * MIN;
  automations(hub).start();
  await settle(hub);
  const runs = automations(hub).runs(a.automationId, 10);
  expect(runs.length).toBe(1);
  expect(runs[0]!.scheduledAt).toBe("2026-10-17T11:00:00.000Z");
  expect(runs[0]!.lateMin).toBe(140);
  expect(workstreamGet(hub.db.conn, runs[0]!.workstreamId!)!.source.text).toContain("140 min late, once");
  expect(automations(hub).get(a.automationId)!.nextRunAt).toBe("2026-10-17T14:00:00.000Z");
});

test("a webhook post with its secret runs with the body; a wrong secret gets the same 404", async () => {
  const { hub } = setup();
  const [a, secret] = automations(hub).create(fresh(PROJECT, undefined, true));
  expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const ctx = (id: string, s: string) => ({ hub, params: { automation_id: id, secret: s } }) as unknown as RouteContext;
  const post = (body: string) => new Request("http://hub/hooks", { method: "POST", body });
  const ok = (await hook(post('{"mail":"m-1"}'), ctx(a.automationId, secret!)))!;
  expect(ok.status).toBe(202);
  const answer = (await ok.json()) as { ok: boolean; runId: string; state: string; workstreamId: string };
  expect(answer.ok).toBe(true);
  expect(answer.state).toBe("running");
  const order = workstreamGet(hub.db.conn, answer.workstreamId)!;
  expect(order.source.text).toContain('The webhook\'s body (14 bytes):\n```\n{"mail":"m-1"}\n```');
  const [run, payload] = automations(hub).runWithPayload(a.automationId, answer.runId)!;
  expect(run.payloadBytes).toBe(14);
  expect(payload).toBe('{"mail":"m-1"}');

  const wrong = (await hook(post("x"), ctx(a.automationId, `${secret}x`)))!;
  const unknown = (await hook(post("x"), ctx("au_nothere1", secret!)))!;
  expect([wrong.status, unknown.status]).toEqual([404, 404]);
  expect(await wrong.json()).toEqual(await unknown.json());
  const big = (await hook(post("y".repeat(16 * 1024 + 1)), ctx(a.automationId, secret!)))!;
  expect(big.status).toBe(413);
  // The secret is kept as its hash only.
  const row = hub.db.all<{ h: string; data: string }>("SELECT webhook_hash AS h, data FROM automations")[0]!;
  expect(row.h).toBe(new Bun.CryptoHasher("sha256").update(secret!).digest("hex"));
  expect(row.data).not.toContain(secret!);

  // Rotated, the old URL stops working at once.
  const [, next] = automations(hub).rotate(a.automationId, "human");
  expect((await hook(post("z"), ctx(a.automationId, secret!)))!.status).toBe(404);
  expect((await hook(post("z"), ctx(a.automationId, next)))!.status).toBe(202);
});

test("a one-time schedule runs once at its time in the person's zone and is done", async () => {
  const { hub, advance } = setup();
  hub.db.conn.query("UPDATE people SET tz = 'America/New_York'").run();
  const owner = hub.db.all<{ n: number }>("SELECT COUNT(*) AS n FROM people")[0]!.n;
  if (owner === 0) {
    hub.db.conn
      .query("INSERT INTO people (person_id, name, role, created_ms, tz) VALUES ('pe_owner1', 'Ada', 'owner', 0, 'America/New_York')")
      .run();
  }
  chatTurn(hub, PROJECT, { personId: "pe_owner1", name: "Ada" });
  const made = await call(hub, "automation_create", { name: "Call mom", prompt: "Remind them to call mom.", schedule: { at: "2026-10-17T18:00" } });
  const a = made.automation as { automationId: string; schedule: AutomationSchedule; nextRunAt: string; doneAt?: string };
  expect(a.schedule).toEqual({ at: "2026-10-17T18:00", tz: "America/New_York" });
  // 18:00 in New York is 22:00 UTC in October (EDT).
  expect(a.nextRunAt).toBe("2026-10-17T22:00:00.000Z");
  expect(made.next).toContain("It runs once, at 2026-10-17T18:00 America/New_York");
  automations(hub).start();
  await settle(hub);
  await advance(12 * 60 * MIN - MIN);
  expect(automations(hub).runs(a.automationId, 10)).toEqual([]);
  await advance(MIN);
  const runs = automations(hub).runs(a.automationId, 10);
  expect(runs.length).toBe(1);
  const text = workstreamGet(hub.db.conn, runs[0]!.workstreamId!)!.source.text;
  expect(text).toContain("its one-time schedule, due 2026-10-17 18:00 America/New_York; it runs only this once");
  const done = automations(hub).get(a.automationId)!;
  expect(done.nextRunAt).toBeUndefined();
  expect(done.doneAt).toBe("2026-10-17T22:00:00.000Z");
  await advance(24 * 60 * MIN);
  expect(automations(hub).runs(a.automationId, 10).length).toBe(1);
  const [renamed] = automations(hub).update(a.automationId, { name: "Called mom" }, "human");
  expect(renamed.doneAt).toBeDefined();
  expect(renamed.nextRunAt).toBeUndefined();
});

test("only the person marks an automation as their go-ahead, through approvals' hooks", async () => {
  const { hub } = setup();
  start(hub);
  const owner = { personId: "p-owner", name: "Ola" };
  chatTurn(hub, PROJECT, owner);
  const made = await call(hub, "automation_create", { name: "Weekly report", prompt: "Every Friday, email the report.", schedule: { cron: "0 9 * * 5", tz: "Europe/Berlin" } });
  const id = (made.automation as { automationId: string }).automationId;
  const confirmed = async () => ((await call(hub, "automation_confirm", { automationId: id })).automation as { confirmed: boolean }).confirmed;
  expect(await confirmed()).toBe(false);
  const hooks = approvals(hub).deps.hooks;
  const shown = await hooks.ownAutomation(PROJECT, id);
  expect(shown?.automationId).toBe(id);
  expect(await hooks.ownAutomation({ ...PROJECT, projectId: "elsewhere" }, id)).toBeUndefined();
  const card = { automationId: id, name: shown!.name, prompt: shown!.prompt, schedule: shown!.schedule, what: "…" };
  expect(await hooks.automationConfirm(PROJECT, card, "human:desk")).toBe(false);
  expect(await hooks.automationConfirm(PROJECT, card, "human:desk", owner)).toBe(true);
  expect(await confirmed()).toBe(true);
  // A rename keeps it; a prompt the person never saw unmarks it, and the old card marks nothing.
  await call(hub, "automation_update", { automationId: id, name: "Friday report" });
  expect(await confirmed()).toBe(true);
  await call(hub, "automation_update", { automationId: id, prompt: "Every Friday, email the report to ben." });
  expect(await confirmed()).toBe(false);
  expect(await hooks.automationConfirm(PROJECT, card, "human:desk", owner)).toBe(false);
  expect(automations(hub).running(PROJECT)).toEqual([]);
});

test("a removed bot's automations go, and their webhook URL is refused", async () => {
  const { hub } = setup();
  automations(hub).start();
  const [a, secret] = automations(hub).create(fresh(PROJECT, schedule("0 * * * *", "UTC"), true));
  hub.db.conn.query("DELETE FROM projects WHERE machine_id = ? AND project_id = ?").run(PROJECT.machineId, PROJECT.projectId);
  events(hub).append({ at: isoMs(START), type: "project.removed", machineId: PROJECT.machineId, projectId: PROJECT.projectId, summary: "removed" });
  await settle(hub);
  expect(automations(hub).get(a.automationId)).toBeUndefined();
  expect(automations(hub).webhookTarget(a.automationId, secret!)).toBeUndefined();
  expect(eventsOf(hub, "automation.changed").at(-1)?.summary).toContain("deleted with its bot");
});

test("a schedule keeps the time zone it was made in when the person writes from another zone, and the bot can move it", async () => {
  // Saturday 17 Oct 2026, 10:00 UTC (Amsterdam is CEST, UTC+2; New York is EDT, UTC-4).
  const { hub } = setup(START);
  const tools = new Registry();
  registerAll(tools);
  const person = { personId: "pe_ada", name: "Ada" };
  hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms, tz) VALUES ('pe_ada', 'Ada', 'owner', 0, 'Europe/Amsterdam')").run();
  const human = { ...caller("admin", true), personId: person.personId, personName: person.name };
  const send = async (text: string, tz: string, crid: string) => {
    const out = await tools.call(hub, human, "chat_send", { projectRef: PROJECT, text, clientRequestId: crid, tz });
    if ("error" in out) throw new Error(String(out.error));
  };

  // Person asks from Europe/Amsterdam.
  await send("Remind me every Monday at 9", "Europe/Amsterdam", "m1");
  chatTurn(hub, PROJECT, person);

  const recurring = (await call(hub, "automation_create", {
    name: "Monday standup",
    prompt: "Post reminder",
    schedule: { cron: "0 9 * * 1" },
  })).automation as { automationId: string; schedule: AutomationSchedule; nextRunAt: string };
  const once = (await call(hub, "automation_create", {
    name: "Call dentist",
    prompt: "Remind to call dentist",
    schedule: { at: "2026-10-19T09:00" },
  })).automation as { automationId: string; schedule: AutomationSchedule; nextRunAt: string };
  const watcher = (await call(hub, "automation_create", {
    name: "Check site",
    prompt: "Check https://example.test",
    watch: { kind: "other", every: "day" },
  })).automation as { automationId: string; schedule: AutomationSchedule; nextRunAt: string };
  // Watcher created directly without schedule.tz also stores the person's zone, not the hub's.
  const [directWatcher] = automations(hub).create({
    projectRef: PROJECT,
    name: "Direct watch",
    prompt: "Check status",
    watch: { kind: "other", every: "day" },
    webhook: false,
    by: "human",
    person,
    confirmed: true,
  });
  const [checkin] = automations(hub).create({
    projectRef: PROJECT,
    name: "",
    prompt: "",
    schedule: { tz: "Europe/Amsterdam" },
    watch: CHECKIN_WATCH,
    webhook: false,
    by: "human",
    person,
    confirmed: true,
  });

  // All store Europe/Amsterdam: Monday 19 Oct 2026 09:00 CEST = 07:00 UTC; Sunday 18 Oct 2026 09:00 CEST = 07:00 UTC.
  expect(recurring.schedule).toEqual({ cron: "0 9 * * 1", tz: "Europe/Amsterdam" });
  expect(recurring.nextRunAt).toBe("2026-10-19T07:00:00.000Z");
  expect(once.schedule).toEqual({ at: "2026-10-19T09:00", tz: "Europe/Amsterdam" });
  expect(once.nextRunAt).toBe("2026-10-19T07:00:00.000Z");
  expect(watcher.schedule).toEqual({ cron: "0 9 * * *", tz: "Europe/Amsterdam" });
  expect(watcher.nextRunAt).toBe("2026-10-18T07:00:00.000Z");
  expect(directWatcher.schedule).toEqual({ cron: "0 9 * * *", tz: "Europe/Amsterdam" });
  expect(checkin.schedule).toEqual({ cron: "0 9 * * *", tz: "Europe/Amsterdam" });

  // Same person now writes from a browser in UTC: their person zone updates, but NO schedule moves.
  await send("just checking in from browser", "UTC", "m2");
  expect(ofPerson(hub.db, person.personId).tz).toBe("UTC");
  expect(automations(hub).get(recurring.automationId)).toMatchObject({ schedule: { cron: "0 9 * * 1", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-19T07:00:00.000Z" });
  expect(automations(hub).get(once.automationId)).toMatchObject({ schedule: { at: "2026-10-19T09:00", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-19T07:00:00.000Z" });
  expect(automations(hub).get(watcher.automationId)).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-18T07:00:00.000Z" });
  expect(automations(hub).get(directWatcher.automationId)).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-18T07:00:00.000Z" });
  expect(automations(hub).get(checkin.automationId)).toMatchObject({ schedule: { cron: "0 9 * * *", tz: "Europe/Amsterdam" }, nextRunAt: "2026-10-18T07:00:00.000Z" });

  // Editing the time without naming a zone keeps the schedule's own zone even while the person's device is in UTC.
  const retimed = (await call(hub, "automation_update", { automationId: recurring.automationId, schedule: { cron: "0 10 * * 1" } })).automation as { schedule: AutomationSchedule; nextRunAt: string };
  expect(retimed.schedule).toEqual({ cron: "0 10 * * 1", tz: "Europe/Amsterdam" });
  expect(retimed.nextRunAt).toBe("2026-10-19T08:00:00.000Z");
  await call(hub, "automation_update", { automationId: recurring.automationId, schedule: { cron: "0 9 * * 1" } });

  // Asked in chat ("I'm in New York now, move my reminders"), the bot moves them with automation_update({ schedule: { tz } }).
  const movedRecurring = (await call(hub, "automation_update", { automationId: recurring.automationId, schedule: { tz: "America/New_York" } })).automation as { schedule: AutomationSchedule; nextRunAt: string };
  expect(movedRecurring.schedule).toEqual({ cron: "0 9 * * 1", tz: "America/New_York" });
  expect(movedRecurring.nextRunAt).toBe("2026-10-19T13:00:00.000Z");

  const movedOnce = (await call(hub, "automation_update", { automationId: once.automationId, schedule: { tz: "America/New_York" } })).automation as { schedule: AutomationSchedule; nextRunAt: string };
  expect(movedOnce.schedule).toEqual({ at: "2026-10-19T09:00", tz: "America/New_York" });
  expect(movedOnce.nextRunAt).toBe("2026-10-19T13:00:00.000Z");

  const movedWatcher = (await call(hub, "automation_update", { automationId: watcher.automationId, schedule: { tz: "America/New_York" } })).automation as { schedule: AutomationSchedule; nextRunAt: string };
  expect(movedWatcher.schedule).toEqual({ cron: "0 9 * * *", tz: "America/New_York" });
  expect(movedWatcher.nextRunAt).toBe("2026-10-17T13:00:00.000Z");

  const movedCheckin = (await call(hub, "automation_update", { automationId: checkin.automationId, schedule: { tz: "America/New_York" } })).automation as { schedule: AutomationSchedule; nextRunAt: string };
  expect(movedCheckin.schedule).toEqual({ cron: "0 9 * * *", tz: "America/New_York" });
  expect(movedCheckin.nextRunAt).toBe("2026-10-17T13:00:00.000Z");
  await expect(call(hub, "automation_update", { automationId: checkin.automationId, schedule: { cron: "0 10 * * *", tz: "America/New_York" } })).rejects.toThrow("Only the person changes the daily check-in.");
});

test("daylight saving keeps 09:00 in the schedule's own zone across spring forward and fall back", async () => {
  // Europe/Amsterdam springs forward 2026-03-29 (CET UTC+1 -> CEST UTC+2) and falls back 2026-10-25 (CEST -> CET).
  {
    const { hub, clock } = setup(Date.parse("2026-03-28T06:00:00Z"));
    const [a] = automations(hub).create(fresh(PROJECT, schedule("0 9 * * *", "Europe/Amsterdam"), false));
    // Saturday 28 Mar 09:00 CET = 08:00Z.
    expect(a.nextRunAt).toBe("2026-03-28T08:00:00.000Z");
    // After 08:00Z on 28 Mar, next run is Sunday 29 Mar 09:00 CEST = 07:00Z (clocks sprang forward).
    clock.ms = Date.parse("2026-03-28T08:01:00Z");
    const [afterSpring] = automations(hub).update(a.automationId, { schedule: { tz: "Europe/Amsterdam" } }, "human");
    expect(afterSpring.nextRunAt).toBe("2026-03-29T07:00:00.000Z");
    // Before fall-back: Saturday 24 Oct 09:00 CEST = 07:00Z; after it, Sunday 25 Oct 09:00 CET = 08:00Z.
    clock.ms = Date.parse("2026-10-24T06:00:00Z");
    const [beforeFall] = automations(hub).update(a.automationId, { schedule: { tz: "Europe/Amsterdam" } }, "human");
    expect(beforeFall.nextRunAt).toBe("2026-10-24T07:00:00.000Z");
    clock.ms = Date.parse("2026-10-24T07:01:00Z");
    const [afterFall] = automations(hub).update(a.automationId, { schedule: { tz: "Europe/Amsterdam" } }, "human");
    expect(afterFall.nextRunAt).toBe("2026-10-25T08:00:00.000Z");
    cleanup?.();
    cleanup = undefined;
  }
  // America/New_York springs forward 2026-03-08 (EST UTC-5 -> EDT UTC-4) and falls back 2026-11-01 (EDT -> EST).
  {
    const { hub, clock } = setup(Date.parse("2026-03-07T12:00:00Z"));
    const [a] = automations(hub).create(fresh(PROJECT, schedule("0 9 * * *", "America/New_York"), false));
    expect(a.nextRunAt).toBe("2026-03-07T14:00:00.000Z");
    clock.ms = Date.parse("2026-03-07T14:01:00Z");
    const [afterSpring] = automations(hub).update(a.automationId, { schedule: { tz: "America/New_York" } }, "human");
    expect(afterSpring.nextRunAt).toBe("2026-03-08T13:00:00.000Z");
    clock.ms = Date.parse("2026-10-31T12:00:00Z");
    const [beforeFall] = automations(hub).update(a.automationId, { schedule: { tz: "America/New_York" } }, "human");
    expect(beforeFall.nextRunAt).toBe("2026-10-31T13:00:00.000Z");
    clock.ms = Date.parse("2026-10-31T13:01:00Z");
    const [afterFall] = automations(hub).update(a.automationId, { schedule: { tz: "America/New_York" } }, "human");
    expect(afterFall.nextRunAt).toBe("2026-11-01T14:00:00.000Z");
  }
});

