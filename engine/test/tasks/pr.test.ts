// A finished writer's PR, looked up after its end with two instances: the task's checkout's `origin` asked of its
// node (fleetd's fake, linked to one instance), GitHub asked as the team's own App (the stand-in), the PR set
// on the result once, its lead told, and the PR put on the train. GitHub down and back, an instance gone mid-lookup,
// two teams, a PR in another repo of the project, and a lookup that never succeeds beside one that does.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change, Task } from "fleetd/contracts";
import type { Area, OutsideJob } from "../../src/area.ts";
import type { Deps } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import { forRepo } from "../../src/github/index.ts";
import type { Instance } from "../../src/instance.ts";
import { moveBots } from "../../src/machines/move.ts";
import { FOUND_JOB, lookUpPr, PR_JOB, prJobs } from "../../src/tasks/pr.ts";
import { prPorts } from "../../src/tasks/pr_ports.ts";
import { HOST, REVIEW_TASKS } from "../../src/train/host.ts";
import { trainGithub } from "../../src/train/github.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { starts } from "../../src/tasks/launch.ts";
import { bound, type StandIn, standIn } from "../github/standin.ts";
import { AREAS, database, instance, project, type TestDb } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam } from "../link/fixtures.ts";
import { online } from "./machine.ts";

let db: TestDb;
let gh: StandIn;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

/** The PRs the stand-in lists for a branch (`<repo>:<owner>:<branch>`), and the repos it answers 503 for. */
const branchPulls = new Map<string, { number: number; state: string; merged_at: string | null }[]>();
/** Whether the stand-in answers 503 for a repo's open PRs (`pulls?state=open`). */
let openDown: boolean | "silent" = false;
/** The PRs the stand-in lists open in a repo (`pulls?state=open`), newest first. */
const openPulls = new Map<string, { number: number; state: "open"; draft: boolean; head: { ref: string; repo: { full_name: string } } }[]>();
const down = new Set<string>();
/** GitHub's rate limit, spent until `until` (ms since the epoch) for the reads of a PR list, or of one PR; its secondary limit has no time it lifts. */
let spent: { until: number | "secondary"; of: "lists" | "one" } | undefined;
/** Held: the stand-in's answer for a branch's PRs waits for it, once; `arrived` is told when that question comes. */
let held: Promise<void> | undefined;
let arrived: (() => void) | undefined;
/** GitHub as the stand-in, for the team's App. */
let reach: (service: Instance["service"], team: string, repo: string) => ReturnType<typeof forRepo>;

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  db = await database();
  gh = standIn();
  gh.installs = [{ id: 11, account: "acme", all: true, repos: [] }];
  gh.extra = async (request, url) => {
    const m = /^\/repos\/([^/]+\/[^/]+)\/pulls(?:\/(\d+))?$/.exec(url.pathname);
    if (!m || request.method !== "GET") return undefined;
    const repo = m[1] as string;
    if (spent && (spent.of === "one") === (m[2] !== undefined)) {
      if (spent.until === "secondary") return Response.json({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }, { status: 403, headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4999" } });
      const headers = { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(spent.until / 1000) };
      return Response.json({ message: "API rate limit exceeded for installation ID 11." }, { status: 403, headers });
    }
    if (down.has(repo)) return Response.json({ message: "Service Unavailable" }, { status: 503 });
    if (m[2] !== undefined) {
      const number = Number(m[2]);
      return Response.json({ number, state: "open", merged: false, draft: false, head: { ref: "fleetd/T1-add-a-cart", sha: "a".repeat(40), repo: { full_name: repo } }, base: { ref: "main" }, mergeable_state: "clean", node_id: `PR_${number}` });
    }
    const hold = held;
    held = undefined;
    if (hold) arrived?.();
    await hold;
    const head = url.searchParams.get("head");
    if (head === null && url.searchParams.get("state") === "open" && openDown === "silent") return await new Promise<never>(() => {});
    if (head === null && url.searchParams.get("state") === "open" && openDown) return Response.json({ message: "Service Unavailable" }, { status: 503 });
    if (head === null && url.searchParams.get("state") === "open") return Response.json(openPulls.get(repo) ?? []);
    return Response.json(branchPulls.get(`${repo}:${head}`) ?? []);
  };
  const deps: Deps = { endpoints: { api: gh.url, web: gh.url }, sealing: { seal, open }, sleep: async () => {}, app: gh.app };
  reach = (service, team, repo) => forRepo(service, team, repo, undefined, deps);
  // GitHub as the stand-in for the github area, the lookup and the train's enqueue; the train's own jobs aren't run.
  const ports = prPorts(reach, { host: HOST, github: trainGithub(reach), reviewers: REVIEW_TASKS });
  const areas: Area[] = AREAS.filter((a) => a.name !== "train" && a.name !== "status").map((a) =>
    a.name === "github" ? githubArea(deps) : a.name === "tasks" ? { ...a, jobs: { ...a.jobs, ...prJobs(ports) } } : a,
  );
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
});
afterAll(async () => {
  clock.at = NOW;
  await Promise.all(teams.map((t) => t.stop()));
  await Promise.all([one.stop(), two.stop()]);
  gh.stop();
  await db.drop();
});

/** A team with project p1 (and p2, another checkout) on its `devbox`, linked to instance one; with `app`, its GitHub App on acme. */
async function a(name: string, app = true) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  await project(db, t.id, "devbox", "p2");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  if (app) {
    await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p_owner000', 'Ada', 'owner', ${NOW})`;
    // fleetd's App, its installation on acme bound to the team.
    await bound(db.admin, t.id, { id: 11, account: "acme" }, "p_owner000");
    // Its installations read once, as a running team's are: a first read racing another is the github area's case.
    expect(await reach(one.service, t.id, "acme/web")).toBeDefined();
  }
  // Its node says each checkout's origin as git does.
  const origins: Record<string, string> = { "/work/p1": "https://github.com/acme/web.git\n", "/work/p2": "git@github.com:acme/api.git\n" };
  await online(t, 0, () => undefined, {
    run: (cwd, argv) => (argv.join(" ") === "git remote get-url origin" && origins[cwd] !== undefined ? { exitCode: 0, outputTail: origins[cwd] } : { exitCode: 2, outputTail: "error: No such remote 'origin'\n" }),
  });
  const asTeam = <T>(work: (tx: Bun.TransactionSQL) => Promise<T>) =>
    db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${t.id}, true)`;
      return await work(tx);
    });
  return {
    ...t,
    ...order,
    /** A writer that ended done on `branch`, its lookup pending and its job added, as ./follow.ts's end does. */
    async ended(title: string, branch: string, more: Partial<Task> = {}): Promise<Task> {
      const made = await starts(one.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}` });
      const at = new Date(clock.now()).toISOString();
      const task: Task = { ...made, ...more, state: "done", branch, endedAt: at, result: { status: "done", tail: more.result?.tail ?? "All done.", branch, at } };
      await asTeam((tx) => tx`update tasks set state = 'done', ended_at = ${at}, data = ${task}::jsonb, pr_lookup = 1 where n = ${Number(task.taskId.slice(1))}`);
      await one.service.db.transaction(t.id, (tx) => lookUpPr(tx, task.taskId, at));
      return task;
    },
    task: async (taskId: string) => (await db.admin<{ data: Task; pr_lookup: string }[]>`select data, pr_lookup from tasks where team_id = ${t.id} and n = ${Number(taskId.slice(1))}`)[0],
    /** What the team's leads were woken with, oldest first. */
    wakes: async () => (await db.admin<{ trigger: { line: string; text: string } }[]>`select trigger from lead_triggers where team_id = ${t.id} order by n`).map((row) => row.trigger),
    changes: async () => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${t.id} order by n`).map((row) => row.data),
    lookups: () => db.admin<{ attempts: number; error_kind: string | null }[]>`select attempts, error_kind from jobs where team_id = ${t.id} and kind = ${PR_JOB} order by job_id`,
    repo: (name: string, checkout: string) => asTeam((tx) => tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) values ('devbox', 'p1', ${name}, 'devbox', ${checkout}) returning n`),
  };
}

/** Jobs of `kinds` (a LIKE pattern) due now, of every team: a try that failed waits out its backoff, so it isn't due. */
const dueNow = async (kinds: string) =>
  Number((await db.admin<{ n: string }[]>`select count(*) as n from jobs where kind like ${kinds} and due_at <= now() and (leased_until is null or leased_until < now())`)[0]?.n);

/**
 * Runs `via`'s due jobs, and those they add, until no lookup or enqueue (`kinds`) is due. One round may not run them:
 * a team runs two outside jobs at once, and its sweep or watchdog may take those places first.
 */
async function work(via: Instance, kinds = "tasks.pr%"): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await via.jobs();
    if ((await dueNow(kinds)) === 0) return;
  }
  throw new Error(`${kinds} jobs were still due after 20 rounds`);
}

/** The team's PR lookups whose backoff is over, as if their wait had passed. */
const due = (t: TestTeam) => db.admin`update jobs set leased_until = null, claim = null where team_id = ${t.id} and kind like 'tasks.pr%'`;

test("removing a writer's computer before its PR lookup leaves no node to retry", async () => {
  const t = await a("removed-writer");
  const task = await t.ended("Verify", "fleetd/T1-verify");
  await one.service.db.transaction(t.id, (tx) => moveBots(tx, clock, "devbox"));
  await work(two);
  expect(await t.lookups()).toEqual([]);
  expect(Number((await t.task(task.taskId))?.pr_lookup)).toBe(0);
});

test("the repo's open PRs not read (GitHub down, then its branch's PRs too): the lookup is tried again, never with a link in the report, and finds the second PR", async () => {
  const t = await a("open-down");
  const branch = "fleetd/T1-verify";
  branchPulls.set(`acme/web:acme:${branch}`, [{ number: 70, state: "closed", merged_at: "2026-12-14T20:51:14Z" }]);
  openPulls.set("acme/web", [{ number: 72, state: "open", draft: false, head: { ref: `${branch}-2`, repo: { full_name: "acme/web" } } }]);
  openDown = true;
  try {
    const task = await t.ended("Verify", branch, { result: { status: "done", tail: "Related work by someone else: https://github.com/acme/web/pull/90", at: "" } });
    await work(two);
    let row = await t.task(task.taskId);
    expect(row?.pr_lookup).toBe("1");
    expect(row?.data.result?.prUrl).toBeUndefined();
    expect(await t.wakes()).toEqual([]);
    // GitHub still down at the next try, its branch's read too: the merged PR that read confirmed holds, and the
    // report's link isn't taken.
    down.add("acme/web");
    await due(t);
    await work(two);
    row = await t.task(task.taskId);
    expect(row?.pr_lookup).toBe("1");
    expect(row?.data.result?.prUrl).toBeUndefined();
    down.delete("acme/web");
    openDown = false;
    await due(t);
    await work(two);
    row = await t.task(task.taskId);
    expect(row?.data.result?.prUrl).toBe("https://github.com/acme/web/pull/72");
    expect(await t.wakes()).toEqual([{ kind: "line", line: "quiet", workstreamId: task.workstreamId, text: expect.stringContaining("T1's PR: https://github.com/acme/web/pull/72") }] as never);
  } finally {
    openDown = false;
    down.delete("acme/web");
    openPulls.delete("acme/web");
  }
});

test("GitHub's rate limit spent: the lookup, then the PR's enqueue, each wait until it lifts with no failed try, a day after the end too, and the PR goes on the train", async () => {
  const t = await a("spent");
  branchPulls.set("acme/web:acme:fleetd/T1-spent", [{ number: 81, state: "open", merged_at: null }]);
  const waiting = async (kind: string) => {
    const [job] = await db.admin<{ attempts: number; error_kind: string; seconds: number }[]>`
      select attempts, error_kind, extract(epoch from leased_until - now())::int as seconds from jobs where team_id = ${t.id} and kind = ${kind}`;
    expect(job).toMatchObject({ attempts: 0, error_kind: "waiting" });
    // Until the limit lifts, seven minutes on: not the backoff of a failed try.
    expect(job!.seconds).toBeGreaterThan(400);
    expect(job!.seconds).toBeLessThanOrEqual(420);
  };
  const started = clock.at;
  spent = { until: started + 420_000, of: "lists" };
  try {
    const task = await t.ended("Spent", "fleetd/T1-spent");
    await work(two);
    await waiting(PR_JOB);
    // Refused again a day after the end: a limit is no reason to give the PR up.
    clock.at = started + 25 * 3_600_000;
    spent = { until: clock.at + 420_000, of: "lists" };
    await due(t);
    await work(one);
    await waiting(PR_JOB);
    expect((await t.task(task.taskId))?.pr_lookup).toBe("1");
    expect(await t.wakes()).toEqual([]);
    // Lifted for the lookup, and spent again by the time the PR goes on the train.
    spent = { until: clock.at + 420_000, of: "one" };
    await due(t);
    await work(two);
    expect((await t.task(task.taskId))?.data.result?.prUrl).toBe("https://github.com/acme/web/pull/81");
    await waiting(FOUND_JOB);
    expect(await t.changes()).toEqual([]);
    spent = undefined;
    await due(t);
    await work(one);
    expect((await t.changes()).map((c) => c.prNumber)).toEqual([81]);
    expect((await t.wakes()).map((w) => w.line)).toEqual(["quiet"]);
  } finally {
    spent = undefined;
    clock.at = started;
  }
});

test("GitHub's secondary rate limit, with allowance left and no time it lifts: the lookup and the enqueue wait a minute with no failed try, never refused", async () => {
  const t = await a("secondary");
  branchPulls.set("acme/web:acme:fleetd/T1-secondary", [{ number: 82, state: "open", merged_at: null }]);
  const waiting = async (kind: string) => {
    const [job] = await db.admin<{ attempts: number; error_kind: string; seconds: number }[]>`
      select attempts, error_kind, extract(epoch from leased_until - now())::int as seconds from jobs where team_id = ${t.id} and kind = ${kind}`;
    expect(job).toMatchObject({ attempts: 0, error_kind: "waiting" });
    expect(job!.seconds).toBeGreaterThan(40);
    expect(job!.seconds).toBeLessThanOrEqual(60);
  };
  try {
    spent = { until: "secondary", of: "lists" };
    await t.ended("Secondary", "fleetd/T1-secondary");
    await work(two);
    await waiting(PR_JOB);
    spent = { until: "secondary", of: "one" };
    await due(t);
    await work(one);
    await waiting(FOUND_JOB);
    expect((await t.wakes()).map((w) => w.line)).toEqual(["quiet"]);
    spent = undefined;
    await due(t);
    await work(two);
    expect((await t.changes()).map((c) => c.prNumber)).toEqual([82]);
    expect((await t.wakes()).map((w) => w.line)).toEqual(["quiet"]);
  } finally {
    spent = undefined;
  }
});

test("two teams with the same task, branch and machine names: each lookup is its own team's, through its own App", async () => {
  const [x, y] = [await a("apart-x"), await a("apart-y", false)];
  branchPulls.set("acme/web:acme:fleetd/T1-same", [{ number: 9, state: "open", merged_at: null }]);
  const [tx, ty] = [await x.ended("Same", "fleetd/T1-same"), await y.ended("Same", "fleetd/T1-same")];
  expect([tx.taskId, ty.taskId]).toEqual(["T1", "T1"]);
  await work(one);
  expect((await x.task("T1"))?.data.result?.prUrl).toBe("https://github.com/acme/web/pull/9");
  // y has no App: x's is never used for it, and its task stays without a PR.
  expect((await y.task("T1"))?.data.result?.prUrl).toBeUndefined();
  expect((await y.wakes()).map((w) => w.text)).toEqual([expect.stringContaining("isn't installed on acme/web")]);
  expect((await x.changes()).map((c) => c.prNumber)).toEqual([9]);
  expect(await y.changes()).toEqual([]);
});

test("the instance looking a PR up dies mid-lookup: the other runs it again, and the PR is recorded and told once", async () => {
  const t = await a("dies");
  branchPulls.set("acme/web:acme:fleetd/T1-cut", [{ number: 13, state: "open", merged_at: null }]);
  let release = () => {};
  held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const asked = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const task = await t.ended("Cut", "fleetd/T1-cut");
  // Instance one claimed the lookup, began it and died: its row as the jobs loop leaves it then (claimed, its try
  // begun, its lease run out), and its part still waiting on GitHub. The part is the job's own, called as one's loop
  // calls it; no round of one's runs on, as none would on an instance that died.
  const [row] = await db.admin<{ job_id: string; data: unknown }[]>`
    update jobs set claim = gen_random_uuid(), started_at = now(), attempts = 1, leased_until = now() - interval '1 second'
    where team_id = ${t.id} and kind = ${PR_JOB} returning job_id, data`;
  const lookup = one.service.registry.jobs.get(PR_JOB) as OutsideJob;
  const first = lookup.outside({ team: t.id, clock, service: one.service }, { jobId: row?.job_id ?? "", kind: PR_JOB, data: row?.data, attempts: 1 });
  try {
    await asked;
    // Two finds a try that died: a failed try, its backoff; then it runs the lookup again.
    await work(two);
    expect(await t.lookups()).toEqual([{ attempts: 1, error_kind: "died" }]);
    await due(t);
    await work(two);
    expect((await t.task(task.taskId))?.data.result?.prUrl).toBe("https://github.com/acme/web/pull/13");
  } finally {
    // The first answer comes back late (and never stays held past this test): its write finds the lookup settled.
    release();
    held = undefined;
    await first;
  }
  await work(one);
  expect((await t.task(task.taskId))?.pr_lookup).toBe("0");
  expect((await t.wakes()).map((w) => w.line)).toEqual(["quiet"]);
  expect((await t.changes()).map((c) => c.prNumber)).toEqual([13]);
  expect(await t.lookups()).toEqual([]);
});
