// The steer loop's tasks side, on two instances: a steer to a task that isn't running is held on its row and its next
// run takes it (the tasks area's hook, the same answer for the same request), a lead's message continues an ended task,
// and one agent's message to others goes to each as a steer, kept for agent_messages; a note to the bot wakes nobody,
// and its agents read it at the top of `agents`. The write queue's sender and the
// tasks area's start are fakes that record what they were asked (no node, no `claude`).
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { Steer, Task } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Instance } from "../../src/instance.ts";
import { agentMessagesCall } from "../../src/leads/dm.ts";
import { follow } from "../../src/leads/follow.ts";
import { sweep, taskMessage } from "../../src/leads/steer.ts";
import { askLead } from "../../src/tasks/calls/ask.ts";
import { cancel, requested, stop } from "../../src/tasks/cancel.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { starts } from "../../src/tasks/launch.ts";
import { sender, WriteError } from "../../src/tasks/queue/queue.ts";
import { endTold } from "../../src/tasks/quiet_end.ts";
import { stillUp, upTasks } from "../../src/tasks/still_up.ts";
import { locked, resumed, write } from "../../src/tasks/tasks.ts";
import { steers } from "../../src/tasks/steers.ts";
import { instance, key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair, asTeam, whole } from "../harness.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
const clock = { ms: START, now: () => clock.ms };
const P1 = { machineId: "m1", projectId: "p1" };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let person: Awaited<ReturnType<typeof mcpClient>>;
let order: string;
const sent: { message: string; steer?: string }[] = [];
const started: string[] = [];

const as = <T>(teamId: string, work: (tx: Bun.SQL) => Promise<T>): Promise<T> => asTeam(db, teamId, work);

/** A task of the order, as the tasks area's row has it. */
async function task(teamId: string, n: number, state: Task["state"], kind: Task["kind"] = "write"): Promise<void> {
  const data = { taskId: `T${n}`, kind, state, title: `Task ${n}`, attempt: 1, projectRef: P1, workstreamId: order, threadRef: { machineId: "m1", threadId: `t${n}` } };
  await as(teamId, (tx) => tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (${n}, 'm1', 'p1', ${order}, ${state}, ${`t${n}`}, ${data}::jsonb)`);
}

const row = (n: number) => db.admin<{ state: string; attempt: number; pending: string | null }[]>`
  select state, (data ->> 'attempt')::int as attempt, pending_message as pending from tasks where team_id = ${a} and n = ${n}`;
const steerOf = async (id: string) => (await db.admin<{ data: Steer; held: string }[]>`select data, held from steers where team_id = ${a} and n = ${Number(id.slice(1))}`)[0];
const lead = (agent: LeadCaller["agent"]): LeadCaller => ({ projectRef: P1, by: "lead:m1/p1", agent });

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  for (const inst of [one, two]) {
    sender(inst.service).send = async (_service, _team, _r, message, clientRequestId, opts) => {
      sent.push({ message, ...(opts.steer ? { steer: opts.steer } : {}) });
      return { runId: `run-${clientRequestId}` };
    };
    starts(inst.service).start = async (_team, taskId) => {
      started.push(taskId);
      return undefined;
    };
  }
  person = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true }));
  for (const teamId of [a, b]) order = (await project(db, teamId, "m1", "p1", "Ship the cloud")).workstreamId;
  // The machine is linked to instance one, as the link writes it.
  await as(a, async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', 'm1') returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner) values ('m1', ${c?.connection_id ?? null}, 1, 0, '{}'::jsonb)`;
  });
  await task(a, 1, "running");
  await task(a, 2, "queued");
  await task(a, 3, "done");
  await task(a, 4, "running");
  await task(a, 5, "done");
  await task(a, 6, "running");
  await task(a, 7, "running");
  await task(a, 8, "running", "review");
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => {
  clock.ms = START;
  sent.length = 0;
  started.length = 0;
});

test("a steer to a queued task is held on its row; its next run takes it, the same for the same request, and holds it again when the run never went out", async () => {
  const steer = await person.call<Steer>("steer_send", { target: { taskId: "T2" }, text: "Use the EU region.", clientRequestId: "r1" });
  expect(steer).toMatchObject({ stage: "queued", held: true, detail: "queued until T2 starts; it gets this with its next run" });
  expect(sent).toEqual([]);
  expect((await row(2))[0]?.pending).toContain("Use the EU region.");
  // The tasks area's start, on either instance, through the hook the leads area filled as the instance started.
  const thread = { machineId: "m1", threadId: "t2" };
  const take = (inst: Instance, request: string) => inst.service.db.transaction(a, (tx) => steers.takeHeld(tx, "T2", thread, request));
  const taken = await take(one, "resume-1");
  expect(taken).toEqual({ id: steer.id, riders: [] });
  expect(await take(two, "resume-1")).toEqual(taken);
  expect((await steerOf(steer.id))?.held).toBe("0");
  // The send failed: held again, and the next attempt's request takes it.
  await two.service.db.transaction(a, (tx) => steers.rehold(tx, steer.id));
  expect((await steerOf(steer.id))?.held).toBe("1");
  expect(await take(one, "resume-2")).toEqual({ id: steer.id, riders: [] });
  // That run was cut before it began: the steer is held again and its words go back to the task.
  const runId = (await steerOf(steer.id))?.data.runId as string;
  const words = await one.service.db.transaction(a, (tx) => steers.holdUnrun(tx, "T2", runId));
  expect(words).toHaveLength(1);
  expect(await two.service.db.transaction(a, (tx) => steers.holdUnrun(tx, "T2", runId))).toEqual([]);
  expect(words[0]).toContain("Use the EU region.");
  expect((await steerOf(steer.id))?.data).toMatchObject({ stage: "queued", held: true, detail: "its run never began; it goes again with T2's resumed run" });
});

test("another team sees none of team a's agent messages, and its steers reach none of team a's tasks", async () => {
  expect(await agentMessagesCall(one.service, b, lead({ kind: "lead" }), { op: "agent_messages" } as never)).toMatchObject({ messages: [], total: 0 });
  await expect(taskMessage(two.service, b, lead({ kind: "lead" }), { taskId: "T2", message: "x" })).rejects.toThrow("No task T2.");
});

const ask = async (taskId: string, question = "Which region?") => (await askLead(one.service, a, lead({ kind: "task", taskId }), { question })).questionId as string;
const pending = async (n: number) => (await db.admin`select asked_ms, asking, reply_due from tasks where team_id = ${a} and n = ${n}`)[0];
const answer = async (taskId: string, answerTo?: string) => (await taskMessage(two.service, a, lead({ kind: "lead" }), { taskId, message: "EU.", answerTo })).steerId as string;

const waiting = (teamId: string, taskId: string) => one.service.db.transaction(teamId, async (tx) => {
  const found = await upTasks(tx, undefined, 100, clock.now());
  return (await stillUp(tx, found, clock.now())).has(taskId);
});

for (const [num, kind] of [[12, "plain"], [13, "named"]] as const) {
  test(`a ${kind} lead reply observed after the turn ends leaves no older question keeping the agent up`, async () => {
    const taskId = `T${num}`;
    await task(a, num, "running");
    await ask(taskId);
    clock.ms++;
    const second = await ask(taskId, "Which schema?");
    clock.ms++;
    const steer = (await steerOf(await answer(taskId, kind === "named" ? second : undefined)))!.data;
    await one.jobs();
    await as(a, (tx) => tx`update tasks set state = 'done', data = data || '{"state":"done"}' where n = ${num}`);
    expect(await waiting(a, taskId)).toBe(false);
    expect((await pending(num))?.asked_ms).not.toBeNull();
    const at = new Date(clock.now()).toISOString();
    await one.service.db.transaction(a, async (tx) => executors(one.service).sinks.steer!(tx, "m1", {
      steerId: steer.id, sessionId: `t${num}`, runId: steer.runId, at,
      ...(kind === "named" ? { stage: "acknowledged" as const } : { stage: "delivered" as const, seenAt: at }),
    }));
    expect(await waiting(a, taskId)).toBe(false);
    expect(await pending(num)).toMatchObject({ asking: false, asked_ms: null, reply_due: true });
    expect(await as(a, (tx) => tx`select 1 from task_questions where task_id = ${taskId}`)).toHaveLength(0);
  });
}

test("answering the first ask by name leaves the second answerable", async () => {
  await task(a, 16, "running");
  const first = await ask("T16");
  clock.ms += 1000;
  const second = await ask("T16", "Which schema?");
  clock.ms += 1000;
  const steer = (await steerOf(await answer("T16", first)))!.data;
  await one.jobs();
  await as(a, (tx) => tx`update tasks set state = 'done', data = data || '{"state":"done"}' where n = 16`);
  expect(await waiting(a, "T16")).toBe(true);
  await one.service.db.transaction(a, async (tx) => executors(one.service).sinks.steer!(tx, "m1", {
    steerId: steer.id, sessionId: "t16", runId: steer.runId, stage: "acknowledged", at: new Date(clock.now()).toISOString(),
  }));
  expect(await pending(16)).toMatchObject({ asked_ms: String(START + 1000) });
  expect(await waiting(a, "T16")).toBe(true);
  expect(await answer("T16", second)).toBeString();
});

test("a delivered reply stays off the waiting list when a tool-only turn ends without Seen or an acknowledgement", async () => {
  await task(a, 19, "running");
  await ask("T19");
  clock.ms += 2000;
  const steer = (await steerOf(await answer("T19")))!.data;
  await one.jobs();
  await as(a, (tx) => tx`update tasks set state = 'done', data = data || '{"state":"done"}' where n = 19`);
  for (const stage of ["delivered", "unacknowledged"] as const) {
    await one.service.db.transaction(a, async (tx) => executors(one.service).sinks.steer!(tx, "m1", {
      steerId: steer.id, sessionId: "t19", runId: steer.runId, stage, at: new Date(clock.now()).toISOString(),
    }));
    expect((await steerOf(steer.id))?.data.stage).toBe(stage);
    expect(await waiting(a, "T19")).toBe(false);
  }
});

test("a completed turn with no reply still waits; a queued person reply hides the wait until withdrawn", async () => {
  await task(a, 17, "running");
  await ask("T17");
  await one.service.db.transaction(a, async (tx) => {
    const at = new Date(clock.now()).toISOString();
    const result = { status: "done" as const, tail: "Investigation completed. No further input needed.", at };
    const done: Task = { ...(await locked(tx, 17))!, state: "done", endedAt: at, result };
    await write(tx, done);
    await endTold(tx, clock, done, result, false, undefined);
  });
  expect(await waiting(a, "T17")).toBe(true);
  clock.ms++;
  const steer = await person.call<Steer>("steer_send", { target: { taskId: "T17" }, text: "EU.", clientRequestId: "held" });
  expect(steer.stage).toBe("queued");
  await as(a, (tx) => tx`update tasks set state = 'done', data = data || '{"state":"done"}' where n = 17`);
  expect(await waiting(a, "T17")).toBe(false);
  await person.call("steer_withdraw", { steerId: steer.id });
  expect(await waiting(a, "T17")).toBe(true);
});

test("a person's delayed reply clears only questions older than the original send, not its later launch or receipt", async () => {
  await task(a, 15, "running");
  await ask("T15");
  clock.ms++;
  const steer = await person.call<Steer>("steer_send", { target: { taskId: "T15" }, text: "EU.", clientRequestId: "late" });
  clock.ms++;
  const later = await ask("T15");
  clock.ms++;
  await one.jobs();
  await one.service.db.transaction(a, async (tx) => executors(one.service).sinks.steer!(tx, "m1", {
    steerId: steer.id, sessionId: "t15", runId: steer.runId, stage: "acknowledged", at: new Date(clock.now()).toISOString(),
  }));
  expect(await as(a, (tx) => tx`select question_id from task_questions where task_id = 'T15'`)).toEqual([{ question_id: later }]);
  expect(await pending(15)).toMatchObject({ asking: true, asked_ms: String(START + 2) });
  // A cancelled agent asks nothing any more.
  await as(a, (tx) => tx`update tasks set state = 'cancelled' where n = 15`);
  expect(await as(a, (tx) => tx`select 1 from task_questions where task_id = 'T15'`)).toHaveLength(0);
});

test("a refused write, a stale receipt and a withdrawn interrupt cannot answer the current question, even at the same clock tick", async () => {
  const first = await ask("T6");
  const refused = await answer("T6", first);
  const original = sender(one.service).send;
  sender(one.service).send = async () => { throw new WriteError("NodeRequestFailed", "not taken"); };
  try {
    await one.jobs();
  } finally {
    sender(one.service).send = original;
  }
  expect((await steerOf(refused))?.data.stage).toBe("failed");
  expect(await pending(6)).toMatchObject({ asking: true, asked_ms: String(START), reply_due: false });
  const second = await ask("T6");
  const old = await answer("T6", first);
  const fyi = await answer("T6");
  const interrupt = await person.call<Steer>("steer_send", { target: { taskId: "T6" }, text: "EU.", mode: "now", clientRequestId: "interrupt", answerTo: second });
  const current = await answer("T6", second);
  await two.jobs();
  const receive = async (steerId: string, stage: "withdrawn" | "delivered" | "acknowledged") => {
    const { runId } = (await steerOf(steerId))!.data;
    await two.service.db.transaction(a, async (tx) => {
      await executors(two.service).sinks.steer!(tx, "m1", { steerId, sessionId: "t6", runId, stage, at: new Date(START).toISOString() });
    });
  };
  const questions = async () => (await db.admin<{ question_id: string }[]>`select question_id from task_questions where team_id = ${a} and task_id = 'T6'`).map((r) => r.question_id).sort();
  await receive(fyi, "acknowledged");
  await receive(old, "delivered");
  expect(await questions()).toEqual([first, second].sort());
  await receive(old, "acknowledged");
  expect(await questions()).toEqual([second]);
  await receive(interrupt.id, "withdrawn");
  await receive(interrupt.id, "delivered");
  expect(await pending(6)).toMatchObject({ asking: true, asked_ms: String(START) });
  await receive(current, "acknowledged");
  expect(await pending(6)).toMatchObject({ asking: false, asked_ms: null });
  await ask("T6");
  await receive(current, "delivered");
  await receive(old, "acknowledged");
  expect(await pending(6)).toMatchObject({ asking: true, asked_ms: String(START) });
});

test("withdrawing one person's message cannot remove another sender's answer from the same queued write", async () => {
  await task(a, 9, "queued");
  const q = await ask("T9");
  await expect(answer("T7", q)).rejects.toThrow("not open for T7");
  const rider = await answer("T9", q);
  const human = await person.call<Steer>("steer_send", { target: { taskId: "T9" }, text: "Also this.", clientRequestId: "shared" });
  await one.service.db.transaction(a, async (tx) => {
    const [row] = await tx<{ data: Task }[]>`select data from tasks where n = 9 for update`;
    await resumed(tx, clock, row!.data);
  });
  expect(await person.call("steer_withdraw", { steerId: human.id })).toMatchObject({ refused: { message: expect.stringContaining("bundled") } });
  const [write] = await db.admin`select steer_riders, message from queued_writes where team_id = ${a} and steer_id = ${human.id}`;
  expect(write.steer_riders).toEqual([rider]);
  expect(write.message).toContain("EU.");
  expect(write.message).toContain("Also this.");
});

test("a linked OpenAI ACK without Seen waits for its own successful end, across restart and replay", async () => {
  await task(a, 11, "running");
  await as(a, (tx) => tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data)
    values ('m1', 't11', 'p1', '', ${{ model: "openai/gpt-6.3-astra", status: "running" }}::jsonb)`);
  const question = await ask("T11");
  const tag = async () => (await steerOf(await answer("T11", question)))!.data;
  const ack = (steer: Steer) => one.service.db.transaction(a, async (tx) => executors(one.service).sinks.steer!(tx, "m1", {
    steerId: steer.id, sessionId: "t11", runId: steer.runId, stage: "acknowledged", at: new Date(START).toISOString(), excerpt: "a streamed error",
  }));
  const end = async (runId: string, type: string, machineId = "m1", threadId = "t11") => {
    const event = { type, machineId, threadId, data: { runId } };
    await as(a, (tx) => tx`insert into events (type, machine_id, created_ms, data) values (${type}, ${machineId}, ${START}, ${event}::jsonb)`);
  };
  const check = () => whole(two.service.db, a, async (tx) => {
    await tx`insert into lead_follow (cursor) values (0) on conflict do nothing`;
    await follow({ tx, team: a, clock, service: two.service });
  });
  const failed = await tag();
  await ack(failed);
  await ack(failed);
  expect((await steerOf(failed.id))?.data.stage).toBe("queued");
  await end(failed.runId, "thread.completed", "m2");
  await end(failed.runId, "thread.completed", "m1", "other");
  await end("other", "thread.completed");
  await check();
  expect(await pending(11)).toMatchObject({ asking: true });
  await end(failed.runId, "thread.failed");
  await check();
  await ack(failed);
  expect((await steerOf(failed.id))?.data.stage).toBe("failed");
  const interrupted = await tag();
  await end(interrupted.runId, "thread.interrupted");
  await ack(interrupted);
  expect((await steerOf(interrupted.id))?.data.stage).toBe("failed");
  expect(await pending(11)).toMatchObject({ asking: true });
  const good = await tag();
  await ack(good);
  await as(a, (tx) => tx`update threads set data = '{}' where thread_id = 't11'`);
  await two.service.db.transaction(a, (tx) => sweep({ tx, team: a, clock, service: two.service }));
  expect(await pending(11)).toMatchObject({ asking: true });
  await end(good.runId, "thread.completed");
  const restarted = await instance(db, "restart", { clock });
  try {
    await restarted.service.db.transaction(a, (tx) => sweep({ tx, team: a, clock, service: restarted.service }));
  } finally {
    await restarted.stop();
  }
  expect((await steerOf(good.id))?.data.stage).toBe("acknowledged");
  expect(await pending(11)).toMatchObject({ asking: false, reply_due: true });
  const next = await ask("T11");
  await ack(good);
  await check();
  expect(await pending(11)).toMatchObject({ asking: true });
  await as(a, (tx) => tx`update threads set data = ${{ model: "openai/gpt-6.3-astra", status: "running" }}::jsonb where thread_id = 't11'`);
  const reverse = (await steerOf(await answer("T11", next)))!.data;
  await end(reverse.runId, "thread.completed");
  expect(await pending(11)).toMatchObject({ asking: true });
  await ack(reverse);
  expect(await pending(11)).toMatchObject({ asking: false });
  expect(await db.admin`select 1 from steers where team_id = ${a} and task_id = 'T11' and pending_ack is not null`).toHaveLength(0);
});

for (const [i, [when, steps]] of ([
  ["told so before the cancel", ["held", "cancel"]],
  ["told so after the cancel", ["cancel", "held"]],
  ["whose turn had begun", ["delivered", "held", "cancel"]],
  ["whose turn had begun, told so after the cancel", ["delivered", "cancel", "held"]],
] as const).entries())
  test(`a task cancelled while it waits to be resumed: the sender of a message its node holds for that run is told (${when})`, async () => {
    const taskId = `T${20 + i}`;
    await task(a, 20 + i, "running");
    const steer = await person.call<Steer>("steer_send", { target: { taskId }, text: "Use the EU region.", clientRequestId: `held-${i}` });
    await as(a, (tx) => tx`update tasks set state = 'queued', data = data || '{"state":"queued"}' where n = ${20 + i}`);
    const says = (more: object) => one.service.db.transaction(a, async (tx) =>
      executors(one.service).sinks.steer!(tx, "m1", { steerId: steer.id, sessionId: `t${20 + i}`, runId: steer.runId, at: new Date(START).toISOString(), ...more } as never));
    const step = {
      delivered: () => says({ stage: "delivered", how: "turn", seenAt: new Date(START).toISOString() }),
      held: () => says({ stage: "queued", heldForRecovery: true }),
      cancel: () => cancel(one.service, a, { projectRef: P1, by: "lead" }, taskId),
    };
    for (const name of steps) await step[name]();
    expect((await steerOf(steer.id))?.data).toMatchObject({ stage: "failed", detail: `${taskId} was cancelled.` });
  });

test("a message its node holds after its turn began is worked on with the next one: its receipts go on from there", async () => {
  await task(a, 24, "running");
  const steer = await person.call<Steer>("steer_send", { target: { taskId: "T24" }, text: "Use the EU region.", clientRequestId: "held-on" });
  const at = new Date(START).toISOString();
  const says = (more: object) => one.service.db.transaction(a, async (tx) =>
    executors(one.service).sinks.steer!(tx, "m1", { steerId: steer.id, sessionId: "t24", runId: steer.runId, at, ...more } as never));
  await says({ stage: "delivered", how: "turn", seenAt: at });
  await says({ stage: "queued", heldForRecovery: true });
  const held = (await steerOf(steer.id))!;
  expect(held).toMatchObject({ held: "0", data: { stage: "queued", held: true } });
  expect(held.data.deliveredAt).toBeUndefined();
  await says({ stage: "delivered", how: "joined", seenAt: at });
  await says({ stage: "acknowledged", messageId: "m1", excerpt: "On it.", seenAt: at });
  const after = (await steerOf(steer.id))!.data;
  expect(after).toMatchObject({ stage: "acknowledged", how: "joined" });
  expect(after.held).toBeUndefined();
});

const stopTask = (taskId: string) => stop(one.service, a, { projectRef: P1, by: "lead" }, taskId);
const lines = async (id: string) => (await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers
  where team_id = ${a} and trigger ->> 'text' like ${`%${id}%`} order by n`).map(r => r.text);

async function waking(n: number, count = 1) {
  const taskId = `T${n}`;
  await task(a, n, "done");
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push(await answer(taskId));
  await one.service.db.transaction(a, async tx => {
    const t = (await locked(tx, n))!;
    expect(await steers.takeHeld(tx, taskId, t.threadRef!, "wake")).toEqual({ id: ids.at(-1)!, riders: ids.slice(0, -1) });
    await write(tx, { ...t, state: "running" });
  });
  const receipt = async (steerId: string, stage: "delivered" | "failed") => {
    const { runId } = (await steerOf(steerId))!.data;
    const at = new Date(clock.ms).toISOString();
    await two.service.db.transaction(a, async tx => executors(two.service).sinks.steer!(tx, "m1", {
      steerId, sessionId: `t${n}`, runId, at, stage, ...(stage === "delivered" ? { seenAt: at } : { reason: "it was stopped before the agent took it in" }),
    }));
  };
  return { taskId, ids, receipt };
}

test.each([1, 2])("stop during a start names all %i messages and tells the lead as receipts arrive", async count => {
  const { taskId, ids, receipt } = await waking(30 + count, count);
  using _stop = spyOn(executors(one.service), "call").mockResolvedValue({ kind: "done" });
  const out = await stopTask(taskId);
  for (const id of ids) {
    expect(out.next).toContain(id);
    expect(out.next).toContain("on the way");
    await receipt(id, "failed");
    await receipt(id, "failed");
    expect(await lines(id)).toEqual([expect.stringContaining("stopped before the agent took it in")]);
    expect((await steerOf(id))?.data.stage).toBe("failed");
  }
  expect(started).toEqual([taskId]);
});

test.each(["before", "after"])("the stop reply includes a receipt %s the follower records the cancellation", async when => {
  const n = when === "before" ? 33 : 36;
  const { taskId, ids, receipt } = await waking(n);
  const id = ids[0]!;
  using _stop = spyOn(executors(one.service), "call").mockImplementation(async () => {
    if (when === "before") await receipt(id, "failed");
    await two.service.db.transaction(a, async tx => expect(await requested(tx, clock, (await locked(tx, n))!)).toBe(true));
    if (when === "after") await receipt(id, "failed");
    return { kind: "done" };
  });
  const out = await stopTask(taskId);
  expect(out.next).toContain(id);
  expect(out.next).toContain("stopped before the agent took it in");
  expect(await lines(id)).toHaveLength(1);
});

test("no receipt a minute after stop means unknown even on a busy thread, and late proof corrects it once", async () => {
  const { taskId, ids, receipt } = await waking(34);
  const id = ids[0]!;
  await as(a, tx => tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 't34', 'p1', '', '{"status":"running"}')`);
  clock.ms += 180_000;
  using _stop = spyOn(executors(one.service), "call").mockResolvedValue({ kind: "done" });
  await stopTask(taskId);
  const check = () => two.service.db.transaction(a, tx => sweep({ tx, team: a, clock, service: two.service }));
  clock.ms += 59_999;
  await check();
  expect((await steerOf(id))?.data.stage).toBe("queued");
  clock.ms++;
  await check();
  await check();
  expect((await steerOf(id))?.data.detail).toContain("unknown");
  expect(await lines(id)).toEqual([expect.stringContaining("unknown")]);
  await receipt(id, "delivered");
  await receipt(id, "delivered");
  expect((await steerOf(id))?.data.stage).toBe("delivered");
  expect((await lines(id)).at(-1)).toContain(`${id} reached ${taskId}`);
  expect(await lines(id)).toHaveLength(2);
  expect(started).toEqual([taskId]);
});

test("stop during recovery accepts a node's late delivery and a linked OpenAI reply after an unconfirmed start", async () => {
  const { taskId, ids, receipt } = await waking(38, 2);
  const delayed = ids[0]!, replying = ids[1]!;
  await as(a, tx => tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data)
    values ('m1', 't38', 'p1', '', '{"status":"running","model":"openai/gpt-6.3-astra"}')`);
  const runId = (await steerOf(replying))!.data.runId;
  const at = new Date(clock.ms).toISOString();
  const says = (steerId: string, stage: "queued" | "delivered" | "acknowledged") =>
    two.service.db.transaction(a, async tx => executors(two.service).sinks.steer!(tx, "m1", {
      steerId, sessionId: "t38", runId, at, stage, ...(stage === "queued" ? { heldForRecovery: true } : {}),
    }));
  for (const id of ids) await says(id, "queued");
  await says(replying, "delivered");
  expect(await steerOf(replying)).toMatchObject({ held: "0", data: { held: true, stage: "queued" } });
  using _stop = spyOn(executors(one.service), "call").mockResolvedValue({ kind: "done" });
  expect((await stopTask(taskId)).next).toContain(`${delayed}, ${replying} were still on the way`);
  await says(replying, "acknowledged");
  expect((await steerOf(replying))?.data.stage).toBe("acknowledged");
  clock.ms += 60_000;
  await two.service.db.transaction(a, tx => sweep({ tx, team: a, clock, service: two.service }));
  const timedOut = (await steerOf(delayed))!.data;
  expect(timedOut.detail).toContain("unknown");
  expect(timedOut.held).toBeUndefined();
  await receipt(delayed, "delivered");
  expect((await steerOf(delayed))?.data.stage).toBe("delivered");
});

test("stop leaves delivered input alone and removes later writes before they go out", async () => {
  const { taskId, ids, receipt } = await waking(35);
  const first = ids[0]!;
  await receipt(first, "delivered");
  const second = await answer(taskId);
  using _stop = spyOn(executors(one.service), "call").mockResolvedValue({ kind: "done" });
  const out = await stopTask(taskId);
  expect(out.next).toContain(`${second} never reached ${taskId}`);
  expect(out.next).not.toContain(first);
  await receipt(first, "failed");
  expect((await steerOf(first))?.data.stage).toBe("delivered");
  expect((await steerOf(second))?.data.stage).toBe("failed");
  expect(await as(a, tx => tx`select 1 from queued_writes where steer_id = ${second}`)).toHaveLength(0);
});

test("a person's stop retires a write whose answer went missing without claiming it never arrived", async () => {
  await task(a, 37, "running");
  const taskId = "T37";
  const id = await answer(taskId);
  await as(a, tx => tx`update queued_writes set sent_ms = ${START} where steer_id = ${id}`);
  using _one = spyOn(executors(one.service), "call").mockResolvedValue({ kind: "done" });
  using _two = spyOn(executors(two.service), "call").mockResolvedValue({ kind: "done" });
  const out = await person.call<{ next: string }>("task_stop", { taskId });
  expect(out.next).toContain(`${id} was still on the way`);
  expect((await steerOf(id))?.data.stage).toBe("queued");
  expect(await as(a, tx => tx`select 1 from queued_writes where steer_id = ${id}`)).toHaveLength(0);
});
