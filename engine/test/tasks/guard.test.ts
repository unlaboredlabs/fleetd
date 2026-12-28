// The disk guard and the usage soft brake in a start, with two instances: the heartbeat that says a machine is short
// of disk, or its login near the end of a usage window, arrives on the instance holding its socket, and the tasks
// start through the other. A new agent waits for the pause to lift, in the link's words; a task with a thread goes
// on in the worktree it has; another team's machine of the same name holds nothing back. The node is
// fleetd's fake with sessions (./machine.ts); it beats when the test says so. No `claude` runs, and the clock is the
// test's.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { NodeLoad } from "fleetd/shared/node_link";
import type { SessionCall } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { START_WAITING_JOB } from "../../src/leads/follow.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { message } from "../../src/tasks/tasks.ts";
import { starts } from "../../src/tasks/launch.ts";
import { instance, project, type TestDb, stopTeamsCluster, beatAll, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, completed, type Machine, online, running, snapshot, settleTasks, launchAgent } from "./machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => beatAll(one, two));
afterEach(() => {
  clock.at = NOW;
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

const GB = 1e9;
/** A load with `free` GB of disk over a floor of `floor` GB, each new agent taking `perAgent` GB of it. */
const load = (free: number, floor: number, perAgent: number): NodeLoad => ({
  cpus: 8,
  load1: 0,
  memTotalBytes: 64 * 2 ** 30,
  disk: { freeBytes: free * GB, totalBytes: 500 * GB, minFreeBytes: floor * GB },
  diskPerAgentBytes: perAgent * GB,
});

/** A node with project p1 on `main`: it starts each session it is asked for, and each run a message starts, and says so on its stream. */
const agent = () => launchAgent({ send: true, release: true }).answer;

/** A team of its own with an order of project p1 on its `devbox`, linked to instance one and live. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  // The order has its brief, so the machine coming online starts no lead for it: only tasks launch here.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  const m = await online(t, 0, agent());
  await until(async () => (await two.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
  return {
    ...t,
    m,
    /** A task of the order, started through instance two. */
    start: async (title: string) => (await starts(two.service).start(t.id, (await starts(two.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}` })).taskId)) as Task,
    task: async (taskId: string) => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = ${Number(taskId.slice(1))}`)[0]?.data as Task,
    /** Words for its task, as its lead's message reaches instance one. */
    say: (taskId: string, text: string) => one.service.db.transaction(t.id, (tx) => message(tx, clock, order.projectRef, taskId, text)),
    /** The machine's node beats a second later with `load`, and instance one has taken it. */
    async beat(load: NodeLoad) {
      clock.at += 1000;
      m.node.send({ t: "hb", at: new Date(clock.at).toISOString(), load });
      await until(async () => Number((await t.link("devbox"))?.seen_ms) === clock.at, "the heartbeat");
    },
    /** The team's thread events are in the log, `n` of them. */
    said: (n: number) => until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === n, `${n} thread events`),
    guardEvents: async () => (await t.events()).filter((e) => e.startsWith("machine.guard")),
    claims: () => db.admin<{ holder: string; state: string }[]>`select holder, state from slot_claims where team_id = ${t.id} order by order_n`,
    calls: (op: SessionCall["op"]) => m.calls.filter((call) => call.op === op),
  };
}

/** The due jobs on `via`, the jobs those add, and every start and stop they set off (not the leads' start of a machine's waiting orders). */
async function work(via: Instance): Promise<void> {
  await db.admin`delete from jobs where kind = ${START_WAITING_JOB}`;
  await settleTasks(via);
}

test("a machine short of disk takes no new agent, through either instance, while a task with a thread goes on; the new one starts when a heartbeat lifts the guard, and another team's machine is not held", async () => {
  const t = await a("guard");
  const other = await a("guard-other");

  // A task that ran and ended, before the disk filled up.
  const first = await t.start("Ship once");
  expect(first).toMatchObject({ state: "running" });
  const [launch] = t.calls("launch") as { sessionId: string; runId: string }[];
  if (!launch) throw new Error("no launch");
  await t.said(1);
  await work(two);
  t.m.say(100, { type: "session_updated", ...completed(launch.sessionId, launch.runId) });
  await t.said(2);
  await work(two);
  expect(await t.task("T1")).toMatchObject({ state: "done" });

  // Under its floor, then back over it but not clear of it by the margin: still paused, with room for agents.
  await t.beat(load(90, 100, 1));
  await t.beat(load(106, 100, 1));
  expect(await t.guardEvents()).toEqual(["machine.guard: Paused new agents: 90 GB free on devbox"]);
  const paused = "Paused new agents: 106 GB free on devbox";
  const second = await t.start("Add a cart");
  expect(second).toMatchObject({ taskId: "T2", state: "queued", queuedReason: paused });
  expect(await starts(one.service).start(t.id, "T2")).toMatchObject({ state: "queued", queuedReason: paused });
  expect((await t.events()).filter((e) => e.startsWith("task.queued"))).toEqual([`task.queued: T2 queued: ${paused}`]);
  expect(t.calls("launch").length).toBe(1);
  expect(await t.claims()).toEqual([]);

  // The one with a thread continues in the worktree it has.
  expect(await t.say("T1", "Also fix the till.")).toMatchObject({ how: "starts" });
  expect(await starts(two.service).start(t.id, "T1")).toMatchObject({ state: "running", attempt: 2 });
  expect(t.calls("send")).toMatchObject([{ sessionId: launch.sessionId, text: "Also fix the till." }]);
  expect(await t.claims()).toEqual([{ holder: "T1", state: "held" }]);

  // Another team's machine of the same name has its own disk.
  expect(await other.start("Add a cart")).toMatchObject({ taskId: "T1", state: "running" });
  expect(await other.guardEvents()).toEqual([]);

  // Clear of the floor again, though its disk takes fewer new agents than before, so the board has nobody tried:
  // the guard's lifting has the queue tried, and the task starts through the instance without the machine.
  await db.admin`delete from jobs where team_id = ${t.id} and kind = 'tasks.retry'`;
  await t.beat(load(100, 90, 2));
  expect(await t.guardEvents()).toEqual(["machine.guard: Paused new agents: 90 GB free on devbox", "machine.guard: New agents start again on devbox"]);
  await work(two);
  expect(await t.task("T2")).toMatchObject({ state: "running" });
  expect(t.calls("launch").length).toBe(2);
  expect(other.calls("launch").length).toBe(1);
  t.m.node.close();
  other.m.node.close();
});
