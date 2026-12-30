// A task follows its thread, with two instances: started through the one that doesn't hold its machine's socket, it
// runs and ends once, by a job either takes; it waits, goes on and is stopped; its run dies; its thread speaks before
// the start has written it; a run its node starts after its order closed is stopped; and the instance holding its
// machine drains under it. The node is fleetd's fake with sessions (./machine.ts), saying on its stream what a
// node says of a session it started. No `claude` runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import { addJob, append } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { FLUSH_JOB, wakeLead } from "../../src/leads/lead_wakes.ts";
import { ports } from "../../src/leads/ports.ts";
import { FOLLOW, KEEP, wakeMonitor } from "../../src/tasks/tasks.ts";
import { taskList } from "../../src/tasks/calls/list.ts";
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
  "unread", "early read and sweep", "wake before follower", "fetch while running", "fetch after closing",
  "fetch after early delivery", "fetch after final delivery", "fetch missing message", "silent failure", "silent interrupt",
])(
  "a Monitor wake leaves each report for the lead once (%s)", async (timing) => {
    const t = await a("monitor-" + timing.replaceAll(" ", "-"));
    const silent = timing.startsWith("silent");
    const queued = timing === "wake before follower" || silent;
    const missing = timing === "fetch missing message";
    const deferred = timing.startsWith("fetch");
    const report = "Order report. " + (queued ? "" : "Details. ".repeat(260)) + "One mismatch.";
    const note = "Monitor finished.";
    const node = launchAgent({
      send: true,
      onCall: (call, m) => call.op === "follow" ? {
        kind: "snapshot", summary: completed(call.sessionId, launches(m)[0]!.runId), items: [], runs: [], truncated: missing,
        messages: missing ? [] : [{ id: "report", runId: launches(m)[0]!.runId, role: "assistant", text: report, createdAt: LATER }],
      } : "default",
    });
    const m = await online(t, 0, node.answer);
    await live(t, two);
    const task = await starts(two.service).create(t.id, { projectRef: t.projectRef, workstreamId: t.workstreamId, title: "Check orders", kind: "read", prompt: "Check the orders." });
    await starts(two.service).start(t.id, task.taskId);
    const { sessionId, runId } = launches(m)[0]!;
    const read = () => taskList(one.service, t.id, { projectRef: t.projectRef, agent: { kind: "lead" }, by: "lead:devbox/p1" }, { taskId: task.taskId });
    const sent: string[] = [];
    const lead = ports(one.service);
    const turns = lead.turns;
    lead.turns = { ...turns, send: async (_, __, message) => { sent.push(message); return { queued: false }; } };
    const flush = async () => {
      await db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = ${FLUSH_JOB}`;
      await work(one);
      expect(await t.wakes()).toEqual([]);
    };
    try {
      await one.service.db.transaction(t.id, async tx => {
        await tx`insert into leads (machine_id, project_id, thread_id, started_at, last_wake_at, session_generation)
          values ('devbox', 'p1', 'lead', '2031-05-01', '2031-05-01', 1)`;
        await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('devbox', 'lead', 'p1', '', '{"status":"idle"}')`;
      });
      node.say(m, { ...completed(sessionId, runId), latestAssistantTail: queued ? report : "…" + report.slice(-1999), watchingUntil: new Date(clock.now() + 60_000).toISOString() });
      await t.said(2);
      if (queued) {
        await two.service.db.transaction(t.id, tx => wakeMonitor(tx, clock, { machineId: "devbox", threadId: sessionId }, "Job ended", "monitor"));
      } else if (deferred) {
        await two.jobs();
        const held = await db.admin`update jobs set due_at = now() + interval '1 hour' where team_id = ${t.id} and kind = ${KEEP} returning 1`;
        expect(held).toHaveLength(1);
      } else {
        await work(two);
        expect((await read()).fullResult).toBe(report);
        expect((await t.wakes()).map(w => w.line)).toEqual(["quiet"]);
      }
      if (timing === "early read and sweep" || timing === "fetch after early delivery") {
        await one.service.db.transaction(t.id, tx => wakeLead(tx, clock, t.projectRef, { kind: "line", line: "train", text: "Other news" }));
        await flush();
        expect(sent.join("")).toContain("One mismatch.");
      }
      clock.at++;
      if (queued) await work(two);
      else node.say(m, running(sessionId, "monitor"));
      await t.said(3);
      await work(one);
      expect((await t.task()).state).toBe("running");
      if (timing === "early read and sweep") {
        await db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = 'tasks.quiet_ends'`;
        await work(one);
      }
      const fetch = async () => {
        await db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = ${KEEP}`;
        await work(two);
      };
      if (timing === "fetch while running" || timing === "fetch after early delivery") {
        await fetch();
        expect((await read()).fullResult).toBe(report);
      }
      if (silent) {
        // With no new assistant message the node still reports the previous turn's text.
        const status = timing === "silent failure" ? "failed" : "interrupted";
        node.say(m, session(sessionId, {
          status, updatedAt: LATER, latestAssistantTail: report,
          latestRun: { id: "monitor", ordinal: 2, endedAt: LATER, status,
            ...(status === "failed" ? { end: "failed", failure: { class: "invalid_request", message: "Bad request" } } : { end: "requested" }) },
        }));
      } else {
        // The late read sees a newer assistant message in the same session.
        m.tell(sessionId, { type: "message", id: "note", runId: "monitor", role: "assistant", text: note, createdAt: LATER });
        node.say(m, { ...completed(sessionId, "monitor"), latestAssistantTail: note });
      }
      await t.said(4);
      await work(two);
      if (timing === "fetch after final delivery" || missing) {
        await flush();
        expect(sent.join("")).toContain(note);
        const partial = await read();
        expect(partial.fullResult).toBeUndefined();
        expect(partial.next).toContain("fullResult is not stored");
        clock.at++;
      }
      if (timing === "fetch after closing" || timing === "fetch after final delivery" || missing) await fetch();
      await flush();
      const lines = sent.join("\n");
      expect(lines.split("One mismatch.")).toHaveLength(2);
      if (missing) {
        expect((await read()).fullResult).toBeUndefined();
        expect((await read()).next).toContain("fullResult is not stored");
        return;
      }
      expect(lines.split("Order report.")).toHaveLength(2);
      if (silent) {
        expect((await t.task()).state).toBe("failed");
        if (timing === "silent failure") expect(lines).toContain("Bad request");
        expect(String((await read()).fullResult).split("Order report.")).toHaveLength(2);
        return;
      }
      expect(lines.split(note)).toHaveLength(2);
      if (timing.endsWith("delivery")) {
        expect(sent[0]).toContain("fullResult is not stored");
        expect(sent.find(message => message.includes("Order report."))).toContain("now has the whole report in fullResult");
      }
      if (!queued) expect(lines).toContain("fullResult");
      expect((await read()).fullResult).toBe(`${report}\n\n${note}`);
    } finally {
      lead.turns = turns;
      m.node.close();
    }
  },
);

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
