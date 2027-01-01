// A merged writer's worktree, with two instances: the merge's job, run by the instance that doesn't hold the
// writer's machine, has the machine remove the worktree once and the task's row says so; a writer that waits on its
// lead's answer or on CI of its own keeps it, as does one still at work, a reader, and another team's task of the
// same number; a machine that no longer knows the session has nothing left to remove. Then the nightly sweep: what
// ended days ago is removed through either instance, a worktree kept for its work is told once, one not removed is
// tried a night and then given up, the queued tasks of a closed order are cancelled, and each team's sweep is its own,
// by its own days and zone. The node is fleetd's fake with sessions (./machine.ts). No `claude` runs, and the
// clock is the test's.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { CAP_BACKGROUND_UNTIL } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import { addJob } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import * as storage from "../../src/tasks/storage.ts";
import { message, write } from "../../src/tasks/tasks.ts";
import { MERGED, WORKTREES } from "../../src/tasks/worktrees.ts";
import { starts } from "../../src/tasks/launch.ts";
import { jobsUntil, project, type TestDb, stopTeamsCluster, beatAll, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, completed, type Machine, online, running, snapshot, settleTasks } from "./machine.ts";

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
afterEach(() => {
  clock.at = NOW;
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

/** A team of its own with an order of project p1 on its `devbox`, its address in front of each instance. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  // The order has its brief, so the machine coming online starts no lead for it: only tasks launch here.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  return {
    ...t,
    add: (title: string, kind: Task["kind"] = "write") => starts(two.service).create(t.id, { ...order, title, kind, prompt: `Do this: ${title}` }),
    state: async (taskId: string) => (await db.admin<{ state: string }[]>`select state from tasks where team_id = ${t.id} and n = ${Number(taskId.slice(1))}`)[0]?.state,
    worktree: async (taskId: string) => (await db.admin<{ worktree: string | null }[]>`select worktree from tasks where team_id = ${t.id} and n = ${Number(taskId.slice(1))}`)[0]?.worktree,
    task: async (taskId: string) => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = ${Number(taskId.slice(1))}`)[0]?.data,
    /** Each task's worktree as the sweeps left it, and the failed tries counted for it. */
    swept: async () => (await db.admin<{ worktree: string | null; tries: number }[]>`select worktree, worktree_tries::int as tries from tasks where team_id = ${t.id} order by n`).map((row) => [row.worktree, row.tries]),
    /** The sweep's lines to the person, in the project's chat. */
    lines: () => db.admin<{ text: string; kept: unknown }[]>`
      select data ->> 'text' as text, data -> 'worktreesKept' as kept from chat_messages
      where team_id = ${t.id} and data ->> 'author' = 'system' and (data ->> 'text' like 'Cleanup kept%' or data ->> 'text' like 'Stopped trying%') order by seq`,
    /** The team's active global decision on `key`. */
    decide: (key: string, value: string) =>
      two.service.db.transaction(t.id, (tx) => tx`insert into decisions (key, scope_kind, scope_id, state, source, at_ms, data) values (${key}, 'global', '', 'active', 'person', 0, ${{ value }}::jsonb)`),
    /** The run of the team's nightly sweep that is next: which part, and whether it is due. */
    nightly: () => db.admin<{ part: string | null; due: boolean }[]>`select data ->> 'part' as part, due_at <= now() as due from jobs where team_id = ${t.id} and kind = ${WORKTREES}`,
    /** The team's thread events are in the log, `n` of them. */
    said: (n: number) => until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === n, `${n} thread events`),
    /** The train's word that the task's PR merged, taken by `via`. */
    merged: async (taskId: string, via: Instance) => {
      await via.service.db.transaction(t.id, (tx) => addJob(tx, MERGED, { taskId }));
      await work(via);
    },
  };
}

/** The due jobs on `via`, the jobs those add, and every start and stop they set off. */
const work = (via: Instance) => settleTasks(via, { db });

/**
 * A node with project p1 on `main`: it starts each session it is asked for and says so, and takes a stop. `gone`:
 * the sessions it no longer knows. `kept`: those whose worktree it keeps, in a node's words. `broken`: those whose
 * worktree it fails to remove.
 */
function agent() {
  let seq = 1;
  const gone = new Set<string>();
  const kept = new Set<string>();
  const broken = new Set<string>();
  const say = (m: Machine, summary: SessionSummary) => m.say(++seq, { type: "session_updated", ...summary });
  const answer = (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "stop" && gone.has(call.sessionId)) return { err: { code: "not_found", message: "no such session" } };
    if (call.op === "stop" && kept.has(call.sessionId) && call.removeWorktree) return { err: { code: "internal", message: "kept /home/dev/wt: it has uncommitted changes" } };
    if (call.op === "stop" && broken.has(call.sessionId) && call.removeWorktree) return { err: { code: "internal", message: "git worktree remove failed: the worktree is locked" } };
    if (call.op === "stop") return { kind: "done" };
    if (call.op !== "launch") return undefined;
    say(m, running(call.sessionId, call.runId));
    return { kind: "launched", summary: running(call.sessionId, call.runId) };
  };
  return { answer, say, gone, kept, broken };
}

const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
const removals = (m: Machine) => m.calls.flatMap((call) => (call.op === "stop" && call.removeWorktree ? [call.sessionId] : []));
const live = (t: TestTeam, via: Instance) => until(async () => (await via.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
const report = (m: Machine, storage: unknown[]) => m.node.send({ t: "hb", at: new Date(clock.now()).toISOString(), storage });

async function saved(t: Awaited<ReturnType<typeof a>>, threadId: string, fields: Partial<Task> = {}) {
  const task: Task = { ...await t.add(threadId), threadRef: { machineId: "devbox", threadId }, state: "done", endedAt: new Date(NOW).toISOString(), ...fields };
  await two.service.db.transaction(t.id, tx => write(tx, task));
  return task;
}

const old = new Date(NOW - 4 * 86_400_000).toISOString();

async function sweep(t: Awaited<ReturnType<typeof a>>) {
  await until(async () => (await t.nightly()).length, "the nightly sweep scheduled");
  // The watchdog and task sweep can take both outside slots. Finish scheduling the night before
  // making it due, then run through every page it queues for a subsequent round.
  await jobsUntil(db, two, [WORKTREES]);
  expect(await t.nightly()).toEqual([{ part: "closed", due: false }]);
  await db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind = ${WORKTREES}`;
  await jobsUntil(db, two, [WORKTREES]);
  expect(await t.nightly()).toEqual([{ part: "closed", due: false }]);
}

test.each(["lead", "person", "ci", "merge", "upstream", "timer", "monitor", "background", "message", "wake", "open", "approved", "helper"])(
  "the nightly sweep leaves a four-day-old worktree until its wait ends (%s)",
  async (kind) => {
    const t = await a(`nightly-${kind}`);
    const m = await online(t, 0, agent().answer);
    try {
      await live(t, two);
      // The order belongs to devbox. Its agent runs on the hosted runner, which has no machine link.
      using calls = spyOn(executors(two.service), "call").mockResolvedValue({ kind: "done" });
      const { taskId } = await saved(t, kind, { endedAt: old, threadRef: { machineId: RUNNER_ID, threadId: kind } });
      if (kind === "helper") await saved(t, "helper-idle", { state: "idle", helperOf: taskId });
      await two.service.db.transaction(t.id, async tx => {
        if (kind === "lead") await tx`insert into task_questions (task_id, question_id, asked_ms, question) values (${taskId}, 'q', ${NOW}, 'Which build?')`;
        if (kind === "person") await tx`insert into requests (project_key, kind, state, created_ms, data)
          values ('p1', 'approval', 'open', ${NOW}, '{"permission":{"threadId":"person"}}')`;
        if (kind === "open" || kind === "approved") await tx`insert into requests (project_key, kind, state, created_ms, data)
          values ('p1', 'approval', ${kind}, ${NOW}, ${{ taskGated: { taskId } }}::jsonb)`;
        if (kind === "ci" || kind === "merge") await tx`insert into ci_waits (task_id, url, created_ms, merged)
          values (${taskId}, 'https://github.com/acme/shop/pull/42', ${NOW}, ${kind === "merge" ? "" : null})`;
        if (kind === "upstream") await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data)
          values ('acme/shop', 43, 'queued', 'devbox', 'p1', 1, ${{ taskId, after: ["https://github.com/acme/shop/pull/42"] }}::jsonb)`;
        if (kind === "timer") await tx`insert into wakes (wake_id, created_by, client_request_id, machine_id, thread_id, state, data)
          values ('later', 'human', 'ask', ${RUNNER_ID}, 'timer', 'active', '{}')`;
        if (kind === "monitor" || kind === "background") {
          const later = new Date(NOW + 1000).toISOString();
          const data = kind === "background" ? { backgroundUntil: later } : { watchingUntil: later };
          await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values (${RUNNER_ID}, ${kind}, 'p1', '', ${data}::jsonb)`;
        }
        if (kind === "message") await tx`update tasks set pending_message = 'Please follow up' where thread_id = ${kind}`;
        if (kind === "wake") await tx`update tasks set wake_due_ms = ${NOW + 1000} where thread_id = ${kind}`;
      });
      await sweep(t);
      expect(calls).not.toHaveBeenCalled();
      expect((await t.swept())[0]).toEqual([null, 0]);

      await two.service.db.transaction(t.id, async tx => {
        await tx`delete from task_questions where task_id = ${taskId}`;
        await tx`update requests set state = 'ran' where project_key = 'p1'`;
        await tx`delete from ci_waits where task_id = ${taskId}`;
        await tx`update changes set state = 'merged' where pr_number = 43`;
        await tx`delete from wakes where wake_id = 'later'`;
        await tx`update tasks set pending_message = null, wake_due_ms = null where thread_id = ${kind}`;
        await tx`delete from tasks where thread_id = 'helper-idle'`;
      });
      clock.at += 2000;
      await sweep(t);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(calls.mock.calls[0]).toMatchObject([t.id, RUNNER_ID, "stop", { op: "stop", sessionId: kind, removeWorktree: true }, expect.any(Number)]);
      expect(await t.worktree(taskId)).toBe("removed");
    } finally {
      m.node.close();
    }
  },
);

test("the nightly sweep removes finished worktrees, including a stale question after its order closed", async () => {
  const t = await a("nightly-finished");
  const m = await online(t, 0, agent().answer);
  try {
    await live(t, two);
    await saved(t, "unread", { endedAt: old });
    await saved(t, "finished", { endedAt: old });
    const { taskId } = await saved(t, "question", { endedAt: old });
    await two.service.db.transaction(t.id, tx => tx`update tasks set asked_ms = ${NOW} where thread_id = 'question'`);
    {
      using read = spyOn(storage, "releasable").mockRejectedValueOnce(new Error("waits unavailable"));
      await sweep(t);
    }
    expect(removals(m)).toEqual(["finished"]);
    expect((await t.swept())[0]).toEqual([null, 0]);
    await two.service.db.transaction(t.id, tx => tx`update workstreams set state = 'done' where project_id = 'p1'`);
    await sweep(t);
    expect(removals(m)).toEqual(["finished", "unread", "question"]);
    expect(await t.worktree(taskId)).toBe("removed");
  } finally {
    m.node.close();
  }
});

test("a storage heartbeat reclaims a finished writer's worktree and scratch before the nightly sweep", async () => {
  const t = await a("storage");
  const node = agent();
  const m = await online(t, 0, node.answer);
  await live(t, two);
  const { taskId } = await t.add("Add a cart");
  expect(await starts(two.service).start(t.id, taskId)).toMatchObject({ state: "running" });
  const launch = launches(m)[0]!;
  await t.said(1);
  node.say(m, completed(launch.sessionId, launch.runId));
  await t.said(2);
  await work(two);
  expect(await t.state(taskId)).toBe("done");
  expect(removals(m)).toEqual([]);
  report(m, [launch.sessionId]);
  await until(async () => (await t.worktree(taskId)) === "removed", "the reported worktree's removal");
  expect(removals(m)).toEqual([launch.sessionId]);
  m.node.close();
});

test("only this team's ended threads on the reporting machine qualify, even with a stale receipt; refusals cost no nightly tries", async () => {
  const t = await a("owners");
  const other = await a("foreign");
  const node = agent();
  const m = await online(t, 0, node.answer);
  await live(t, two);
  const foreign = await saved(other, "foreign");
  const elsewhere = await saved(t, "elsewhere", { threadRef: { machineId: "another", threadId: "elsewhere" } });
  for (const state of ["running", "queued", "idle"] as const) await saved(t, state, { state });
  const stale = await saved(t, "stale");
  await db.admin`update tasks set worktree = 'removed' where team_id = ${t.id} and thread_id = 'stale'`;
  await saved(t, "kept", { state: "failed" });
  await saved(t, "broken");
  node.kept.add("kept");
  node.broken.add("broken");
  await saved(t, "past-limit");
  await saved(t, "scheduled");
  await saved(t, "due");
  await two.service.db.transaction(t.id, tx => tx`insert into wakes (wake_id, created_by, client_request_id, machine_id, thread_id, state, data)
    values ('later', 'human', 'ask', 'devbox', 'scheduled', 'active', '{}')`);
  await db.admin`update tasks set wake_due_ms = ${NOW + 1000} where team_id = ${t.id} and thread_id = 'due'`;
  const last = await saved(t, "last", { state: "cancelled" });
  const page: unknown[] = [null, 1, {}, "\0", "unknown", "foreign", "elsewhere", "running", "queued", "idle", "scheduled", "due", "stale", "stale", "kept", "broken"];
  report(m, [...page, ...Array(31 - page.length).fill("unknown"), "last", "past-limit"]);
  await until(async () => (await t.worktree(last.taskId)) === "removed", "the last owner on the page");
  expect(removals(m)).toEqual(["stale", "kept", "broken", "last"]);
  expect(await other.worktree(foreign.taskId)).toBeNull();
  expect(await t.worktree(elsewhere.taskId)).toBeNull();
  expect(await t.worktree(stale.taskId)).toBe("removed");
  expect((await t.swept()).slice(-6)).toEqual([[null, 0], [null, 0], [null, 0], [null, 0], [null, 0], ["removed", 0]]);
  m.node.close();
});

test("a slow removal coalesces later pages, rechecks new waits and follow-ups, and excludes a resume through another instance", async () => {
  const t = await a("coalesced");
  const node = agent();
  const m = await online(t, 0, (call, machine) => {
    if (call.op === "stop" && call.sessionId === "first") return undefined;
    if (call.op === "send") return { kind: "sent", runId: call.runId, queued: false };
    return node.answer(call, machine);
  });
  await live(t, two);
  const first = await saved(t, "first");
  const protectedIds = ["resumed", "wake", "message", "question", "ci", "monitor", "approval", "helper", "answer", "train"];
  for (const id of protectedIds) await saved(t, id);
  const earlier = await saved(t, "current", { previousThreads: [{ machineId: "devbox", threadId: "previous" }] });
  const last = await saved(t, "last");
  report(m, ["first", ...protectedIds]);
  const stop = await until(() => m.calls.find(call => call.op === "stop" && call.sessionId === "first"), "the first removal");
  try {
    await two.service.db.transaction(t.id, async tx => {
      await message(tx, clock, first.projectRef, first.taskId, "Continue after cleanup");
      await message(tx, clock, first.projectRef, "T2", "Continue before cleanup");
      await tx`update tasks set wake_due_ms = ${NOW + 1000} where thread_id = 'wake'`;
      await tx`update tasks set pending_message = 'Please follow up' where thread_id = 'message'`;
      await tx`update tasks set asked_ms = ${NOW} where thread_id = 'question'`;
      await tx`insert into ci_waits (task_id, url, created_ms) values ('T6', 'https://github.com/acme/shop/pull/6', 1)`;
      await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data)
        values ('devbox', 'monitor', 'p1', '', ${{ watchingUntil: new Date(NOW + 1000).toISOString() }}::jsonb)`;
      await tx`insert into requests (project_key, kind, state, created_ms, data) values ('p1', 'command', 'approved', 1, '{"taskGated":{"taskId":"T8"}}')`;
      await tx`insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data)
        values ('acme/shop', 1, 'queued', 'devbox', 'p1', 1, '{"taskId":"T11"}')`;
    });
    await saved(t, "live-helper", { state: "running", helperOf: "T9" });
    const helper = await saved(t, "finished-helper", { helperOf: "T10" });
    await two.service.db.transaction(t.id, tx => addJob(tx, "tasks.helper_answer", { task: helper.taskId, at: helper.endedAt }));
    expect(await starts(two.service).start(t.id, first.taskId)).toMatchObject({ state: "queued", queuedReason: "its last run's claude is still stopping" });
    expect(m.calls.some(call => call.op === "send")).toBe(false);
    clock.at++;
    report(m, ["first", "previous", "previous", "unknown"]);
    report(m, ["previous", "last"]);
    await until(async () => (await t.machine("devbox"))?.lastSeenAt === new Date(clock.now()).toISOString(), "a heartbeat while the stop is out");
    expect(removals(m)).toEqual(["first"]);
  } finally {
    m.reply(stop, { kind: "done" });
  }
  await until(async () => (await t.worktree(last.taskId)) === "removed", "the last coalesced page");
  expect(removals(m)).toEqual(["first", "previous", "last"]);
  expect(m.calls).toContainEqual({ op: "stop", sessionId: "previous", removeWorktree: true, superseded: true });
  expect(await t.worktree(earlier.taskId)).toBeNull();
  expect(await t.worktree(first.taskId)).toBe("removed");
  expect(await starts(two.service).start(t.id, first.taskId)).toMatchObject({ state: "running" });
  expect(await t.worktree(first.taskId)).toBeNull();
  expect(m.calls.filter(call => call.op === "send")).toHaveLength(1);
  m.node.close();
});

test("an agent woken while its worktree is being removed has the machine give the removal up, and goes on in that worktree", async () => {
  const t = await a("woken");
  const node = agent();
  const m = await online(t, 0, (call, machine) => {
    if (call.op === "stop" && call.sessionId === "woken") return undefined;
    if (call.op === "interrupt") {
      const stop = machine.calls.find((c) => c.op === "stop" && c.sessionId === "woken");
      if (stop) machine.reply(stop, { err: { code: "invalid", message: "session woken not removed: its agent was woken" } });
      return { kind: "done" };
    }
    if (call.op === "send") return { kind: "sent", runId: call.runId, queued: false };
    return node.answer(call, machine);
  });
  await live(t, two);
  const task = await saved(t, "woken");
  report(m, ["woken"]);
  await until(() => removals(m).includes("woken"), "the removal under way");
  await two.service.db.transaction(t.id, (tx) => message(tx, clock, task.projectRef, task.taskId, "CI passed"));
  expect(await starts(two.service).start(t.id, task.taskId)).toMatchObject({ state: "queued", queuedReason: "its last run's claude is still stopping" });
  await until(async () => (await db.admin`select 1 from leases where team_id = ${t.id} and name like 'stop:%'`).length === 0, "the removal given up");
  // A run that never was: no turn of its own can end by it.
  expect(m.calls.filter((call) => call.op === "interrupt")).toEqual([{ op: "interrupt", sessionId: "woken", runId: "removal" }]);
  expect(await t.worktree(task.taskId)).toBeNull();
  expect(await starts(two.service).start(t.id, task.taskId)).toMatchObject({ state: "running" });
  expect(m.calls.filter((call) => call.op === "send")).toHaveLength(1);
  m.node.close();
});

test("a PR's merge doesn't stop its writer while a Monitor or a command in the background may still wake it; once none can, it does", async () => {
  const t = await a("merged-waits");
  const node = agent();
  const m = await online(t, 0, node.answer, { capabilities: [CAP_BACKGROUND_UNTIL] });
  await live(t, two);
  const later = new Date(NOW + 60_000).toISOString();
  const waits = { monitor: { watchingUntil: later, watching: ["the full check"] }, background: { backgroundUntil: later }, "ran-out": { watchingUntil: new Date(NOW - 1).toISOString() } };
  const ids: Record<string, string> = {};
  for (const [id, said] of Object.entries(waits)) {
    ids[id] = (await saved(t, id)).taskId;
    await db.admin`insert into threads (team_id, machine_id, thread_id, project_id, last_progress_at, data) values (${t.id}, 'devbox', ${id}, 'p1', '', ${said}::jsonb)`;
  }

  for (const id of Object.values(ids)) await t.merged(id, two);
  expect(removals(m)).toEqual(["ran-out"]);
  for (const id of ["monitor", "background"]) expect(await t.worktree(ids[id]!)).toBeNull();

  // Their waits over, a next PR's merge takes them.
  clock.at = NOW + 60_001;
  for (const id of ["monitor", "background"]) await t.merged(ids[id]!, two);
  expect(removals(m)).toEqual(["ran-out", "monitor", "background"]);
  m.node.close();
});

test("a merged writer's worktree is removed once, through the instance that doesn't hold its machine; one that waits on its lead or on CI keeps it, as does one at work, a reader, and another team's task", async () => {
  const t = await a("merged");
  const other = await a("merged-other");
  await db.admin`insert into slot_settings (team_id, key, value) values (${t.id}, 'cap', 8), (${other.id}, 'cap', 8)`;
  const node = agent();
  const m = await online(t, 0, node.answer);
  const theirNode = agent();
  const theirs = await online(other, 0, theirNode.answer);
  await live(t, two);
  await live(other, two);

  // T1 to T3 write and T4 reads, and each ends done, as the other team's T1 does; T5 writes on.
  const titles: [string, Task["kind"]][] = [["Add a cart", "write"], ["Asks its lead", "write"], ["Waits on CI", "write"], ["Read the logs", "read"]];
  for (const [title, kind] of titles) expect(await starts(two.service).start(t.id, (await t.add(title, kind)).taskId)).toMatchObject({ state: "running" });
  expect(await starts(two.service).start(other.id, (await other.add("Their cart")).taskId)).toMatchObject({ state: "running" });
  const [cart, asks, waits, reads] = launches(m);
  const [their] = launches(theirs);
  if (!cart || !asks || !waits || !reads || !their) throw new Error("a launch is missing");
  await t.said(4);
  await other.said(1);
  for (const l of [cart, asks, waits, reads]) node.say(m, completed(l.sessionId, l.runId));
  theirNode.say(theirs, completed(their.sessionId, their.runId));
  await t.said(8);
  await other.said(2);
  await work(two);
  for (const id of ["T1", "T2", "T3", "T4"]) expect(await t.state(id)).toBe("done");
  expect(await other.state("T1")).toBe("done");
  expect(await starts(two.service).start(t.id, (await t.add("Still at work")).taskId)).toMatchObject({ state: "running" });
  await t.said(9);
  await work(two);
  // T2 asked its lead and no message answered; T3 waits on CI of its own.
  await db.admin`update tasks set asked_ms = ${NOW} where team_id = ${t.id} and n = 2`;
  await db.admin`insert into ci_waits (team_id, task_id, url, created_ms) values (${t.id}, 'T3', 'https://github.com/acme/shop/pull/3', 1)`;

  for (const id of ["T2", "T3", "T4", "T5", "T404"]) await t.merged(id, two);
  expect(removals(m)).toEqual([]);

  await t.merged("T1", two);
  expect(removals(m)).toEqual([cart.sessionId]);
  expect(await t.worktree("T1")).toBe("removed");
  for (const id of ["T2", "T3", "T4", "T5"]) expect(await t.worktree(id)).toBeNull();
  // The other team's T1 is its own: nothing of it was asked, and its row is as it was.
  expect(removals(theirs)).toEqual([]);
  expect(await other.worktree("T1")).toBeNull();

  // Its question answered, T2's worktree goes at its next PR's merge.
  await db.admin`update tasks set asked_ms = null where team_id = ${t.id} and n = 2`;
  await t.merged("T2", one);
  expect(removals(m)).toEqual([cart.sessionId, asks.sessionId]);
  expect(await t.worktree("T2")).toBe("removed");
  m.node.close();
  theirs.node.close();
});
