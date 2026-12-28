// `cap_set`'s `pauseExtras` with two instances and a linked machine: lowered through one instance, the agents above
// the new max get the pause brief once, through the write queue, and wait queued; their slots stay held until their
// runs end, the thread isn't continued while it still pushes, and when a slot frees the oldest goes on in its own
// thread with the resume. The node is fleetd's fake with sessions (./machine.ts). No `claude` runs.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { CapSetOutput, Task } from "fleetd/contracts";
import { requestId } from "fleetd/hub/tasks/launch";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { sendRunId } from "../../src/tasks/executor/sessions.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { starts } from "../../src/tasks/launch.ts";
import { instance, key, mcpClient, project, type TestDb, stopTeamsCluster, beatAll, startPair } from "../harness.ts";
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

const PAUSE =
  "Your bot's max agents was lowered to 1, so you pause now. Commit and push your work in progress to your branch, say in one line where you stopped, then end your turn. fleetd continues you in this thread when a slot frees.";
const RESUME = "A slot is free again: pick up where you stopped. Your pushed work is on your branch.";
const PAUSED = "paused: max agents lowered to 1; resumes when a slot frees";

/** A team of its own with an order of project p1 on its `devbox`, and an admin's client on both instances. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  // The order has its brief, so the machine coming online starts no lead for it: only tasks launch here.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  const admin = await mcpClient([one.httpPort, two.httpPort], name, await key(db, t.id, "admin", { role: "admin" }));
  return {
    ...t,
    ...order,
    set: (maxAgents: number, pauseExtras?: boolean) =>
      admin.call<CapSetOutput>("cap_set", { project: { projectRef: order.projectRef, maxAgents, ...(pauseExtras === undefined ? {} : { pauseExtras }) } }),
    add: (title: string) => starts(two.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}` }),
    tasks: async () => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} order by n`).map((row) => row.data),
    pending: async () => (await db.admin<{ pending: string | null }[]>`select pending_message as pending from tasks where team_id = ${t.id} order by n`).map((row) => row.pending),
    claims: () => db.admin<{ holder: string; state: string }[]>`select holder, state from slot_claims where team_id = ${t.id} order by order_n`,
    capEvents: async () => (await db.admin<{ summary: string; data: unknown }[]>`select data ->> 'summary' as summary, data -> 'data' as data from events where team_id = ${t.id} and type = 'agents.cap' order by seq`),
    said: (n: number) => until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === n, `${n} thread events`),
  };
}

/** The due jobs on `via`, the jobs those add, and every start and stop they set off. */
const work = (via: Instance) => settleTasks(via);

/** A node with project p1 on `main`: it starts each session it is asked for, and a message to one starts a run. */
const agent = () => launchAgent({ send: true, release: true });

/** The team's queue is due now, whatever the time its jobs wait for. */
const due = (t: TestTeam) => db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = 'tasks.retry'`;
const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
const sends = (m: Machine) => m.calls.flatMap((call) => (call.op === "send" ? [call] : []));
const live = (t: TestTeam, via: Instance) => until(async () => (await via.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");

test("lowered with pauseExtras, the agents above the max are told once and wait; each goes on in its thread when a slot frees", async () => {
  const t = await a("pauses");
  const node = agent();
  const m = await online(t, 0, node.answer);
  await live(t, two);
  await t.set(3);
  for (const title of ["Add a cart", "Add a till", "Add a door"]) await starts(two.service).start(t.id, (await t.add(title)).taskId);
  const [t1, t2, t3] = launches(m);
  if (!t1 || !t2 || !t3) throw new Error("three launches");
  await t.said(3);
  await work(two);

  const out = await t.set(1, true);
  expect(out.paused).toEqual(["T3", "T2"]);
  expect(out.next).toBe("Max agents 3 → 1: 2 agents push their work and wait; 1 keeps running.");
  expect((await t.capEvents()).at(-1)).toEqual({
    summary: "Max agents 3 → 1: 2 agents push their work and wait; 1 keeps running.",
    data: { projectRef: t.projectRef, from: 3, to: 1, running: 3, queued: 0, paused: ["T3", "T2"] },
  });
  expect((await t.tasks()).map((task) => [task.state, task.attempt, task.queuedReason])).toEqual([
    ["running", 1, undefined],
    ["queued", 2, PAUSED],
    ["queued", 2, PAUSED],
  ]);
  expect(await t.pending()).toEqual([null, RESUME, RESUME]);
  // Nothing is stopped: the paused agents hold their slots while they push.
  expect(await t.claims()).toEqual([
    { holder: "T1", state: "held" },
    { holder: "T2", state: "held" },
    { holder: "T3", state: "held" },
  ]);

  // The briefs go out once, after the write, whichever instance flushes the queue; the threads aren't continued
  // while their pausing runs go on.
  await Promise.all([work(one), work(two)]);
  await t.said(5);
  await Promise.all([work(one), work(two)]);
  const thread = (sessionId: string) => ({ machineId: "devbox", threadId: sessionId });
  const [paused2, paused3] = (await t.tasks()).slice(1);
  const pause2 = sendRunId(thread(t2.sessionId), requestId({ ...(paused2 as Task), attempt: 1 }, ["pause", "1"]));
  const pause3 = sendRunId(thread(t3.sessionId), requestId({ ...(paused3 as Task), attempt: 1 }, ["pause", "1"]));
  expect(sends(m).map((s) => [s.sessionId, s.runId, s.text])).toEqual(
    expect.arrayContaining([
      [t3.sessionId, pause3, PAUSE],
      [t2.sessionId, pause2, PAUSE],
    ]),
  );
  expect(sends(m)).toHaveLength(2);
  expect(launches(m)).toHaveLength(3);
  // The queue tried meanwhile, from either instance, leaves them pushing.
  await due(t);
  await Promise.all([work(one), work(two)]);
  expect(sends(m)).toHaveLength(2);

  // They push and end their turns: their slots free, and they wait behind the max of 1.
  node.say(m, completed(t2.sessionId, pause2));
  node.say(m, completed(t3.sessionId, pause3));
  await t.said(7);
  await Promise.all([work(one), work(two)]);
  expect(sends(m)).toHaveLength(2);
  expect((await t.tasks()).map((task) => task.state)).toEqual(["running", "queued", "queued"]);
  expect(await t.claims()).toEqual(expect.arrayContaining([{ holder: "T1", state: "held" }]));

  // The one that kept running ends: the oldest paused one goes on in its own thread with the resume, once.
  node.say(m, completed(t1.sessionId, t1.runId));
  await t.said(8);
  await Promise.all([work(one), work(two)]);
  const resumed = sends(m).slice(2);
  // A message to an agent's thread carries its bot's MCP servers as they are then, here none (./agent_sends.test.ts).
  expect(resumed).toEqual([{ op: "send", sessionId: t2.sessionId, runId: sendRunId(thread(t2.sessionId), requestId(paused2 as Task, ["2"])), text: RESUME, place: "local", mcp: { userServers: true, servers: [] } }]);
  expect(launches(m)).toHaveLength(3);
  expect((await t.tasks()).map((task) => task.state)).toEqual(["done", "running", "queued"]);
  expect(await t.pending()).toEqual([null, null, RESUME]);
  m.node.close();
});
