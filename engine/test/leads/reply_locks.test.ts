// The locks a bot's reply takes as it lands, on two instances: the project's wake row, the team's events counter, then
// the lead's row, as a wake of the bot does. A reply landing beside a wake must not deadlock with it:
// the wake takes the same lock order as the reply rather than the reverse.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { addJob, append, type Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { chatLeads } from "../../src/leads/chat.ts";
import { FLUSH_JOB, type Trigger, wakeLead } from "../../src/leads/lead_wakes.ts";
import { MIRROR_JOB } from "../../src/leads/mirror.ts";
import { ports, QUEUE_TURNS } from "../../src/leads/ports.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { project, type TestDb, team, stopCluster, waitUntil, startPair } from "../harness.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const iso = () => new Date(now).toISOString();
const P1 = { machineId: "m1", projectId: "p1" };

let db: TestDb;
let one: Instance;
let two: Instance;
let t: string;
/** What the lead's session holds, read by the mirror: a completed run's one message each. */
let said: string[] = [];
let reads = 0;
/** Runs in a wake's flush as it sends, before that flush ends. */
let onSend: (() => Promise<void>) | undefined;

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  for (const inst of [one, two]) {
    ports(inst.service).turns = {
      ...QUEUE_TURNS,
      send: async (run, thread, message, clientRequestId) => {
        const during = onSend;
        onSend = undefined;
        await during?.();
        return await QUEUE_TURNS.send(run, thread, message, clientRequestId);
      },
    };
    Object.assign(executors(inst.service).views, {
      messages: async () => {
        reads++;
        return said.map((text, i) => ({ id: `msg-${i}`, runId: `run-${i}`, role: "assistant", text, createdAt: iso() }));
      },
      runs: async () => said.map((_, i) => ({ id: `run-${i}`, status: "completed" })),
    });
  }
});
afterAll(() => stopCluster(db, one, two));
let teams = 0;
beforeEach(async () => {
  said = [];
  reads = 0;
  onSend = undefined;
  now += 60_000;
  t = await team(db, `locks-${++teams}`);
  await project(db, t, "m1", "p1", "Ship it");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t}, true)`;
    await tx`update projects set data = ${{ machineId: "m1", projectId: "p1", title: "P1", workspaceRoot: "/work/p1", kind: "project" }}::jsonb where project_id = 'p1'`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '2030-01-01T00:00:00.000Z', 1)`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'th-lead', 'p1', '', ${{ status: "idle" }}::jsonb)`;
  });
});

const on = (inst: Instance, work: (tx: Tx) => Promise<unknown>) => inst.service.db.transaction(t, work);
const line = (text: string): Trigger => ({ kind: "line", line: "task_result", text });
const due = (kind: string) => db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t} and kind = ${kind}`;
const job = async (kind: string) =>
  [...(await db.admin<{ attempts: number; error: string | null; seconds: number | null }[]>`select attempts, error_kind as error,
    extract(epoch from leased_until - now())::float8 as seconds from jobs where team_id = ${t} and kind = ${kind}`)];
const chat = async () => (await db.admin<{ text: string }[]>`select data ->> 'text' as text from chat_messages where team_id = ${t} order by seq`).map((m) => m.text);
const woken = async () => (await db.admin`select 1 from events where team_id = ${t} and type = 'lead.woken'`).length;
const queued = async () => (await db.admin<{ thread: string }[]>`select thread_id as thread from queued_writes where team_id = ${t}`).map((w) => w.thread);
/** Whether a transaction waits for a lock in a statement that says `words`. */
const waits = async (words: string) =>
  (await db.admin`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and strpos(query, ${words}) > 0`).length > 0;
const until = async (what: string, is: () => Promise<boolean>): Promise<void> => {
  await waitUntil(is, what, { tries: 500, intervalMs: 10 });
};
const landedOrWaits = async () => (await chat()).length > 0 || (await waits("from leads")) || (await waits("lead_wakes"));

test("a reply lands while a wake of its bot is being written: the two go through at their first try", async () => {
  await on(one, (tx) => wakeLead(tx, clock, P1, line("- T4 finished")));
  await on(one, (tx) => addJob(tx, MIRROR_JOB, { projectRef: P1 }, 3_600));
  said = ["All done."];
  let mirrored: Promise<number> | undefined;
  onSend = async () => {
    await due(MIRROR_JOB);
    mirrored = two.jobs();
    // It waits for the wake, the team's counter not in its hands: the wake takes that next.
    await until("the reply lands or waits", landedOrWaits);
  };
  await due(FLUSH_JOB);
  await one.jobs();
  await mirrored;
  expect({ mirror: await job(MIRROR_JOB), flush: await job(FLUSH_JOB), chat: await chat(), woken: await woken() }).toEqual({ mirror: [], flush: [], chat: ["All done."], woken: 1 });
});

test("a reply lands while a transaction that woke its bot is still to write its event: both go through", async () => {
  await on(one, (tx) => addJob(tx, MIRROR_JOB, { projectRef: P1 }));
  said = ["All done."];
  let mirrored: Promise<number> | undefined;
  await on(one, async (tx) => {
    await wakeLead(tx, clock, P1, line("- T4 finished"));
    mirrored = two.jobs();
    await until("the reply lands or waits", landedOrWaits);
    await append(tx, clock, { at: iso(), type: "checklist.changed", machineId: "m1", projectId: "p1", summary: "a checklist changed", data: {} });
  });
  await mirrored;
  expect({ mirror: await job(MIRROR_JOB), chat: await chat() }).toEqual({ mirror: [], chat: ["All done."] });
});

test("a lead that takes a fresh session while its wake is written gets the wake there a second later, once, and the old one nothing", async () => {
  await on(one, (tx) => wakeLead(tx, clock, P1, line("- T4 finished")));
  onSend = async () => {
    await on(two, (tx) => tx`update leads set thread_id = 'th-new', session_generation = 2 where machine_id = 'm1' and project_id = 'p1'`);
    await on(two, (tx) => tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'th-new', 'p1', '', ${{ status: "idle" }}::jsonb)`);
  };
  await due(FLUSH_JOB);
  await one.jobs();
  // All the try wrote is undone; it isn't one of the job's failed tries.
  expect([await queued(), await woken()]).toEqual([[], 0]);
  const [held] = await job(FLUSH_JOB);
  expect(held).toMatchObject({ attempts: 0, error: "waiting" });
  expect(held!.seconds!).toBeLessThanOrEqual(1);
  await until("the wake goes", async () => (await two.jobs(), (await woken()) > 0));
  expect([await queued(), await woken(), await job(FLUSH_JOB)]).toEqual([["th-new"], 1, []]);
});

test("a Stop pressed while a wake is written comes after it, so it ends that wake too, and both go through", async () => {
  await on(one, (tx) => wakeLead(tx, clock, P1, line("- T4 finished")));
  const order: string[] = [];
  let stopping: Promise<unknown> | undefined;
  onSend = async () => {
    stopping = chatLeads(two.service)
      .stop(two.service, t, P1, { keyId: "k1", name: "Ann" }, undefined, async () => void order.push(`stopped after ${await woken()} wake`));
    await until("the Stop waits", async () => order.length > 0 || (await waits("lead_wakes")) || (await waits("from leads")));
  };
  await due(FLUSH_JOB);
  await one.jobs();
  await stopping;
  expect([order, await job(FLUSH_JOB)]).toEqual([["stopped after 1 wake"], []]);
});

test("a reply whose transaction loses a deadlock lands about a second later, with the one before it, each once", async () => {
  await on(one, (tx) => addJob(tx, MIRROR_JOB, { projectRef: P1 }));
  said = ["First.", "Second."];
  // The other side of the deadlock holds the lead's row and then wants the counter; it waits longer, so the reply loses.
  await db.admin.begin(async (tx) => {
    await tx`set local deadlock_timeout = '20s'`;
    await tx`select 1 from leads where team_id = ${t} for update`;
    const mirrored = one.jobs();
    await until("the reply waits for the lead", () => waits("from leads"));
    await tx`insert into counters (team_id, name, value) values (${t}, 'events', 0) on conflict (team_id, name) do update set value = counters.value`;
    await mirrored;
  });
  const [lost] = await job(MIRROR_JOB);
  expect(lost).toMatchObject({ attempts: 1, error: "40P01" });
  expect(lost!.seconds!).toBeLessThanOrEqual(1);
  expect([await chat(), reads]).toEqual([[], 1]);
  await until("the reply lands", async () => (await Promise.all([one.jobs(), two.jobs()]), (await chat()).length > 0));
  await Promise.all([one.jobs(), two.jobs()]);
  // Its session is read once more, and nothing else is done again.
  expect([await chat(), reads, await job(MIRROR_JOB)]).toEqual([["First.", "Second."], 2, []]);
});
