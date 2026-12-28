// A task's question to its lead, end to end on two instances with fleetd's fake node (./machine.ts): the agent
// asks over the link (`ask_lead`), its lead is woken with the question, the agent ends its turn as it is told to, the
// lead answers with `message_agent`, and the agent's own thread goes on with the answer, which answers the question.
// No `claude` runs, and the clock is the test's.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { taskWaitingLines } from "fleetd/hub/tasks/render";
import type { SessionCall, SessionSummary } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { askedAt, asking } from "../../src/tasks/calls/question.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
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
afterAll(() => stopTeamsCluster(teams, db, one, two));

/** The due jobs on `via`, the jobs those add, and every start and stop they set off. */
const work = (via: Instance) => settleTasks(via);

/** A node with project p1 on `main` that starts each session it is asked for, and each run a message sends. */
const agent = () => launchAgent({ send: true, release: true });

test("an agent asks, ends its turn as told, its lead answers with message_agent, and its thread goes on with the answer", async () => {
  const t = await fresh(db, "asks", [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  // The order has its brief, so the machine coming online starts no lead for it; the lead's session is a row.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t.id}, true)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox', 'p1', 'th-lead', '', 1)`;
  });
  const node = agent();
  const m = await online(t, 0, node.answer);
  const said = (n: number) => until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === n, `${n} thread events`);
  const task = async () => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = 1`)[0]?.data as Task;
  const question = (via: Instance) => via.service.db.transaction(t.id, (tx) => Promise.all([asking(tx, "T1"), askedAt(tx, "T1")]));

  // The task runs on the machine instance one holds, started through two.
  await until(async () => (await two.service.db.transaction(t.id, (tx) => tx`select 1 from machine_links where machine_id = 'devbox' and connection_id is not null`)).length > 0, "linked");
  const created = await starts(two.service).create(t.id, { ...order, title: "Build the till", kind: "write", prompt: "Build the till." });
  await until(async () => (await starts(two.service).start(t.id, created.taskId))?.state === "running", "T1 running");
  const launch = m.calls.find((call) => call.op === "launch") as { sessionId: string; runId: string };
  await said(1);
  await work(two);

  // Its agent asks over the link, from its worktree.
  m.node.send({ t: "lead_call", id: "q1", cwd: "/home/n/worktrees/t1", threadId: launch.sessionId, call: { op: "ask_lead", question: "Which table holds the orders?" } });
  const asked = (await m.node.next((f) => f.t === "lead_result" && f.id === "q1")) as { result?: { next?: string; questionId: string } };
  expect(asked.result?.next).toContain("end your turn with what you have: the answer continues this thread");
  const questionId = asked.result!.questionId;
  expect(questionId).toBeString();
  const wakes = await db.admin<{ trigger: { line: string; text: string } }[]>`select trigger from lead_triggers where team_id = ${t.id} order by n`;
  expect(wakes.map((w) => w.trigger)).toContainEqual({ kind: "line", line: "task_waiting", workstreamId: order.workstreamId, text: `${taskWaitingLines("T1", "Build the till", "Which table holds the orders?")}\nAnswer with message_agent, answerTo: ${questionId}.` } as never);
  expect(await question(two)).toEqual([true, clock.now()]);

  // It ends its turn: the task is done, no longer waiting, and its question still open.
  node.say(m, completed(launch.sessionId, launch.runId));
  await said(2);
  await work(two);
  expect(await task()).toMatchObject({ state: "done", attempt: 1 });
  expect(await question(one)).toEqual([false, clock.now()]);

  // The lead answers with message_agent, over its own session's link.
  m.node.send({ t: "lead_call", id: "a1", cwd: "/work/p1", threadId: "th-lead", call: { op: "task_message", taskId: "T1", answerTo: questionId, message: "The orders table, in the shop schema." } });
  const answered = (await m.node.next((f) => f.t === "lead_result" && f.id === "a1")) as { result?: { next?: string }; error?: { message: string } };
  expect(answered.error).toBeUndefined();
  expect(answered.result?.next).toContain("queued until T1 starts");
  await work(two);
  await work(one);

  // The agent's own thread goes on with the answer: one message to the same session, no new launch.
  await until(async () => m.calls.some((call) => call.op === "send"), "the answer sent");
  const sends = m.calls.flatMap((call) => (call.op === "send" ? [call] : []));
  expect(sends).toHaveLength(1);
  expect(sends[0]?.sessionId).toBe(launch.sessionId);
  expect(sends[0]?.text).toContain("The orders table, in the shop schema.");
  expect(m.calls.filter((call) => call.op === "launch")).toHaveLength(1);
  expect(await task()).toMatchObject({ state: "running", attempt: 2, threadRef: { threadId: launch.sessionId } });
  // Neither the transport response nor a running summary answers it. Replay just the final receipt first.
  expect(await question(two)).toEqual([false, clock.now()]);
  const sent = sends[0]!;
  const receipt = { type: "steer", sessionId: sent.sessionId, runId: sent.runId, steerId: sent.steer!.id, at: new Date(clock.now()).toISOString() } as const;
  m.say(5, { ...receipt, stage: "acknowledged" });
  m.say(6, { ...receipt, stage: "delivered" });
  m.say(7, { ...receipt, stage: "acknowledged" });
  await until(async () => (await question(two))[1] === undefined, "the receipt answered it");
  expect(await question(two)).toEqual([false, undefined]);
  await work(two);
  expect(m.calls.filter((call) => call.op === "send")).toHaveLength(1);
  expect((await t.events()).filter((e) => e.startsWith("steer.acknowledged"))).toHaveLength(1);
  m.node.close();
});
