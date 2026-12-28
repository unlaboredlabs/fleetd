import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ProjectRef, TodoItem } from "fleetd/contracts";
import { STALLED_MS } from "fleetd/hub/leads/stalled_rules";
import { addJob } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { FLUSH_JOB, type Trigger, wakeLead } from "../../src/leads/lead_wakes.ts";
import { ports } from "../../src/leads/ports.ts";
import { wakeOrigin } from "../../src/leads/requester.ts";
import { checklistCall, read } from "../../src/orders/checklist.ts";
import { followUp } from "../../src/orders/follow_up.ts";
import { EXPIRY_JOB } from "../../src/tasks/queue/queue.ts";
import { start } from "../../src/tasks/sweep/every.ts";
import { SWEEP } from "../../src/tasks/sweep/sweep.ts";
import { database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";

const at = "2031-01-01T00:00:00.000Z";
const now = Date.parse(at) + STALLED_MS + 1;
const clock = { now: () => now };
let db: TestDb;
let one: Instance;
let two: Instance;
let tenant: string;
const sent: { thread: string; message: string; request: string }[] = [];
let hold: string | undefined;

beforeAll(async () => {
  db = await database();
  tenant = await team(db, "bench");
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  for (const host of [one, two]) {
    ports(host.service).turns = {
      usageHold: async () => hold,
      send: async (_run, thread, message, request) => {
        sent.push({ thread: thread.threadId, message, request });
        return { queued: false };
      },
    };
  }
});

afterAll(() => stopCluster(db, one, two));

async function approved(name: string) {
  const order = await project(db, tenant, "devbox", name);
  const brief = { goal: "Publish", why: "Requested", pointers: [], constraints: [], doneWhen: ["Verified"] };
  await one.service.db.transaction(tenant, async (tx) => {
    await tx`update workstreams set data = data || ${{ brief }}::jsonb where 'W' || n = ${order.workstreamId}`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation)
      values ('devbox', ${name}, ${name}, ${at}, 1) on conflict do nothing`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data)
      values ('devbox', ${name}, ${name}, ${at}, ${{ status: "idle" }}::jsonb) on conflict do nothing`;
  });
  return order;
}

const check = (ref: ProjectRef, time = now) => Promise.all([one, two].map((host) =>
  host.service.db.transaction(tenant, (tx) => followUp(tx, { now: () => time }, ref))));
const messages = (ref: ProjectRef) => sent.filter((row) => row.thread === ref.projectId);
async function flush() {
  await db.admin`update jobs set due_at = now() where team_id = ${tenant} and kind = ${FLUSH_JOB}`;
  await Promise.all([one.jobs(), two.jobs()]);
}

async function pending(ref: ProjectRef) {
  return two.service.db.transaction(tenant, async (tx) => (await tx<{ trigger: Trigger }[]>`
    select trigger from lead_triggers where machine_id = ${ref.machineId} and project_id = ${ref.projectId} and not quiet order by n`).map((row) => row.trigger));
}

test("the existing sweep brings back a briefed order even when a refused start left no agent row", async () => {
  const { projectRef, workstreamId } = await approved("unstarted");
  await one.service.db.transaction(tenant, (tx) => start(tx, SWEEP));
  for (let page = 0; page < 3; page++) await Promise.all([one.jobs(), two.jobs()]);
  const triggers = await pending(projectRef);
  expect(triggers).toHaveLength(1);
  expect(triggers[0]?.text).toContain(workstreamId);
  expect(wakeOrigin(triggers)).toEqual({ kind: "background" });
  expect(await db.admin`select 1 from tasks where team_id = ${tenant}`).toHaveLength(0);
  expect(await db.admin`select 1 from chat_messages where team_id = ${tenant}`).toHaveLength(0);
  await check(projectRef);
  expect(await pending(projectRef)).toHaveLength(1);
  await flush();
  expect(messages(projectRef)).toHaveLength(1);
  expect(messages(projectRef)[0]?.message).toContain("no agent started");
  await check(projectRef, now + STALLED_MS);
  expect(await pending(projectRef)).toHaveLength(0);
});

test("a failed handoff behind 50 newer orders stays visible while a sibling runs; real waits, stops and drafts stay quiet", async () => {
  const { projectRef, workstreamId } = await approved("busy");
  const states = ["queued", "running", "idle", "cancelled", "done", "done", "done"];
  const siblings: string[] = [];
  for (let index = 0; index < 11; index++) siblings.push((await approved("busy")).workstreamId);
  await one.service.db.transaction(tenant, async (tx) => {
    await tx`insert into workstreams (machine_id, project_id, state, data)
      select 'devbox', 'busy', 'open', '{}'::jsonb from generate_series(1, 50)`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, ended_at, data)
      values ('devbox', 'busy', ${workstreamId}, 'failed', ${at}, '{}')`;
    for (const [index, state] of states.entries()) {
      const threadRef = { machineId: "devbox", threadId: `sibling-${index}` };
      const [task] = await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, ended_at, data)
        values ('devbox', 'busy', ${siblings[index]!}, ${state}, ${threadRef.threadId}, ${at}, ${{ threadRef }}::jsonb) returning n`;
      const id = `T${task!.n}`;
      if (index === 4) await tx`insert into ci_waits (task_id, url, created_ms) values (${id}, 'https://github.com/org/repo/pull/1', ${now})`;
      if (index === 5) await tx`insert into task_questions (task_id, question_id, asked_ms, question) values (${id}, 'q', ${now}, 'Which branch?')`;
      if (index === 6) await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data)
        values ('devbox', ${threadRef.threadId}, 'busy', ${at}, ${{ watchingUntil: new Date(now + 1).toISOString() }}::jsonb)`;
    }
    for (const [index, state] of ["open", "approved", "denied"].entries()) {
      await tx`insert into requests (project_key, kind, state, created_ms, data) values
        ('devbox/busy', 'approval', ${state}, ${now}, ${{ workstreamId: siblings[7 + index], gated: {} }}::jsonb)`;
    }
    await tx`insert into requests (project_key, kind, state, created_ms, data) values
      ('devbox/busy', 'approval', 'open', ${now}, ${{ permission: { threadId: "sibling-1" } }}::jsonb)`;
    await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data)
      values ('org/repo', 10, 'reviewing', 'devbox', 'busy', 10, ${{ workstreamId: siblings[10], lastError: "held: manual" }}::jsonb)`;
  });
  await check(projectRef, now - 1);
  expect(await pending(projectRef)).toEqual([]);
  await check(projectRef);
  const [wake] = await pending(projectRef);
  expect(wake?.followUp?.map((row) => row.obligation)).toEqual([workstreamId]);
  expect(wake?.text).toContain("last agent failed");
  await one.service.db.transaction(tenant, (tx) => tx`update workstreams set state = 'stopped' where 'W' || n = ${workstreamId}`);
  await flush();
  expect(messages(projectRef)).toHaveLength(0);
  expect(await pending(projectRef)).toEqual([]);
});

test("only obligations named in the wake get receipts; the rest surface on the next sweep", async () => {
  const { projectRef } = await approved("overflow");
  for (let index = 1; index < 30; index++) await approved("overflow");
  await one.service.db.transaction(tenant, async (tx) => {
    await checklistCall(tx, { now: () => Date.parse(at) }, projectRef, "lead:devbox/overflow", {
      items: Array.from({ length: 50 }, (_, index) => ({ text: `Check ${index + 1}`, state: "doing" })),
    });
  });
  await check(projectRef);
  await flush();
  const receipts = () => db.admin<{ obligation: string }[]>`select obligation from lead_follow_up where team_id = ${tenant} and project_id = 'overflow'`;
  const first = await receipts();
  expect(messages(projectRef)[0]?.message).not.toContain("checklist:50");
  expect(first.map((row) => row.obligation)).not.toContain("checklist:50");
  await check(projectRef);
  const rest = (await pending(projectRef))[0]?.followUp ?? [];
  expect(rest.at(-1)?.obligation).toBe("checklist:50");
  expect(first.length + rest.length).toBe(80);
  await flush();
  expect(await receipts()).toHaveLength(80);
});

test("revalidate the whole stored list after a hold: no ticking, no lost unlinked work, no reminders for removed or verified items", async () => {
  const { projectRef, workstreamId } = await approved("history");
  const items = Array.from({ length: 50 }, (_, index): TodoItem => ({ id: index + 1, text: "Complete", state: "done", updatedAt: at }));
  const plan: TodoItem[] = [...items,
    { id: 51, state: "doing", text: "Reconcile", link: { workstreamId }, updatedAt: at },
    { id: 52, state: "doing", text: "Publish", updatedAt: at },
    { id: 53, state: "doing", text: "Removed", updatedAt: at },
    { id: 54, state: "todo", text: "Someday", updatedAt: at },
  ];
  await one.service.db.transaction(tenant, async (tx) => {
    await tx`update workstreams set state = 'done', data = data || '{"state":"done"}'::jsonb where 'W' || n = ${workstreamId}`;
    await tx`insert into checklists (machine_id, project_id, items, next_id, updated_ms) values ('devbox', 'history', ${JSON.stringify(plan)}, 55, ${Date.parse(at)})`;
  });
  await check(projectRef);
  expect((await pending(projectRef))[0]?.followUp?.map((row) => row.obligation)).toEqual(["checklist:51", "checklist:52", "checklist:53"]);
  hold = "paused";
  await flush();
  hold = undefined;
  expect(messages(projectRef)).toHaveLength(0);
  expect((await two.service.db.transaction(tenant, (tx) => read(tx, projectRef))).items).toEqual(plan);
  await two.service.db.transaction(tenant, (tx) => checklistCall(tx, clock, projectRef, "lead:devbox/history", {
    items: [{ id: 51, state: "done" }, { id: 53, remove: true }],
  }));
  await flush();
  const [wake] = messages(projectRef);
  expect(wake?.message).toContain("Checklist 52 (doing, no visible owner): Publish");
  expect(wake?.message).not.toMatch(/Checklist (51|53|54) \(/);
  await check(projectRef, now + STALLED_MS * 10);
  expect(await pending(projectRef)).toEqual([]);
  const after = await one.service.db.transaction(tenant, (tx) => read(tx, projectRef));
  expect(after.items.slice(0, 50)).toEqual(items);
  expect(after.items.slice(50).map(({ id, state }) => [id, state])).toEqual([[51, "done"], [52, "doing"], [54, "todo"]]);
});

test("a direct interruption goes first; a definitely unsent reminder can return only once", async () => {
  const { projectRef } = await approved("interrupt");
  await check(projectRef);
  await one.service.db.transaction(tenant, (tx) => wakeLead(tx, clock, projectRef, { kind: "line", line: "human", text: "Direct input" }));
  await flush();
  expect(messages(projectRef)[0]?.message).toContain("Direct input");
  expect(messages(projectRef)[0]?.message).not.toContain("Follow up:");
  for (const attempt of [1, 2]) {
    await check(projectRef);
    await flush();
    const wake = messages(projectRef)[attempt]!;
    expect(wake.message).toContain("Follow up:");
    await one.service.db.transaction(tenant, async (tx) => {
      const [row] = await tx`insert into queued_writes (machine_id, thread_id, client_request_id, message, queued_ms, expires_ms)
        values ('devbox', 'interrupt', ${wake.request}, ${wake.message}, ${now - 1}, ${now}) returning write_id`;
      await addJob(tx, EXPIRY_JOB, { writeId: row!.write_id });
    });
    await two.jobs();
  }
  await check(projectRef);
  expect(await pending(projectRef)).toEqual([]);
});
