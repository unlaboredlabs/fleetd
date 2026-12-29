// The sweep, with two instances: a running task whose run ended unseen is ended once whichever instances sweep, and a
// sweep run twice is harmless; one whose node has no session for it fails for its lead to decide; a session nobody
// owns is reported once, and one a task ran in before is the task's; a task whose machine is offline past 30 min has
// its lead told once per offline spell; and another team with a thread of the same id is never touched. The node is
// fleetd's fake with sessions (./machine.ts); time is this file's clock. No `claude` runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { ORPHAN_MS } from "fleetd/hub/tasks/sweep";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { SWEEP } from "../../src/tasks/sweep/sweep.ts";
import { starts } from "../../src/tasks/launch.ts";
import { project, type TestDb, stopTeamsCluster, startPair, beatAll } from "../harness.ts";
import { fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online, project as theProject, running, snapshot } from "./machine.ts";

/** This file's own clock: the fixtures' is shared with the files run after this one. */
const clock = { at: NOW, now: () => clock.at };
let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(async () => {
  clock.at = NOW;
  await beatAll(one, two);
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  // The order has its brief, so the machine coming online starts no lead for it: only tasks launch here.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  return {
    ...t,
    ...order,
    add: (title: string) => starts(two.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}` }),
    task: async () => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = 1`)[0]?.data as Task,
    /** Its tasks' lifecycle events, oldest first; a run's start (`task.running`), which comes when the node says it, is left out. */
    taskEvents: async () => (await t.events()).filter((e) => e.startsWith("task.") && !e.startsWith("task.running")),
    orphaned: async () => (await t.events()).filter((e) => e.startsWith("thread.orphaned")),
    wakes: async () => (await db.admin<{ trigger: { line: string; text: string } }[]>`select trigger from lead_triggers where team_id = ${t.id} order by n`).map((row) => row.trigger),
    /**
     * The thread's row says what the node said last, with no event of it in the log: its end was never seen. Written
     * once the hub has applied the launch's `session_updated` (the agent's event 2): applied after, it would say the
     * session runs again, and no sweep would end it.
     */
    thread: async (threadId: string, data: Record<string, unknown>) => {
      await until(async () => (await db.admin`select 1 from shell_cursors where team_id = ${t.id} and machine_id = 'devbox' and seq >= 2`).length > 0, "the launch's event applied");
      await db.admin`update threads set data = data || ${data}::jsonb, tracked = tracked - 'activeRunId' where team_id = ${t.id} and thread_id = ${threadId}`;
    },
  };
}

/**
 * A node with project p1 that starts each session it is asked for and says so on its stream. `late`: its stream runs
 * behind, so it hasn't said so yet, or not even that it said all it runs.
 */
function agent(more: SessionSummary[] = [], late: "records" | "catching up" | undefined = undefined) {
  let seq = 1;
  return (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe" && late === "catching up") {
      m.say(1, { type: "snapshot", projects: [theProject], sessions: more });
      return { kind: "done" };
    }
    if (call.op === "subscribe") return snapshot(1, more)(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "stop" || call.op === "release") return { kind: "done" };
    if (call.op !== "launch") return undefined;
    const summary = running(call.sessionId, call.runId);
    if (!late) m.say(++seq, { type: "session_updated", ...summary });
    return { kind: "launched", summary };
  };
}

const launched = (m: Machine) => until(() => m.calls.find((call) => call.op === "launch") as (SessionLaunch & { op: "launch" }) | undefined, "the launch");
const looping = (t: TestTeam) => until(async () => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${SWEEP}`).length === 1, "the sweep loop");

/** Every team's sweep due now, a whole round of it taken by both instances at once, then what its changes set off. */
async function sweep(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind = ${SWEEP}`;
    await Promise.all([one.jobs(), two.jobs()]);
  }
  for (const via of [one, two]) {
    await via.jobs();
    await retriesSettled(via.service);
    await stopsSettled(via.service);
  }
}

test("a running task whose run ended unseen is ended once with two instances sweeping, and a sweep run twice is harmless; another team's task is left alone", async () => {
  const t = await a("unseen");
  const other = await a("unseen-other");
  const m = await online(t, 0, agent());
  const theirs = await online(other, 1, agent());
  await starts(two.service).start(t.id, (await t.add("Finish quietly")).taskId);
  await starts(two.service).start(other.id, (await other.add("Finish quietly")).taskId);
  const launch = await launched(m);
  expect((await launched(theirs)).sessionId).toBe(launch.sessionId);
  await Promise.all([looping(t), looping(other)]);

  await t.thread(launch.sessionId, { status: "completed", latestAssistantTail: "All done." });
  // Not yet quiet for two minutes.
  await sweep();
  expect((await t.task()).state).toBe("running");

  clock.at += ORPHAN_MS;
  await sweep();
  await sweep();
  const done = await t.task();
  expect(done).toMatchObject({ state: "done", result: { status: "done" } });
  expect((await t.taskEvents()).filter((e) => e.startsWith("task.completed"))).toEqual(["task.completed: T1 completed: Finish quietly"]);
  expect((await t.wakes()).filter((w) => w.line === "task_result").length).toBe(1);
  // The other team's task, of a thread with the same id, still runs.
  expect((await other.task()).state).toBe("running");
  expect((await other.taskEvents()).filter((e) => !e.startsWith("task.started"))).toEqual([]);
  m.node.close();
  theirs.node.close();
});

test("a running task whose node has no session for it fails for its lead to decide, once", async () => {
  const t = await a("lost");
  const m = await online(t, 0, agent());
  await starts(two.service).start(t.id, (await t.add("Vanish")).taskId);
  const launch = await launched(m);
  await looping(t);
  await t.thread(launch.sessionId, { status: "idle", stale: true });
  clock.at += ORPHAN_MS;
  await sweep();
  await sweep();
  const failed = await t.task();
  expect(failed).toMatchObject({ state: "failed", result: { status: "failed" } });
  expect(failed.result?.tail).toContain("[session_lost] the node on devbox has no session for this agent any more");
  expect(failed.result?.tail).toContain("Not resumed automatically: its node no longer has its session, so it can't be resumed in it.");
  expect((await t.taskEvents()).filter((e) => e.startsWith("task.failed")).length).toBe(1);
  // Its claude is stopped.
  expect(m.calls.filter((call) => call.op === "stop").map((call) => (call as { sessionId: string }).sessionId)).toEqual([launch.sessionId]);
  m.node.close();
});

// A node's records may come a little after a launch: the sweep gives a new agent a grace window first.
test("an agent just launched, whose node hasn't said it yet, is left running until it has been quiet for two minutes", async () => {
  const t = await a("just-launched");
  const m = await online(t, 0, agent([], "records"));
  await starts(two.service).start(t.id, (await t.add("Barely begun")).taskId);
  await launched(m);
  await until(async () => (await t.task()).state === "running", "the task running");
  await looping(t);
  // Its agent runs on another machine than its bot, as on fleetd's computers: nothing in the log is of its thread there.
  // A read of that session is refused, as by a node without it.
  const node = agent([], "records");
  const other = await online(t, 1, (call, m) => node(call, m) ?? { err: { code: "internal", message: "no such session" } }, { machineId: "elsewhere" });
  await db.admin`update tasks set data = jsonb_set(data, '{threadRef,machineId}', '"elsewhere"') where team_id = ${t.id}`;
  clock.at += ORPHAN_MS - 1_000;
  await sweep();
  expect((await t.task()).state).toBe("running");
  expect(m.calls.filter((call) => call.op === "stop")).toEqual([]);
  // Quiet for the whole two minutes on a node that said all it runs: its session is gone.
  clock.at += 1_000;
  await sweep();
  expect((await t.task()).result?.tail).toContain("[session_lost]");
  m.node.close();
  other.node.close();
});

test("no agent is ended as lost while its node still catches up, however long that takes", async () => {
  const t = await a("catching-up");
  const m = await online(t, 0, agent([], "catching up"));
  await starts(two.service).start(t.id, (await t.add("Told late")).taskId);
  const launch = await launched(m);
  await until(async () => (await t.task()).state === "running", "the task running");
  await looping(t);
  clock.at += 5 * ORPHAN_MS;
  await sweep();
  expect((await t.task()).state).toBe("running");
  expect(m.calls.filter((call) => call.op === "stop")).toEqual([]);
  // The late record comes, then that it said all: it runs, as it did all along.
  m.say(2, { type: "session_updated", ...running(launch.sessionId, launch.runId) });
  m.say(3, { type: "caught_up" });
  await until(async () => (await t.events()).some((e) => e.startsWith("thread.started")), "its run heard of");
  await sweep();
  expect((await t.task()).state).toBe("running");
  m.node.close();
});
