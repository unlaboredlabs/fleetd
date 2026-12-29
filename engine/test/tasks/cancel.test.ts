// A task's cancel, with two instances: asked through the one that doesn't hold its machine's socket, its agent is
// stopped once, the task is cancelled and its slot goes to the next; the stopped run's end is the cancel's whoever
// meets it first, the follower or the instance that asked; a machine that can't stop it leaves the task as it was;
// a task that waits is cancelled at once, and one whose start is with its machine has what that started stopped; a
// reader's worktree goes with it. The node is fleetd's fake with sessions (./machine.ts). No `claude` runs,
// and the clock is the test's.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { ToolError } from "fleetd/shared/errors";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import { triedAgain } from "../../src/db.ts";
import type { Instance } from "../../src/instance.ts";
import { append } from "../../src/events.ts";
import { addJob } from "../../src/jobs.ts";
import { cancel } from "../../src/tasks/cancel.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { follower, stopsSettled } from "../../src/tasks/follow.ts";
import { linked, starts } from "../../src/tasks/launch.ts";
import { LEAD_CALLS } from "../../src/tasks/lead_calls.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { FOLLOW, tasks } from "../../src/tasks/tasks.ts";
import { instance, key, mcpClient, project, type TestDb, stopTeamsCluster, beatAll, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, completed, failure, LATER, type Machine, online, running, session, snapshot, settleTasks } from "./machine.ts";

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

/** A team of its own with an order of project p1 on its `devbox`, its address in front of each instance. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  // The order has its brief, so the machine coming online starts no lead for it: only tasks launch here.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  return {
    ...t,
    ...order,
    add: (title: string, on: Instance = one, kind: Task["kind"] = "write") => starts(on.service).create(t.id, { ...order, title, kind, prompt: `Do this: ${title}` }),
    task: async (taskId = "T1") => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = ${Number(taskId.slice(1))}`)[0]?.data as Task,
    /** What the task's row holds beside the task: the cancel that is out, what is held for it, its worktree. */
    row: async (taskId = "T1") =>
      (await db.admin<{ cancelling: { by: string; reason?: string } | null; pending: string | null; worktree: string | null }[]>`
        select cancelling, pending_message as pending, worktree from tasks where team_id = ${t.id} and n = ${Number(taskId.slice(1))}`)[0],
    claims: () => db.admin<{ holder: string; state: string }[]>`select holder, state from slot_claims where team_id = ${t.id} order by order_n`,
    /** What the team's leads were woken with, oldest first. */
    wakes: async () => (await db.admin<{ trigger: { line: string; text: string } }[]>`select trigger from lead_triggers where team_id = ${t.id} order by n`).map((row) => row.trigger),
    /** Its tasks' lifecycle events, oldest first; a run's start (`task.running`), which comes when the node says it, is left out. */
    taskEvents: async () => (await t.events()).filter((e) => e.startsWith("task.") && !e.startsWith("task.running")),
    /** The team's thread events are in the log, `n` of them. */
    said: (n: number) => until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === n, `${n} thread events`),
    /** Its lead, as a cancel names it. */
    lead: { projectRef: order.projectRef, by: "lead" },
  };
}

/** The due jobs on `via`, the jobs those add, and every start and stop they set off. */
const work = (via: Instance) => settleTasks(via, { db });

const ended = (sessionId: string, runId: string, status: "failed" | "interrupted", end: "exited" | "requested"): SessionSummary =>
  session(sessionId, { status, latestRun: { id: runId, status, ordinal: 1, endedAt: LATER, end }, latestAssistantTail: "Halfway there.", updatedAt: LATER });

/**
 * A node with project p1 on `main`: it starts each session it is asked for and says so on its stream as a node does,
 * and a stop interrupts a session's run, which it says too. `refuses`: what it answers a stop with instead.
 * `holds`: it stops the session and keeps its answer back. `say` is its next word of a session.
 */
function agent(options: { refuses?: string; holds?: boolean } = {}) {
  let seq = 1;
  const runs = new Map<string, string>();
  const say = (m: Machine, summary: SessionSummary) => {
    if (summary.activeRunId !== undefined) runs.set(summary.sessionId, summary.activeRunId);
    else runs.delete(summary.sessionId);
    m.say(++seq, { type: "session_updated", ...summary });
  };
  const answer = (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "stop") {
      if (options.refuses !== undefined) return { err: { code: "internal", message: options.refuses } };
      const run = runs.get(call.sessionId);
      if (run !== undefined) say(m, ended(call.sessionId, run, "interrupted", "requested"));
      return options.holds ? undefined : { kind: "done" };
    }
    if (call.op !== "launch") return undefined;
    say(m, running(call.sessionId, call.runId));
    return { kind: "launched", summary: running(call.sessionId, call.runId) };
  };
  return { answer, say };
}

const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
const stops = (m: Machine) => m.calls.flatMap((call) => (call.op === "stop" ? [call] : []));
const live = (t: TestTeam, via: Instance) => until(async () => (await via.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");

/** A task of the team started through `two` on the machine `one` holds; its launch. */
async function started(t: Awaited<ReturnType<typeof a>>, m: Machine, title: string, kind: Task["kind"] = "write") {
  await live(t, two);
  expect(await starts(two.service).start(t.id, (await t.add(title, two, kind)).taskId)).toMatchObject({ state: "running" });
  const [launch] = launches(m);
  if (!launch) throw new Error("no launch");
  await t.said(1);
  await work(two);
  return launch;
}

test("a running task cancelled through the other instance: its agent is stopped once, it is cancelled with the reason, its slot goes to the next, and its lead is not woken; the stopped run's end changes nothing; another team's task of that number runs on", async () => {
  const t = await a("cancels");
  const other = await a("cancels-other");
  await db.admin`insert into slot_settings (team_id, key, value) values (${t.id}, 'cap', 1)`;
  const node = agent();
  const m = await online(t, 0, node.answer);
  const theirs = await online(other, 0, agent().answer);
  const launch = await started(t, m, "Add a cart");
  expect(await t.holder("devbox")).toBe("one");
  const second = await t.add("Add a till", two);
  expect(await starts(two.service).start(t.id, second.taskId)).toMatchObject({ state: "queued" });
  await live(other, two);
  await starts(two.service).start(other.id, (await other.add("Add a cart", two)).taskId);
  // Words held for it, which no run will carry now.
  await db.admin`update tasks set pending_message = 'Use the new API.' where team_id = ${t.id} and n = 1`;

  // Its lead's `stop_agent`, as the lead's channel hands it on.
  const call = LEAD_CALLS.task_cancel;
  if (!call) throw new Error("no task_cancel");
  const answer = await call(two.service, t.id, { ...t.lead } as LeadCaller, { taskId: "T1", reason: "The plan changed." });
  const at = new Date(clock.at).toISOString();
  expect(answer).toMatchObject({ task: { taskId: "T1", state: "cancelled", endedAt: at, result: { status: "cancelled", tail: "The plan changed.", endCause: "requested", at } } });
  expect(Object.keys(answer)).toEqual(["task"]);
  expect(stops(m)).toEqual([{ op: "stop", sessionId: launch.sessionId, removeWorktree: false }]);
  expect(await t.row()).toEqual({ cancelling: null, pending: null, worktree: null });
  expect((await t.taskEvents()).at(-1)).toBe("task.cancelled: T1 cancelled: Add a cart");

  // The slot it gave back is the next task's, by the job any instance takes.
  await work(two);
  expect(await t.task("T2")).toMatchObject({ state: "running" });
  expect(await t.claims()).toEqual([{ holder: "T2", state: "held" }]);
  // The stopped run's end, and the next one's start: the cancelled task stays as it was written, once.
  await t.said(3);
  await work(one);
  await work(two);
  expect(await t.task()).toMatchObject({ state: "cancelled", result: { tail: "The plan changed." } });
  expect((await t.taskEvents()).filter((e) => e.startsWith("task.cancelled"))).toEqual(["task.cancelled: T1 cancelled: Add a cart"]);
  expect(await t.wakes()).toEqual([]);
  // A writer's worktree stays, and no second stop went out.
  expect(stops(m).length).toBe(1);

  // Cancelled again, it is the task as it stands.
  expect(await cancel(one.service, t.id, t.lead, "T1")).toMatchObject({ state: "cancelled", result: { tail: "The plan changed." } });
  const [next] = launches(m).slice(1);
  if (!next) throw new Error("no second launch");
  node.say(m, completed(next.sessionId, next.runId));
  await t.said(4);
  await work(two);
  expect(await t.task("T2")).toMatchObject({ state: "done" });
  expect(await cancel(two.service, t.id, t.lead, "T2")).toMatchObject({ state: "cancelled", result: { status: "cancelled" } });
  // Not a task, and not this project's task.
  const none = (await failure(cancel(two.service, t.id, t.lead, "T9"))) as ToolError;
  expect(none).toMatchObject({ code: "not_found", message: "No task T9 in this bot.", fix: "Call `agents`." });
  const elsewhere = (await failure(cancel(two.service, t.id, { projectRef: { machineId: "devbox", projectId: "p2" }, by: "lead" }, "T1"))) as ToolError;
  expect(elsewhere).toMatchObject({ code: "not_found", message: "No task T1 in this bot." });

  // The other team's T1, on its own machine of the same name, was never asked to stop.
  expect((await db.admin<{ state: string }[]>`select state from tasks where team_id = ${other.id} and n = 1`)[0]?.state).toBe("running");
  expect(stops(theirs)).toEqual([]);
  m.node.close();
  theirs.node.close();
});

test("a person stops a running agent from its panel (task_stop): its agent is stopped, it is cancelled, its slot goes to the next, and its lead hears it in one quiet line; an agent key or a read-only person can't", async () => {
  const t = await a("person-stops");
  await db.admin`insert into slot_settings (team_id, key, value) values (${t.id}, 'cap', 1)`;
  const m = await online(t, 0, agent().answer);
  const launch = await started(t, m, "Stuck on a test");
  expect(await starts(two.service).start(t.id, (await t.add("Next in line", two)).taskId)).toMatchObject({ state: "queued" });
  const ports = [one.httpPort, two.httpPort];
  const person = await mcpClient(ports, t.name, await key(db, t.id, "desk", { role: "operate", human: true }));
  const reader = await mcpClient(ports, t.name, await key(db, t.id, "phone", { role: "read", human: true }));
  const bot = await mcpClient(ports, t.name, await key(db, t.id, "bot", { role: "operate" }));
  type Stopped = { task: Task; refused?: { code: string } };

  expect((await bot.call<Stopped>("task_stop", { taskId: "T1" })).refused?.code).toBe("forbidden");
  expect((await reader.call<Stopped>("task_stop", { taskId: "T1" })).refused?.code).toBe("forbidden");
  expect(stops(m)).toEqual([]);

  const out = await person.call<Stopped>("task_stop", { taskId: "T1" });
  expect(out).toMatchObject({ task: { taskId: "T1", state: "cancelled", result: { status: "cancelled", endCause: "requested" } } });
  expect(stops(m)).toEqual([{ op: "stop", sessionId: launch.sessionId, removeWorktree: false }]);
  expect(await t.wakes()).toMatchObject([{ line: "quiet" }]);
  await work(two);
  expect(await t.claims()).toEqual([{ holder: "T2", state: "held" }]);

  // Again: the task as it stands, with no second stop or line; a task of no one's is not found.
  expect((await person.call<Stopped>("task_stop", { taskId: "T1" })).task).toMatchObject({ state: "cancelled" });
  expect(stops(m).length).toBe(1);
  expect((await t.wakes()).length).toBe(1);
  expect((await person.call<Stopped>("task_stop", { taskId: "T9" })).refused?.code).toBe("not_found");
});

test("a machine that can't stop the task leaves it as it was, still holding its slot, and the cancel says why: the node's refusal, and a machine with no link", async () => {
  const t = await a("cancel-refused");
  const how: { refuses?: string } = { refuses: "the session is busy" };
  const m = await online(t, 0, agent(how).answer);
  await started(t, m, "Keep going");

  const refused = (await failure(cancel(two.service, t.id, t.lead, "T1", "Stop."))) as ToolError;
  expect(refused).toMatchObject({
    code: "failed",
    fix: "Call stop_agent again shortly.",
  });
  expect(await t.task()).toMatchObject({ state: "running" });
  expect(await t.row()).toMatchObject({ cancelling: null });
  expect(await t.claims()).toEqual([{ holder: "T1", state: "held" }]);

  m.node.close();
  await until(async () => (await t.link("devbox"))?.connection_id === null, "the link gone");
  const offline = (await failure(cancel(one.service, t.id, t.lead, "T1", "Stop."))) as ToolError;
  expect(offline).toMatchObject({ code: "failed", message: "T1 could not be stopped (machine devbox has no live node link); it keeps running and keeps its slot." });
  expect(await t.task()).toMatchObject({ state: "running" });
  expect(await t.row()).toMatchObject({ cancelling: null });
  expect((await t.taskEvents()).filter((e) => e.startsWith("task.cancelled"))).toEqual([]);
});

test("a task that waits for its machine is cancelled at once, with who cancelled it, and never starts; one cancelled while its start is with its machine has the thread that started stopped", async () => {
  const t = await a("cancel-queued");
  const task = await t.add("Never mind", two);
  expect(await starts(two.service).start(t.id, task.taskId)).toMatchObject({ state: "queued", queuedReason: "machine devbox is offline" });
  const cancelled = await cancel(one.service, t.id, t.lead, "T1");
  expect(cancelled).toMatchObject({ state: "cancelled", result: { status: "cancelled", tail: "Cancelled by lead.", endCause: "requested" } });
  expect(cancelled.queuedReason).toBeUndefined();
  expect(await t.taskEvents()).toEqual(["task.queued: T1 queued: machine devbox is offline", "task.cancelled: T1 cancelled: Never mind"]);
  const m = await online(t, 0, agent().answer);
  await live(t, two);
  await work(two);
  expect(await starts(two.service).start(t.id, "T1")).toMatchObject({ state: "cancelled" });
  expect(launches(m)).toEqual([]);
  expect(stops(m)).toEqual([]);

  // The second task's launch is with the machine, answered but not yet written, when its lead cancels it.
  const real = linked(two.service);
  let reached = () => {};
  const answered = new Promise<void>((resolve) => (reached = resolve));
  let go = () => {};
  const gate = new Promise<void>((resolve) => (go = resolve));
  const slow = tasks(two.service.db, clock, { ...real, launch: async (...args) => {
    const out = await real.launch(...args);
    reached();
    await gate;
    return out;
  } }, { follower: follower(clock) });
  const second = await t.add("Too late", two);
  const start = slow.start(t.id, second.taskId);
  await answered;
  expect(await cancel(one.service, t.id, t.lead, "T2", "Too late.")).toMatchObject({ state: "cancelled", result: { tail: "Too late." } });
  expect(stops(m)).toEqual([]);
  go();
  expect(await start).toMatchObject({ state: "cancelled" });
  expect((await t.task("T2")).threadRef).toBeUndefined();
  await work(two);
  const [launch] = launches(m);
  if (!launch) throw new Error("no launch");
  expect(stops(m)).toEqual([{ op: "stop", sessionId: launch.sessionId, removeWorktree: false }]);
  expect(await t.claims()).toEqual([]);
  expect((await t.taskEvents()).filter((e) => e.startsWith("task.started"))).toEqual([]);
  m.node.close();
});

test("a cancel that loses a deadlock over a done task, which runs again by its next try, takes nothing of the run before into the result", async () => {
  const t = await a("cancel-again");
  const m = await online(t, 0, agent().answer);
  await started(t, m, "Add a cart");
  const now = await t.task();
  const done = { ...now, state: "done", result: { status: "done", tail: "The cart is in.", summary: "Old words.", at: new Date(NOW - 60_000).toISOString() } };
  const put = (sql: typeof db.admin, data: object, state: string) => sql`update tasks set state = ${state}, data = ${data}::jsonb where team_id = ${t.id} and n = 1`;
  await put(db.admin, done, "done");
  await db.admin`insert into ci_waits (team_id, task_id, url, created_ms) values (${t.id}, 'T1', 'https://github.com/acme/shop/actions/runs/42', ${NOW})`;
  // The other side holds its wait and wants its row, which the cancel holds; it waits longer, so the cancel loses.
  const waits = (n: number) => async () => (await db.admin`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length >= n;
  const { cancelled } = await db.admin.begin(async (other) => {
    await other`set local deadlock_timeout = '20s'`;
    await other`select 1 from ci_waits where team_id = ${t.id} for update`;
    const cancelled = triedAgain(() => cancel(two.service, t.id, t.lead, "T1", "Stop."));
    await until(waits(1), "the cancel waits");
    // Woken meanwhile, it runs on with its last run's result beside it, as a continued task does.
    await put(other, { ...now, result: done.result }, "running");
    return { cancelled };
  }) as { cancelled: Promise<Task> };
  const { result, endedAt } = await cancelled;
  const at = new Date(clock.at).toISOString();
  expect({ result, endedAt }).toEqual({ result: { status: "cancelled", tail: "Stop.", endCause: "requested", at, ...(now.branch !== undefined ? { branch: now.branch } : {}) }, endedAt: at });
  m.node.close();
});

test("a task waiting to resume after a stall, whose stalled run never ended, has its agent stopped when it is cancelled", async () => {
  const t = await a("cancel-stalled");
  const m = await online(t, 0, agent().answer);
  const { sessionId, runId } = await started(t, m, "Never ends");
  // The watchdog gives the run up, and its machine never says that it ended.
  const why = "no progress for 601 s outside a tool, so fleetd interrupted it";
  await two.service.db.transaction(t.id, async (tx) => {
    await append(tx, clock, {
      at: LATER, type: "thread.failed", machineId: "devbox", projectId: "p1", threadId: sessionId, summary: `"T1: Never ends" on devbox stalled: ${why}`,
      data: { status: "failed", runId, reason: "stalled", inTool: false, error: { class: "stalled", message: why } },
    });
    await addJob(tx, FOLLOW, {});
  });
  await work(two);
  expect(await t.task()).toMatchObject({ state: "queued", threadRef: { threadId: sessionId }, recovery: { mode: "resume" } });
  // Left as it is while it is to go on.
  expect(stops(m)).toEqual([]);

  expect(await cancel(one.service, t.id, t.lead, "T1", "No longer needed.")).toMatchObject({ state: "cancelled" });
  await work(two);
  expect(stops(m)).toEqual([{ op: "stop", sessionId, removeWorktree: false }]);
  expect(await t.task()).toMatchObject({ state: "cancelled", result: { tail: "No longer needed." } });
  m.node.close();
});
