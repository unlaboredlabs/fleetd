// A task's start from two instances at once. The machines are a stand-in (no node link, no `claude`): it says which
// are linked and answers a launch as the test tells it to, so a test can hold a start between its two transactions.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AgentsListOutput, Task, TaskGetOutput, TasksListOutput } from "fleetd/contracts";
import { connect, type Db } from "../../src/db.ts";
import type { Instance } from "../../src/instance.ts";
import { type Launched, type Machines } from "../../src/tasks/tasks.ts";
import { starts } from "../../src/tasks/launch.ts";
import { byPerson, viewing } from "../../src/viewer.ts";
import { database, instance, key, limitBot, mcpClient, project, type TestDb, team } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const AT = "2031-05-06T07:08:09.000Z";
const clock = { now: () => NOW };

let db: TestDb;
let service: Db;
let one: Instance;
let two: Instance;

/** Every team's `m1` is linked; `launch` is the test's to replace. */
const started = (task: Task): Launched => ({ threadId: `thread-${task.taskId}`, branch: `fleetd/${task.taskId}` });
const fake = {
  online: true,
  launched: [] as string[],
  launch: async (task: Task): Promise<Launched> => started(task),
};
const machines: Machines = {
  connected: async (_tx, machineId) => fake.online && machineId === "m1",
  launch: (teamId, task) => {
    fake.launched.push(`${teamId} ${task.taskId}`);
    return fake.launch(task);
  },
};

beforeAll(async () => {
  db = await database();
  service = connect(db.pooledUrl, { max: 2, prepare: true });
  one = await instance(db, "one", { clock, machines });
  two = await instance(db, "two", { clock, machines });
});
afterAll(async () => {
  await Promise.all([one.stop(), two.stop()]);
  await service.close();
  await db.drop();
});

/** A team of its own with a project on m1, so each test has its own board; `cap` is the team's fleet cap. */
async function fresh(name: string, cap?: number) {
  const id = await team(db, name);
  const order = await project(db, id, "m1", "p1");
  if (cap !== undefined) await db.admin`insert into slot_settings (team_id, key, value) values (${id}, 'cap', ${cap})`;
  return {
    id,
    ...order,
    name,
    add: (title: string, on: Instance = one) => starts(on.service).create(id, { ...order, title, kind: "write", prompt: `Do this: ${title}` }),
    launches: () => fake.launched.filter((l) => l.startsWith(`${id} `)).map((l) => l.slice(id.length + 1)),
    states: async () => (await db.admin<{ n: string; state: string }[]>`select n, state from tasks where team_id = ${id} order by n`).map((row) => row.state),
    claims: () => db.admin<{ holder: string; state: string; thread_id: string | null }[]>`select holder, state, thread_id from slot_claims where team_id = ${id} order by order_n`,
    leases: () => db.admin<{ name: string }[]>`select name from leases where team_id = ${id}`,
    events: async () => (await db.admin<{ type: string; summary: string }[]>`select type, data ->> 'summary' as summary from events where team_id = ${id} order by seq`).map((e) => `${e.type}: ${e.summary}`),
  };
}

/** A launch that waits until the test lets it answer. */
function held() {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Launched>();
  fake.launch = async () => {
    asked.resolve();
    return await answer.promise;
  };
  return { asked: asked.promise, answer };
}
const reset = () => {
  fake.online = true;
  fake.launch = async (task) => started(task);
};

test("two instances starting one task launch it once: the second finds the start with its machine", async () => {
  reset();
  const t = await fresh("once");
  const task = await t.add("Start once");
  const launch = held();
  const first = starts(one.service).start(t.id, task.taskId);
  await launch.asked;
  expect(await t.leases()).toEqual([{ name: "start:T1" }]);
  expect(await t.claims()).toEqual([{ holder: "T1", state: "held", thread_id: null }]);
  // The other instance, while the first one's launch is with the machine: nothing to do, nothing written.
  expect(await starts(two.service).start(t.id, task.taskId)).toEqual(task);
  await starts(two.service).retry(t.id);
  expect(t.launches()).toEqual(["T1"]);

  launch.answer.resolve({ threadId: "thread-1", branch: "fleetd/T1-start-once", base: { ref: "origin/main", sha: "0123456789abcdef0123456789abcdef01234567", fetchedAt: "2031-05-06T07:08:00.000Z" } });
  const running = (await first) as Task;
  expect(running).toMatchObject({ taskId: "T1", state: "running", threadRef: { machineId: "m1", threadId: "thread-1" }, branch: "fleetd/T1-start-once", startedAt: AT });
  expect(await t.leases()).toEqual([]);
  expect(await t.claims()).toEqual([{ holder: "T1", state: "held", thread_id: "thread-1" }]);
  const rows = await db.admin<{ state: string; thread_id: string | null; data: Task }[]>`select state, thread_id, data from tasks where team_id = ${t.id}`;
  expect(rows).toEqual([{ state: "running", thread_id: "thread-1", data: running }]);
  // A task that runs isn't started again, from either instance.
  expect(await starts(two.service).start(t.id, task.taskId)).toEqual(running);
  expect(t.launches()).toEqual(["T1"]);
  const events = await t.events();
  expect(events.length).toBe(1);
  // The hub's own words for where the worktree started (its base line, imported).
  expect(events[0]).toStartWith("task.started: T1 started (high): Start once; ");
  expect(events[0]).toContain("origin/main");
  expect(events[0]).toContain("0123456");
});

test("the cap holds across instances: one of two starts takes the slot, the other waits and starts when it frees", async () => {
  reset();
  const t = await fresh("cap", 1);
  const [x, y] = [await t.add("First"), await t.add("Second", two)];
  const [fromOne, fromTwo] = (await Promise.all([starts(one.service).start(t.id, x.taskId), starts(two.service).start(t.id, y.taskId)])) as [Task, Task];
  const [runs, waits] = fromOne.state === "running" ? [fromOne, fromTwo] : [fromTwo, fromOne];
  expect([runs.state, waits.state, waits.queuedReason]).toEqual(["running", "queued", "fleet cap: 1 of 1 running"]);
  expect(t.launches()).toEqual([runs.taskId]);
  expect((await t.claims()).map((c) => [c.holder, c.state])).toEqual(expect.arrayContaining([[runs.taskId, "held"], [waits.taskId, "queued"]]));
  // Trying again while nothing changed starts nothing and says nothing new.
  await Promise.all([starts(one.service).retry(t.id), starts(two.service).retry(t.id)]);
  expect(t.launches()).toEqual([runs.taskId]);
  expect((await t.events()).filter((e) => e.startsWith("task.queued"))).toEqual([`task.queued: ${waits.taskId} queued: fleet cap: 1 of 1 running`]);

  // The running one ends on whichever instance hears of it: the slot goes to the one that waits.
  await starts(two.service).release(t.id, runs.taskId);
  expect(t.launches()).toEqual([runs.taskId, waits.taskId]);
  expect(await t.claims()).toEqual([{ holder: waits.taskId, state: "held", thread_id: `thread-${waits.taskId}` }]);
  const [row] = await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = ${Number(waits.taskId.slice(1))}`;
  expect(row?.data).toMatchObject({ state: "running", threadRef: { machineId: "m1", threadId: `thread-${waits.taskId}` } });
  expect(row?.data.queuedReason).toBeUndefined();
});

test("a slot freed by somebody who doesn't see the limited bot goes to its agent that waits", async () => {
  reset();
  const t = await fresh("cap-limited", 1);
  const runs = await t.add("First");
  await starts(one.service).start(t.id, runs.taskId);
  const pay = await project(db, t.id, "m1", "pay");
  await limitBot(db, t.id, { machineId: "m1", projectId: "pay" }, [], false);
  const waits = await starts(one.service).create(t.id, { ...pay, title: "Second", kind: "write", prompt: "Do this" });
  await starts(one.service).start(t.id, waits.taskId);
  expect(t.launches()).toEqual([runs.taskId]);
  await viewing(byPerson("p_adaadaada"), () => starts(two.service).release(t.id, runs.taskId));
  expect(t.launches()).toEqual([runs.taskId, waits.taskId]);
});

test.each([false, true])("a failed start tells the lead and the app the same reason (queued: %s)", async (queued) => {
  reset();
  const t = await fresh(queued ? "failed-queued" : "failed-direct", 1);
  if (queued) await starts(one.service).start(t.id, (await t.add("First")).taskId);
  const bad = await t.add("Cannot start");
  fake.launch = async () => { throw new Error("  The repo\nhas no such branch. "); };
  const started = await starts(one.service).start(t.id, bad.taskId);
  if (queued) {
    expect(started?.state).toBe("queued");
    await starts(two.service).release(t.id, "T1");
  }
  const reason = "Could not start: The repo has no such branch.";
  const wakes = await db.admin`select trigger ->> 'text' as text from lead_triggers where team_id = ${t.id} and trigger ->> 'line' = 'task_result'`;
  expect(wakes).toEqual([{ text: expect.stringContaining(reason) }]);
  const reader = await mcpClient([two.httpPort], t.name, await key(db, t.id, "reader", { role: "read" }));
  const { agents } = await reader.call<AgentsListOutput>("agents_list", { endedSince: AT });
  expect(agents.find(row => row.status === "failed")?.statusReason).toBe(reason);
});

test("a launch that fails fails the task and hands its slot to the next in line", async () => {
  reset();
  const t = await fresh("fails", 1);
  const [bad, good] = [await t.add("Cannot start"), await t.add("Next in line")];
  const launch = held();
  const first = starts(one.service).start(t.id, bad.taskId);
  await launch.asked;
  expect(await starts(two.service).start(t.id, good.taskId)).toMatchObject({ state: "queued", queuedReason: "fleet cap: 1 of 1 running" });
  fake.launch = async (task) => started(task);
  launch.answer.reject(new Error("the repo has no such branch"));
  expect(await first).toEqual({
    ...bad,
    state: "failed",
    result: { status: "failed", tail: "Could not start: the repo has no such branch", endCause: "failed", at: AT },
    endedAt: AT,
  });
  expect(await t.states()).toEqual(["failed", "running"]);
  expect(t.launches()).toEqual(["T1", "T2"]);
  expect([await t.claims(), await t.leases()]).toEqual([[{ holder: "T2", state: "held", thread_id: "thread-T2" }], []]);
  expect(await t.events()).toEqual([
    "task.queued: T2 queued: fleet cap: 1 of 1 running",
    "task.failed: T1 failed to start: the repo has no such branch",
    "task.started: T2 started (high): Next in line",
  ]);
});

test("a start whose instance never came back is taken over when its lease runs out, and the late answer writes nothing", async () => {
  reset();
  const t = await fresh("takeover");
  const task = await t.add("Twice asked");
  const launch = held();
  const first = starts(one.service).start(t.id, task.taskId);
  await launch.asked;
  fake.launch = async () => ({ threadId: "thread-second" });
  expect((await starts(two.service).start(t.id, task.taskId))?.state).toBe("queued");
  await db.admin`update leases set expires_at = now() - interval '1 second' where team_id = ${t.id}`;
  const taken = (await starts(two.service).start(t.id, task.taskId)) as Task;
  expect([taken.state, taken.threadRef?.threadId]).toEqual(["running", "thread-second"]);
  launch.answer.resolve({ threadId: "thread-first" });
  expect(await first).toEqual(taken);
  expect(await t.claims()).toEqual([{ holder: "T1", state: "held", thread_id: "thread-second" }]);
  expect((await t.events()).length).toBe(1);
});

test("tasks are read through /mcp of either instance, each team its own", async () => {
  reset();
  const [t, u] = [await fresh("reads"), await fresh("others")];
  const elsewhere = await project(db, t.id, "m2", "p2");
  await t.add("Runs");
  await t.add("Waits");
  await starts(one.service).create(t.id, { ...elsewhere, title: "On the other machine", kind: "review", prompt: "Review it." });
  await starts(one.service).start(t.id, "T1");
  await starts(two.service).start(t.id, "T3");
  await u.add("Theirs");
  const ports = [one.httpPort, two.httpPort];
  const reader = await mcpClient(ports, "reads", await key(db, t.id, "reader", { role: "read" }));
  const onM2 = await mcpClient(ports, "reads", await key(db, t.id, "m2", { role: "read", machines: ["m2"] }));
  const other = await mcpClient(ports, "others", await key(db, u.id, "reader", { role: "read" }));
  const titles = (listed: TasksListOutput) => listed.tasks.map((task) => task.title);

  const all = await reader.call<TasksListOutput>("tasks_list");
  expect(titles(all)).toEqual(["On the other machine", "Waits", "Runs"]);
  expect(all.next).toBe("Call task_get for one task's result, or thread_tail on its threadRef for its transcript.");
  expect(titles(await reader.call<TasksListOutput>("tasks_list", { state: "queued" }))).toEqual(["On the other machine", "Waits"]);
  expect(titles(await reader.call<TasksListOutput>("tasks_list", { projectRef: t.projectRef, state: "running" }))).toEqual(["Runs"]);
  expect(await reader.call<TasksListOutput>("tasks_list", { projectRef: t.projectRef, limit: 1 })).toMatchObject({ tasks: [{ title: "Waits" }], truncated: true, next: "Narrow the list with projectRef or state." });
  expect(titles(await onM2.call<TasksListOutput>("tasks_list"))).toEqual(["On the other machine"]);
  expect(titles(await other.call<TasksListOutput>("tasks_list"))).toEqual(["Theirs"]);

  const got = await reader.call<TaskGetOutput>("task_get", { taskId: "T1" });
  expect(got.task).toMatchObject({ taskId: "T1", title: "Runs", state: "running" });
  expect(got.next).toBe("Read its transcript with thread_tail (machineId m1, threadId thread-T1).");
  expect((await reader.call<TaskGetOutput>("task_get", { taskId: "T3" })).next).toBe("T3 has not started: machine m2 is offline.");
  expect((await other.call<TaskGetOutput>("task_get", { taskId: "T1" })).task.title).toBe("Theirs");
  // A task of another team, one on a machine the key doesn't read and one that never was answer the same.
  type Refused = { refused: { code: string; message: string } };
  const missing = await other.call<Refused>("task_get", { taskId: "T2" });
  expect(missing.refused).toMatchObject({ code: "not_found", message: "No task T2." });
  expect(await other.call<Refused>("task_get", { taskId: "T3" })).toEqual({ refused: { ...missing.refused, message: "No task T3." } });
  expect((await onM2.call<Refused>("task_get", { taskId: "T2" })).refused).toEqual(missing.refused);
});
