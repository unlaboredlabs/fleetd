import { afterAll, beforeAll, expect, test } from "bun:test";
import { database, instance, jobsUntil, project, type TestDb, team } from "../harness.ts";
import type { HubEvent } from "fleetd/contracts";
import { getEntry } from "fleetd/hub/prompts/entry";
import { isoMs } from "fleetd/hub/store/time";
import { addJob, append, type Run } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { sendRunId } from "../../src/tasks/executor/run_id.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { change } from "../../src/tasks/slots.ts";
import { FOLLOW, RETRY } from "../../src/tasks/tasks.ts";
import { read } from "../../src/tasks/usage/state.ts";
import { hold, limitHit, tick } from "../../src/tasks/usage/usage.ts";
import { starts } from "../../src/tasks/launch.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
let now = START;
const clock = { now: () => now };
const MIN = 60_000;
const CONTINUE = getEntry("usage.continue")?.default.trim() ?? "";

let db: TestDb;
let one: Instance;
let two: Instance;
/** Every message the node was sent: its team, thread, words and the request it answers. */
const sent: { team: string; thread: string; message: string; id: string }[] = [];

beforeAll(async () => {
  db = await database();
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  for (const i of [one, two]) {
    executors(i.service).callPatient = async (teamId, machine, _op, call) => {
      if (call.op !== "send") throw new Error(call.op);
      sent.push({ team: teamId, thread: `${machine}/${call.sessionId}`, message: call.text.trim(), id: call.runId });
      return { kind: "sent", runId: call.runId, queued: false };
    };
  }
});
afterAll(async () => {
  await Promise.all([one.stop(), two.stop()]);
  await db.drop();
});

/** A team with machine m1, project p1 and two write tasks running on m1, on threads t1 and t2. */
async function fresh(name: string) {
  const id = await team(db, name);
  const order = await project(db, id, "m1", "p1");
  const as = <T>(work: (tx: Bun.SQL) => Promise<T>) =>
    db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${id}, true)`;
      return await work(tx as unknown as Bun.SQL);
    });
  await as(async (tx) => {
    await tx`insert into machines (machine_id, data) values ('m1', ${{ machineId: "m1", name: "m1" }}::jsonb)`;
    await tx`insert into slot_machine_caps (machine_id, name, auto, why) values ('m1', 'm1', 4, 'test')`;
    await tx`insert into slot_shares (machine_id, project_id, share) values ('m1', 'p1', 1)`;
    for (const i of [1, 2]) {
      const task = { taskId: `T${i}`, title: `Task ${i}`, attempt: 1, createdAt: isoMs(now), kind: "write", state: "running", ...order, threadRef: { machineId: "m1", threadId: `t${i}` } };
      await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (${i}, 'm1', 'p1', ${order.workstreamId}, 'running', ${`t${i}`}, ${task}::jsonb)`;
    }
  });
  const run = <T>(on: Instance, work: (run: Run) => Promise<T>) => on.service.db.transaction(id, (tx) => work({ tx, team: id, clock, service: on.service }));
  return {
    id,
    run,
    /** The machine linked to instance one, as the link writes it. */
    link: () =>
      as(async (tx) => {
        const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', 'm1') returning connection_id`;
        await tx`insert into machine_links (machine_id, connection_id, link_id, live_link, live_since_ms, seen_ms, runner) values ('m1', ${c?.connection_id ?? null}, 1, 1, ${now}, ${now}, '{}'::jsonb)
          on conflict (team_id, machine_id) do update set connection_id = excluded.connection_id`;
      }),
    /** The executor's part: thread.usage_limited appended, and limitHit in the same transaction. */
    limited: (on: Instance, threadId: string, resumeAt?: string) =>
      run(on, async (r) => {
        const data = resumeAt ? { usageClass: "rate_limit", resumeAt } : { usageClass: "pool_exhausted", proxy: true, model: "gemini-4-neon" };
        const event = { at: isoMs(now), type: "thread.usage_limited", machineId: "m1", threadId, summary: `${threadId} hit a limit`, data } as const;
        await append(r.tx, clock, event);
        await limitHit(r, "m1", threadId, { ...event, seq: 0 } as HubEvent);
        await addJob(r.tx, FOLLOW, {});
      }),
    hold: (on: Instance, threadId: string) => run(on, (r) => hold(r.tx, clock, { machineId: "m1", threadId })),
    tick: (on: Instance, at: string) => run(on, (r) => tick(r, at)),
    settle: () => jobsUntil(db, [one, two], [FOLLOW, RETRY, "tasks.queue_%"], () => Promise.all([one, two].map(on => retriesSettled(on.service)))),
    finish: () => run(one, async r => {
      await append(r.tx, clock, { type: "thread.completed", at: isoMs(now), machineId: "m1", threadId: "t1", summary: "Done", data: { runId: park("t1") } });
      await addJob(r.tx, FOLLOW, {});
    }),
    sent: () => sent.filter((s) => s.team === id).map((s) => [s.thread, s.message, s.id]),
    queued: async () => (await db.admin<{ thread_id: string }[]>`select thread_id from tasks where team_id = ${id} and state = 'queued' order by n`).map((r) => r.thread_id),
  };
}

const park = (threadId: string) => sendRunId({ machineId: "m1", threadId }, `fleetd-usage:m1/${threadId}:${START}`);

test("two instances resuming parked agents take one bot slot and continue each once", async () => {
  now = START;
  const t = await fresh("linked");
  const other = await fresh("other");
  await t.link();
  await other.link();
  const reset = isoMs(START + 30 * MIN);
  await t.limited(one, "t1", reset);
  await t.limited(two, "t2", reset);
  await other.limited(one, "t1", reset);
  await t.settle();
  expect(await t.hold(two, "t1")).toBe("usage: paused until Tue 07:30 UTC (rate limit on m1's login)");

  // At the reset both instances tick, and both run the queue: one message a thread reaches the node.
  now = START + 30 * MIN;
  await Promise.all([t.tick(one, reset), t.tick(two, reset)]);
  await t.settle();
  expect(t.sent()).toEqual([["m1/t1", CONTINUE, park("t1")]]);
  expect(await t.queued()).toEqual(["t2"]);
  await t.finish();
  await t.settle();
  expect(t.sent()).toEqual([
    ["m1/t1", CONTINUE, park("t1")],
    ["m1/t2", CONTINUE, park("t2")],
  ]);
  expect(await t.queued()).toEqual([]);
  expect(await t.hold(one, "t1")).toBeUndefined();

  // A tick again finds nobody parked; the other team's thread, parked alone, is still its own and was sent nothing.
  await t.tick(two, reset);
  await t.settle();
  expect(t.sent()).toHaveLength(2);
  expect(other.sent()).toEqual([]);
  expect(await other.queued()).toEqual([]);
});

test("two workers retry a pool outage up to ten minutes, carrying a pending message only once", async () => {
  now = START;
  const bot = await fresh("pool");
  await bot.link();
  await db.admin`update tasks set pending_message = 'Keep the tests' where team_id = ${bot.id} and n = 1`;
  const target = { machineId: "m1", threadId: "t1" };
  let delay = 0;
  for (let attempt = 1; attempt <= 5; attempt++) {
    await bot.limited(one, target.threadId);
    await bot.settle();
    const due = await bot.run(two, async ({ tx }) => (await read(tx)).parked(target)!.checkAt!);
    const before = now;
    now = Date.parse(due);
    expect(now - before).toBeGreaterThan(delay);
    delay = now - before;
    await Promise.all([bot.tick(one, due), bot.tick(two, due)]);
    await bot.settle();
    expect(bot.sent()).toHaveLength(attempt);
    expect(bot.sent().at(-1)).toEqual(["m1/t1", expect.stringContaining(CONTINUE), sendRunId(target, `fleetd-usage:m1/t1:${before}`)]);
  }
  expect(now - START).toBeWithin(10 * MIN, 10 * MIN + 5_001);
  expect(bot.sent().flat().join(" ").match(/Keep the tests/g)).toHaveLength(1);
});

test("the breaker probe waits for a slot, then runs while the other task remains parked", async () => {
  now = START;
  const bot = await fresh("probe");
  await bot.link();
  const grant = await bot.run(one, ({ tx }) => change(tx, clock, board => [board.acquire("T3", { machineId: "m1", projectId: "p1" }, "work"), false]));
  expect(grant.granted).toBe(true);
  await bot.limited(one, "t1");
  await bot.limited(two, "t2");
  now += 2 * MIN;
  await bot.tick(one, isoMs(now));
  await bot.settle();
  expect(bot.sent()).toEqual([]);
  expect(await bot.queued()).toEqual(["t1"]);
  now += 20 * MIN;
  await bot.tick(two, isoMs(now));
  await bot.settle();
  expect(await bot.queued()).toEqual(["t1"]);
  await starts(two.service).release(bot.id, "T3");
  await bot.settle();
  expect(bot.sent()).toEqual([["m1/t1", CONTINUE, park("t1")]]);
  expect(await bot.hold(two, "t2")).toBeDefined();
  await bot.finish();
  now += 10 * MIN;
  await bot.tick(two, isoMs(now));
  await bot.settle();
  expect(bot.sent().at(1)).toEqual(["m1/t2", CONTINUE, park("t2")]);
});
