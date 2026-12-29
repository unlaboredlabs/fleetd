// `wait_ci` on two instances: the call as a linked machine's node makes it (`lead_call`) and the leads area's
// dispatcher answers it, a stand-in GitHub over HTTP read through the github area's client, and each team's passes as
// jobs. A finished wait wakes its task once, through the write queue to its thread or by queueing an ended task to go
// on; a pass whose instance died leaves the wait to the other's; two teams' waits on one PR are each their own. A closed
// order's ended task is woken by nothing: its order's variables, its GitHub token among them, went with it. The
// rules and lines are held to the package's own ci_wait.ts. A done task's lane says what it still waits on, as the
// hub's does: each wait's checks' progress, and its lead's answer (src/tasks/still_up.ts).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Change, Task } from "fleetd/contracts";
import { FakeNode } from "fleetd/fakes/node";
import type { LeadCallFrame, LeadResultFrame } from "fleetd/hub/lead_calls/types";
import { BLOCKED_PREFIX, HELD, peopleUnread } from "fleetd/hub/train/notes";
import type { Tx } from "../../src/area.ts";
import { Github } from "../../src/github/index.ts";
import type { Instance } from "../../src/instance.ts";
import { answer } from "../../src/leads/calls.ts";
import { START_WAITING_JOB } from "../../src/leads/follow.ts";
import { LEAD_CALLS } from "../../src/orders/lead_calls.ts";
import { CI_WAITS, ciGithub, ciWaitsJob, keepMonitor, MONITOR_DUE, summary, type Watch } from "../../src/tasks/ci_wait.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { follower } from "../../src/tasks/follow.ts";
import { stillUp, upReason, upTasks } from "../../src/tasks/still_up.ts";
import { note } from "../../src/train/note.ts";
import { create } from "../../src/train/records.ts";
import { starts } from "../../src/tasks/launch.ts";
import { instance, project, type TestDb, team, startPair, stopTeamsCluster, asTeam as runAsTeam } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

const AT = "2031-05-06T07:00:00.000Z";
const RUN = "https://github.com/acme/shop/actions/runs/42";
const PR = "https://github.com/acme/shop/pull/7";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

const sent: { team: string; threadId: string; message: string }[] = [];

/** The stand-in GitHub: what it answers for acme/shop, and each path it was asked, with the bearer it was asked as. */
const gh = {
  runs: new Map<number, { status: string; conclusion?: string; name?: string }>(),
  jobs: new Map<number, { name: string; conclusion: string | null }[]>(),
  pulls: new Map<number, { state: string; merged: boolean; head: { sha: string } }>(),
  statuses: new Map<string, { context: string; state: string; updated_at?: string }[]>(),
  checks: new Map<string, { name: string; status: string; conclusion: string | null; completed_at: string | null }[]>(),
  /** Paths answered with this status, as GitHub answers a refusal; 403 with the spent limit's headers for 403. */
  refuse: new Map<string, number>(),
  /** A gate the next read of a path waits on. */
  hold: new Map<string, { began: () => void; open: Promise<void> }>(),
  asked: [] as string[],
};
let server: ReturnType<typeof Bun.serve>;

function gate(path: string): { began: Promise<void>; open: () => void } {
  let began!: () => void;
  let open!: () => void;
  const started = new Promise<void>((resolve) => (began = resolve));
  gh.hold.set(path, { began, open: new Promise<void>((resolve) => (open = resolve)) });
  return { began: started, open };
}

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      gh.asked.push(`${path}${url.search}`);
      const held = gh.hold.get(path);
      if (held) {
        gh.hold.delete(path);
        held.began();
        await held.open;
      }
      const refused = gh.refuse.get(path);
      if (refused === 403) return Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(NOW / 1000) + 3600) } });
      if (refused !== undefined) return Response.json({ message: "Bad credentials" }, { status: refused });
      let m = /^\/repos\/acme\/shop\/actions\/runs\/(\d+)\/jobs$/.exec(path);
      if (m) return Response.json({ jobs: gh.jobs.get(Number(m[1])) ?? [] });
      m = /^\/repos\/acme\/shop\/actions\/runs\/(\d+)$/.exec(path);
      if (m) {
        const run = gh.runs.get(Number(m[1]));
        return run ? Response.json(run) : Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (path === "/repos/acme/shop/actions/runs") return Response.json({ workflow_runs: [{ status: "completed" }] });
      m = /^\/repos\/acme\/shop\/pulls\/(\d+)$/.exec(path);
      if (m) {
        const pull = gh.pulls.get(Number(m[1]));
        return pull ? Response.json(pull) : Response.json({ message: "Not Found" }, { status: 404 });
      }
      m = /^\/repos\/acme\/shop\/commits\/([0-9a-f]+)\/check-runs$/.exec(path);
      if (m) return Response.json({ check_runs: gh.checks.get(m[1] as string) ?? [] });
      m = /^\/repos\/acme\/shop\/commits\/([0-9a-f]+)\/status$/.exec(path);
      if (m) return Response.json({ statuses: gh.statuses.get(m[1] as string) ?? [] });
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  for (const inst of [one, two]) {
    ciGithub(inst.service).open = async () => ({ github: new Github({ api: endpoint, web: endpoint }, { clock, sleep: async () => {} }), auth: { bearer: "standin" } });
    executors(inst.service).callPatient = async (teamId, _machine, _op, call) => {
      if (call.op !== "send") throw new Error(call.op);
      sent.push({ team: teamId, threadId: call.sessionId, message: call.text });
      return { kind: "sent", runId: call.runId, queued: false };
    };
  }
});
beforeEach(async () => {
  clock.at = NOW;
  sent.length = 0;
  gh.runs.clear();
  gh.jobs.clear();
  gh.pulls.clear();
  gh.checks.clear();
  gh.statuses.clear();
  gh.refuse.clear();
  gh.asked.length = 0;
  await Promise.all([one.beat(), two.beat()]);
});
afterAll(async () => {
  server.stop(true);
  await stopTeamsCluster(teams, db, one, two);
});

const as = <T>(teamId: string, work: (tx: Tx) => Promise<T>): Promise<T> => runAsTeam(db, teamId, work);

/** Team `t`'s project p1 on `machineId` with an order, its lead, repo acme/shop and task T1 in `state` on thread th-1. */
async function seed(t: string, machineId: string, state: Task["state"] = "running", more: Partial<Task> = {}): Promise<void> {
  const { projectRef, workstreamId } = await project(db, t, machineId, "p1");
  const task: Task = { taskId: "T1", projectRef, workstreamId, title: "Build it", kind: "write", prompt: "go", profile: "opus", state, attempt: 1, createdAt: AT, threadRef: { machineId, threadId: "th-1" }, ...more };
  await as(t, async (tx) => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${machineId}, 'p1', 'th-lead', '', 1)`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values (${machineId}, 'p1', 'shop', ${machineId}, 'p1', 'github.com/acme/shop')`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data) values (${machineId}, 'p1', ${workstreamId}, ${state}, 'th-1', ${task}::jsonb)`;
  });
}

let ids = 0;
/** A wait_ci from task T1's session on team's `machineId`, as `inst`'s dispatcher answers it. */
const waitCi = (inst: Instance, teamId: string, url: string, more: Record<string, unknown> = {}, machineId = "m1"): Promise<LeadResultFrame> =>
  answer(inst.service, teamId, machineId, { id: `w${++ids}`, cwd: "/home/n/worktrees/x", threadId: "th-1", call: { op: "wait_ci", url, ...more } as LeadCallFrame["call"] });
const error = (r: LeadResultFrame) => ("error" in r ? r.error : undefined);

/** Runs what is due on `on` until a round runs nothing (a job due later waits). */
async function drain(on: Instance[]): Promise<void> {
  for (let round = 0; round < 50; round++) {
    await db.admin`delete from jobs where kind = ${START_WAITING_JOB}`;
    const ran = (await Promise.all(on.map((i) => i.jobs()))).reduce((x, y) => x + y, 0);
    if (ran === 0) return;
  }
  throw new Error("jobs kept coming due");
}

/** A minute on: the team's next pass is due, and runs on `on`. */
async function pass(t: string, on: Instance[] = [two]): Promise<void> {
  await db.admin`update jobs set due_at = now() where team_id = ${t} and kind = ${CI_WAITS} and leased_until is null`;
  await drain(on);
}

const waits = (t: string) => db.admin<{ task_id: string; url: string; errors: string; merged: string | null }[]>`select task_id, url, errors, merged from ci_waits where team_id = ${t} order by task_id, url`;
const taskOf = async (t: string) => (await db.admin<{ data: Task; pending: string | null }[]>`select data, pending_message as pending from tasks where team_id = ${t} and n = 1`)[0];
const queuedWrites = (t: string) => db.admin<{ thread_id: string; message: string }[]>`select thread_id, message from queued_writes where team_id = ${t} order by write_id`;

test("a linked machine's task waits on a run: refused outside its project's repos, kept, and its end wakes it once through its thread, on the other instance", async () => {
  const t = await fresh(db, "linked", [one.httpPort, two.httpPort], one);
  teams.push(t);
  const node = new FakeNode(t.at(0).link, { machineId: "devbox", enrollToken: await t.code("devbox") });
  await node.tag("welcome");
  await until(async () => (await t.machine("devbox"))?.status === "online", "devbox online");
  await seed(t.id, "devbox");
  const ask = async (id: string, url: string) => {
    node.send({ t: "lead_call", id, cwd: "/home/n/worktrees/x", threadId: "th-1", call: { op: "wait_ci", url } });
    return (await node.next((f) => f.t === "lead_result" && f.id === id)) as { result?: Record<string, unknown>; error?: Record<string, unknown> };
  };
  expect((await ask("x1", "https://github.com/other/repo/actions/runs/5")).error).toEqual({
    code: "forbidden",
    message: "other/repo is not one of this bot's repos.",
    fix: "Wait only on CI of your bot's repos; ask your lead about another repo.",
  });
  expect((await ask("x2", `${RUN}/job/7`)).result).toEqual({
    op: "wait_ci",
    url: RUN,
    next: "Waiting. End your turn now if you have nothing else to do: when it finishes, this thread continues with the outcome and the failing jobs.",
  });
  gh.runs.set(42, { status: "in_progress" });
  await pass(t.id);
  expect(sent).toEqual([]);
  expect((await waits(t.id)).map((w) => w.url)).toEqual([RUN]);
  // It ends: two of five jobs failed.
  gh.runs.set(42, { status: "completed", conclusion: "failure", name: "ci" });
  gh.jobs.set(42, [
    { name: "rust", conclusion: "failure" },
    { name: "check", conclusion: "success" },
    { name: "bun", conclusion: "cancelled" },
    { name: "lint", conclusion: "skipped" },
    { name: "docs", conclusion: "neutral" },
  ]);
  await pass(t.id);
  const line = summary({ kind: "run", repo: "acme/shop", id: 42 }, { kind: "finished", conclusion: "failure", label: "ci", failing: ["rust", "bun"], total: 5 });
  expect(line).toBe("CI you waited on (wait_ci) finished: https://github.com/acme/shop/actions/runs/42 (ci) ended failure: 2 of 5 jobs failed: rust, bun.");
  expect(sent).toEqual([]);
  expect((await taskOf(t.id))?.pending).toBe(line);
  await two.service.db.transaction(t.id, (tx) => follower(clock, two.service).apply(tx, { type: "thread.completed", at: AT, machineId: "devbox", threadId: "th-1", summary: "Done", seq: 100 }));
  await db.admin`update machine_links set live_link = link_id, live_since_ms = ${NOW} where team_id = ${t.id} and machine_id = 'devbox'`;
  await starts(two.service).retry(t.id);
  expect((await taskOf(t.id))?.data).toMatchObject({ state: "running" });
  expect(sent).toEqual([{ team: t.id, threadId: "th-1", message: line as string }]);
  expect(await waits(t.id)).toEqual([]);
  // Nothing is left to read: no next pass, and no second wake.
  await pass(t.id, [one, two]);
  expect(sent.length).toBe(1);
  expect(await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${CI_WAITS}`).toEqual([]);
  node.close();
});

test("a failed train writer's wait follows the replacements through red CI and merge", async () => {
  const teamId = await team(db, "failed-writer");
  await seed(teamId, "m1", "done");
  expect(error(await waitCi(one, teamId, PR, { merged: true }))).toBeUndefined();
  const original = (await taskOf(teamId))!.data;
  const { projectRef, workstreamId, taskId } = original;
  const writer = { ...original, taskId: "T2", state: "running", result: { prUrl: PR }, threadRef: { machineId: "m1", threadId: "th-2" } };
  await as(teamId, async (tx) => {
    await create(tx, { changeId: "X0", repo: "acme/shop", prNumber: 7, prUrl: PR, branch: "b7", headSha: "abc1234", state: "ci_failed", projectRef, workstreamId, taskId, reviews: [], createdAt: AT, updatedAt: AT });
    await tx`update tasks set state = 'failed', data = data || '{"state":"failed"}'::jsonb where n = 1`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data) values ('m1', 'p1', ${workstreamId}, 'running', 'th-2', ${writer}::jsonb)`;
    await tx`insert into ci_waits (task_id, url, created_ms, merged) values (${writer.taskId}, ${PR}, ${NOW}, null)`;
  });
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "abc1234" } });
  gh.checks.set("abc1234", [{ name: "unit", status: "completed", conclusion: "failure", completed_at: AT }]);
  await pass(teamId);
  expect(await waits(teamId)).toEqual([{ task_id: writer.taskId, url: PR, errors: "0", merged: "its CI failed" }]);
  await as(teamId, async (tx) => {
    await tx`update tasks set data = data || '{"result":{"status":"done"}}'::jsonb where n = 2`;
    await tx`update tasks set state = 'done', data = data || '{"state":"done"}'::jsonb where n = 2`;
    const newest = { ...original, taskId: "T3", state: "running", pr: PR, threadRef: { machineId: "m1", threadId: "th-3" } };
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data) values ('m1', 'p1', ${workstreamId}, 'running', 'th-3', ${newest}::jsonb)`;
    await tx`update changes set state = 'merged', data = data || '{"state":"merged"}'::jsonb`;
  });
  await pass(teamId);
  expect(await db.admin`select thread_id from tasks where team_id = ${teamId} and pending_message is not null order by n`).toEqual([{ thread_id: "th-2" }, { thread_id: "th-3" }]);
  expect((await taskOf(teamId))!.data.state).toBe("failed");
  expect(await waits(teamId)).toEqual([]);
});

const HALF_HOUR = 30 * 60_000;

/**
 * Task T1 waits for acme/shop#7 to merge, which T2 of another order writes: T2 in `writer`, ended `ago` ms before now,
 * and the PR's Change in `change`; none, for a PR not on the train.
 */
async function othersPr(name: string, writer: Task["state"], change?: { state: Change["state"]; lastError?: string }, ago = HALF_HOUR): Promise<string> {
  const t = await team(db, name);
  await seed(t, "m1", "done");
  expect(error(await waitCi(one, t, PR, { merged: true }))).toBeUndefined();
  const { projectRef } = (await taskOf(t))!.data;
  const ended = ["done", "failed", "cancelled"].includes(writer) ? { endedAt: new Date(NOW - ago).toISOString() } : {};
  const task = { taskId: "T2", projectRef, workstreamId: "W2", title: "The seam", kind: "write", prompt: "go", profile: "opus", state: writer, attempt: 1, createdAt: AT, result: { prUrl: PR }, threadRef: { machineId: "m1", threadId: "th-2" }, ...ended };
  await as(t, async (tx) => {
    await tx`insert into workstreams (machine_id, project_id, state, data) select machine_id, project_id, 'open', data || '{"workstreamId":"W2"}'::jsonb from workstreams where n = 1`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data) values ('m1', 'p1', 'W2', ${writer}, 'th-2', ${task}::jsonb)`;
    if (change) {
      await create(tx, { changeId: "X0", repo: "acme/shop", prNumber: 7, prUrl: PR, branch: "b7", headSha: "abc1234", projectRef, workstreamId: "W2", taskId: "T2", reviews: [], createdAt: AT, updatedAt: new Date(NOW - HALF_HOUR).toISOString(), ...change });
    }
  });
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "abc1234" } });
  return t;
}
/** What the wait last told T1, which goes on waiting: '' for nothing. */
const toldOf = async (t: string) => (await waits(t))[0]?.merged;
const told = async (t: string, why: string) => {
  expect(await toldOf(t)).toBe(why);
  expect((await taskOf(t))!.pending).toContain(`won't merge as things stand: ${PR}: ${why}. Ask your lead who takes it on`);
};

test("others waiting on a PR hear nothing of a failure its writer is fixing", async () => {
  const t = await othersPr("others-fixing", "running", { state: "ci_failed", lastError: "unit is red" });
  await pass(t);
  expect(await toldOf(t)).toBe("");
  expect((await taskOf(t))!.pending).toBeNull();
});

test("others waiting on a PR hear that it was closed, and wait no more", async () => {
  const t = await othersPr("others-closed", "running");
  gh.pulls.set(7, { state: "closed", merged: false, head: { sha: "abc1234" } });
  await pass(t);
  expect(await waits(t)).toEqual([]);
  expect((await taskOf(t))!.pending).toContain(`won't merge: ${PR}: it was closed without merging.`);
});

test("others waiting on a PR hear that its writer failed once nobody took it over for half an hour, once, and no more after somebody does", async () => {
  const t = await othersPr("others-failed", "failed", { state: "ci_failed", lastError: "unit is red" }, HALF_HOUR - 60_000);
  await pass(t);
  expect(await toldOf(t)).toBe("");
  clock.at = NOW + 60_000;
  await pass(t);
  await told(t, "its CI failed, and its writer failed with nobody taking it over");
  // Told once, and no more once another agent has it.
  await as(t, (tx) => tx`update tasks set pending_message = null where n = 1`);
  await pass(t);
  expect((await taskOf(t))!.pending).toBeNull();
  await as(t, (tx) => tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data)
    select machine_id, project_id, workstream_id, 'running', 'th-3', data || ${{ taskId: "T3", state: "running", pr: PR }}::jsonb from tasks where n = 2`);
  await pass(t);
  expect(await toldOf(t)).toBe("");
});

test("others waiting on a PR hear that its writer was stopped, on the train or not yet", async () => {
  const t = await othersPr("others-stopped", "cancelled", { state: "needs_rebase", lastError: "conflicts with main" });
  await pass(t);
  await told(t, "it conflicts with its base and is back with its writer, and its writer was stopped with nobody taking it over");
  const u = await othersPr("others-stopped-early", "cancelled");
  await pass(u);
  await told(u, "it is not on the train yet, and its writer was stopped with nobody taking it over");
});

test("others waiting on a PR hear that its writer ended without fixing it, not while something will wake it", async () => {
  const t = await othersPr("others-ended", "done", { state: "ci_failed", lastError: "unit is red" });
  await as(t, (tx) => tx`insert into ci_waits (task_id, url, created_ms, merged) values ('T2', ${RUN}, ${NOW}, null)`);
  gh.runs.set(42, { status: "in_progress" });
  await pass(t);
  expect((await waits(t))[0]).toMatchObject({ task_id: "T1", merged: "" });
  await as(t, (tx) => tx`delete from ci_waits where task_id = 'T2'`);
  await pass(t);
  await told(t, "its CI failed, and its writer ended without fixing it");
});

const BLOCKED = `${BLOCKED_PREFIX}review found 1 must-fix`;

test("others waiting on a PR hear nothing for half an hour after a long review found something, however long ago its writer ended", async () => {
  const t = await othersPr("others-long-review", "done", { state: "reviewing" });
  await one.service.db.transaction(t, (tx) => note(tx, clock, "X1", BLOCKED));
  await pass(t);
  expect(await toldOf(t)).toBe("");
  clock.at = NOW + HALF_HOUR;
  await pass(t);
  await told(t, "its review found blocking issues, and its writer ended without fixing it");
});

test("others waiting on a PR hear nothing while a new agent of its order has it, by its result alone", async () => {
  const t = await othersPr("others-replaced", "failed", { state: "reviewing", lastError: BLOCKED });
  await as(t, (tx) => tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data)
    select machine_id, project_id, workstream_id, 'running', 'th-3', (data - 'endedAt') || '{"taskId":"T3","state":"running"}'::jsonb from tasks where n = 2`);
  await pass(t);
  expect(await toldOf(t)).toBe("");
  await as(t, (tx) => tx`delete from tasks where n = 3`);
  await pass(t);
  await told(t, "its review found blocking issues, and its writer failed with nobody taking it over");
});

test("others waiting on a PR hear nothing while its ended writer waits on its checks, unless it conflicts and gets none", async () => {
  const t = await othersPr("others-checks", "done", { state: "reviewing", lastError: BLOCKED });
  await as(t, (tx) => tx`insert into ci_waits (task_id, url, created_ms, merged) values ('T2', ${PR}, ${NOW}, null)`);
  await pass(t);
  expect((await waits(t)).find((w) => w.task_id === "T1")?.merged).toBe("");
  await as(t, async (tx) => {
    await tx`update changes set state = 'needs_rebase', data = data || '{"state":"needs_rebase","lastError":"conflicts with main"}'::jsonb`;
  });
  await pass(t);
  expect((await waits(t)).find((w) => w.task_id === "T1")?.merged).toBe("it conflicts with its base and is back with its writer, and its writer ended without fixing it");
});

test("others waiting on a PR hear nothing while people's reviews of it can't be read", async () => {
  const t = await othersPr("others-unread", "done", { state: "reviewing", lastError: peopleUnread("acme/shop") });
  await pass(t);
  expect(await toldOf(t)).toBe("");
});

test("others waiting on a PR hear that its order is closed", async () => {
  const t = await othersPr("others-order", "done", { state: "reviewing" });
  await pass(t);
  expect(await toldOf(t)).toBe("");
  await as(t, (tx) => tx`update workstreams set state = 'done', data = data || '{"state":"done"}'::jsonb where n = 2`);
  await pass(t);
  await told(t, "it hasn't merged yet, and its order is closed");
});

test("others waiting on a PR hear that it is on hold", async () => {
  const t = await othersPr("others-hold", "running", { state: "ready", lastError: HELD });
  await pass(t);
  await told(t, "it is on hold (its `hold` label)");
});

const closeAsLead = (t: string) =>
  LEAD_CALLS.close?.(two.service, t, { projectRef: { machineId: "m1", projectId: "p1" }, by: "lead:m1/p1", agent: { kind: "lead" } } as never, { workstreamId: "W1", why: "merged" });
const stops = (t: string) => db.admin<{ data: unknown }[]>`select data from jobs where team_id = ${t} and kind = 'tasks.stop' order by job_id`;

test("a closed order's ended writer isn't woken by its wait_ci: the close names it, closes its claude, and the CI's end wakes nothing", async () => {
  const t = await team(db, "closed");
  await seed(t, "m1", "done");
  expect(error(await waitCi(one, t, PR))).toBeUndefined();
  expect(await closeAsLead(t)).toMatchObject({
    workstreamId: "W1",
    state: "done",
    next: "Closed. Dropped the CI and merge waits of T1: they won't wake, so nobody confirms those runs or merges.",
  });
  expect(await waits(t)).toEqual([]);
  // Its claude (and any Monitor of it) is closed: nothing runs on the variables the order took with it.
  expect((await stops(t)).map((s) => s.data)).toEqual([{ thread: { machineId: "m1", threadId: "th-1" }, task: "T1", gone: true }]);
  // The CI it waited on finishes: nothing wakes it.
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "abc1234" } });
  gh.checks.set("abc1234", [{ name: "ci", status: "completed", conclusion: "success", completed_at: AT }]);
  await pass(t, [one, two]);
  expect(sent).toEqual([]);
  expect(await queuedWrites(t)).toEqual([]);
  expect((await taskOf(t))?.data).toMatchObject({ state: "done", attempt: 1 });
  expect((await taskOf(t))?.pending).toBeNull();
});

async function deadPass(t: string, hang: { began: Promise<void> }): Promise<{ end: Promise<void> }> {
  const [job] = await db.admin<{ job_id: string; data: unknown }[]>`
    update jobs set due_at = now(), claim = gen_random_uuid(), started_at = now(), attempts = attempts + 1, leased_until = now() - interval '1 second'
    where team_id = ${t} and kind = ${CI_WAITS} returning job_id, data`;
  const end = ciWaitsJob.outside({ team: t, clock, service: one.service }, { jobId: job?.job_id as string, kind: CI_WAITS, data: job?.data, attempts: 1 });
  await hang.began;
  return { end };
}

test("a pass whose instance died mid-read leaves the wait to the other's, which wakes the task once; the dead pass's late end wakes nothing", async () => {
  const t = await team(db, "dies");
  await seed(t, "m1");
  expect(error(await waitCi(one, t, RUN))).toBeUndefined();
  gh.runs.set(42, { status: "completed", conclusion: "success", name: "ci" });
  gh.jobs.set(42, [{ name: "check", conclusion: "success" }]);
  // Instance one's pass reads GitHub, and the instance dies there: its job's lease runs out, and nothing renews it.
  const hang = gate("/repos/acme/shop/actions/runs/42");
  const doomed = await deadPass(t, hang);
  // The next claim finds the pass begun and unended: a failed try, which runs again once its wait is over.
  await two.jobs();
  await db.admin`update jobs set leased_until = null, due_at = now() where team_id = ${t} and kind = ${CI_WAITS}`;
  await drain([two]);
  const line = "CI you waited on (wait_ci) finished: https://github.com/acme/shop/actions/runs/42 (ci) succeeded: all 1 jobs passed.";
  expect((await taskOf(t))?.pending).toBe(line);
  expect(await queuedWrites(t)).toEqual([]);
  expect(await waits(t)).toEqual([]);
  // The dead pass comes back: it read the same, and finds the wait gone.
  hang.open();
  await doomed.end;
  expect((await taskOf(t))?.pending).toBe(line);
});

/** A read as the service does it, under row security: the team's rows alone (`as` is the superuser's, past it). */
const asTeam = <T>(t: string, work: (tx: Tx) => Promise<T>): Promise<T> => one.service.db.transaction(t, work);

test("a done task's PR checks still running are kept as its wait's progress, and its lane says how far they have got", async () => {
  const t = await team(db, "progress");
  await seed(t, "m1", "done");
  expect(error(await waitCi(one, t, PR))).toBeUndefined();
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "abc1234" } });
  gh.checks.set("abc1234", [
    { name: "unit", status: "completed", conclusion: "success", completed_at: AT },
    { name: "e2e", status: "in_progress", conclusion: null, completed_at: null },
    { name: "lint", status: "queued", conclusion: null, completed_at: null },
  ]);
  await pass(t);
  expect(sent).toEqual([]);
  expect(await db.admin`select progress from ci_waits where team_id = ${t}`).toEqual([{ progress: "1/3" }]);
  const task = (await taskOf(t))?.data as Task;
  const up = await asTeam(t, (tx) => stillUp(tx, [task], NOW));
  expect(upReason(up.get("T1") ?? { watching: undefined, box: false })).toBe(`waiting on wait_ci for ${PR} (1 of 3 checks done)`);
  // A second check done moves it.
  gh.checks.set("abc1234", [
    { name: "unit", status: "completed", conclusion: "success", completed_at: AT },
    { name: "e2e", status: "completed", conclusion: "success", completed_at: AT },
    { name: "lint", status: "queued", conclusion: null, completed_at: null },
  ]);
  await pass(t);
  expect(await db.admin`select progress from ci_waits where team_id = ${t}`).toEqual([{ progress: "2/3" }]);
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "def5678" } });
  gh.checks.set("def5678", []);
  clock.at += 60_000;
  await pass(t);
  const next = await asTeam(t, (tx) => stillUp(tx, [task], clock.at));
  expect(upReason(next.get("T1") ?? { watching: undefined, box: false })).toBe(`waiting on wait_ci for ${PR}`);
  expect(await db.admin`select progress from ci_waits where team_id = ${t}`).toEqual([{ progress: null }]);
});

test("a done task of an open order with an unanswered ask_lead question still waits, on its lead's answer; closed, it doesn't", async () => {
  const t = await team(db, "asked");
  await seed(t, "m1", "done");
  await as(t, async (tx) => {
    await tx`insert into task_questions (task_id, question_id, asked_ms, question) values ('T1', 'q1', ${NOW}, 'Which way?')`;
    await tx`update tasks set asked_ms = ${NOW} where n = 1`;
  });
  const task = (await taskOf(t))?.data as Task;
  const found = await asTeam(t, (tx) => upTasks(tx, undefined, 10, NOW));
  expect(found.map((f) => f.taskId)).toEqual(["T1"]);
  const up = await asTeam(t, (tx) => stillUp(tx, [task], NOW));
  expect(up.get("T1")).toMatchObject({ asked: true });
  expect(upReason(up.get("T1") ?? { watching: undefined, box: false })).toBe("waiting on its lead's answer");
  await db.admin`update workstreams set state = 'done' where team_id = ${t}`;
  expect((await asTeam(t, (tx) => stillUp(tx, [task], NOW))).has("T1")).toBe(false);
});

test("a lane's wait_ci's too many to list are counted by kind, in the hub's words", () => {
  const pr = (n: number) => `https://github.com/acme/shop/pull/${n}`;
  const ci = [40, 41, 42, 43].map((n) => `${pr(n)} (until it merges)`);
  expect(upReason({ watching: undefined, box: false, ci })).toBe("waiting on wait_ci for 4 waits (4 merges)");
  expect(upReason({ watching: undefined, box: false, ci: [RUN] })).toBe(`waiting on wait_ci for ${RUN}`);
});

test("a PR's wait asks GitHub for its checks alone while they run; once they ended, for the PR as it is now, so a head pushed meanwhile is waited for", async () => {
  const t = await team(db, "asks-less");
  await seed(t, "m1");
  await db.admin`insert into github_reads (team_id, repo, subject, told_ms) values (${t}, 'acme/shop', 'heard', 0)`;
  expect(error(await waitCi(one, t, PR))).toBeUndefined();
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "abc1234" } });
  gh.checks.set("abc1234", [{ name: "unit", status: "in_progress", conclusion: null, completed_at: null }]);
  await pass(t);
  gh.asked.length = 0;
  for (let minute = 0; minute < 4; minute++) {
    clock.at += 60_000;
    await pass(t, [minute % 2 ? one : two]);
  }
  expect(gh.asked.map((path) => path.split("?")[0])).toEqual(Array(4).fill("/repos/acme/shop/commits/abc1234/check-runs"));
  // Its checks end, but the PR has a new head no webhook told of: that head's checks are what it waits for.
  gh.checks.set("abc1234", [{ name: "unit", status: "completed", conclusion: "success", completed_at: AT }]);
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "def5678" } });
  gh.checks.set("def5678", [{ name: "unit", status: "in_progress", conclusion: null, completed_at: null }]);
  await pass(t);
  expect((await waits(t)).map((w) => w.url)).toEqual([PR]);
  expect((await taskOf(t))?.pending).toBeNull();
  gh.checks.set("def5678", [{ name: "unit", status: "completed", conclusion: "success", completed_at: AT }]);
  await pass(t);
  expect(await waits(t)).toEqual([]);
  expect((await taskOf(t))?.pending).toContain("all 1 ");
});

const arm = async (t: string, watch: Watch, timeout = 1_500_000) => {
  const task = (await taskOf(t))!.data;
  return asTeam(t, tx => keepMonitor(tx, NOW, task, watch, timeout, "Look again"));
};
const notices = async (t: string) => (await db.admin<{ monitor_wakes: { text: string }[] }[]>`
  select monitor_wakes from tasks where team_id = ${t} and n = 1`)[0]!.monitor_wakes.map(w => w.text);
async function deadlines(t: string) {
  await db.admin`update jobs set due_at = now() where team_id = ${t} and kind = ${MONITOR_DUE}`;
  await drain([one, two]);
}

test("a PR Monitor counts a failed commit status alongside a successful check run", async () => {
  const t = await team(db, "mixed-checks");
  await seed(t, "m1");
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "abc1234" } });
  gh.checks.set("abc1234", [{ name: "build", status: "completed", conclusion: "success", completed_at: AT }]);
  gh.statuses.set("abc1234", [{ context: "external-ci", state: "failure" }]);
  await arm(t, { target: { kind: "pr", repo: "acme/shop", number: 7 }, merged: false });
  await pass(t);
  expect(await notices(t)).toEqual([expect.stringContaining("1 of 2 checks failed: external-ci")]);
});

test("a 90-second PR Monitor reports a newly green commit status on its first poll", async () => {
  const t = await team(db, "recent-status");
  await seed(t, "m1");
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "abc1234" } });
  gh.checks.set("abc1234", [{ name: "build", status: "completed", conclusion: "success", completed_at: new Date(NOW - 180_000).toISOString() }]);
  gh.statuses.set("abc1234", [{ context: "external-ci", state: "success", updated_at: new Date(NOW - 10_000).toISOString() }]);
  await arm(t, { target: { kind: "pr", repo: "acme/shop", number: 7 }, merged: false }, 90_000);
  clock.at = NOW + 60_000;
  await pass(t);
  clock.at = NOW + 90_000;
  await deadlines(t);
  expect(await notices(t)).toEqual([expect.stringContaining("all 2 checks passed")]);
});

test("a PR Monitor waits for a pending status and finishes even with no check runs", async () => {
  const t = await team(db, "status-only");
  await seed(t, "m1");
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "abc1234" } });
  gh.statuses.set("abc1234", [{ context: "external-ci", state: "pending" }]);
  await arm(t, { target: { kind: "pr", repo: "acme/shop", number: 7 }, merged: false });
  await pass(t);
  expect(await notices(t)).toEqual([]);
  gh.statuses.set("abc1234", [{ context: "external-ci", state: "success", updated_at: AT }]);
  await pass(t);
  expect(await notices(t)).toEqual([expect.stringContaining("all 1 checks passed")]);
});

test("a 30-second Monitor reads an already completed run before its deadline", async () => {
  const t = await team(db, "short-monitor");
  await seed(t, "m1");
  gh.runs.set(42, { status: "completed", conclusion: "success", name: "ci" });
  expect(await arm(t, { target: { kind: "run", repo: "acme/shop", id: 42 }, merged: false }, 30_000)).toBe(RUN);
  await drain([one, two]);
  await deadlines(t);
  await pass(t);
  expect(await notices(t)).toEqual([expect.stringContaining("succeeded")]);
});

test("a service Monitor wakes even its own green writer once, then its deadline does nothing", async () => {
  const t = await team(db, "green-monitor");
  await seed(t, "m1", "done", { pr: PR });
  const { projectRef, workstreamId, taskId } = (await taskOf(t))!.data;
  await as(t, tx => create(tx, { changeId: "X0", repo: "acme/shop", prNumber: 7, prUrl: PR, branch: "b7", headSha: "abc1234", state: "ready", projectRef, workstreamId, taskId, reviews: [], createdAt: AT, updatedAt: AT }));
  gh.pulls.set(7, { state: "open", merged: false, head: { sha: "abc1234" } });
  gh.checks.set("abc1234", [{ name: "check", status: "completed", conclusion: "success", completed_at: new Date(NOW - 180000).toISOString() }]);
  expect(await arm(t, { target: { kind: "pr", repo: "acme/shop", number: 7 }, merged: false })).toBe(PR);
  await pass(t, [one, two]);
  expect((await taskOf(t))?.data).toMatchObject({ state: "queued", attempt: 2 });
  expect(await waits(t)).toEqual([]);
  await deadlines(t);
  await pass(t);
  expect(await notices(t)).toEqual([expect.stringContaining("all 1 checks passed")]);
});

test("a merge Monitor waits through a train failure and only wakes once the PR merges", async () => {
  const t = await team(db, "merge-monitor");
  await seed(t, "m1");
  const { projectRef, workstreamId, taskId } = (await taskOf(t))!.data;
  await as(t, tx => create(tx, { changeId: "X0", repo: "acme/shop", prNumber: 7, prUrl: PR, branch: "b7", headSha: "abc1234", state: "ci_failed", projectRef, workstreamId, taskId, reviews: [], createdAt: AT, updatedAt: AT }));
  expect(await arm(t, { target: { kind: "pr", repo: "acme/shop", number: 7 }, merged: true })).toContain(PR);
  await pass(t);
  expect(await notices(t)).toEqual([]);
  await as(t, tx => tx`update changes set state = 'merged', data = data || '{"state":"merged"}'::jsonb`);
  await pass(t, [one, two]);
  await deadlines(t);
  expect(await notices(t)).toEqual([expect.stringContaining(`has merged: ${PR}.`)]);
  expect(await waits(t)).toEqual([]);
});

test("a late GitHub result can't wake twice or claim a newer Monitor on the same run", async () => {
  const t = await team(db, "monitor-race");
  await seed(t, "m1");
  const run = { target: { kind: "run", repo: "acme/shop", id: 42 }, merged: false } as const;
  expect(await arm(t, run)).toBe(RUN);
  gh.runs.set(42, { status: "completed", conclusion: "success", name: "ci" });
  const hang = gate("/repos/acme/shop/actions/runs/42");
  const doomed = await deadPass(t, hang);
  try {
    await deadlines(t);
    expect(await notices(t)).toEqual([expect.stringContaining("timed out")]);
    expect(await arm(t, run)).toBe(RUN);
  } finally {
    hang.open();
    await doomed.end;
  }
  expect(await waits(t)).toHaveLength(1);
  expect(await notices(t)).toHaveLength(1);
  await pass(t);
  expect(await notices(t)).toEqual([expect.stringContaining("timed out"), expect.stringContaining("succeeded")]);
});

test("a timer needs no CI polling, survives a second instance and respects cancellation", async () => {
  const t = await team(db, "timer-monitor");
  await seed(t, "m1");
  expect(await arm(t, { sleepMs: 1200000, output: "ready" })).toContain(new Date(NOW + 1200000).toISOString());
  await pass(t);
  expect(await notices(t)).toEqual([]);
  expect(await db.admin`select 1 from jobs where team_id = ${t} and kind = ${CI_WAITS}`).toEqual([]);
  expect(await db.admin`select 1 from jobs where team_id = ${t} and kind = ${MONITOR_DUE} and due_at between now() + interval '19 minutes' and now() + interval '20 minutes'`).toHaveLength(1);
  await deadlines(t);
  expect(await notices(t)).toEqual(['Monitor "Look again" ready']);
  await arm(t, { sleepMs: 1200000 });
  await as(t, tx => tx`update tasks set state = 'cancelled', data = data || '{"state":"cancelled"}'::jsonb`);
  await deadlines(t);
  expect(await notices(t)).toEqual(['Monitor "Look again" ready']);
  expect(await waits(t)).toEqual([]);
});
