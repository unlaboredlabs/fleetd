// A task whose run died goes on in its thread, with two instances: the message goes out once, through whichever
// instance, as the run its attempt names; the run's start is the resume's whoever hears of it first; a full context
// compacts first; a thread that can't go on is restarted in a fresh one, with a handoff read off its node; work that
// ended meanwhile ends the task for its lead; and a task its node went away under goes on once the node is back,
// wherever it dialled. The node is fleetd's fake
// with sessions (./machine.ts). Words for a task that isn't running are held and go on in its thread the same way:
// alone for one that ended, after the note for one that recovers, as the steers' run when a steer is held for it.
// No `claude` runs, and the clock is the test's.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { CHECKER_PROMPT, CHECKER_TOOLS } from "fleetd/hub/reviews/screens_rules";
import { CAP_CLAUDE_ACCOUNTS, CAP_DETACHED, CAP_WORKTREE_SETUP } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { requestId } from "fleetd/hub/tasks/launch";
import type { RunEnd, SessionCall, SessionChanges, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { createKey } from "../../src/keys/index.ts";
import { createEnrollToken } from "../../src/link/enrol.ts";
import { hostedRoom, takesTask } from "../../src/plugs/tasks.ts";
import { settle } from "../../src/leads/failover.ts";
import { type By, send as steerSend, withdraw } from "../../src/leads/steer.ts";
import { sendRunId } from "../../src/tasks/executor/sessions.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { follower, stopsSettled } from "../../src/tasks/follow.ts";
import { linked, starts } from "../../src/tasks/launch.ts";
import { HOSTED, observeMachine } from "../../src/tasks/slots.ts";
import { spawn } from "../../src/tasks/spawn.ts";
import { resumeRun } from "../../src/tasks/resume.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { message, tasks } from "../../src/tasks/tasks.ts";
import { TRAIN } from "../../src/train/deps.ts";
import { reviewVerdict } from "../../src/train/reviews.ts";
import { setSettings } from "../../src/vault/claude_accounts.ts";
import { database, instance, project, type TestDb, stopTeamsCluster, beatAll } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, AT, completed, LATER, type Machine, online, running, session, snapshot } from "./machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  db = await database();
  // Every line a lead is raised with, kept: a waking line's flush takes the quiet ones with it, and with no lead here
  // the wake goes nowhere, so the pending rows alone can't say what was raised (`raised`).
  await db.admin`create table test_raised (n bigserial primary key, team_id uuid, line text)`;
  await db.admin.unsafe(`create function test_raise() returns trigger language plpgsql security definer as $$
    begin insert into test_raised (team_id, line) values (new.team_id, new.trigger ->> 'line'); return new; end $$`);
  await db.admin`create trigger test_raise after insert on lead_triggers for each row execute function test_raise()`;
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
});
beforeEach(() => beatAll(one, two));
afterEach(() => {
  clock.at = NOW;
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

/** A team of its own with an order of project p1, its address in front of each instance. */
async function a(name: string, machineId = "devbox") {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, machineId, "p1");
  // The order has its brief, so the machine coming online starts no lead for it: only tasks launch here.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  return {
    ...t,
    ...order,
    add: (title: string, on: Instance = one) => starts(on.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}` }),
    task: async () => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = 1`)[0]?.data as Task,
    row: async () =>
      (await db.admin<{ run: string | null; resumed: unknown; pending: string | null; handoff: unknown }[]>`select continued_run as run, resumed, pending_message as pending, handoff from tasks where team_id = ${t.id} and n = 1`)[0],
    claims: () => db.admin<{ holder: string; state: string }[]>`select holder, state from slot_claims where team_id = ${t.id} order by order_n`,
    /** What the team's leads were woken with, oldest first. */
    wakes: async () => (await db.admin<{ trigger: { line: string; text: string } }[]>`select trigger from lead_triggers where team_id = ${t.id} order by n`).map((row) => row.trigger),
    /** Every line the team's leads were raised with, oldest first, sent or still waiting. */
    raised: async () => (await db.admin<{ line: string }[]>`select line from test_raised where team_id = ${t.id} order by n`).map((row) => row.line),
    /** Its tasks' lifecycle events, oldest first; a run's start (`task.running`), which comes when the node says it, is left out. */
    taskEvents: async () => (await t.events()).filter((e) => e.startsWith("task.") && !e.startsWith("task.running")),
    /** The team's thread events are in the log, `n` of them. */
    said: (n: number) => until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === n, `${n} thread events`),
    /** Words for its task T1, as its lead's message reaches `via`. */
    say: (via: Instance, text: string, taskId = "T1") => via.service.db.transaction(t.id, (tx) => message(tx, clock, order.projectRef, taskId, text)),
    /** The queue is due now, whatever the time its jobs wait for. */
    due: () => db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = 'tasks.retry'`,
  };
}

/** The due jobs on `via`, the jobs those add, and every start and stop they set off. */
async function work(via: Instance): Promise<void> {
  await via.jobs();
  await via.jobs();
  // An ended agent's stop goes once what it left is read (src/tasks/kept.ts): rounds while a read or a stop is due.
  for (let i = 0; i < 6 && (await db.admin`select 1 from jobs where kind in ('tasks.keep', 'tasks.stop') and due_at <= now() limit 1`).length > 0; i++) await via.jobs();
  await retriesSettled(via.service);
  await stopsSettled(via.service);
  await via.jobs();
  await retriesSettled(via.service);
}

/**
 * A node with project p1 on `main`: it starts each session it is asked for and says so on its stream as a node
 * does, and a message to a session starts a run of it. `quiet`: it takes a message without a word on its stream.
 * `refuses`: what it answers a message with instead. `changes`: what it says a session changed; without it, that
 * it can't say. `output`: what its last command printed. `say` is its next word of a session.
 */
function agent(options: { sessions?: SessionSummary[]; quiet?: boolean; refuses?: string; changes?: SessionChanges; output?: string } = {}) {
  let seq = 1;
  const last = new Map<string, SessionSummary>();
  const say = (m: Machine, summary: SessionSummary) => {
    last.set(summary.sessionId, summary);
    m.say(++seq, { type: "session_updated", ...summary });
  };
  const answer = (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, options.sessions ?? [])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "stop" || call.op === "release") return { kind: "done" };
    if (call.op === "changes") return options.changes ? { kind: "changes", ...options.changes } : { err: { code: "internal", message: "no such session" } };
    // What the session did last, as a read of it follows it.
    if (call.op === "follow") {
      const item = { id: "i1", runId: "r", status: "completed" as const, title: "Bash", startedAt: AT, completedAt: AT, updatedAt: AT, kind: { type: "command" as const, command: "bun test", exitCode: 0, output: options.output ?? "ok" } };
      return { kind: "snapshot", summary: last.get(call.sessionId) ?? session(call.sessionId), messages: [], items: [item], runs: [], truncated: false };
    }
    if (call.op === "send") {
      if (options.refuses !== undefined) return { err: { code: "internal", message: options.refuses } };
      if (!options.quiet) say(m, running(call.sessionId, call.runId));
      return { kind: "sent", runId: call.runId, queued: false };
    }
    if (call.op !== "launch") return undefined;
    say(m, running(call.sessionId, call.runId));
    return { kind: "launched", summary: running(call.sessionId, call.runId) };
  };
  return { answer, say };
}
const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
const sends = (m: Machine) => m.calls.flatMap((call) => (call.op === "send" ? [call] : []));
const live = (t: TestTeam, via: Instance) => until(async () => (await via.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
const ended = (sessionId: string, runId: string, status: "failed" | "interrupted", end: RunEnd): SessionSummary =>
  session(sessionId, { status, latestRun: { id: runId, status, ordinal: 1, endedAt: LATER, end }, latestAssistantTail: "Halfway there.", updatedAt: LATER });

/** A task of the team started through `two` on the machine `one` holds; its launch. */
async function started(t: Awaited<ReturnType<typeof a>>, m: Machine, title: string) {
  await live(t, two);
  expect(await starts(two.service).start(t.id, (await t.add(title, two)).taskId)).toMatchObject({ state: "running" });
  const [launch] = launches(m);
  if (!launch) throw new Error("no launch");
  await t.said(1);
  await work(two);
  return launch;
}

for (const loss of ["node restart", "hosted computer loss"]) test(`${loss} starts a screen check over with its steps and desktop, but not after its report`, async () => {
  const hosted = loss === "hosted computer loss";
  const lost = (launch: SessionLaunch, cause: RunEnd) => {
    if (!hosted) return ended(launch.sessionId, launch.runId, "interrupted", cause);
    const failure = { class: "sandbox", message: "its hosted box went away during the turn" } as const;
    return session(launch.sessionId, { status: "failed", latestRun: { id: launch.runId, status: "failed", ordinal: 1, endedAt: LATER, end: "exited", failure }, updatedAt: LATER });
  };
  const team = await a(hosted ? "screen-hosted" : "screen-restart");
  const { projectRef, workstreamId } = team;
  await db.admin`update workstreams set data = jsonb_set(data, '{brief,steps}', '[{"text":"Open Settings"}]') where team_id = ${team.id}`;
  await db.admin`insert into project_settings (team_id, machine_id, project_id, proof_by_use) values (${team.id}, 'devbox', 'p1', 1)`;
  const node = agent();
  const machine = await online(team, 0, node.answer, { capabilities: [CAP_DETACHED, CAP_WORKTREE_SETUP] });
  await live(team, two);
  const screens = { build: "bun run build", start: "bun start" };
  const check = { projectRef, workstreamId, title: "Check on screens", kind: "review", qa: true, prompt: CHECKER_PROMPT, pr: "https://github.com/acme/shop/pull/7", screens } as const;
  const { taskId } = await starts(two.service).create(team.id, check);
  await starts(two.service).start(team.id, taskId);
  const first = launches(machine)[0]!;
  await team.said(1);
  await work(two);
  node.say(machine, lost(first, "node_restarted"));
  await team.said(2);
  await work(two);
  expect(await team.task()).toMatchObject({ state: "queued", attempt: 2, recovery: { mode: "fresh", nodeLost: hosted ? 0 : 1, count: hosted ? 1 : 0 } });
  expect(machine.calls.find((call) => call.op === "stop")).toMatchObject({ sessionId: first.sessionId, removeWorktree: true, superseded: true });
  clock.at += 2 * 60_000;
  expect(await starts(two.service).start(team.id, taskId)).toMatchObject({ state: "running", previousThreads: [{ threadId: first.sessionId }] });
  expect(sends(machine)).toEqual([]);
  const second = launches(machine)[1]!;
  expect(second.sessionId).not.toBe(first.sessionId);
  expect(second).toMatchObject({ prompt: `${CHECKER_PROMPT}\n\nThe steps:\n1. Open Settings`, allowedTools: CHECKER_TOOLS, allowedOnly: true, desktopStart: screens.start, setup: { commands: [screens.build] } });
  await team.said(3);
  await work(two);
  await reviewVerdict(TRAIN, one.service, team.id, { projectRef, by: "lead:devbox/p1", agent: { kind: "task", taskId } }, { findings: [], summary: "1 of 1 steps passed on the app as the PR builds it" });
  node.say(machine, lost(second, "node_stopping"));
  await team.said(4);
  await work(two);
  expect(await team.task()).toMatchObject({ state: "done", attempt: 2 });
  machine.node.close();
});

test("an instance that died with a resume out: once its lease has run out another sends it, as the same run", async () => {
  const t = await a("dies-sending");
  const node = agent();
  const m = await online(t, 0, node.answer);
  const launch = await started(t, m, "Die twice");
  node.say(m, ended(launch.sessionId, launch.runId, "failed", "exited"));
  await t.said(2);
  await work(two);
  clock.at += 2 * 60_000;

  // The instance that took the start never sends, nor writes an outcome.
  let fail: (error: Error) => void = () => {};
  const never = new Promise<void>((_resolve, reject) => (fail = reject));
  const dead = tasks(one.service.db, clock, { ...linked(one.service), resume: { run: resumeRun, send: () => never } }, { follower: follower(clock) });
  const lost = dead.start(t.id, "T1");
  const run = await until(async () => (await t.row())?.run, "the run it goes on in");

  // Its start is that instance's while its lease lasts.
  expect(await starts(two.service).start(t.id, "T1")).toMatchObject({ state: "queued" });
  expect(sends(m)).toEqual([]);
  await db.admin`update leases set expires_at = now() - interval '1 second' where team_id = ${t.id} and name = 'start:T1'`;
  expect(await starts(two.service).start(t.id, "T1")).toMatchObject({ state: "running", attempt: 2 });
  expect(sends(m).map((call) => call.runId)).toEqual([run]);
  await t.said(3);
  await work(two);
  expect(await t.claims()).toEqual([{ holder: "T1", state: "held" }]);

  // Whatever the dead one would still write is not its to write.
  fail(new Error("gone"));
  expect(await lost).toMatchObject({ state: "running" });
  expect((await t.taskEvents()).filter((e) => e.startsWith("task.started"))).toEqual(["task.started: T1 started (high): Die twice", "task.started: T1 resumed automatically (attempt 2, 1 of 3 recoveries used): Die twice"]);
  m.node.close();
});

test("words sent to a task while its resume is on its way reach its running thread once the resume has landed, in order, once: the note carries what was held when it was written, and what came since follows through the write queue, whichever instance took the words and whichever holds the link", async () => {
  const t = await a("held");
  const node = agent({ quiet: true });
  const m = await online(t, 0, node.answer);
  const launch = await started(t, m, "Die holding");
  const thread = { machineId: "devbox", threadId: launch.sessionId };
  node.say(m, ended(launch.sessionId, launch.runId, "failed", "exited"));
  await t.said(2);
  await work(two);
  await db.admin`update tasks set pending_message = 'Also fix the till.' where team_id = ${t.id} and n = 1`;
  clock.at += 2 * 60_000;

  // The note goes out through `two`, which doesn't hold the machine's link (`one` does), and its start is not
  // written yet, for as long as the test says.
  expect(await t.holder("devbox")).toBe("one");
  let write: () => void = () => {};
  const gate = new Promise<void>((resolve) => (write = resolve));
  const real = linked(two.service);
  const send = async (team: string, task: Task) => {
    await real.resume?.send(team, task);
    await gate;
  };
  const again = tasks(two.service.db, clock, { ...real, resume: { run: resumeRun, send } }, { follower: follower(clock) });
  const start = again.start(t.id, "T1");
  await until(async () => sends(m).length === 1, "the note");
  // Its lead's words, then a steer, through `two`: held while the task waits queued, after what is held already.
  expect(await t.say(two, "And the door.")).toMatchObject({ how: "held" });
  const order = await t.task();
  const steer = await two.service.db.transaction(t.id, (tx) =>
    steerSend({ tx, clock, team: t.id, service: two.service, continued: [] }, { kind: "lead", project: order.projectRef }, { target: { taskId: "T1" }, text: "Then the bell.", mode: "queue", refs: [], attached: [], clientRequestId: "r-bell" }),
  );
  expect(steer).toMatchObject({ held: true });
  expect(sends(m).length).toBe(1);

  write();
  const resumedTask = await start;
  expect(resumedTask).toMatchObject({ state: "running", attempt: 2 });
  expect(sends(m)[0]?.text).toEndWith("(Automatic recovery: 1 of 3 recoveries used.)\n\nAlso fix the till.");
  // Nothing is held any more: what came since is the write queue's, to the thread that runs.
  expect((await t.row())?.pending).toBeNull();
  await work(two);
  await work(one);
  const held = requestId(resumedTask as Task, ["2", "held"]);
  const [row] = await db.admin<{ held: number; run_id: string; message: string }[]>`select held::int as held, run_id, message from steers where team_id = ${t.id} and n = ${Number(steer.id.slice(1))}`;
  expect(row?.message).toContain("Then the bell.");
  expect(sends(m).slice(1)).toEqual([
    { op: "send", sessionId: launch.sessionId, runId: sendRunId(thread, held), text: `And the door.\n\n${row?.message}`, mode: "boundary", steer: { id: steer.id } },
  ]);
  // The steer went with it, as that run's.
  expect(row).toMatchObject({ held: 0, run_id: sendRunId(thread, held) });
  expect((await t.events()).filter((e) => e.startsWith("write.delivered"))).toHaveLength(1);

  // Nothing goes again, whoever runs the queue or tries the task.
  await Promise.all([starts(one.service).start(t.id, "T1"), starts(two.service).retry(t.id)]);
  await work(one);
  await work(two);
  expect(sends(m).length).toBe(2);
  expect(await t.task()).toMatchObject({ state: "running", attempt: 2 });
  m.node.close();
});

test("a resume sent twice, by an instance that died and by the one after it, says the same both times; what was held since the first reaches the running thread once, though the instance that wrote the start stops before its queue ran", async () => {
  const t = await a("held-twice");
  const node = agent({ quiet: true });
  const m = await online(t, 0, node.answer);
  const launch = await started(t, m, "Die holding twice");
  node.say(m, ended(launch.sessionId, launch.runId, "failed", "exited"));
  await t.said(2);
  await work(two);
  await db.admin`update tasks set pending_message = 'Also fix the till.' where team_id = ${t.id} and n = 1`;
  clock.at += 2 * 60_000;

  // The instance that took the start sends the note and never writes an outcome.
  let fail: (error: Error) => void = () => {};
  const never = new Promise<void>((_resolve, reject) => (fail = reject));
  const real = linked(one.service);
  const send = async (team: string, task: Task) => {
    await real.resume?.send(team, task);
    await never;
  };
  const dead = tasks(one.service.db, clock, { ...real, resume: { run: resumeRun, send } }, { follower: follower(clock) });
  const lost = dead.start(t.id, "T1");
  await until(async () => sends(m).length === 1, "the note");
  const { projectRef } = await t.task();
  const hold = (text: string, clientRequestId: string) => two.service.db.transaction(t.id, (tx) =>
    steerSend({ tx, clock, team: t.id, service: two.service, continued: [] }, { kind: "lead", project: projectRef }, { target: { taskId: "T1" }, text, mode: "queue", refs: [], attached: [], clientRequestId }),
  );
  const door = await hold("And the door.", "door");
  const bell = await hold("Then the bell.", "bell");

  // A third instance sends it again and writes the start, then stops before it ran its queue.
  await db.admin`update leases set expires_at = now() - interval '1 second' where team_id = ${t.id} and name = 'start:T1'`;
  const three = await instance(db, "three", { clock });
  expect(await starts(three.service).start(t.id, "T1")).toMatchObject({ state: "running", attempt: 2 });
  await three.stop();
  // The node takes a run once, with the first's words: the second's are the same.
  const [first, second] = sends(m);
  expect(sends(m).length).toBe(2);
  expect(second).toEqual(first);
  expect(first?.text).toEndWith("\n\nAlso fix the till.");
  expect((await t.row())?.pending).toBeNull();

  // It starts again: its queue, or another's, delivers what was held since, once.
  const again = await instance(db, "three", { clock });
  try {
    await work(again);
    await work(one);
    await work(two);
    const left = sends(m).slice(2);
    expect(left).toHaveLength(1);
    expect(left[0]?.text.match(/And the door\.|Then the bell\./g)).toEqual(["And the door.", "Then the bell."]);
    expect(left[0]?.steer).toEqual({ id: bell.id, riders: [door.id] });
    // Nor does the dead one's outcome hold or send anything again.
    fail(new Error("gone"));
    expect(await lost).toMatchObject({ state: "running" });
    await work(one);
    await work(again);
    expect((await t.row())?.pending).toBeNull();
    expect(sends(m).length).toBe(3);
    expect((await t.events()).filter((e) => e.startsWith("write.delivered"))).toHaveLength(1);
  } finally {
    await again.stop();
  }
  m.node.close();
});

/**
 * The task's thread refuses its resume and the handoff of its fresh restart is read, each step the test's own: no
 * try of the team's queue is left to run, so whoever starts the task next is the test.
 */
async function handedOff(t: Awaited<ReturnType<typeof a>>): Promise<void> {
  const untried = () => db.admin`delete from jobs where team_id = ${t.id} and kind = 'tasks.retry'`;
  clock.at += 2 * 60_000;
  await untried();
  await starts(one.service).start(t.id, "T1");
  expect(await starts(one.service).start(t.id, "T1")).toMatchObject({ state: "queued", attempt: 3 });
  await untried();
  // The one job that reads it, with nothing else due.
  await two.jobs();
  await untried();
  expect((await t.row())?.handoff).toMatchObject({ attempt: 3 });
}

const REFUSES = "the session can't resume: claude's conversation is gone";

for (const restart of [false, true]) test(`a Full computer request survives a ${restart ? "fresh restart" : "resume"} on another instance`, async () => {
  const team = await a(restart ? "full-restart" : "full-resume", RUNNER_ID);
  const node = agent(restart ? { refuses: REFUSES } : {});
  const { token } = await one.service.db.transaction(team.id, (tx) => createEnrollToken(tx, clock, RUNNER_ID, true));
  const machine = await online(team, 0, node.answer, { machineId: RUNNER_ID, enrollToken: token });
  try {
    hostedRoom.fill(async () => ({ limits: [{ provider: HOSTED, max: 2 }], pick: "hosted_only", spill: true, unable: new Map() }));
    takesTask.fill(async () => true);
    await until(async () => (await two.service.db.transaction(team.id, (tx) => store.liveSince(tx, RUNNER_ID)))?.caughtUp);
    await one.service.db.transaction(team.id, (tx) => observeMachine(tx, clock, RUNNER_ID, "Hosted", { cap: 0, why: "" }, undefined, { sandboxes: [HOSTED], places: {} }));
    await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${team.id}, ${RUNNER_ID}, 'p1', 'lead', '', 1)`;
    const input = { workstreamId: team.workstreamId, title: "Test Docker", prompt: "Run Docker", kind: "read" } as const;
    const { task } = await spawn(one.service, team.id, team.projectRef, { ...input, computer: "full" });
    expect(task).toMatchObject({ state: "running", computer: "full" });
    const first = launches(machine)[0]!;
    expect(first.computer).toBe("full");
    await team.said(1);
    await work(two);
    node.say(machine, ended(first.sessionId, first.runId, "failed", "exited"));
    await team.said(2);
    await work(two);
    if (restart) await handedOff(team);
    else clock.at += 2 * 60_000;
    await starts(two.service).start(team.id, task.taskId);
    expect(await team.task()).toMatchObject({ state: "running", computer: "full" });
    expect(launches(machine).map((call) => call.computer)).toEqual(restart ? ["full", "full"] : ["full"]);
    expect(sends(machine)[0]?.sessionId).toBe(first.sessionId);
    await spawn(two.service, team.id, team.projectRef, input);
    expect(launches(machine).at(-1)).not.toHaveProperty("computer");
  } finally {
    hostedRoom.fill(async () => ({ limits: [], pick: "own_only", spill: false, unable: new Map() }));
    takesTask.fill(async () => undefined);
    machine.node.close();
  }
});

test("lead failover leaves running and recovering own-machine agents in their original threads", async () => {
  const team = await a("own-failover");
  const node = agent();
  const machine = await online(team, 0, node.answer);
  await live(team, two);
  const start = (kind: "write" | "read") => spawn(two.service, team.id, team.projectRef, {
    workstreamId: team.workstreamId, title: kind, prompt: kind, kind, placement: "own",
  });
  const writer = (await start("write")).task;
  const reader = (await start("read")).task;
  const [first, second] = launches(machine);
  await team.said(2);
  await work(two);
  const failed = ended(first!.sessionId, first!.runId, "failed", "exited");
  node.say(machine, failed);
  await team.said(3);
  await work(two);
  const queued = await team.task();
  expect(queued).toMatchObject({ state: "queued", attempt: 2, threadRef: writer.threadRef });

  machine.node.close();
  await machine.node.closed;
  clock.at += 3 * 60_000;
  await settle(one.service, team.id, team.projectRef, "devbox", "old-lead", "laptop", "new-lead");
  expect(await team.task()).toEqual(queued);
  expect(await db.admin`select thread_id from lead_orphans where team_id = ${team.id}`).toEqual([{ thread_id: "old-lead" }]);
  expect(await db.admin`select 1 from jobs where team_id = ${team.id} and kind = 'tasks.stop'`).toHaveLength(0);

  const back = await online(team, 1, agent({ sessions: [failed, running(second!.sessionId, second!.runId)] }).answer, { key: machine.node.key });
  try {
    await live(team, one);
    await starts(one.service).retry(team.id);
    expect(await team.task()).toMatchObject({ state: "running", threadRef: writer.threadRef, placement: "own" });
    expect(sends(back).map((call) => call.sessionId)).toEqual([first!.sessionId]);
    expect(launches(back)).toHaveLength(0);
    expect(await team.claims()).toContainEqual({ holder: reader.taskId, state: "held" });
  } finally {
    back.node.close();
  }
});

test("own placement follows a writer into a fresh thread after a failed resume", async () => {
  const team = await a("own-restart");
  const node = agent({ refuses: REFUSES });
  const machine = await online(team, 0, node.answer);
  try {
    await live(team, two);
    await spawn(two.service, team.id, team.projectRef, {
      workstreamId: team.workstreamId, title: "Check device", prompt: "Check device", kind: "write", placement: "own", computer: "full",
    });
    const first = launches(machine)[0]!;
    await team.said(1);
    await work(two);
    node.say(machine, ended(first.sessionId, first.runId, "failed", "exited"));
    await team.said(2);
    await work(two);
    await handedOff(team);
    await starts(two.service).start(team.id, "T1");
    expect(launches(machine)).toHaveLength(2);
    for (const call of launches(machine)) expect(call).not.toHaveProperty("computer");
    expect(await team.task()).toMatchObject({ state: "running", placement: "own", threadRef: { machineId: "devbox" } });
  } finally {
    machine.node.close();
  }
});

for (const mode of ["accepted", "resume", "restart", "withdrawal"]) test(`a shared order's steers through ${mode} after the members' key setting changes`, async () => {
  const team = await a(`mixed-${mode}`);
  const node = agent(mode === "restart" ? { refuses: REFUSES } : {});
  const machine = await online(team, 0, node.answer, { capabilities: [CAP_CLAUDE_ACCOUNTS] });
  const launch = await started(team, machine, "Check the cart");
  const queued = mode === "accepted";
  if (!queued) {
    node.say(machine, mode === "restart" ? ended(launch.sessionId, launch.runId, "failed", "exited") : completed(launch.sessionId, launch.runId));
    await team.said(2);
    await work(two);
    if (mode === "restart") await handedOff(team);
  }
  const prior = sends(machine).length;
  const people = new Map<string, Extract<By, { kind: "human" }>>();
  await one.service.db.transaction(team.id, async (tx) => {
    await tx`insert into people (person_id, name, role, created_ms) values ('p_member','Bo','member',1), ('p_admin','Jo','admin',2)`;
    await tx`insert into claude_accounts (account, data) values ('hub', '{"sealedOn":[{"machineId":"devbox"}]}')`;
    await tx`insert into thread_accounts (machine_id,thread_id,account) values ('devbox',${launch.sessionId},'hub') on conflict (team_id,machine_id,thread_id) do update set account = 'hub'`;
    await setSettings(tx, { membersUseHubApi: true });
    for (const personId of ["p_member", "p_admin"]) {
      const { info } = await createKey(tx, clock.now(), { name: personId, kind: "human", person: personId, grants: [{ role: "admin", machines: "*" }] });
      const sender = { kind: "human" as const, caller: info };
      people.set(personId, sender);
      await steerSend({ tx, clock, team: team.id, service: one.service, continued: [] }, sender, { target: { taskId: "T1" }, text: personId, mode: "queue", refs: [], attached: [], clientRequestId: personId });
    }
    if (queued) {
      await tx`update queued_writes set sent_ms = ${clock.now()} where steer_id = 'S1'`;
      await tx`update threads set tracked = jsonb_build_object('runId', (select run_id from steers where n = 1)) where thread_id = ${launch.sessionId}`;
    }
    await setSettings(tx, { membersUseHubApi: false });
  });
  if (mode === "withdrawal") {
    await withdraw(two.service, team.id, people.get("p_member")!.caller, "S1");
    await starts(two.service).start(team.id, "T1");
    expect(sends(machine).at(-1)?.text).toContain("p_admin");
    expect(sends(machine).at(-1)?.text).not.toContain("p_member");
  } else if (queued) {
    await work(two);
    expect(sends(machine).slice(prior).map((call) => call.text)).toEqual([expect.stringContaining("p_admin")]);
    expect(await db.admin`select 1 from events where team_id = ${team.id} and type = 'write.delivered'`).toHaveLength(2);
  } else {
    await starts(two.service).start(team.id, "T1");
    expect(await team.task()).toMatchObject({ state: "running" });
    // A restart carries them in its fresh launch's prompt; a resume sends them to the thread.
    const texts = mode === "restart" ? launches(machine).at(-1)?.prompt : sends(machine).slice(prior).map((call) => call.text).join("\n");
    expect(texts).toContain("p_member");
    expect(texts).toContain("p_admin");
    // The node can tell them from the brief they came with.
    const { prompt, steer } = mode === "restart" ? launches(machine).at(-1)! : {};
    if (steer) expect(steer.text).toMatch(/p_member[^]*p_admin/);
    if (mode === "restart") expect(prompt).toContain(steer?.text ?? "its steer's words");
  }
  machine.node.close();
});
