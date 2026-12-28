// Urgent incident orders (src/orders/incident.ts) on two instances of one database, with the clock injected: each
// stalled step of an incident goes back to its lead five minutes in, once; recurrence, handback, a merge that isn't
// recovery, an explicit wait, the close held to its proof or its blocker, two instances and two teams. Made-up rows
// only; no timer runs: each check is the `orders.incident` job's handler, run once its injected due time has come.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ProjectRef } from "fleetd/contracts";
import { BLOCKED_PREFIX } from "fleetd/hub/train/notes";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { SOURCE_ROWS } from "../../src/leads/ports.ts";
import { type IncidentBrief, type IncidentOrder } from "../../src/orders/incident.ts";
import { incidentCheck } from "../../src/orders/incident_job.ts";
import { INCIDENT_JOB } from "../../src/orders/incident.ts";
import { area } from "../../src/orders/area.ts";
import { jobViewer } from "fleetd/engine/src/sees.ts";
import { brief, closeOrder, open, workstreamGet } from "../../src/orders/workstreams.ts";
import { database, instance, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

/** A time ("11:11:00") on a fixed day in UTC for the timeline tests. */
const at = (hms: string) => Date.parse(`2031-05-06T${hms}.000Z`);
const iso = (hms: string) => new Date(at(hms)).toISOString();
const time = { now: at("10:55:00") };
const clock = { now: () => time.now };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
const P: ProjectRef = { machineId: "devbox", projectId: "p1" };

const INCIDENT = { report: "Hosted agents won't start: every start is refused", retry: "Start one hosted read agent on the bot and see it running" };
const plain: IncidentBrief = { goal: "Hosted starts work again", why: "Agents can't start", pointers: [], constraints: [], doneWhen: ["A hosted start succeeds"] };
const urgent: IncidentBrief = { ...plain, incident: INCIDENT };

const on = <T>(where: Instance, teamId: string, work: (tx: Tx) => Promise<T>) => where.service.db.transaction(teamId, work);
/** Rows as the team, through the service's role: row security keeps each team to its own. */
const as = <T>(teamId: string, work: (tx: Tx) => Promise<T>) => on(one, teamId, work);

async function addProject(teamId: string, r: ProjectRef): Promise<void> {
  await as(teamId, (tx) => tx`insert into projects (machine_id, project_id, search, last_activity_at, data) values (${r.machineId}, ${r.projectId}, 'Devbox', '', ${{ ...r, title: "Devbox" }}::jsonb)`);
}

/** The lead opens an order and briefs it, at the clock's time. */
async function order(teamId: string, given: IncidentBrief, where = one): Promise<string> {
  return await on(where, teamId, async (tx) => {
    const { workstreamId } = await open(tx, clock, { projectRef: P, text: "Agents are stuck: fix it", clientRequestId: crypto.randomUUID(), channel: "lead", by: "lead:devbox/p1" });
    await brief(tx, clock, P, workstreamId, given);
    return workstreamId;
  });
}

/** An agent of the order, queued now: its number. */
async function spawn(teamId: string, workstreamId: string, kind = "read"): Promise<number> {
  return await as(teamId, async (tx) => {
    const [row] = await tx<{ n: string }[]>`insert into tasks (machine_id, project_id, workstream_id, state, data)
      values (${P.machineId}, ${P.projectId}, ${workstreamId}, 'queued', ${{ projectRef: P, workstreamId, kind, createdAt: new Date(time.now).toISOString() }}::jsonb) returning n`;
    return Number(row?.n);
  });
}

async function taskIs(teamId: string, n: number, state: string): Promise<void> {
  const ended = state === "done" || state === "failed" || state === "cancelled" ? new Date(time.now).toISOString() : null;
  await as(teamId, (tx) => tx`update tasks set state = ${state}, ended_at = ${ended} where n = ${n}`);
}

/** A task's end as the tasks area raises it: its result line for the lead, naming its order. */
async function result(where: Instance, teamId: string, n: number, state: "done" | "failed", workstreamId: string): Promise<void> {
  await taskIs(teamId, n, state);
  const { wakeLead } = await import("../../src/leads/lead_wakes.ts");
  await on(where, teamId, (tx) => wakeLead(tx, clock, P, { kind: "line", line: "task_result", workstreamId, text: `T${n} ${state}` }));
}

async function pr(teamId: string, workstreamId: string, number: number, state: string, extra: Record<string, unknown> = {}): Promise<void> {
  const data = { changeId: `C${number}`, prNumber: number, repo: "o/r", workstreamId, state, updatedAt: new Date(time.now).toISOString(), ...extra };
  await as(teamId, async (tx) => {
    const [row] = await tx`update changes set state = ${state}, data = ${data}::jsonb where pr_number = ${number} returning n`;
    if (!row) await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data) values ('o/r', ${number}, ${state}, ${P.machineId}, ${P.projectId}, ${number}, ${data}::jsonb)`;
  });
}

/** The `orders.incident` jobs due by the injected clock, each run once on `where` (a poke at once): how many ran. */
async function checks(teamId: string, where = one): Promise<number> {
  const due = await as(teamId, (tx) => tx<{ job_id: string; data: { workstreamId: string; at?: number } }[]>`select job_id, data from jobs where kind = 'orders.incident' order by job_id`);
  let ran = 0;
  for (const job of due.filter((j) => j.data.at === undefined || j.data.at <= time.now)) {
    await as(teamId, (tx) => tx`delete from jobs where job_id = ${job.job_id}`);
    await on(where, teamId, (tx) => incidentCheck({ tx, team: teamId, clock, service: where.service }, { jobId: job.job_id, kind: "orders.incident", data: job.data, attempts: 0 }));
    await note(teamId);
    ran++;
  }
  return ran;
}

/** Advances the clock to `hms`, running every check due on the way at its own time. */
async function until(teamId: string, hms: string, where = one): Promise<void> {
  const end = at(hms);
  for (;;) {
    await checks(teamId, where);
    const pending = await as(teamId, (tx) => tx<{ at: string | null }[]>`select min((data->>'at')::bigint) as at from jobs where kind = 'orders.incident'`);
    const next = Number(pending[0]?.at ?? Number.POSITIVE_INFINITY);
    if (!(next <= end)) break;
    time.now = Math.max(time.now, next);
  }
  time.now = end;
  await checks(teamId, where);
}

/** Each incident line raised for the lead, by team and trigger row: a newer one replaces a pending one in the table (its fold). */
const raised = new Map<string, Map<string, string>>();
async function note(teamId: string): Promise<void> {
  const rows = await as(teamId, (tx) => tx<{ n: string; at: string; text: string }[]>`select n, at_ms as at, trigger->>'text' as text from lead_triggers where trigger->>'line' = 'incident'`);
  const mine = raised.get(teamId) ?? new Map<string, string>();
  for (const r of rows) mine.set(r.n, `${new Date(Number(r.at)).toISOString().slice(11, 19)} ${r.text}`);
  raised.set(teamId, mine);
}

/** The incident lines the lead was woken with, oldest first, with when. */
async function wakes(teamId: string): Promise<string[]> {
  await note(teamId);
  return [...(raised.get(teamId)?.entries() ?? [])].sort(([x], [y]) => Number(x) - Number(y)).map(([, line]) => line);
}

const stateLines = (teamId: string, workstreamId: string) =>
  on(one, teamId, async (tx) => SOURCE_ROWS.stalled(tx, P, [(await workstreamGet(tx, workstreamId)) as never], [], time.now));

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  for (const t of [a, b]) await addProject(t, P);
});
afterAll(() => stopCluster(db, one, two));
beforeEach(async () => {
  time.now = at("10:55:00");
  raised.clear();
  for (const t of [a, b]) {
    await as(t, async (tx) => {
      await tx`delete from jobs where kind = 'orders.incident'`;
      await tx`delete from lead_triggers`;
      await tx`delete from changes`;
      await tx`delete from requests`;
      await tx`update workstreams set state = 'done' where state = 'open'`;
    });
  }
});

/**
 * A made-up timeline: the order and its first reader at 10:56, the reader started at 11:06, its result at 11:11, and
 * nothing after. Returns the order.
 */
async function replay(given: IncidentBrief, teamId = a): Promise<{ id: string; reader: number }> {
  time.now = at("10:56:00");
  const id = await order(teamId, given);
  const reader = await spawn(teamId, id);
  await until(teamId, "11:06:00");
  await taskIs(teamId, reader, "running");
  await until(teamId, "11:11:00");
  await result(one, teamId, reader, "done", id);
  return { id, reader };
}

test("after: each stalled step of the incident goes back to its lead five minutes in, once, until a retry proves recovery", async () => {
  const { id } = await replay(urgent);
  await until(a, "12:00:00");
  // The queued reader not started five minutes in, then nothing moving five minutes after its result: each stall is told
  // once, however many checks ran after.
  expect(await wakes(a)).toEqual([
    `11:01:00 ${id} urgent incident stalled (unstarted): an agent of it is queued and has not started, no progress since 10:56:00 UTC. You own it until its retry succeeds: say why it waits or start it where it can run.`,
    `11:16:00 ${id} urgent incident stalled (idle): nothing of it runs or waits, no progress since 11:11:00 UTC. You own it until its retry succeeds: start its next step, diagnosis and fix in parallel when independent, or close it with the blocker.`,
  ]);
  // The lead's state says the incident's step instead of the 30-minute line.
  expect(await stateLines(a, id)).toEqual([expect.stringContaining(`${id} urgent incident stalled (idle)`)]);
  // While the incident is open the checks stay bounded: one pending job for the order.
  expect(await as(a, (tx) => tx`select 1 from jobs where kind = 'orders.incident'`)).toHaveLength(1);
});

test("a failed owner, a PR handed back, and a merge with no retry each come back; an explicit wait never does", async () => {
  const { id } = await replay(urgent);
  await until(a, "12:30:00");
  const writer = await spawn(a, id, "write");
  await taskIs(a, writer, "running");
  await until(a, "12:46:00");
  await result(one, a, writer, "failed", id);
  await until(a, "12:51:00");
  expect((await wakes(a)).at(-1)).toStartWith(`12:51:00 ${id} urgent incident stalled (owner_failed)`);

  // A new writer opens a PR, which review hands back with blocking findings, and nobody is on it.
  const second = await spawn(a, id, "write");
  await taskIs(a, second, "running");
  await until(a, "12:55:00");
  await pr(a, id, 77, "reviewing");
  await result(one, a, second, "done", id);
  await until(a, "13:00:00");
  expect((await wakes(a)).at(-1)).toStartWith(`12:51:00`);
  await pr(a, id, 77, "reviewing", { lastError: `${BLOCKED_PREFIX}1 blocking finding` });
  await until(a, "13:05:00");
  expect((await wakes(a)).at(-1)).toStartWith(`13:05:00 ${id} urgent incident stalled (handback)`);

  // Merged: not recovery. Five minutes later the lead is told no retry has shown it.
  await pr(a, id, 77, "merged");
  await until(a, "13:15:00");
  expect((await wakes(a)).at(-1)).toStartWith(`13:10:00 ${id} urgent incident stalled (unverified): its fix merged but no retry has shown the reported action succeeding`);

  // A request to the person on the order is an explicit wait: nothing comes back while it is open.
  const count = (await wakes(a)).length;
  const card = { requestId: "Q1", projectRef: P, workstreamId: id, kind: "approval", state: "open", text: "Approve the cleanup" };
  await as(a, (tx) => tx`insert into requests (n, project_key, kind, state, created_ms, data) values (1, 'devbox/p1', 'approval', 'open', ${time.now}, ${card}::jsonb)`);
  await pr(a, id, 77, "merged", { updatedAt: new Date(time.now).toISOString() });
  await until(a, "14:00:00");
  expect(await wakes(a)).toHaveLength(count);
});

test("an incident closes only with what its retry showed or with what blocks it, and says which", async () => {
  const { id } = await replay(urgent);
  const close = (given: { recovered?: string; blocker?: string }, takes = true) =>
    on(one, a, (tx) => closeOrder(tx, clock, P, id, "fixed", "lead:devbox/p1", undefined, given, takes));
  await expect(close({})).rejects.toThrow(`${id} is an urgent incident: close it with recovered or blocker, one of them.`);
  await expect(close({ recovered: "a start ran", blocker: "no room" })).rejects.toThrow("one of them");
  await expect(close({ recovered: "  " })).rejects.toThrow("one of them");
  time.now = at("13:20:00");
  const closed = await close({ blocker: "Merged and rolled out, but a hosted start is still refused at 13:19" });
  expect(closed.next).toStartWith("Closed. Tell the person it is not recovered, and what still blocks it: Merged and rolled out");
  const w = (await on(one, a, (tx) => workstreamGet(tx, id))) as IncidentOrder;
  // A blocker is no recovery: stored as one, never as `recovered`.
  expect(w.recovery).toEqual({ at: iso("13:20:00"), blocker: "Merged and rolled out, but a hosted start is still refused at 13:19" });
  // Closed: its pending check ends with no wake and no next check.
  const count = (await wakes(a)).length;
  await until(a, "14:00:00");
  expect(await wakes(a)).toHaveLength(count);
  expect(await as(a, (tx) => tx`select 1 from jobs where kind = 'orders.incident'`)).toHaveLength(0);

  const again = (await replay(urgent)).id;
  const ok = await on(one, a, (tx) => closeOrder(tx, clock, P, again, "fixed", "lead:devbox/p1", undefined, { recovered: "Started a hosted read agent at 13:31: running" }, true));
  expect(ok.next).toStartWith("Closed. Tell the person what worked: Started a hosted read agent at 13:31: running");
  // An ordinary order ignores both.
  const ordinary = await order(a, plain);
  expect((await on(one, a, (tx) => closeOrder(tx, clock, P, ordinary, "done", "lead:devbox/p1", undefined, {}, true))).next).toBe("Closed.");
});

test("two instances checking one stall at once wake its lead once; another team's same ids see nothing", async () => {
  await replay(plain, b);
  const { id } = await replay(urgent);
  await until(a, "11:15:59");
  time.now = at("11:16:00");
  const due = await as(a, (tx) => tx<{ job_id: string; data: { workstreamId: string; at?: number } }[]>`select job_id, data from jobs where kind = 'orders.incident'`);
  expect(due).toHaveLength(1);
  await as(a, (tx) => tx`delete from jobs where kind = 'orders.incident'`);
  const job = { jobId: "j", kind: "orders.incident", data: due[0]?.data, attempts: 0 };
  // The same job run by both (a lease that ran out under a slow instance), and a poke beside them.
  await Promise.all([
    on(one, a, (tx) => incidentCheck({ tx, team: a, clock, service: one.service }, job)),
    on(two, a, (tx) => incidentCheck({ tx, team: a, clock, service: two.service }, job)),
    on(two, a, (tx) => incidentCheck({ tx, team: a, clock, service: two.service }, { ...job, data: { workstreamId: id } })),
  ]);
  expect((await wakes(a)).filter((l) => l.includes("(idle)"))).toHaveLength(1);
  expect(await wakes(b)).toEqual([]);
  expect(await as(b, (tx) => tx`select 1 from jobs where kind = 'orders.incident'`)).toHaveLength(0);
});

test("a check that came due while no instance ran wakes the lead at the next run, once", async () => {
  const { id } = await replay(urgent);
  // Every instance down from 11:12 to 11:40: the 11:16:00 check runs late, on the instance that came back.
  time.now = at("11:40:00");
  await checks(a, two);
  expect(await wakes(a)).toEqual([expect.stringMatching(/^11:01:00 /), expect.stringMatching(new RegExp(`^11:40:00 ${id} urgent incident stalled \\(idle\\).*since 11:11:00 UTC`))]);
  await until(a, "11:50:00", one);
  expect(await wakes(a)).toHaveLength(2);
});

test("a check, whose job names only the order, sees every bot: it finds a limited one's too", () => {
  const job = area.jobs?.[INCIDENT_JOB];
  for (const data of [{ workstreamId: "W1" }, { workstreamId: "W1", at: 1 }]) expect(jobViewer(INCIDENT_JOB, job as NonNullable<typeof job>, data)).toMatchObject({ kind: "system" });
});
