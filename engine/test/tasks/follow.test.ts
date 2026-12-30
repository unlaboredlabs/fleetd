// A task follows its thread, with two instances: started through the one that doesn't hold its machine's socket, it
// runs and ends once, by a job either takes; it waits, goes on and is stopped; its run dies; its thread speaks before
// the start has written it; a run its node starts after its order closed is stopped; and the instance holding its
// machine drains under it. The node is fleetd's fake with sessions (./machine.ts), saying on its stream what a
// node says of a session it started. No `claude` runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { assistantTail } from "fleetd/box/session_state";
import { fullResultText } from "fleetd/hub/tasks/render";
import type { Task } from "fleetd/contracts";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import { addJob, append } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { taskList } from "../../src/tasks/calls/list.ts";
import { FOLLOW, wakeMonitor } from "../../src/tasks/tasks.ts";
import { starts } from "../../src/tasks/launch.ts";
import { instance, project, type TestDb, stopTeamsCluster, beatAll, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, LATER, type Machine, online, running, completed, session, snapshot, settleTasks, launchAgent } from "./machine.ts";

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
afterAll(() => stopTeamsCluster(teams, db, one, two));

/** A team of its own with an order of project p1 on its `devbox`, its address in front of each of `ports`. */
async function a(name: string, ports = [one.httpPort, two.httpPort], via = one) {
  const t = await fresh(db, name, ports, via);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  // The order has its brief, so the machine coming online starts no lead for it: only tasks launch here.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  return {
    ...t,
    ...order,
    add: (title: string, on: Instance = one) => starts(on.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}` }),
    task: async (taskId = "T1") => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = ${Number(taskId.slice(1))}`)[0]?.data as Task,
    claims: () => db.admin<{ holder: string; state: string }[]>`select holder, state from slot_claims where team_id = ${t.id} order by order_n`,
    /** What the team's leads were woken with, oldest first. */
    wakes: async () => (await db.admin<{ trigger: { line: string; text: string } }[]>`select trigger from lead_triggers where team_id = ${t.id} order by n`).map((row) => row.trigger),
    /** Its tasks' lifecycle events, oldest first; a run's start (`task.running`), which comes when the node says it, is left out. */
    taskEvents: async () => (await t.events()).filter((e) => e.startsWith("task.") && !e.startsWith("task.running")),
    /** The team's thread events are in the log, `n` of them. */
    said: (n: number) => until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === n, `${n} thread events`),
  };
}

/** The due jobs on `via`, the jobs those add, and every start and stop they set off. */
const work = (via: Instance) => settleTasks(via, { db });

/**
 * A node with project p1 on `main`: it starts each session it is asked for, and says so on its stream as a node
 * does. `say` is its next word of a session.
 */
const agent = (sessions: SessionSummary[] = []) => launchAgent({ sessions });

const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
const live = (t: TestTeam, via: Instance) => until(async () => (await via.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
const ended = (sessionId: string, runId: string, status: "failed" | "interrupted", end: "exited" | "requested"): SessionSummary =>
  session(sessionId, { status, latestRun: { id: runId, status, ordinal: 1, endedAt: LATER, end }, latestAssistantTail: "Halfway there.", updatedAt: LATER });

test.each([
  ["report", 80], ["queued", 80], ["short notes", 80], ["long closing", 80], ["missing", 80],
  ["second short", 80], ["second cut", 80],
  ["under cap", 260], ["capped", 3700], ["near cap", 3400], ["overlap", 3450],
] as const)("a Monitor wake keeps the report and replaces short notes (%s)", async (mode, copies) => {
  const t = await a("monitor-" + mode.replace(" ", "-"));
  const pr = "https://github.com/acme/shop/pull/42";
  const conclusion = mode === "capped" || mode === "under cap";
  const second = mode === "second short" || mode === "second cut";
  const missing = mode === "missing" || second;
  const report = "Order report. " + "Details. ".repeat(copies) + (second ? "OK." : "One mismatch.") + (conclusion ? " " + pr : "");
  const middle = "Second report. " + "Closing details. ".repeat(mode === "second cut" ? 150 : 50) + "One mismatch. " + pr;
  const interrupted = mode === "overlap" || mode === "near cap";
  const long = interrupted || mode === "long closing" || mode === "missing";
  const closing = (long ? `Second report. ${pr} ` + "Closing details. ".repeat(150) : "") + "Monitor finished.";
  const node = launchAgent({ send: true, onCall: call => call.op === "follow" ? {
    kind: "snapshot", summary: completed(call.sessionId, "first"), items: [], runs: [], truncated: missing,
    messages: missing ? [] : [{ id: "first", runId: "first", role: "assistant", text: report, createdAt: LATER }],
  } : "default" });
  const m = await online(t, 0, node.answer);
  await live(t, two);
  const task = await t.add("Check orders", two);
  await starts(two.service).start(t.id, task.taskId);
  let { sessionId, runId: run } = launches(m)[0]!;
  const notes = mode === "short notes";
  let events = 1;
  const waiting = notes ? Array.from({ length: 10 }, (_, i) => "Still waiting. ".repeat(10) + i) : second ? [report, middle] : [report];
  for (const [i, text] of waiting.entries()) {
    node.say(m, { ...completed(sessionId, run), latestAssistantTail: assistantTail(text), watchingUntil: mode === "queued" ? undefined : new Date(clock.now() + 60_000).toISOString() });
    await t.said(++events);
    clock.at++;
    run = "monitor" + i;
    if (mode === "queued") await two.service.db.transaction(t.id, tx => wakeMonitor(tx, clock, { machineId: "devbox", threadId: sessionId }, "Job ended", run));
    await work(two);
    if (conclusion || text === middle) expect((await t.task()).result?.tail).toContain("One mismatch. " + pr);
    if (mode !== "queued") node.say(m, running(sessionId, run));
    await t.said(++events);
    await work(one);
  }
  if (long && mode !== "missing") m.tell(sessionId, { type: "message", id: "closing", runId: run, role: "assistant", text: closing, createdAt: LATER });
  const last = interrupted ? ended(sessionId, run, "interrupted", "requested") : completed(sessionId, run);
  node.say(m, { ...last, latestAssistantTail: assistantTail(closing) });
  await t.said(++events);
  await work(two);
  m.node.close();
  const wakes = await t.wakes();
  expect(wakes.map(w => w.line)).toEqual(["task_result"]);
  expect(wakes[0]?.text).toContain("Monitor finished.");
  if (notes) return expect((await t.task()).result?.tail).toBe(closing);
  expect(wakes[0]?.text).toContain("Order report.");
  const read = await taskList(one.service, t.id, { projectRef: t.projectRef, agent: { kind: "lead" }, by: "lead:devbox/p1" }, { taskId: task.taskId });
  if (second) {
    for (const view of [wakes[0]?.text, (await t.task()).result?.tail, read.fullResult]) {
      expect(view).toContain("One mismatch. " + pr);
      expect(view).toContain(closing);
    }
    expect(read.fullResult).toContain(report);
    if (mode === "second cut") {
      expect(wakes[0]?.text).not.toContain("has it whole");
      expect(read.fullResult).toContain("only the end");
    }
    return;
  }
  if (mode === "missing") {
    expect(wakes[0]?.text).not.toContain("has it whole");
    expect(wakes[0]?.text).toContain("only the end");
    expect(read.fullResult).toContain(report);
    expect(read.next).toContain("only the end");
    return;
  }
  if (conclusion) {
    expect(wakes[0]?.text).toContain("One mismatch.");
    expect((await t.task()).result?.tail).toContain("One mismatch. " + pr);
  }
  if (long || conclusion) expect(wakes[0]?.text).toContain(pr);
  const combined = report + "\n\n" + closing;
  expect(read.fullResult).toBe(fullResultText(combined) ?? combined);
});

test("a task whose run died is queued to recover, with why and when, and until then nothing tries it: no message, no launch in a new thread", async () => {
  const t = await a("dies");
  const node = agent();
  const m = await online(t, 0, node.answer);
  await live(t, two);
  await starts(two.service).start(t.id, (await t.add("Die once", two)).taskId);
  const [launch] = launches(m);
  if (!launch) throw new Error("no launch");

  node.say(m, ended(launch.sessionId, launch.runId, "failed", "exited"));
  await t.said(2);
  await work(two);
  const queued = await t.task();
  expect(queued).toMatchObject({ state: "queued", attempt: 2, recovery: { count: 1, lastCause: "exited", mode: "resume" }, threadRef: { threadId: launch.sessionId } });
  expect(queued.queuedReason).toMatch(/^recovering: the agent exited; resumes at \d\d:\d\d:\d\d UTC \(1 of 3 recoveries used\)$/);
  expect(await t.claims()).toEqual([]);
  expect((await t.taskEvents()).at(-1)).toBe(`task.queued: T1 queued: ${queued.queuedReason}`);
  // Its first failure wakes its lead, so the person hears it while it waits.
  expect(await t.wakes()).toMatchObject([
    { line: "recovery_paused", text: expect.stringMatching(/^- T1 stopped: the agent exited\. fleetd resumes it by itself at \d\d:\d\d UTC, its work kept \(1 of 3 recoveries used\)\. Tell the person if they wait on it\.$/) },
  ]);

  // The queue's next try leaves it until its time (./resume.test.ts has what happens then), and never launches it.
  await db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = 'tasks.retry'`;
  await work(one);
  expect(await starts(one.service).start(t.id, "T1")).toMatchObject({ state: "queued" });
  expect(launches(m).length).toBe(1);
  expect(m.calls.filter((call) => call.op === "stop" || call.op === "send")).toEqual([]);
  m.node.close();
});

test("a task waiting to resume after a stall ignores a stale thread.started for the dead run, while a genuinely new run continues it", async () => {
  const t = await a("stale-started");
  const node = agent();
  const m = await online(t, 0, node.answer);
  await live(t, two);
  await starts(two.service).start(t.id, (await t.add("Stall recovery", two)).taskId);
  const [launch] = launches(m);
  if (!launch) throw new Error("no launch");
  const { sessionId, runId } = launch;

  // Watchdog stalls launch.runId: task queues for automatic recovery.
  await two.service.db.transaction(t.id, async (tx) => {
    await append(tx, clock, {
      at: LATER,
      type: "thread.failed",
      machineId: "devbox",
      projectId: "p1",
      threadId: sessionId,
      summary: `"T1: Stall recovery" on devbox stalled: no progress for 601 s outside a tool, so fleetd interrupted it`,
      data: {
        status: "failed",
        runId,
        reason: "stalled",
        inTool: false,
        error: { class: "stalled", message: "no progress for 601 s outside a tool, so fleetd interrupted it" },
      },
    });
    await addJob(tx, FOLLOW, {});
  });
  await work(two);
  const queued = await t.task();
  expect(queued).toMatchObject({ state: "queued", attempt: 2, recovery: { count: 1, lastCause: "stalled", mode: "resume" } });
  expect(queued.recovery?.nextAt).toBeDefined();

  // A stale thread.started for the dead run (e.g. a queued steer withdrawn during watchdog interrupt) arrives,
  // followed by the watchdog interrupt's thread.interrupted for that same run.
  await two.service.db.transaction(t.id, async (tx) => {
    await append(tx, clock, {
      at: LATER,
      type: "thread.started",
      machineId: "devbox",
      projectId: "p1",
      threadId: sessionId,
      summary: `"T1: Stall recovery" on devbox started`,
      data: { status: "running", runId },
    });
    await addJob(tx, FOLLOW, {});
  });
  await work(two);
  node.say(
    m,
    session(sessionId, {
      status: "interrupted",
      latestRun: {
        id: runId,
        status: "interrupted",
        ordinal: 1,
        endedAt: LATER,
        end: "requested",
        endedBy: "watchdog",
        failure: { class: "process_exited", message: "watchdog", retries: 0 },
      },
      latestAssistantTail: "Halfway there.",
      updatedAt: LATER,
    }),
  );
  await t.said(4);
  await work(one);

  // Task must remain queued to resume, never cancelled back to running and failed as requested.
  const stillQueued = await t.task();
  expect(stillQueued.state).toBe("queued");
  expect(stillQueued.recovery?.nextAt).toBeDefined();
  expect(stillQueued.result).toBeUndefined();
  expect(await t.claims()).toEqual([]);

  // A genuinely new run (e.g. a person continuing the thread manually) still cancels the scheduled recovery and runs.
  node.say(m, running(sessionId, "r-manual"));
  await t.said(5);
  await work(two);
  const continuedTask = await t.task();
  expect(continuedTask.state).toBe("running");
  expect(continuedTask.recovery?.nextAt).toBeUndefined();
  expect(await t.claims()).toEqual([{ holder: "T1", state: "held" }]);
  m.node.close();
});

test("a task whose stalled run goes on past its time to resume says why, its lead hears it once, and it resumes once that run has ended", async () => {
  const t = await a("still-runs");
  const node = launchAgent({ send: true });
  const m = await online(t, 0, node.answer);
  await live(t, two);
  await starts(two.service).start(t.id, (await t.add("Never ends", two)).taskId);
  const [launch] = launches(m);
  if (!launch) throw new Error("no launch");
  const { sessionId, runId } = launch;
  const why = "no progress for 2426 s inside a tool, so fleetd interrupted it";
  await two.service.db.transaction(t.id, async (tx) => {
    await append(tx, clock, {
      at: LATER,
      type: "thread.failed",
      machineId: "devbox",
      projectId: "p1",
      threadId: sessionId,
      summary: `"T1: Never ends" on devbox stalled: ${why}`,
      data: { status: "failed", runId, reason: "stalled", inTool: true, error: { class: "stalled", message: why } },
    });
    await addJob(tx, FOLLOW, {});
  });
  await work(two);
  const queued = await t.task();
  expect(queued.queuedReason).toMatch(/resumes at \d\d:\d\d:\d\d UTC \(1 of 3 recoveries used\)$/);
  const before = (await t.wakes()).length;

  // Its time comes, and its run still goes on: tried by both instances, with its machine away in between.
  clock.at = Date.parse(queued.recovery!.nextAt!);
  await starts(one.service).start(t.id, "T1");
  await starts(two.service).start(t.id, "T1");
  await db.admin`update tasks set data = data || '{"queuedReason":"machine devbox is offline"}'::jsonb where team_id = ${t.id} and n = 1`;
  await starts(one.service).start(t.id, "T1");
  const waiting = await t.task();
  expect(waiting).toMatchObject({ state: "queued", queuedReason: "its last run was told to stop and hasn't; it resumes once that has ended", recovery: { count: 1 } });
  expect((await t.wakes()).slice(before)).toMatchObject([{ line: "recovery_paused", text: expect.stringContaining(`T1 can't resume yet: its last run was told to stop and hasn't; it resumes once that has ended. `) }]);
  expect(m.calls.filter((call) => call.op === "send")).toEqual([]);

  node.say(m, ended(sessionId, runId, "interrupted", "requested"));
  await t.said(3);
  await work(two);
  await starts(one.service).start(t.id, "T1");
  expect(m.calls.filter((call) => call.op === "send")).toHaveLength(1);
  expect(await t.task()).toMatchObject({ state: "running", recovery: { count: 1 } });
  m.node.close();
});
