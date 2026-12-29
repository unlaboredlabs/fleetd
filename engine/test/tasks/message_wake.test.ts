// Another agent's message to a done agent of an open order wakes it, 15 s after the first message and no sooner
// than 2 min after its last such wake, with every message sent by then, a wait of its own (wait_ci, or a Monitor that
// may still fire) left armed. One that failed, or a review that waits on nothing, isn't woken; one of a closed order is
// refused. The due wake is a column of the task's row that
// the team's `tasks.message_wakes` job sweeps, on either instance. The write queue's sender and the tasks area's
// start are fakes that record what they were asked (no node, no `claude`).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Instance } from "../../src/instance.ts";
import { agentMessage } from "../../src/leads/dm.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { follower } from "../../src/tasks/follow.ts";
import { starts } from "../../src/tasks/launch.ts";
import { LEAD_CALLS } from "../../src/tasks/lead_calls.ts";
import { MESSAGE_WAKES, WAKE_BATCH_MS, WAKE_GAP_MS } from "../../src/tasks/message_wake.ts";
import { sender } from "../../src/tasks/queue/queue.ts";
import { database, instance, project, type TestDb, team, stopCluster, startTeamPair } from "../harness.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
const clock = { ms: START, now: () => clock.ms };
const P1 = { machineId: "m1", projectId: "p1" };
const RUN = "https://github.com/acme/shop/actions/runs/42";

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let order: string;
const started: string[] = [];

/** A task of the order, as the tasks area's row has it. */
async function task(n: number, state: Task["state"], kind: Task["kind"] = "write"): Promise<void> {
  const data = { taskId: `T${n}`, kind, state, title: `Task ${n}`, attempt: 1, projectRef: P1, workstreamId: order, threadRef: { machineId: "m1", threadId: `t${n}` } };
  await db.admin`insert into tasks (team_id, n, machine_id, project_id, workstream_id, state, thread_id, data) values (${a}, ${n}, 'm1', 'p1', ${order}, ${state}, ${`t${n}`}, ${data}::jsonb)`;
}
const ciWait = (n: number) => db.admin`insert into ci_waits (team_id, task_id, url, created_ms) values (${a}, ${`T${n}`}, ${RUN}, ${START})`;
/** Its thread's summary says a Monitor may still fire, as the node's (or a hosted session's) does. */
const monitor = (n: number, until: number) =>
  db.admin`insert into threads (team_id, machine_id, thread_id, project_id, last_progress_at, data)
    values (${a}, 'm1', ${`t${n}`}, 'p1', '', ${{ status: "idle", watchingUntil: new Date(until).toISOString(), watching: ["Final QA run finishes"] }}::jsonb)`;

const row = async (n: number) =>
  (
    await db.admin<{ state: string; attempt: number; pending: string | null; due: string | null; woke: string | null }[]>`
      select state, (data ->> 'attempt')::int as attempt, pending_message as pending, wake_due_ms as due, woke_ms as woke from tasks where team_id = ${a} and n = ${n}`
  )[0];
const lead = (taskId: string): LeadCaller => ({ projectRef: P1, by: "lead:m1/p1", agent: { kind: "task", taskId } });
type Sent = { messageId: string; to: { taskId: string; outcome: string; detail?: string }[]; next: string };
const message = (to: string[], text: string, from = "T1") => agentMessage(one.service, a, lead(from), { op: "agent_message", to, text } as never) as Promise<Sent>;

/** The team's wake sweeps, as both instances' jobs rounds run them once the job is due by the database's time. */
async function sweep(): Promise<void> {
  await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${a} and kind = ${MESSAGE_WAKES} and leased_until is null`;
  let round = 0;
  while ((await Promise.all([one.jobs(), two.jobs()])).some((n) => n > 0)) if (++round >= 50) throw new Error("jobs still due after 50 rounds");
}

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  for (const inst of [one, two]) {
    sender(inst.service).send = async (_service, _team, _r, _message, clientRequestId) => ({ runId: `run-${clientRequestId}` });
    starts(inst.service).start = async (_team, taskId) => {
      started.push(taskId);
      return undefined;
    };
  }
  order = (await project(db, a, "m1", "p1", "Ship the cloud")).workstreamId;
  await task(1, "running");
  await task(2, "done");
  await ciWait(2);
  await task(3, "done");
  await monitor(3, START + 20 * 60_000);
  await task(4, "done");
  await task(5, "done");
  await ciWait(5);
  await task(6, "done");
  await ciWait(6);
  await task(7, "failed");
  await ciWait(7);
  await task(8, "done", "review");
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => {
  started.length = 0;
  clock.ms = START;
});

test("a peer cannot steer an independent reviewer or restart it by answering a pending ask", async () => {
  await task(9, "done", "review");
  await task(10, "running", "review");
  await db.admin`update tasks set asked_ms = ${START} where team_id = ${a} and n = 9`;
  await db.admin`insert into review_tasks (team_id, change_id, task_id, patch_id, role) values
    (${a}, 'X1', 'T9', 'patch', 'reviewer'), (${a}, 'X1', 'T10', 'patch', 'panel')`;
  const out = await message(["T9", "T10"], "I think the change is fine.");
  expect(out.to.map((r) => r.outcome)).toEqual(["refused", "refused"]);
  await expect(message(["T1"], "What did you find?", "T10")).rejects.toThrow("independently");
  expect(await row(9)).toMatchObject({ state: "done", attempt: 1, pending: null, due: null });
  expect(started).toEqual([]);
});

test("stop_agent on a finished agent prevents even another instance's message from waking it", async () => {
  for (const number of [11, 12, 13, 14]) await task(number, "done");
  await monitor(11, START + 60_000);
  await ciWait(12);
  await message(["T13"], "A wake already due");
  await monitor(14, START - 1000);
  const executor = executors(two.service);
  const original = executor.call;
  const stops: string[] = [];
  executor.call = async (_team, _machine, _op, call) => {
    if (call.op !== "stop") throw new Error(call.op);
    stops.push(call.sessionId);
    return { kind: "done" };
  };
  try {
    for (const number of [11, 12, 13, 14]) {
      const taskId = `T${number}`;
      const answer = await LEAD_CALLS.task_cancel!(two.service, a, { ...lead(taskId), agent: { kind: "lead" } }, { taskId });
      const sent = await message([taskId], "The checks passed");
      expect(sent.to[0]?.outcome).toBe("refused");
      expect(answer.next).toContain("stopped for good");
      expect(await row(number)).toMatchObject({ state: "cancelled", attempt: 1, pending: null, due: null });
    }
  } finally {
    executor.call = original;
  }
  expect(stops).toEqual(["t11", "t14"]);
  expect(await db.admin`select 1 from ci_waits where team_id = ${a} and task_id = 'T12'`).toHaveLength(0);
  clock.ms += WAKE_BATCH_MS;
  await sweep();
  expect(started).toEqual([]);
});

for (const [number, race] of [[15, "peer wake"], [16, "Monitor start"], [17, "Monitor start and end"], [18, "peer wake before refusal"]] as const) {
  test(`a ${race} during stop_agent cannot restart the writer or lose its PR`, async () => {
    const taskId = `T${number}`;
    const at = new Date(START).toISOString();
    const result = { status: "done", tail: "opened PR", at, prUrl: "https://github.com/acme/shop/pull/42" };
    await task(number, "done");
    await monitor(number, START + 60_000);
    await db.admin`update tasks set data = data || ${{ branch: "work", endedAt: at, result }}::jsonb, ended_at = ${at} where team_id = ${a} and n = ${number}`;
    const peer = race === "peer wake" || race === "peer wake before refusal";
    if (peer) await message([taskId], "Here is the follow-up");
    clock.ms += WAKE_BATCH_MS - 100;
    const executor = executors(two.service);
    const original = executor.call;
    executor.call = async (_team, _machine, _op, call) => {
      if (call.op !== "stop") throw new Error(call.op);
      clock.ms += 101;
      if (peer) {
        await sweep();
        if (race === "peer wake before refusal") throw new Error("stop refused");
      } else {
        const event = { at, ...P1, threadId: call.sessionId, summary: "Monitor wake", data: { runId: "wake" } };
        await one.service.db.transaction(a, async (tx) => {
          await follower(clock).apply(tx, { ...event, type: "thread.started", seq: 1 });
          if (race === "Monitor start and end") await follower(clock).apply(tx, { ...event, type: "thread.interrupted", seq: 2 });
        });
        expect((await row(number))?.state).toBe(race === "Monitor start" ? "running" : "cancelled");
      }
      return { kind: "done" };
    };
    try {
      const stopping = LEAD_CALLS.task_cancel!(two.service, a, { ...lead(taskId), agent: { kind: "lead" } }, { taskId });
      if (race === "peer wake before refusal") {
        await expect(stopping).rejects.toThrow("stop refused");
        expect(started).toEqual([]);
        clock.ms += WAKE_BATCH_MS;
        await sweep();
        expect(started).toEqual([taskId]);
        return;
      }
      const answer = await stopping;
      expect(started).toEqual([]);
      expect(answer.task).toMatchObject({ state: "cancelled", attempt: 1, branch: "work", result: { ...result, status: "cancelled" } });
      expect(await row(number)).toMatchObject({ state: "cancelled", pending: null, due: null });
    } finally {
      executor.call = original;
    }
  });
}

test("a done writer that waits on nothing is woken too, at most once a gap; one that failed or a review that filed its verdict isn't, and a closed order's is refused", async () => {
  const out = await message(["T4", "T7", "T8"], "Rebased on #9.");
  expect(out.to).toMatchObject([
    { taskId: "T4", outcome: "woke", detail: "T4 has finished: this wakes it within 15 s, together with what else is sent to it by then" },
    { taskId: "T7", outcome: "not_woken", detail: "T7 has failed and isn't woken by agents: it gets this only if its lead continues it" },
    { taskId: "T8", outcome: "not_woken", detail: "T8 has finished its review and isn't woken by agents: it gets this only if its lead continues it" },
  ]);
  expect(out.next).toContain("If you need T7 now, ask your lead with ask_lead.");
  expect(await row(4)).toMatchObject({ state: "done", due: String(START + WAKE_BATCH_MS) });
  expect([(await row(7))?.due, (await row(8))?.due]).toEqual([null, null]);
  clock.ms = START + WAKE_BATCH_MS;
  await sweep();
  expect(started).toEqual(["T4"]);
  expect(await row(4)).toMatchObject({ state: "queued", attempt: 2, pending: expect.stringContaining("Rebased on #9."), due: null, woke: String(START + WAKE_BATCH_MS) });
  // Done again at once: its next wake waits out the gap since the last one, so two agents can't ping-pong faster.
  await db.admin`update tasks set state = 'done', data = jsonb_set(data, '{state}', '"done"'), pending_message = null where team_id = ${a} and n = 4`;
  const again = await message(["T4"], "Thanks!");
  expect(again.to[0]).toMatchObject({ outcome: "woke", detail: `T4 has finished: this wakes it within ${WAKE_GAP_MS / 1000} s, together with what else is sent to it by then` });
  expect((await row(4))?.due).toBe(String(START + WAKE_BATCH_MS + WAKE_GAP_MS));
  // Its order closes: a message to it is refused, and the wake due finds it closed and starts nothing.
  await db.admin`update workstreams set state = 'done', data = jsonb_set(data, '{state}', '"done"') where team_id = ${a}`;
  const closed = await message(["T4"], "One more thing.");
  expect(closed.to[0]?.outcome).toBe("refused");
  clock.ms = START + WAKE_BATCH_MS + WAKE_GAP_MS;
  started.length = 0;
  await sweep();
  expect(started).toEqual([]);
  expect((await row(4))?.state).toBe("done");
});
