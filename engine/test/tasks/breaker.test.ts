// The machine breaker, with two instances: deaths counted on one hold a machine's recoveries on the other; another
// machine or team is untouched; deaths past the window don't count; a release, a completion or the quiet spell lets
// them go; the rows stay bounded; an imported team's log opens it again. The clock is the test's.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { QUIET_MS } from "fleetd/hub/tasks/breaker";
import { append, type Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { BREAKER, closeOn, countDeath, heldBack, restore } from "../../src/tasks/breaker.ts";
import { starts } from "../../src/tasks/launch.ts";
import { instance, project, type TestDb, team, stopCluster, startPair } from "../harness.ts";
import { NOW } from "../link/fixtures.ts";

/** This file's own clock, which the test moves: no other file's can move it. */
const clock = { at: NOW, now: () => clock.at };

let db: TestDb;
let one: Instance;
let two: Instance;

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
afterEach(() => {
  clock.at = NOW;
});
afterAll(() => stopCluster(db, one, two));

const MIN = 60_000;

/** A team of its own with an order of project p1 on `devbox` and one of p2 on `laptop`. */
async function a(name: string) {
  const id = await team(db, name);
  const orders = { devbox: await project(db, id, "devbox", "p1"), laptop: await project(db, id, "laptop", "p2"), other: await project(db, id, "devbox", "p3"), third: await project(db, id, "devbox", "p4") };
  const tx = <T>(via: Instance, work: (tx: Tx) => Promise<T>) => via.service.db.transaction(id, work);
  const task = async (taskId: string) => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${id} and n = ${Number(taskId.slice(1))}`)[0]?.data as Task;
  return {
    id,
    tx: <T>(work: (tx: Tx) => Promise<T>) => tx(one, work),
    /** A task of the machine's order, queued to start. */
    make: (machine: "devbox" | "laptop" = "devbox") => starts(one.service).create(id, { ...orders[machine], title: "Work", kind: "write", prompt: "Work" }),
    /** A task of the machine's order whose run died, queued to recover. */
    dead: async (order: keyof typeof orders = "devbox", title = "Work") => {
      const made = await starts(one.service).create(id, { ...orders[order], title, kind: "write", prompt: title });
      const recovery = { count: 1, lastCause: "exited", lastCauseText: "claude exited", max: 3, mode: "resume", nextAt: new Date(NOW).toISOString(), streak: 1 };
      const data: Task = { ...made, state: "queued", attempt: 2, threadRef: { machineId: made.projectRef.machineId, threadId: `s-${made.taskId}` }, recovery: recovery as Task["recovery"] };
      await db.admin`update tasks set data = ${data}::jsonb, thread_id = ${`s-${made.taskId}`} where team_id = ${id} and n = ${Number(made.taskId.slice(1))}`;
      return data;
    },
    task,
    died: (via: Instance, t: Task, kind: "Exited" | "Stalled" | "NodeLost" = "Exited") => tx(via, (tx) => countDeath(tx, clock, t, kind)),
    held: (via: Instance, t: Task) => tx(via, (tx) => heldBack(tx, clock, t)),
    rows: async () => ({
      breakers: await db.admin<{ machine_id: string; open: boolean; opened_by: string[] }[]>`
        select machine_id, open_since_ms is not null as open, opened_by from task_breakers where team_id = ${id} order by machine_id`,
      deaths: (await db.admin<{ task_id: string }[]>`select task_id from task_breaker_deaths where team_id = ${id} order by task_id`).map((r) => r.task_id),
      holds: (await db.admin<{ task_id: string }[]>`select task_id from task_breaker_holds where team_id = ${id} order by task_id`).map((r) => r.task_id),
    }),
    events: async () =>
      await db.admin<{ machine_id: string; data: { summary: string; attention?: string; data: { paused: boolean; taskIds?: string[]; until?: string } } }[]>`
        select machine_id, data from events where team_id = ${id} and type = 'machine.recovery_paused' order by seq`,
    /** What each bot's lead was told. */
    told: async () =>
      Object.fromEntries((await db.admin<{ project_id: string; text: string }[]>`select project_id, trigger ->> 'text' as text from lead_triggers where team_id = ${id} order by n`).map((r) => [r.project_id, r.text])),
    wakes: async () => (await db.admin<{ trigger: { line: string; text: string } }[]>`select trigger from lead_triggers where team_id = ${id} order by n`).map((r) => r.trigger),
    /** The breaker's jobs due now, whatever the time they wait for. */
    due: () => db.admin`update jobs set due_at = now() where team_id = ${id} and kind = ${BREAKER}`,
    jobs: async () => await db.admin<{ kind: string; data: unknown }[]>`select kind, data from jobs where team_id = ${id} and kind in (${BREAKER}, 'tasks.retry') order by kind`,
  };
}

test("three agents dying on one machine within ten minutes hold its recoveries on every instance; another machine and another team are untouched", async () => {
  const t = await a("opens");
  const other = await a("opens-other");
  const [t1, t2, t3, t4] = [await t.dead(), await t.dead(), await t.dead(), await t.dead()];
  const laptop = await t.dead("laptop");
  const theirs = await other.dead();
  if (!t1 || !t2 || !t3 || !t4) throw new Error("no tasks");

  // Counted on one: two deaths hold nothing, and the same task dying again is still one.
  await t.died(one, t1);
  clock.at += MIN;
  await t.died(one, t2);
  await t.died(one, t2);
  // A node going away never counts.
  await t.died(one, t3, "NodeLost");
  expect(await t.held(two, t1)).toBeUndefined();
  expect((await t.rows()).deaths).toEqual(["T1", "T2"]);
  // The third, a stall, opens it.
  clock.at += MIN;
  await t.died(one, t3, "Stalled");

  // The start is refused on the other instance, for every dead agent queued there, with the hub's words.
  const until = NOW + 2 * MIN + QUIET_MS;
  const time = new Date(until).toISOString().slice(11, 16);
  for (const dead of [t1, t2, t3, t4]) {
    expect(await t.held(two, dead)).toBe(`recovering: automatic recovery is paused on devbox after 3 agents died there; resumes after ${time} UTC`);
  }
  expect(await t.rows()).toEqual({ breakers: [{ machine_id: "devbox", open: true, opened_by: ["T1", "T2", "T3"] }], deaths: [], holds: ["T1", "T2", "T3", "T4"] });
  const [opened] = await t.events();
  expect(opened?.machine_id).toBe("devbox");
  expect(opened?.data.attention).toBe("loud");
  expect(opened?.data.data).toEqual({ paused: true, until: new Date(until).toISOString() });
  expect(opened?.data.summary).toBe("automatic recovery paused on devbox: agents kept dying there");
  // Its lead is told once, with its agents that wait.
  const wakes = await t.wakes();
  expect(wakes.map((w) => w.line)).toEqual(["recovery_paused"]);
  expect(wakes[0]?.text).toContain("Automatic recovery is paused on devbox: 3 agents died there within 10 min (T1, T2, T3)");
  expect(wakes[0]?.text).toContain("T1, T2, T3, T4 wait to resume");

  // The other machine of the team, and the other team's machine of the same name, go on.
  expect(await t.held(two, laptop)).toBeUndefined();
  expect(await other.held(two, theirs)).toBeUndefined();
  expect(await other.rows()).toEqual({ breakers: [], deaths: [], holds: [] });
  expect(await other.events()).toEqual([]);
  // Three deaths on the laptop's, each on another instance, open that one alone.
  const [l2, l3] = [await t.dead("laptop"), await t.dead("laptop")];
  await t.died(two, laptop);
  await t.died(one, l2);
  expect(await t.held(one, laptop)).toBeUndefined();
  await t.died(two, l3);
  expect(await t.held(one, laptop)).toContain("paused on laptop");
});

test("agents that die where they ran, not on their bot's machine, pause nothing on the bot's: none counts on fleetd's computers, each on its own, and one on another machine counts there", async () => {
  const t = await a("elsewhere");
  const on = async (machineId: string) => {
    const dead = await t.dead();
    const data: Task = { ...dead, threadRef: { machineId, threadId: dead.threadRef!.threadId } };
    await db.admin`update tasks set data = ${data}::jsonb where team_id = ${t.id} and n = ${Number(dead.taskId.slice(1))}`;
    return data;
  };
  const here = await t.dead();
  for (const dead of [await on("hosted"), await on("hosted"), await on("hosted"), await on("hosted")]) await t.died(one, dead, "Stalled");
  expect(await t.rows()).toEqual({ breakers: [], deaths: [], holds: [] });
  expect(await t.wakes()).toEqual([]);
  // The bot is on devbox, and its agents ran on the laptop: that machine's recoveries wait, and devbox's go on.
  const there = [await on("laptop"), await on("laptop"), await on("laptop")];
  for (const dead of there) await t.died(one, dead, "Stalled");
  expect((await t.rows()).breakers).toEqual([{ machine_id: "laptop", open: true, opened_by: there.map((d) => d.taskId) }]);
  for (const dead of there) expect(await t.held(two, dead)).toContain("paused on laptop");
  expect(await t.held(two, here)).toBeUndefined();
});

test("a lead hears about its own agents: of three bots' on one computer, each line names its bot's only, and the computer's events neither which agents nor how many", async () => {
  const t = await a("own");
  const [mine, mine2, theirs, waits] = [await t.dead(), await t.dead(), await t.dead("other"), await t.dead("third")];
  await t.died(one, mine);
  await t.died(one, theirs);
  await t.died(two, mine2);

  const told = await t.told();
  expect(Object.keys(told).sort()).toEqual(["p1", "p3", "p4"]);
  const [paused, end] = ["Automatic recovery is paused on devbox: ", ", claude exiting or stalling each time."];
  expect(told.p1).toContain(`${paused}2 of your agents died there within 10 min (T1, T2), and others on this computer${end}\n  > T1, T2 wait to resume; dead agents there resume again at `);
  expect(told.p3).toContain(`${paused}1 of your agents died there within 10 min (T3), and others on this computer${end}\n  > T3 waits to resume;`);
  expect(told.p4).toContain(`${paused}agents died there within 10 min, none of them yours${end}\n  > T4 waits to resume;`);
  const ids = (text: unknown) => [...new Set(JSON.stringify(text).match(/\bT\d+\b/gu) ?? [])].sort();
  expect([ids(told.p1), ids(told.p3), ids(told.p4)]).toEqual([["T1", "T2"], ["T3"], [waits.taskId]]);

  // Closed by an agent that completed.
  await t.tx((tx) => closeOn(tx, clock, "devbox", waits));
  const events = await t.events();
  expect(events.map((e) => e.data.summary)).toEqual([
    "automatic recovery paused on devbox: agents kept dying there",
    "automatic recovery resumes on devbox",
  ]);
  expect(events.map((e) => Object.keys(e.data.data).sort())).toEqual([["paused", "until"], ["paused"]]);
});

test("a workspace that moved has the pause its log left open: with who opened it where the log names them, else with nobody and no number", async () => {
  const t = await a("moved");
  const dead = [await t.dead(), await t.dead(), await t.dead("other"), await t.dead("third")];
  for (const d of dead.slice(0, 3)) await t.died(one, d);
  const said = async () => [...new Set(await Promise.all(dead.map((d) => t.held(two, d))))];
  const [before] = await said();
  expect(before).toContain("is paused on devbox after 3 agents died there; resumes after ");
  // The new workspace has the log and the agents, and works the rest out.
  const moved = async () => {
    for (const table of ["task_breakers", "task_breaker_holds"]) await db.admin`delete from ${db.admin(table)} where team_id = ${t.id}`;
    await t.tx((tx) => restore(tx, clock));
  };
  const holds = dead.map((d) => d.taskId);
  await moved();
  expect(await t.rows()).toEqual({ breakers: [{ machine_id: "devbox", open: true, opened_by: [] }], deaths: [], holds });
  expect(await said()).toEqual([before!.replace("3 agents", "agents")]);
  // An event that names them, as a hub writes it.
  const taskIds = ["T1", "T2", "T9"];
  await t.tx((tx) => append(tx, clock, { at: new Date(NOW).toISOString(), type: "machine.recovery_paused", machineId: "devbox", summary: "paused", data: { paused: true, taskIds, until: new Date(NOW + QUIET_MS).toISOString() } }));
  await moved();
  expect(await t.rows()).toEqual({ breakers: [{ machine_id: "devbox", open: true, opened_by: taskIds }], deaths: [], holds });
  expect(await said()).toEqual([before]);
});
