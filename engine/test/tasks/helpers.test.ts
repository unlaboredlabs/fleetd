// A writer's helpers (src/tasks/helpers.ts), behind its bot's cheap-helpers switch: `helper_start` starts a read task
// on Haiku in the writer's order, whose session has no tool that edits, in a worktree of its own; its end goes to the
// writer as a message from it, and its lead isn't woken by it. The node is fleetd's fake with sessions
// (./machine.ts) on the devbox.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { HELPER_MODEL, HELPER_TOOLS } from "fleetd/hub/tasks/cheap_rules";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { CAP_DETACHED } from "fleetd/shared/node_link";
import type { SessionCall, SessionLaunch } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { waitsOn } from "../../src/tasks/message_wake.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { LEAD_CALLS } from "../../src/tasks/lead_calls.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { starts } from "../../src/tasks/launch.ts";
import { project, type TestDb, stopTeamsCluster, startOne } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, LATER, type Machine, online, running, session, snapshot, settleTasks } from "./machine.ts";

let db: TestDb;
let one: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
});
afterAll(() => stopTeamsCluster(teams, db, one));

function agent() {
  let seq = 1;
  const answer = (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "stop") return { kind: "done" };
    // The helper's answer reaches a writer whose session is live through a send.
    if (call.op === "send") return { kind: "sent", runId: call.runId, queued: false };
    if (call.op !== "launch") return undefined;
    m.say(++seq, { type: "session_updated", ...running(call.sessionId, call.runId) });
    return { kind: "launched", summary: running(call.sessionId, call.runId) };
  };
  return { answer, done: (m: Machine, call: SessionLaunch, tail: string) => m.say(++seq, { type: "session_updated", ...session(call.sessionId, { latestRun: { id: call.runId, status: "completed", ordinal: 1, endedAt: LATER, end: "completed" }, latestAssistantTail: tail, updatedAt: LATER }) }) };
}

/** The helpers' launches (the writer's may run too). */
const launches = (m: Machine) => (m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[]).filter((l) => l.model === HELPER_MODEL);

const work = () => settleTasks(one, { tail: false });

/**
 * A team whose bot p1 on its devbox (`detached`: a node with worktrees of their own) has a writer, T1, not started;
 * `offline`: its devbox links only at `connect()`.
 */
async function writerOf(name: string, detached: boolean, offline = false) {
  const t = await fresh(db, name, [one.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  const node = agent();
  const connect = async () => {
    const linked = await online(t, 0, node.answer, { capabilities: detached ? [CAP_DETACHED] : [] });
    await until(async () => (await one.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
    return linked;
  };
  const m = offline ? undefined : await connect();
  const writer = await starts(one.service).create(t.id, { ...order, title: "Dark mode", kind: "write", prompt: "Add dark mode." });
  const as: LeadCaller = { projectRef: order.projectRef, by: "lead:devbox/p1", agent: { kind: "task", taskId: writer.taskId } };
  const ask = async (question = "Where is the theme read? Start at src/theme.") =>
    (await LEAD_CALLS.helper_start?.(one.service, t.id, as, { op: "helper_start", question })) as { taskId: string; next: string };
  /** Switches the bot's cheap helpers on, with Haiku and Sonnet on in Settings › AI. */
  const on = async () => {
    await db.admin`insert into ai_models (team_id, model, fast, company, enabled) values (${t.id}, 'claude-haiku-5-5', 0, 'claude', 1), (${t.id}, 'claude-sonnet-5-5', 0, 'claude', 1)`;
    await db.admin`insert into project_settings (team_id, machine_id, project_id, cheap_helpers) values (${t.id}, 'devbox', 'p1', 1)
      on conflict (team_id, machine_id, project_id) do update set cheap_helpers = 1`;
  };
  const task = async (taskId: string) => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = ${Number(taskId.slice(1))}`)[0]?.data as Task;
  return { t, m: m as Machine, node, writer, ask, on, task, connect };
}

test("a writer's helper runs on Haiku in its order with no tool that edits, and answers the writer, not the lead; only while the switch is on", async () => {
  const w = await writerOf("helpers-on", true);
  // Off, the default: refused, and the writer looks itself.
  await expect(w.ask()).rejects.toThrow("Cheap helpers are off for this bot.");
  await w.on();
  const started = await w.ask();
  expect(started.next).toContain("Its answer arrives as a message from it");
  const helper = await w.task(started.taskId);
  expect([helper.kind, helper.helperOf, helper.workstreamId]).toEqual(["read", w.writer.taskId, w.writer.workstreamId]);
  await until(async () => launches(w.m).length === 1, "the helper's launch");
  const [launch] = launches(w.m);
  if (!launch) throw new Error("no launch");
  // Its session: Haiku, a worktree of its own off the default branch with no branch to push, its four tools alone.
  const workspace = launch.workspace as { baseRef?: string; branch?: string } | undefined;
  expect([launch.title?.startsWith(helper.taskId), workspace?.baseRef, workspace?.branch]).toEqual([true, "main", undefined]);
  // Its writer, ending its turn for the answer, waits on it: its lead gets a quiet line, and no nudge that nothing is armed.
  const waits = await one.service.db.transaction(w.t.id, (tx) => waitsOn(tx, clock, Number(w.writer.taskId.slice(1)), w.writer.taskId));
  expect(waits).toBe(`a helper (${helper.taskId})`);
  expect([launch.allowedTools, launch.allowedOnly]).toEqual([HELPER_TOOLS, true]);
  // A helper starts none of its own.
  const asHelper: LeadCaller = { projectRef: helper.projectRef, by: "lead:devbox/p1", agent: { kind: "task", taskId: helper.taskId } };
  await expect(LEAD_CALLS.helper_start?.(one.service, w.t.id, asHelper, { op: "helper_start", question: "And this?" }) ?? Promise.resolve()).rejects.toThrow("only writers start helpers");
  // Its answer goes to its writer, as a message from it; its lead gets no result line for it.
  w.node.done(w.m, launch, "src/theme/read.ts:12 reads it from the settings file. Sure: I ran its test.");
  await until(async () => {
    await work();
    return (await db.admin`select 1 from agent_message_to where team_id = ${w.t.id} and task_id = ${w.writer.taskId}`).length > 0;
  }, "the writer's message");
  const [sent] = await db.admin<{ from_task: string; text: string }[]>`select from_task, text from agent_messages where team_id = ${w.t.id}`;
  expect(sent?.from_task).toBe(helper.taskId);
  expect(sent?.text).toContain("src/theme/read.ts:12");
  expect(await db.admin`select 1 from lead_triggers where team_id = ${w.t.id} and trigger ->> 'line' = 'task_result'`).toEqual([]);
  w.m.node.close();
}, 30_000);

test("a helper queued at its call and refused when it starts later still answers its writer, which waits on it", async () => {
  const w = await writerOf("helpers-queued", false, true);
  await w.on();
  // Its devbox is offline: queued, and the writer is told the answer wakes it.
  const started = await w.ask();
  expect([(await w.task(started.taskId)).state, started.next]).toEqual(["queued", expect.stringContaining("it wakes you")]);
  // It links, too old for a worktree of the helper's own: the start is refused, and the writer hears why from it.
  const m = await w.connect();
  expect((await starts(one.service).start(w.t.id, started.taskId))?.state).toBe("failed");
  await until(async () => {
    await work();
    return (await db.admin`select 1 from agent_message_to where team_id = ${w.t.id} and task_id = ${w.writer.taskId}`).length > 0;
  }, "the writer's message");
  const [sent] = await db.admin<{ from_task: string; text: string }[]>`select from_task, text from agent_messages where team_id = ${w.t.id}`;
  expect([sent?.from_task, sent?.text]).toEqual([started.taskId, expect.stringContaining("a helper needs a worktree of its own")]);
  m.node.close();
}, 30_000);

test("a writer's calls at once open no more than its four helpers", async () => {
  const w = await writerOf("helpers-at-once", true);
  await w.on();
  const calls = await Promise.allSettled([1, 2, 3, 4, 5].map((n) => w.ask(`Find the tests of part ${n}.`)));
  expect(calls.filter((c) => c.status === "fulfilled").length).toBe(4);
  const refused = calls.find((c) => c.status === "rejected");
  expect(String((refused as PromiseRejectedResult | undefined)?.reason)).toContain("the most at once");
  expect(await db.admin`select 1 from tasks where team_id = ${w.t.id} and data ->> 'helperOf' = ${w.writer.taskId}`).toHaveLength(4);
  w.m.node.close();
}, 30_000);
