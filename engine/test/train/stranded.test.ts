import { afterAll, beforeAll, expect } from "bun:test";
import type { Change, PrRow, Task } from "fleetd/contracts";
import { BACK_IDLE_MS } from "fleetd/hub/train/notes";
import type { Instance } from "../../src/instance.ts";
import { addJob, type Tx } from "../../src/area.ts";
import { FRESH_JOB, freshIfDue } from "../../src/leads/fresh.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { FLUSH_JOB, wakeLead } from "../../src/leads/lead_wakes.ts";
import { add } from "../../src/tasks/tasks.ts";
import { DEFAULT_TTL_MS, EXPIRY_JOB, machineBack, send } from "../../src/tasks/queue/queue.ts";
import { trainArea } from "../../src/train/area.ts";
import { TRAIN } from "../../src/train/deps.ts";
import { create, openOrderTasks } from "../../src/train/records.ts";
import { PASS_JOB, schedulePass } from "../../src/train/reviews.ts";
import { authorsOf, offered, pending, refused, shipping, STRANDED } from "../../src/train/stranded.ts";
import { UNSTARTED_MS } from "../../src/train/unstarted.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";
import { drain, ownTests, waiting } from "./standin.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
let teams = 0;
const { clock, ownTest } = ownTests(Date.UTC(2031, 4, 6), () => db, (name) => team(db, `${name}${++teams}`));
const head = "a".repeat(40);
const url = (number: number) => `https://github.com/acme/web/pull/${number}`;
const sent: string[] = [];
const held = new Set<number>();
let refuse = false;
let offline = false;
let requiredFailure = false;
const areas = AREAS.map((area) => area.name !== "train" ? area : trainArea({ ...TRAIN, github: {
  ...TRAIN.github, ...waiting,
  required: async () => ({ names: requiredFailure ? ["buildkite"] : [], complete: true }),
  checks: async () => ({ runs: [{ id: 1, name: "check", head_sha: head, status: "completed", conclusion: "success" }],
    statuses: requiredFailure ? [{ context: "buildkite", state: "failure" }] : [] }),
  pull: async (_service, _team, repo, number) => ({ number, state: "open", draft: false, merged: false, labels: held.has(number) ? [{ name: "hold" }] : [],
    head: { sha: head, ref: `branch-${number}`, repo: { full_name: repo } }, base: { ref: "main" } }),
} }));

async function host(name: string) {
  const server = await instance(db, name, { clock, areas });
  ports(server.service).starts = { ...STARTS, launch: async (_service, _team, _machine, input) => {
    sent.push(input.prompt);
    return "fresh-lead";
  } };
  ports(server.service).turns = {
    send: async (run, thread, message, request) => {
      if (refuse) throw new Error("refused by the host");
      if (offline) return await send({ tx: run.tx, clock }, thread, message, request);
      sent.push(message);
      return { queued: false };
    },
    usageHold: async () => undefined,
  };
  return server;
}

async function link(id: string) {
  await two.service.db.transaction(id, async (tx) => {
    const [connection] = await tx`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${two.id}, 'node', 'm1') returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner) values ('m1', ${connection!.connection_id}, 1, 0, '{}'::jsonb)`;
    await machineBack(tx, "m1");
  });
}

beforeAll(async () => {
  db = await database();
  one = await host("one");
  two = await host("two");
});
afterAll(() => stopCluster(db, one, two));

async function fixture(id: string) {
  sent.length = 0;
  held.clear();
  refuse = false;
  offline = false;
  requiredFailure = false;
  const order = await project(db, id, "m1", "p1");
  const at = new Date(clock.now()).toISOString();
  const writer = (props: Partial<Task>) => one.service.db.transaction(id, async (tx) => {
    const task = { ...await add(tx, clock, { ...order, kind: "write", title: "Write", prompt: "Write" }), ...props };
    await tx`update tasks set state = ${task.state}, data = ${task}::jsonb where 'T' || n = ${task.taskId}`;
    return task.taskId;
  });
  await one.service.db.transaction(id, async (tx) => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'lead', ${at}, 1)`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'lead', 'p1', '', ${{ status: "idle" }}::jsonb)`;
  });
  const block = async (number: number, taskId: string, props: Partial<Change> = {}) => one.service.db.transaction(id, async (tx) => {
    const change = await create(tx, { ...order, changeId: "", headSha: head, state: "needs_rebase", lastError: "conflicts with main",
      branch: `branch-${number}`, taskId, prNumber: number, prUrl: url(number), repo: "acme/web", reviews: [], createdAt: at, updatedAt: at, ...props });
    await schedulePass(tx, change, clock.now());
    return change;
  });
  const pass = async (kind = PASS_JOB) => {
    await db.admin`update jobs set due_at = now() where team_id = ${id} and kind = ${kind}`;
    await drain([one, two]);
  };
  const wait = (taskId: string, number: number) => db.admin`insert into ci_waits (team_id, task_id, url, created_ms, merged) values (${id}, ${taskId}, ${url(number)}, ${clock.now()}, 'waiting')`;
  const news = (workstreamId = order.workstreamId) => two.service.db.transaction(id, (tx) => wakeLead(tx, clock, order.projectRef,
    { kind: "line", line: "task_result", workstreamId, text: "A task finished" }));
  const notices = async () => (await db.admin<{ receipt: string | null }[]>`select state::jsonb ->> 'receipt' as receipt from train_waits
    where team_id = ${id} and kind = ${STRANDED} and since_ms <= ${clock.now() - BACK_IDLE_MS} order by change_id`).map((row) => row.receipt);
  return { order, writer, block, pass, wait, notices, news };
}

ownTest("a refused notice stays pending for independent, scoped delivery; only that operation and receipt rearm it", async ({ a, time }) => {
  const { order, writer, block, pass, news, notices } = await fixture(a);
  const taskId = await writer({ state: "done" });
  await block(1, taskId);
  time.ms += BACK_IDLE_MS;
  await pass();
  await news("W99");
  await news();
  await pass(FLUSH_JOB);
  expect(sent[0]).not.toContain("Recovery needed:");
  await news();
  refuse = true;
  await pass(FLUSH_JOB);
  expect(await notices()).toEqual([null]);
  refuse = false;
  await pass(FLUSH_JOB);
  expect(sent[1]).toContain("Recovery needed:");
  const [receipt] = await notices();
  const [input] = await db.admin<{ origin: unknown }[]>`select input::jsonb as origin from lead_run_inputs where team_id = ${a} and run_id = ${receipt!}`;
  expect(input?.origin).toEqual({ kind: "order", workstreamId: order.workstreamId });
  const refusal = (run: string, target: string) => two.service.db.transaction(a, (tx) => refused(tx, order.projectRef, time.ms, [run], { op: "task_message", taskId: target }));
  await refusal("another run", taskId);
  await refusal(receipt!, "T999");
  expect(await notices()).toEqual([receipt!]);
  await refusal(receipt!, taskId);
  await refusal(receipt!, taskId);
  expect(await notices()).toEqual([null]);
  await news();
  await pass(FLUSH_JOB);
  expect(sent[2]).toContain("Recovery needed:");
  await refusal(receipt!, taskId);
  expect(await notices()).not.toEqual([null]);
});

ownTest("live writers, accepted successors, other PR waits, timeouts, holds and stopped orders are not stranded", async ({ a, time }) => {
  const { writer, block, wait, pass, news } = await fixture(a);
  await block(1, await writer({ state: "running" }));
  await block(2, await writer({ state: "cancelled" }));
  await writer({ state: "queued", pr: url(2) });
  const done = await writer({ state: "done" });
  await wait(done, 99);
  await block(3, done);
  const failed = await writer({ state: "failed" });
  await block(4, failed, { state: "ci_failed", lastError: "CI timed out" });
  await block(5, failed);
  held.add(5);
  const asking = await writer({ state: "done" });
  await block(6, asking);
  await db.admin`update tasks set asked_ms = ${time.ms} where team_id = ${a} and 'T' || n = ${asking}`;
  const parent = await writer({ state: "done" });
  await block(7, parent);
  await writer({ state: "running", helperOf: parent });
  const checking = await writer({ state: "done" });
  await block(8, checking, { state: "ci_failed", lastError: "check" });
  await db.admin`insert into ci_waits (team_id, task_id, url, created_ms) values (${a}, ${checking}, ${url(8)}, ${time.ms})`;
  time.ms += BACK_IDLE_MS;
  await pass();
  await news();
  await pass(FLUSH_JOB);
  expect(sent[0]).not.toContain("Recovery needed:");
  held.clear();
  await pass();
  await news();
  await db.admin`update workstreams set state = 'stopped', data = data || '{"state":"stopped"}' where team_id = ${a}`;
  await pass(FLUSH_JOB);
  expect(sent[1]).not.toContain("Recovery needed:");
});

ownTest("a successful run cannot overrule a failing required commit status or rearm its receipt", async ({ a, time }) => {
  const { writer, block, pass, news, notices } = await fixture(a);
  requiredFailure = true;
  await block(1, await writer({ state: "failed" }), { state: "ci_failed", lastError: "buildkite" });
  time.ms += BACK_IDLE_MS;
  await pass();
  await news();
  await pass(FLUSH_JOB);
  expect(sent[0]).toContain("Recovery needed:");
  expect(sent[0]).not.toContain("same head now reports green");
  const before = await notices();
  time.ms += BACK_IDLE_MS;
  await pass();
  expect(await notices()).toEqual(before);
});

ownTest("a definitely undelivered queued wake goes back to pending, without starting another turn", async ({ a, time }) => {
  const { writer, block, pass, news, notices } = await fixture(a);
  await block(1, await writer({ state: "cancelled" }));
  time.ms += BACK_IDLE_MS;
  await pass();
  offline = true;
  await news();
  await pass(FLUSH_JOB);
  expect((await notices())[0]).toBeString();
  time.ms += DEFAULT_TTL_MS + 1;
  await pass(EXPIRY_JOB);
  expect(await notices()).toEqual([null]);
  expect(sent).toHaveLength(0);
  offline = false;
  await news();
  await pass(FLUSH_JOB);
  expect(sent[0]).toContain("Recovery needed:");
});

ownTest("publication transfers the claim even if the fresh worker dies before recording the wake", async ({ a, time }) => {
  const { order, writer, block, pass, notices } = await fixture(a);
  await block(1, await writer({ state: "cancelled" }));
  time.ms += BACK_IDLE_MS;
  await pass();
  await link(a);
  const lastProgressAt = new Date(time.ms - 7_200_000).toISOString();
  const { projectRef, workstreamId } = order;
  const { claim, text } = await one.service.db.transaction(a, async (tx) => {
    await tx`update threads set data = data || ${{ lastProgressAt }}::jsonb where thread_id = 'lead'`;
    const triggers = [{ kind: "line", line: "task_result", workstreamId, text: "A task finished" }];
    const claim = `fresh:${await addJob(tx, FRESH_JOB, { projectRef, triggers }, 3600)}`;
    const batch = await pending(tx, projectRef, time.ms, { order: workstreamId });
    await offered(tx, batch, claim);
    return { claim, text: batch[0]!.text };
  });
  await freshIfDue(one.service, a, projectRef, text, { kind: "order", workstreamId }, undefined, claim);
  const [launch] = await db.admin`select run_id from lead_run_inputs where team_id = ${a} and thread_id = 'fresh-lead'`;
  expect(await notices()).toEqual([launch!.run_id]);
  await pass(FRESH_JOB);
  expect(sent.filter((message) => message.includes("Recovery needed:"))).toHaveLength(1);
});

ownTest("only its active starter or own update can carry a personal order's notice", async ({ a, time }) => {
  const { order, writer, block, pass } = await fixture(a);
  await block(1, await writer({ state: "cancelled" }));
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'starter', 'Starter', 'member', ${time.ms})`;
  await db.admin`update workstreams set data = data || '{"startedBy":{"personId":"starter","name":"Starter"}}' where team_id = ${a}`;
  time.ms += BACK_IDLE_MS;
  await pass();
  const read = (personId: string) => two.service.db.transaction(a, (tx) => pending(tx, order.projectRef, time.ms, { personId }));
  expect(await read("other")).toHaveLength(0);
  expect(await read("starter")).toHaveLength(1);
  await db.admin`update people set removed_ms = ${time.ms} where team_id = ${a} and person_id = 'starter'`;
  expect(await read("starter")).toHaveLength(0);
});

/** A Change's possible writers as they were read before, one Change at a time. */
const authorsOfOne = (tx: Tx, change: Change) => {
  const named = Number(change.taskId?.slice(1) ?? 0);
  return tx<{ data: Task; watching: string | null; waiting: boolean }[]>`select t.data, th.data ->> 'watchingUntil' as watching,
    t.asked_ms is not null or exists (select 1 from tasks helper where helper.machine_id = t.machine_id and helper.project_id = t.project_id
      and helper.workstream_id = t.workstream_id and helper.state in ('running', 'idle', 'queued') and helper.data ->> 'helperOf' = 'T' || t.n) as waiting from (
      select n, machine_id, project_id, workstream_id, thread_id, asked_ms, data from tasks where n = ${named}
      union all
      select n, machine_id, project_id, workstream_id, thread_id, asked_ms, data from (${openOrderTasks(tx)}) candidates
      where n <> ${named} and state in ('running', 'idle', 'queued', 'done') and data ->> 'kind' = 'write' and lower(data ->> 'pr') = lower(${change.prUrl})
    ) t
    left join threads th on th.thread_id = t.thread_id and th.machine_id = t.data #>> '{threadRef,machineId}'
    where t.machine_id = ${change.projectRef.machineId} and t.project_id = ${change.projectRef.projectId}`;
};

ownTest("a page of held PRs says of each why it waits, as when asked for it alone, and reads the open orders' agents once", async ({ a, b, time }) => {
  const { writer, block, pass, wait } = await fixture(a);
  const other = await project(db, a, "m1", "p2");
  const changes = [
    await block(1, await writer({ state: "done" })),
    await block(2, await writer({ state: "cancelled" })),
    // Its agent waits for its lead's answer, that of the next one for a helper.
    await block(3, await writer({ state: "done" })),
    await block(4, await writer({ state: "done" })),
    // Another agent of an open order took this one over, its address in other letters.
    await block(5, await writer({ state: "failed" })),
    await block(6, await writer({ state: "done" }), { state: "ci_failed", lastError: "test failed" }),
    // One that names no agent, and one whose agent is another bot's.
    await block(7, ""),
    await block(8, await writer({ state: "done" })),
  ];
  const asks = changes[2]!.taskId!, helped = changes[3]!.taskId!;
  await db.admin`update tasks set asked_ms = 1 where team_id = ${a} and 'T' || n = ${asks}`;
  await writer({ state: "running", ...{ helperOf: helped } });
  await writer({ state: "running", pr: url(5).toUpperCase() });
  await writer({ state: "done", pr: url(6) });
  await wait(changes[5]!.taskId!, 99);
  await db.admin`update tasks set project_id = ${other.projectRef.projectId} where team_id = ${a} and 'T' || n = ${changes[7]!.taskId!}`;
  time.ms += BACK_IDLE_MS;
  await pass();

  const all = await one.service.db.transaction(a, async (tx) => {
    const many = await authorsOf(tx, changes);
    for (const change of changes) {
      const alone = [...await authorsOfOne(tx, change)].map((author) => ({ ...author }));
      expect(many.get(change.changeId) ?? []).toEqual(alone);
      expect([...(await authorsOf(tx, [change])).values()].flat()).toEqual(alone);
    }
    return many;
  });
  expect([...all.values()].flat().length).toBe(8);
  expect((await one.service.db.transaction(b, (tx) => authorsOf(tx, changes))).size).toBe(0);

  const page = async (of: Change[]) => {
    const rows = of.map((change) => ({ repo: change.repo, number: change.prNumber, state: "open", queue: { changeId: change.changeId, state: change.state }, review: { state: "none" } }) as unknown as PrRow);
    let read = 0;
    await one.service.db.transaction(a, async (tx) => {
      const counted = new Proxy(tx, { apply: (target, self, args) => { if (String(args[0]).includes("with open_orders")) read++; return Reflect.apply(target as never, self, args); } }) as Tx;
      await shipping(counted, time.ms, rows, new Map(of.map((change) => [`${change.repo}#${change.prNumber}`, change.headSha])));
    });
    return { reasons: rows.map((row) => row.queue!.reason), read };
  };
  const together = await page(changes);
  const alone = [];
  for (const change of changes) alone.push((await page([change])).reasons[0]);
  expect(together.reasons).toEqual(alone);
  expect(together.reasons.map((reason) => /; (.*) at a{12}/.exec(reason ?? "")?.[1])).toEqual([
    "writer finished without a push", "writer cancelled", undefined, undefined, undefined, undefined, "no writer on record", "no writer on record"]);
  expect(together.read).toBe(1);
});

ownTest("when the agent that should fix a PR hasn't started for five minutes its lead hears once why, and what to do; one at work is left alone", async ({ a, time }) => {
  const { writer, block, pass, news } = await fixture(a);
  const queued = await writer({ state: "queued", title: "Show the screen", queuedReason: "fleet cap: 40 of 40 running" });
  await block(1, queued);
  const starting = await writer({ state: "running", title: "Read the notes", threadRef: { machineId: "m1", threadId: "starting" } });
  await db.admin`insert into threads (team_id, machine_id, thread_id, project_id, last_progress_at, data, tracked) values (${a}, 'm1', 'starting', 'p1', '', '{"status":"running"}'::jsonb, '{"activeRunStarting":true}'::jsonb)`;
  await block(2, starting, { state: "ci_failed", lastError: "check" });
  await block(3, await writer({ state: "running" }));
  held.add(4);
  await block(4, queued);
  const told = async () => {
    await news();
    await pass(FLUSH_JOB);
    return sent.at(-1)!.split("\n").filter((line) => line.includes("nobody works on it"));
  };
  await pass();
  time.ms += UNSTARTED_MS - 1000;
  await pass();
  expect(await told()).toEqual([]);
  time.ms += 1000;
  await pass();
  await pass();
  const lines = await told();
  expect(lines).toHaveLength(2);
  expect(lines.find((line) => line.includes("#1"))).toContain(`it needs a rebase, and ${queued} "Show the screen", which has the message, hasn't started in 5 min. It goes on by itself once it starts. To go on sooner, start another agent with \`spawn_agent\` and this PR as \`pr\``);
  expect(lines.find((line) => line.includes("#1"))).toContain("It is queued: fleet cap: 40 of 40 running.");
  expect(lines.find((line) => line.includes("#2"))).toContain("its CI or merge failed");
  expect(lines.find((line) => line.includes("#2"))).toContain("its run hasn't begun on its machine");
  time.ms += UNSTARTED_MS;
  await pass();
  expect(await told()).toEqual([]);
});
