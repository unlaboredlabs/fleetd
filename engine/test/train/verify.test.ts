// "Merge, then verify" on two instances against a stand-in GitHub (src/train/lanes.ts, src/train/verify.ts): reviewed
// PRs go into CI side by side and each merges on its own green CI, with no batch, at most `ciAtOnce` at once; a merge
// refused as behind its base goes again, never a failed try; a check red on the base after a merge and again after its
// re-run is bisected, its culprit's PR reverted through GitHub and the revert put first in line, the writer told and
// the lead told once; a flake that passes its re-run reverts nothing. Timing is asserted as a ratio on the test's clock.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { CheckRun } from "fleetd/hub/train/checks";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { GithubError } from "../../src/github/index.ts";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { GithubUnavailable, MERGE_MODE, type Pull, type RepoFile, REVIEW_TASKS, type TrainGithub, WHO_MERGES } from "../../src/train/host.ts";
import { afterMergeGithub } from "../../src/train/github.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { settingsOf } from "../../src/train/settings.ts";
import { bisect, type Seen, WALK } from "../../src/train/verify.ts";
import type { AfterDeps, AfterGithub } from "../../src/train/watched.ts";
import type { VerifyGithub } from "../../src/train/verify.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";
import { simulated, planned, drain, ownTests, waiting, seedTrainTeam, putPull } from "./standin.ts";
import { logs } from "./log_standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const MINUTE = 60_000;
const REPO = "acme/web";
const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;
const BASE = sha("0", 0);

/** GitHub as the stand-in holds it, per team. */
type Hub = {
  pulls: Map<number, Pull>;
  /** The PR each head belongs to, and each PR's checks (on whichever head it has). */
  heads: Map<string, number>;
  ci: Map<number, CheckRun[]>;
  /** The checks on each commit of the base, and the base's commits, newest first. */
  base: Map<string, CheckRun[]>;
  history: string[];
  merges: number[];
  /** GitHub's words refusing the merge of each PR, as many times as listed. */
  refuse: Map<number, string[]>;
  /** The jobs and workflow runs re-run, and each job's log by its id. */
  reruns: number[];
  logs: Map<number, string>;
  /** The event of each workflow run no push started. */
  events?: [number, string][];
  /** The jobs whose log can't be read. */
  unread?: (job: number) => boolean;
  /** The jobs GitHub cut off at their time limit: each reads cancelled, as one somebody stopped does. */
  timedOut: Set<number>;
  /** Every run `cutOff` and the like showed, each attempt of its job too, by its id. */
  attempts: Map<number, CheckRun>;
  /** How often GitHub still fails to re-run a job or say why it was cancelled. */
  down: { rerun: number; why: number };
  /** The workflow file every workflow run ran (`.github/workflows/ci.yml`); absent, none to read. */
  workflow?: string;
  reverts: string[];
  /** The comment each PR the train closed got as it closed. */
  closed: Map<number, string[]>;
  /** Optional hook invoked right after `close` marks a PR closed on the stand-in GitHub, before `close` returns. */
  onClose?: (n: number) => Promise<void>;
  file?: RepoFile;
  batches: number;
  /** The base moved under each PR's head (a person's merge): GitHub, with no up-to-date rule, still merges it. */
  moved: boolean;
};
const hubs = new Map<string, Hub>();
const hubOf = (t: string) =>
  hubs.get(t) ?? (hubs.set(t, { pulls: new Map(), heads: new Map(), ci: new Map(), base: new Map(), history: [BASE], merges: [], refuse: new Map(), reruns: [], logs: new Map(), timedOut: new Set(), attempts: new Map(), down: { rerun: 0, why: 0 }, reverts: [], closed: new Map(), batches: 0, moved: false }), hubs.get(t)!);

const github: TrainGithub = {
  ...waiting,
  pull: async (_s, t, _repo, n) => structuredClone(hubOf(t).pulls.get(n)!),
  diff: async (_s, t, _repo, _base, head) => diffOf(hubOf(t).heads.get(head) ?? 0),
  checks: async (_s, t, _repo, head) => ({ runs: hubOf(t).ci.get(hubOf(t).heads.get(head) ?? -1) ?? hubOf(t).base.get(head) ?? [], statuses: [] }),
  // A PR behind its base is rebased onto it: a new head, the same patch.
  rebase: async (_s, t, _repo, pull) => {
    if (pull.mergeable_state !== "behind") return { kind: "current" };
    const h = hubOf(t);
    const moved = sha(pull.head.sha.startsWith("a") ? "f" : "a", pull.number);
    h.heads.set(moved, pull.number);
    h.pulls.set(pull.number, { ...pull, mergeable_state: "clean", head: { ...pull.head, sha: moved } });
    return { kind: "rebased", sha: moved };
  },
  contains: async (_s, t) => !hubOf(t).moved,
  // The base's head is its newest commit.
  branchSha: async (_s, t) => hubOf(t).history[0]!,
  close: async (_s, t, _repo, n, comment) => {
    const h = hubOf(t);
    h.closed.set(n, [...(h.closed.get(n) ?? []), comment]);
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed" });
    await h.onClose?.(n);
  },
  required: async () => ({ names: ["unit"], complete: true }),
  file: async (_s, t, _repo, path) => {
    const workflow = hubOf(t).workflow;
    if (path === CI_FILE) return workflow === undefined ? undefined : { text: workflow };
    return path === ".fleetd/train.json" ? hubOf(t).file : undefined;
  },
  recentCommits: async (_s, t, _repo, ref, count) => {
    const h = hubOf(t).history;
    const at = h.indexOf(ref);
    return at < 0 ? [] : h.slice(at, at + count);
  },
  status: async () => {},
  merge: async (_s, t, _repo, n) => {
    const h = hubOf(t);
    const said = h.refuse.get(n)?.shift();
    if (said !== undefined) {
      // Behind its base: GitHub says so, and the PR shows behind until it is rebased.
      h.pulls.set(n, { ...h.pulls.get(n)!, mergeable_state: "behind" });
      throw new GithubError(said, 405);
    }
    h.merges.push(n);
    h.history.unshift(sha("c", n));
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed", merged: true, merge_commit_sha: sha("c", n) });
    return sha("c", n);
  },
  rerunJob: async (_s, t, _repo, id) => void hubOf(t).reruns.push(id),
  createBranch: async (_s, t) => {
    hubOf(t).batches++;
    throw new Error("merging, then verifying forms no batch");
  },
};
/** The jobs' logs, read as from GitHub: through its redirect to another host. That host refuses those of `unread`. */
const logsAt = logs({ now: () => clock.now() }, (t, job) => (hubOf(t).unread?.(job) ? { host: () => new Response("no", { status: 403 }) } : (hubOf(t).logs.get(job) ?? "")));
const afterGithub: AfterGithub = {
  defaultBranch: async () => "main",
  checkRuns: async (_s, t, _repo, ref) => hubOf(t).base.get(ref) ?? [],
  shaRunEvents: async (_s, t) => hubOf(t).events ?? [],
  rerunJob: async (_s, t, _repo, job) => {
    if (hubOf(t).down.rerun-- > 0) throw new GithubError("This workflow run is in progress", 403);
    hubOf(t).reruns.push(job);
  },
  hitTimeLimit: async (_s, t, _repo, job) => {
    if (hubOf(t).down.why-- > 0) throw new GithubError("Bad Gateway", 502);
    return hubOf(t).timedOut.has(job);
  },
  checkAttempts: async (_s, t, _repo, _sha, name) => [...hubOf(t).attempts.values()].filter((r) => r.name === name),
  rerunFailedJobs: async (_s, t, _repo, run) => void hubOf(t).reruns.push(run),
  jobLog: afterMergeGithub(logsAt.open).jobLog,
  scheduledRuns: async () => [],
  runJobs: async () => [],
  commitsSince: async () => ({ commits: [], total: 0 }),
  mergedPulls: async () => [],
  mergedBy: async () => undefined,
};
const verifyGithub: VerifyGithub = {
  workflowRun: async (_s, t, _repo, run) => {
    if (hubOf(t).workflow === undefined) throw new GithubError(`GitHub refused (404): run ${run} not found`, 404);
    return { path: CI_FILE, head_sha: hubOf(t).history[0]! };
  },
  mergedPullsOf: async (_s, t, _repo, at) => [...hubOf(t).pulls.values()].filter((p) => p.merge_commit_sha === at).map((p) => p.number),
  // GitHub's revert of #n: a PR of its own, 500 + n.
  revertPull: async (_s, t, _repo, n, body) => {
    const h = hubOf(t);
    h.reverts.push(`#${n}: ${body}`);
    const number = 500 + n;
    h.heads.set(sha("r", n), number);
    h.pulls.set(number, { number, state: "open", merged: false, draft: false, title: `Revert "PR ${n}"`, node_id: `PR_${number}`, mergeable_state: "clean", head: { ref: `revert-${n}`, sha: sha("r", n), repo: { full_name: REPO } }, base: { ref: "main", repo: { default_branch: "main" } } });
    return { number, url: `https://github.com/${REPO}/pull/${number}` };
  },
};
const after: AfterDeps = { github: afterGithub, verify: verifyGithub, settings: (service, team, repo, base) => settingsOf(github, service, team, repo, base) };
const messages: { taskId: string; text: string }[] = [];
const deps: TrainDeps = {
  host: { ...simulated, whoMerges: WHO_MERGES, mergeMode: MERGE_MODE },
  github,
  reviewers: { ...REVIEW_TASKS, message: async (_s, _t, _r, taskId, text) => void messages.push({ taskId, text }) },
};
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;
const at: Record<string, { projectRef: { machineId: string; projectId: string }; workstreamId: string; author: string }> = {};

beforeAll(async () => {
  db = await database();
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps, after) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  for (const i of [one, two]) logsAt.reach(i.service);
});
afterAll(async () => {
  logsAt.stop();
  await stopCluster(db, one, two);
});

const { clock, ownTest } = ownTests(NOW, () => db, newTeam);
let teams = 0;
/** A team whose bot fleetd merges, merging, then verifying; its order, its writer and its lead. */
async function newTeam(name: string): Promise<string> {
  const { teamId, ...rest } = await seedTrainTeam(db, one, clock, `${name}${++teams}`, { brief: { goal: "Ship it", why: "It is done.", pointers: [], constraints: [], doneWhen: ["It ships"] }, merges: "fleetd", mergeMode: "verify_after", lead: true });
  at[teamId] = rest;
  hubOf(teamId).base.set(BASE, [job(1, 1, "unit", "success")]);
  return teamId;
}

/** A check run of Actions job `id` in workflow run `run`; `conclusion` null while it runs. */
const job = (id: number, run: number, name: string, conclusion: string | null): CheckRun => ({
  id,
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  html_url: `https://github.com/${REPO}/actions/runs/${run}/job/${id}`,
});
const iso = (ms: number) => new Date(ms).toISOString();
const pr = (t: string, n: number) => putPull(hubOf(t), n, { repo: REPO });
/** Every train job of the team made due now and run on both instances, a few rounds over. */
const settle = async (t: string, rounds = 3) => {
  for (let i = 0; i < rounds; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and team_id = ${t}`;
    await drain([one, two]);
  }
};
const change = async (t: string, id: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${t} and n = ${Number(id.slice(1))}`)[0]!.data;
const states = async (t: string, ids: string[]) => Promise.all(ids.map(async (id) => (await change(t, id)).state));
/** The PR enqueued through one instance, its reviewer's clean verdict recorded through the other. */
async function reviewed(t: string, n: number, workstreamId?: string): Promise<string> {
  const x = await enqueue(deps, one.service, t, at[t]!.projectRef, workstreamId ? { prUrl: `https://github.com/${REPO}/pull/${n}`, workstreamId } : { prUrl: `https://github.com/${REPO}/pull/${n}`, taskId: at[t]!.author });
  await settle(t, 2);
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${t} and change_id = ${x.changeId} order by task_id desc`;
  const caller: LeadCaller = { projectRef: at[t]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } };
  await calls.review_verdict!(two.service, t, caller, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  return x.changeId;
}
/** What the project's lead was woken with: its triggers still pending, and the wakes queued for its machine. */
const leadLines = async (t: string) => [
  ...(await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${t}`).map((r) => r.text ?? ""),
  ...(await db.admin<{ text: string }[]>`select message::text as text from queued_writes where team_id = ${t} and thread_id = 'th-lead'`).map((r) => r.text),
];
const fixOrders = async (t: string) => db.admin`select n, data from workstreams where team_id = ${t} and data -> 'source' ->> 'channel' = 'train'`;

ownTest("reviewed PRs run CI side by side, and each merges on its own green CI with no batch", async ({ a, time }) => {
  for (const n of [1, 2, 3]) pr(a, n);
  const ids = [await reviewed(a, 1), await reviewed(a, 2), await reviewed(a, 3)];
  await settle(a);
  expect(await states(a, ids)).toEqual(["ci", "ci", "ci"]);
  // The second goes green first: it merges at once, the others still in CI.
  time.ms += 5 * MINUTE;
  hubOf(a).ci.set(2, [job(20, 2, "unit", "success")]);
  await settle(a);
  expect(await states(a, ids)).toEqual(["ci", "merged", "ci"]);
  // The third goes red, and again on its one re-run: it goes back to its writer, holding no other.
  hubOf(a).ci.set(3, [job(30, 3, "unit", "failure")]);
  hubOf(a).ci.set(1, [job(10, 1, "unit", "success")]);
  await settle(a);
  expect(hubOf(a).reruns).toEqual([30]);
  hubOf(a).ci.set(3, [job(31, 3, "unit", "failure")]);
  await settle(a);
  await settle(a);
  expect(await states(a, ids)).toEqual(["merged", "merged", "ci_failed"]);
  expect(hubOf(a).merges).toEqual([2, 1]);
  expect(hubOf(a).batches).toBe(0);
});

/** PRs `ns` merged one after the other on green CI, each its own commit `c…n` on the base. */
async function mergedInTurn(t: string, ns: number[]): Promise<string[]> {
  const ids: string[] = [];
  for (const n of ns) {
    pr(t, n);
    ids.push(await reviewed(t, n));
    hubOf(t).ci.set(n, [job(n * 10, n, "unit", "success")]);
    await settle(t);
    await settle(t);
  }
  expect(hubOf(t).merges.slice(-ns.length)).toEqual(ns);
  return ids;
}

ownTest("a check red on the base again after its re-run is bisected: the culprit is reverted first, its writer and the lead told once", async ({ a, time }) => {
  const [, second] = await mergedInTurn(a, [1, 2]);
  // Green on the first merge, red from the second, which passed on its own CI.
  hubOf(a).base.set(sha("c", 1), [job(101, 11, "unit", "success")]);
  hubOf(a).base.set(sha("c", 2), [job(102, 12, "unit", "failure")]);
  time.ms += 2 * MINUTE;
  await settle(a);
  // A failure is re-run once first, as in "Test, then merge".
  expect(hubOf(a).reruns).toEqual([102]);
  expect(hubOf(a).reverts).toEqual([]);
  hubOf(a).base.set(sha("c", 2), [job(103, 12, "unit", "failure")]);
  time.ms += 2 * MINUTE;
  await settle(a);
  await settle(a);
  // Bisected onto the second PR: GitHub's revert of it, enqueued under its order at the front of the line.
  expect(hubOf(a).reverts.map((r) => r.split(":")[0])).toEqual(["#2"]);
  expect(hubOf(a).reverts[0]).toContain("Reverts #2");
  const [revert] = await db.admin<{ n: string; data: Change; train_order: string }[]>`select n, data, train_order from changes where team_id = ${a} and pr_number = 502`;
  expect(revert?.data.workstreamId).toBe((await change(a, second!)).workstreamId);
  const [first] = await db.admin<{ min: string }[]>`select min(train_order) as min from changes where team_id = ${a}`;
  expect(revert?.train_order).toBe(first?.min);
  // Its writer hears what to do; the lead hears once, and no fix order opens.
  expect(messages.filter((m) => m.taskId === at[a]!.author && m.text.includes("reverted it in https://github.com/acme/web/pull/502"))).toHaveLength(1);
  const told = (await leadLines(a)).filter((l) => l.includes("reverted:"));
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("https://github.com/acme/web/pull/2");
  // Later passes tell it nothing more and revert nothing more.
  time.ms += 2 * MINUTE;
  await settle(a);
  expect((await leadLines(a)).filter((l) => l.includes("reverted:"))).toHaveLength(1);
  expect(hubOf(a).reverts).toHaveLength(1);
  expect(await fixOrders(a)).toHaveLength(0);
});

/** PRs 1 and 2 merged. `show`, the checks since on the second: `packaged`, of CI (run 12), and `edge`, another workflow's (run 13) that only repeats what CI ended as. */
async function packagedAndEdge(t: string, time: { ms: number }) {
  await mergedInTurn(t, [1, 2]);
  const h = hubOf(t);
  h.base.set(sha("c", 1), [job(101, 11, "unit", "success"), job(102, 11, "packaged", "success"), job(103, 10, "edge", "success")]);
  const last = iso(time.ms);
  const show = async (packaged: CheckRun, edge: CheckRun) => {
    for (const r of [packaged, edge]) h.attempts.set(r.id, r);
    h.base.set(sha("c", 2), [{ ...job(110, 12, "unit", "success"), completed_at: last }, packaged, edge]);
    time.ms += 2 * MINUTE;
    await settle(t);
    await settle(t);
  };
  return { h, show };
}
/** `run`, taking the minute up to `ms`. */
const ranTo = (ms: number, run: CheckRun): CheckRun => ({ ...run, started_at: iso(ms - MINUTE), completed_at: iso(ms) });

type End = "cut" | "stopped" | "failure" | "success";
type Case = { ends: End[]; newer?: true; own?: number; down?: Partial<Hub["down"]>; did: [number, string[], string[]] };

/**
 * What the train does on the second merge when `packaged` ends as `ends` says, one run after another, the first 17
 * minutes before its CI's last job; `edge` repeats what that run was, or fails on its own, again `own` minutes after
 * the first cut-off. `newer`: a third PR merges green meanwhile. `down`: GitHub fails that often at first. Answers how
 * often the job ran again, the PRs reverted and the checks given a fix order.
 */
async function decided(t: string, time: { ms: number }, { ends, newer, own, down }: Case): Promise<Case["did"]> {
  const { h, show } = await packagedAndEdge(t, time);
  Object.assign(h.down, down);
  const packaged: CheckRun[] = [];
  const edge: CheckRun[] = [];
  const cutAt = time.ms - 17 * MINUTE;
  const ran = (name: "packaged" | "edge") => {
    if (name === "packaged") {
      const end = ends[packaged.length]!;
      const id = 111 + packaged.length;
      if (end === "cut") h.timedOut.add(id);
      packaged.push(ranTo(packaged.length === 0 ? cutAt : time.ms, job(id, 12, "packaged", end === "cut" || end === "stopped" ? "cancelled" : end)));
      return;
    }
    const again = edge.length > 0;
    const red = own !== undefined || packaged.at(-1)!.conclusion !== "success";
    const at = own === undefined ? time.ms + (again ? MINUTE : 0) : again ? cutAt + own * MINUTE : cutAt - 13 * MINUTE;
    edge.push(ranTo(at, job(120 + edge.length, 13, "edge", red ? "failure" : "success")));
  };
  ran("packaged");
  ran("edge");
  let seen = 0;
  for (let i = 0; i < 12; i++) {
    await show(packaged.at(-1)!, edge.at(-1)!);
    if (newer && i === 0) {
      h.base.set(sha("c", 3), [job(131, 14, "unit", "success"), job(132, 14, "packaged", "success"), job(133, 15, "edge", "success")]);
      await mergedInTurn(t, [3]);
    }
    time.ms += 5 * MINUTE;
    const asked = h.reruns.slice(seen);
    seen = h.reruns.length;
    if (asked.some((id) => id < 120)) ran("packaged");
    if (asked.some((id) => id >= 120)) ran("edge");
  }
  const orders = (await fixOrders(t)).map((o: unknown) => /`(packaged|edge)`/.exec(JSON.stringify(o))![1]!);
  return [packaged.length - 1, h.reverts.map((r) => r.split(":")[0]!), orders.sort()];
}

const BOTH = ["edge", "packaged"];

// The whole decision, as the hub's table has it: the merge is blamed only for a failure of the job's own that repeats,
// or for a check's own; whatever else stays red gets a fix order. A job somebody stopped is never run again.
const CASES: Case[] = [
  { ends: ["cut", "success"], did: [1, [], []] },
  { ends: ["cut", "cut", "success"], did: [1, [], BOTH] },
  { ends: ["cut", "stopped"], did: [1, [], ["edge"]] },
  { ends: ["cut", "failure", "success"], did: [2, [], []] },
  { ends: ["cut", "failure", "cut"], did: [2, [], BOTH] },
  { ends: ["cut", "failure", "failure"], did: [2, ["#2"], []] },
  { ends: ["failure", "success"], did: [1, [], []] },
  { ends: ["failure", "failure"], did: [1, ["#2"], []] },
  { ends: ["failure", "cut", "success"], did: [2, [], ["edge"]] },
  { ends: ["failure", "cut", "cut"], did: [2, [], BOTH] },
  { ends: ["failure", "cut", "stopped"], did: [2, [], ["edge"]] },
  { ends: ["failure", "cut", "failure"], did: [2, ["#2"], []] },
  { ends: ["cut", "success"], newer: true, did: [1, [], []] },
  { ends: ["cut", "cut"], newer: true, did: [1, [], []] },
  { ends: ["stopped"], newer: true, did: [0, [], []] },
  // `edge` red on its own before the cut-off, and again before it, or once the job had run again: its merge's failure.
  { ends: ["cut", "failure", "success"], own: -1, did: [2, ["#2"], []] },
  { ends: ["cut", "failure", "success"], own: 60, did: [2, ["#2"], []] },
  // Beside a second cut-off it may as well repeat that.
  { ends: ["cut", "cut"], own: 60, did: [1, [], BOTH] },
  // GitHub failing to run it again, or to say why it was cancelled, at first and for good.
  { ends: ["cut", "success"], down: { rerun: 2 }, did: [1, [], []] },
  { ends: ["cut", "success"], down: { why: 2 }, did: [1, [], []] },
  { ends: ["cut"], down: { rerun: Infinity }, did: [0, [], BOTH] },
  { ends: ["cut"], down: { why: Infinity }, did: [0, [], BOTH] },
];
for (const c of CASES) {
  const beside = [c.newer && "a newer merge green", c.own !== undefined && `the other check red on its own, again ${c.own} minutes after`, c.down && `GitHub failing ${Object.entries(c.down).map(([what, times]) => `${what} ${times} times`)}`].filter(Boolean);
  ownTest(`a job on main and a check beside it: ${[c.ends.join(", "), ...beside].join("; ")}`, async ({ a, time }) => {
    expect(await decided(a, time, c)).toEqual(c.did);
  });
}

type Ends = string[];
const TEST = "(fail) guard > counts the commits [5028.00ms]";
const OTHER = "(fail) breaker > follows [12.00ms]";
/** What `edge` prints as it reports CI's red run: with its link in the error, in plain output before it, or nowhere. */
const EXIT = "##[error]Process completed with exit code 1.";
const PLAIN = `CI ended failure on 0123456789ab (https://github.com/${REPO}/actions/runs/12)\n${EXIT}`;
const LINKED = `##[error]${PLAIN}`;
const UNLINKED = `##[error]CI ended failure on 0123456789ab\n${EXIT}`;

// On 2026-12-28 the re-run of `edge / ci` read the failure of a job that had not run again, and a sound merge got a revert
// (the hub's rows, in its train_verify_flow.test.ts): a check whose error links another workflow run is run again only
// once that one passed, and never blames a merge itself. On the second merge, CI (run 12) has `tests`, red at minute 6;
// `edge` (run 13), first in GitHub's list, reports CI's result, red at 16, beside `cli`; `engine`, cut off, is CI's: running
// it again alone carries `tests` over into the new attempt: a new id, its old times, not run. `compile` has a workflow of its
// own; `nightly`, a scheduled run whose other job goes on. How each job's runs end: `ok`, `cut` or red with this in its log.
for (const { what, tests = [TEST, "ok"], edge = [], says = LINKED, unread, of = 500, held, cli, compile, engine, nightly, before, refused, did, asked } of [
  { what: "passes when run again", engine: ["cut", "ok"], did: [[], []], asked: ["engine", "tests", "edge"] },
  { what: "fails again", engine: ["cut", "ok"], tests: [TEST, TEST], did: [["#2"], []], asked: ["engine", "tests"] },
  { what: "fails on another test", tests: [TEST, OTHER], did: [[], []], asked: ["tests"] },
  { what: "isn't run again, as GitHub refuses", refused: true, did: [[], ["tests"]], asked: [] },
  { what: "passes, a job beside the check red first", cli: ["##[error]no space left", "ok"], did: [[], []], asked: ["tests", "13"] },
  { what: "passes, the check itself cut off first", edge: ["cut"], did: [[], []], asked: ["edge", "tests", "edge"] },
  { what: "passes, and the check then fails by itself", edge: [LINKED, "##[error]no space left"], did: [["#2"], []], asked: ["tests", "edge"] },
  { what: "fails again, a nightly there still going", nightly: true, tests: [TEST, TEST], did: [["#2"], []], asked: ["tests"] },
  { what: "is flaky, a build broken beside it", tests: [TEST, OTHER], compile: ["error TS2304", "error TS2304"], did: [["#2"], []], asked: ["compile", "tests"] },
  { what: "fails again since the merge before", tests: [TEST, TEST], before: "failure", did: [["#1"], []], asked: ["tests", "90"] },
  { what: "fails on another test, the merge before green", tests: [TEST, OTHER], before: "success", did: [[], []], asked: ["tests", "90"] },
  { what: "passes, the link in plain output", says: PLAIN, did: [[], []], asked: ["tests", "edge"] },
  // Nothing tells a report that names no run from a failure of its own: judged as one, the merge is taken back.
  { what: "passes, the check linking no run", says: UNLINKED, did: [["#2"], []], asked: ["edge", "tests"] },
  // A log GitHub doesn't give settles nothing: its job goes again once, then waits, unjudged, until it is read or the watch ends.
  { what: "passes, the check's log not to be had at first", unread: 2, did: [[], []], asked: ["edge", "tests"] },
  { what: "fails on another test, the check's log never to be had", unread: Infinity, held: true, tests: [TEST, OTHER], did: [[], []], asked: ["edge", "tests"] },
  { what: "fails again, the check's log never to be had", unread: Infinity, tests: [TEST, TEST], did: [["#2"], []], asked: ["edge", "tests"] },
  // Nor does one hold back the job that really failed, or that job itself: CI and the check would wait for each other.
  { what: "fails again, the log of a job beside it never to be had", unread: Infinity, of: 100, tests: [TEST, TEST], engine: ["##[error]lost runner", "ok"], did: [["#2"], []], asked: ["12"] },
  { what: "passes, its own log never to be had", unread: Infinity, of: 200, did: [[], []], asked: ["tests", "edge"] },
  { what: "fails again, its first log never to be had, a build beside the check broken", unread: Infinity, of: 2000, tests: [TEST, TEST], cli: ["error TS2304", "error TS2304"], did: [["#2"], []], asked: ["tests", "13"] },
  // And no merge is taken back on one: the job's first and second log are both read before it counts as failed again.
  { what: "fails on another test, its first log not to be had at first", unread: 4, of: 2000, tests: [TEST, OTHER], did: [[], []], asked: ["tests"] },
  { what: "fails again, its first log not to be had at first", unread: 4, of: 2000, tests: [TEST, TEST], did: [["#2"], []], asked: ["tests"] },
  { what: "fails again, its first log never to be had", unread: Infinity, of: 2000, held: true, tests: [TEST, TEST], did: [[], []], asked: ["tests"] },
  { what: "fails on another test, its second log not to be had at first", unread: 2, of: 2001, tests: [TEST, OTHER], edge: ["ok"], did: [[], []], asked: ["tests"] },
] as { what: string; tests?: Ends; edge?: Ends; says?: string; unread?: number; of?: number; held?: true; cli?: Ends; compile?: Ends; engine?: Ends; nightly?: true; before?: string; refused?: true; did: [string[], string[]]; asked: string[] }[]) {
  ownTest(`a check that reports another workflow's run, whose red job ${what}`, async ({ a, time }) => {
    await mergedInTurn(a, [1, 2]);
    const h = hubOf(a);
    const names = ["tests", "engine", "edge", "cli", "compile"];
    const green = names.map((name, i) => job(20 + i, 10, name, "success"));
    if (before) h.base.set(BASE, green);
    h.base.set(sha("c", 1), before ? [job(90, 11, "tests", "cancelled")] : green);
    if (refused) h.down.rerun = Infinity;
    if (nightly) h.events = [[15, "schedule"]];
    let asks = 0;
    if (unread) h.unread = (id) => String(id).startsWith(String(of)) && ++asks <= unread;
    const start = time.ms - 16 * MINUTE;
    const jobs: { name: string; run: number; ends: Ends; shown: CheckRun[]; n: number }[] = [];
    const show = (j: (typeof jobs)[number], id: number, endMs: number) => {
      const reads = j.name === "edge" && j.n >= j.ends.length;
      const red = jobs.some((x) => x.run === 12 && x.shown.at(-1)?.conclusion !== "success");
      const end = reads ? (red ? says : "ok") : j.ends[Math.min(j.n++, j.ends.length - 1)]!;
      if (end === "cut") h.timedOut.add(id);
      const conclusion = end === "ok" ? "success" : end === "cut" ? "cancelled" : "failure";
      if (conclusion === "failure") h.logs.set(id, end);
      j.shown.push(ranTo(endMs, job(id, j.run, j.name, conclusion)));
      h.attempts.set(id, j.shown.at(-1)!);
    };
    const again = (j: (typeof jobs)[number]) => show(j, j.shown.at(-1)!.id + 1, time.ms);
    for (const [name, run, id, minute, ends] of [["engine", 12, 1000, 15, engine], ["tests", 12, 2000, 6, tests], ["compile", 14, 3000, 9, compile], ["cli", 13, 4000, 3, cli], ["edge", 13, 5000, 16, edge]] as [string, number, number, number, Ends?][]) {
      if (!ends) continue;
      jobs.push({ name, run, ends, shown: [], n: 0 });
      show(jobs.at(-1)!, id, start + minute * MINUTE);
    }
    const order: string[] = [];
    let read = 0;
    for (let i = 0; i < 14; i++) {
      const extra = nightly ? [ranTo(start + MINUTE, job(6000, 15, "fast", "failure")), job(6001, 15, "slow", null)] : [];
      h.base.set(sha("c", 2), [...extra, ...[...jobs].reverse().map((j) => j.shown.at(-1)!)]);
      time.ms += 5 * MINUTE;
      await settle(a);
      for (const id of h.reruns.slice(read)) {
        const of = jobs.find((j) => j.shown.some((r) => r.id === id));
        order.push(of?.name ?? String(id));
        if (id === 90) h.base.set(sha("c", 1), [job(91, 11, "tests", before!)]);
        else if (of) {
          again(of);
          for (const j of jobs.filter((x) => x !== of && x.run === of.run)) {
            const was = j.shown.at(-1)!;
            j.shown.push({ ...was, id: was.id + 1 });
            h.logs.set(was.id + 1, h.logs.get(was.id) ?? "");
            h.attempts.set(was.id + 1, j.shown.at(-1)!);
          }
        } else for (const j of jobs.filter((x) => x.run === id && x.shown.at(-1)!.conclusion !== "success")) again(j);
      }
      read = h.reruns.length;
    }
    const orders = (await fixOrders(a)).map((o: unknown) => /`(tests|engine|edge|cli|compile)`/.exec(JSON.stringify(o))![1]!);
    expect([h.reverts.map((r) => r.split(":")[0]!), orders]).toEqual(did);
    expect(order).toEqual(asked);
    if (!held) return;
    // The watch's six hours end the wait.
    const watched = () => db.admin`select 1 from train_watches where team_id = ${a} and sha = ${sha("c", 2)}`;
    expect(await watched()).toHaveLength(1);
    time.ms += 6 * 60 * MINUTE;
    await settle(a);
    expect([(await watched()).length, h.reverts.length, (await fixOrders(a)).length]).toEqual([0, 0, 0]);
  });
}

// The same test fails on two merges, and the one whose CI ends first has no readable log: only that one is left unjudged,
// and the first merge is taken back on the other's (the hub's rows).
for (const [unread, asked] of [[2000, [2000, 1000]], [1000, [1000, 2000]]] as const) {
  ownTest(`a log not to be had on one merge (job ${unread}) holds back no other merge's failure`, async ({ a, time }) => {
    await mergedInTurn(a, [1, 2]);
    const h = hubOf(a);
    h.base.set(BASE, [job(1, 10, "tests", "success")]);
    h.unread = (id) => id === unread;
    for (let i = 0; i < 8; i++) {
      for (const [n, run, id] of [[1, 11, 1000], [2, 12, 2000]] as const) {
        const now = h.reruns.includes(id) ? id + 1 : id;
        h.logs.set(now, TEST);
        // The other's CI still runs, or, the newer merge's, hasn't begun.
        const early = id !== unread && i === 0;
        h.base.set(sha("c", n), early && n === 2 ? [] : [job(now, run, "tests", early ? null : "failure")]);
      }
      time.ms += 4 * MINUTE;
      await settle(a);
    }
    expect([h.reruns, h.reverts.map((r) => r.split(":")[0]), await fixOrders(a)]).toEqual([asked, ["#1"], []]);
  });
}

ownTest("a job cut off twice that somebody re-runs green before the check that repeated it is judged blames no merge", async ({ a, time }) => {
  const { h, show } = await packagedAndEdge(a, time);
  h.timedOut.add(111).add(112);
  const first = ranTo(time.ms, job(120, 13, "edge", "failure"));
  await show(ranTo(time.ms - 17 * MINUTE, job(111, 12, "packaged", "cancelled")), first);
  await show(ranTo(time.ms, job(112, 12, "packaged", "cancelled")), first);
  expect(h.reruns).toEqual([111, 120]);
  const edge = ranTo(time.ms, job(121, 13, "edge", "failure"));
  await show(ranTo(time.ms + MINUTE, job(113, 12, "packaged", "success")), edge);
  expect(h.reverts).toEqual([]);
});

/** PRs 1 and 2 merged; `unit` green on the first, red on the second and again on its re-run: PR 2 bisected and reverted in PR 502. */
async function reverted(t: string, time: { ms: number }): Promise<string> {
  await mergedInTurn(t, [1, 2]);
  hubOf(t).base.set(sha("c", 1), [job(101, 11, "unit", "success")]);
  hubOf(t).base.set(sha("c", 2), [job(102, 12, "unit", "failure")]);
  time.ms += 2 * MINUTE;
  await settle(t);
  hubOf(t).base.set(sha("c", 2), [job(103, 12, "unit", "failure")]);
  time.ms += 2 * MINUTE;
  await settle(t);
  await settle(t);
  expect(hubOf(t).reverts.map((r) => r.split(":")[0])).toEqual(["#2"]);
  const [revert] = await db.admin<{ n: string }[]>`select n from changes where team_id = ${t} and pr_number = 502`;
  // Its reviewer takes its time: the revert waits in review, its turn not come.
  expect((await change(t, `X${revert!.n}`)).state).toBe("reviewing");
  return `X${revert!.n}`;
}

ownTest("a revert still in review when main went green again by itself is dropped: its PR closed with one line, never merged", async ({ a, time }) => {
  const revert = await reverted(a, time);
  // A later push to main (a person's fix, say) made `unit` green again on its head: the revert would break it again.
  hubOf(a).history.unshift(sha("d", 3));
  hubOf(a).base.set(sha("d", 3), [job(104, 13, "unit", "success")]);
  time.ms += 2 * MINUTE;
  await settle(a);
  await settle(a);
  expect(hubOf(a).pulls.get(502)).toMatchObject({ state: "closed", merged: false });
  expect(hubOf(a).merges).not.toContain(502);
  expect(hubOf(a).closed.get(502)).toEqual([
    `Closed by the merge train: \`unit\` is green again on main at ${sha("d", 3).slice(0, 12)}, so this revert of ${sha("c", 2).slice(0, 12)} is no longer needed, and landing it would undo what made it green.`,
  ]);
  expect(await change(a, revert)).toMatchObject({ state: "abandoned", lastError: expect.stringContaining("is green again on main") });
  // The lead hears it left, once.
  expect((await leadLines(a)).filter((l) => l.includes("is green again on main"))).toHaveLength(1);
});

ownTest("a healed revert keeps its green-again reason when the review pass sees its closed PR before dropHealed moves it", async ({ a, time }) => {
  const revert = await reverted(a, time);
  hubOf(a).history.unshift(sha("d", 3));
  hubOf(a).base.set(sha("d", 3), [job(104, 13, "unit", "success")]);
  let raced = 0;
  hubOf(a).onClose = async (n) => {
    if (n !== 502) return;
    raced++;
    // Force the review pass on the other instance to observe the closed PR before dropHealed finishes moving the Change.
    await db.admin`update jobs set due_at = now(), leased_until = null where kind = 'train.reviews' and team_id = ${a}`;
    await drain([two]);
  };
  time.ms += 2 * MINUTE;
  await db.admin`update jobs set due_at = now(), leased_until = null where kind = 'train.step' and team_id = ${a}`;
  await drain([one]);
  await settle(a);
  expect(raced).toBe(1);
  expect(hubOf(a).pulls.get(502)).toMatchObject({ state: "closed", merged: false });
  expect(await change(a, revert)).toMatchObject({ state: "abandoned", lastError: expect.stringContaining("is green again on main") });
  const lines = await leadLines(a);
  expect(lines.filter((l) => l.includes("is green again on main"))).toHaveLength(1);
  expect(lines.filter((l) => l.includes("was closed"))).toHaveLength(0);
});

async function failedHealedClose(a: string, time: { ms: number }, error: Error) {
  const revert = await reverted(a, time);
  const h = hubOf(a);
  h.history.unshift(sha("d", 3));
  h.base.set(sha("d", 3), [job(104, 13, "unit", "success")]);
  h.onClose = async (n) => {
    if (n !== 502) return;
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "open" });
    throw error;
  };
  time.ms += 2 * MINUTE;
  await db.admin`update jobs set due_at = now(), leased_until = null where kind = 'train.step' and team_id = ${a}`;
  await drain([one]);
  h.onClose = undefined;
  h.history.unshift(sha("d", 4));
  h.base.set(sha("d", 4), [job(105, 14, "unit", "failure")]);
  time.ms += 5 * MINUTE;
  await settle(a);
  h.pulls.set(502, { ...h.pulls.get(502)!, state: "closed" });
  time.ms += 2 * MINUTE;
  await settle(a);
  expect((await change(a, revert)).lastError).toContain("was closed");
  const lines = await leadLines(a);
  expect(lines.filter((l) => l.includes("was closed"))).toHaveLength(1);
  expect(lines.filter((l) => l.includes("is green again on main"))).toHaveLength(0);
}

ownTest("a revert whose healed close was refused (403), closed by a person once main is red again, says it was closed", async ({ a, time }) => {
  await failedHealedClose(a, time, new GithubError("Resource not accessible by integration", 403));
});

ownTest("a revert whose healed close went unanswered, closed by a person once main is red again, says it was closed", async ({ a, time }) => {
  await failedHealedClose(a, time, new GithubUnavailable("GitHub did not answer"));
});

/** A shard's attempt: red on the test it names, as Bun logs it; red with the log `log`, naming none; or green. */
type Attempt = string | { log: string } | undefined;

/**
 * Gated CI on commit `c`, in workflow run `run` (`CI`): a test shard `unit`, and `check`, a
 * gate that needs it and fails when it did (`check: needs: part`). Attempt `k`'s shard is
 * `failing[k]`. With `lint`, a `lint` job beside the shard, red every time on a type error. `answer`
 * is GitHub's answer to the train's re-run: a job runs again, the next attempt, when its run's failed jobs or its own
 * job re-ran; the gate re-run alone fails again on the shard's old result, which GitHub carries into the new attempt
 * under a new id with its log.
 */
function gated(t: string, c: string, run: number, failing: Attempt[], lint = false) {
  const h = hubOf(t);
  let k = 0;
  let ids = run * 100;
  let shard = { id: ++ids, at: failing[0] };
  let lintId = ++ids;
  const put = () => {
    const unit = job(shard.id, run, "unit", shard.at === undefined ? "success" : "failure");
    const gate = job(++ids, run, "check", unit.conclusion!);
    h.logs.set(unit.id, shard.at === undefined ? "" : typeof shard.at === "string" ? `2031-05-06T07:08:09.1234567Z (fail) ${shard.at} [5132.64ms]\n` : shard.at.log);
    const beside = lint ? [job(lintId, run, "lint", "failure")] : [];
    h.logs.set(lintId, "src/x.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.\n");
    // List the gate job first, as GitHub can return it ahead of its upstream shards.
    h.base.set(c, [gate, unit, ...beside]);
  };
  put();
  let seen = h.reruns.length;
  return {
    answer: () => {
      const asked = h.reruns.slice(seen);
      seen = h.reruns.length;
      if (asked.length === 0) return;
      const [gate, unit] = h.base.get(c)!;
      const again = asked.includes(run) || asked.includes(unit!.id);
      const lintAgain = lint && (asked.includes(run) || asked.includes(lintId));
      if (!again && !lintAgain && !asked.includes(gate!.id)) return;
      k++;
      shard = again ? { id: ++ids, at: failing[k] } : { ...shard, id: ++ids };
      if (lintAgain) lintId = ++ids;
      put();
    },
  };
}

const CI_FILE = ".github/workflows/ci.yml";
/** `gated`'s workflow, as ci.yml has it: the shards are a matrix job's (the test's `unit`), the gate needs them. */
const CI = `name: CI
on: push
jobs:
  part:
    name: unit
    runs-on: ubuntu-latest
    steps: [{ run: bun test }]
  lint:
    runs-on: ubuntu-latest
    steps: [{ run: bun run lint }]
  check:
    needs: [part, missing]
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
`;

/**
 * PRs 1 and 2 merged; CI green on the first, on the second as `gated` says; the train's passes and GitHub's answers.
 * `workflow` is the file GitHub gives for the workflow run; null, it can't be read.
 */
async function gatedRed(t: string, failing: Attempt[], time: { ms: number }, lint = false, workflow: string | null = CI) {
  hubOf(t).workflow = workflow ?? undefined;
  await mergedInTurn(t, [1, 2]);
  hubOf(t).base.set(sha("c", 1), [job(1101, 11, "check", "success"), job(1100, 11, "unit", "success"), ...(lint ? [job(1102, 11, "lint", "success")] : [])]);
  const ci = gated(t, sha("c", 2), 12, failing, lint);
  // GitHub answers each re-run before the watch's next pass: a gate's alone takes seconds.
  for (let i = 0; i < 10; i++) {
    time.ms += MINUTE;
    await settle(t, 1);
    ci.answer();
  }
}

ownTest("a different test failing on the re-run is a flake: logged in one line naming the tests, nothing reverted or opened", async ({ a, time }) => {
  // First run fails on one test, then the shard re-run fails on a different test.
  const info = spyOn(console, "info");
  try {
    await gatedRed(a, ["breaker > three agents dying on a machine", "cap pause > two limits on a machine's login pause it"], time);
    expect(hubOf(a).reverts).toEqual([]);
    expect(hubOf(a).reruns).toEqual([12]);
    expect(await fixOrders(a)).toHaveLength(0);
    const flaky = info.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("is flaky, not reverted"));
    expect(flaky[0]).toBe(
      `train: check on ${REPO}@${sha("c", 2).slice(0, 12)} is flaky, not reverted: breaker > three agents dying on a machine failed, ` +
        "then cap pause > two limits on a machine's login pause it on its re-run",
    );
    // Nothing more on later passes: no re-run, no revert, no order.
    const reruns = hubOf(a).reruns.length;
    time.ms += 2 * MINUTE;
    await settle(a);
    expect(hubOf(a).reruns).toHaveLength(reruns);
    expect(hubOf(a).reverts).toEqual([]);
    expect(await fixOrders(a)).toHaveLength(0);
  } finally {
    info.mockRestore();
  }
});

ownTest("the same test failing on the re-run is a failure: its merge is reverted", async ({ a, time }) => {
  await gatedRed(a, ["parser > reads a header", "parser > reads a header"], time);
  expect(hubOf(a).reverts.map((r) => r.split(":")[0])).toEqual(["#2"]);
});

ownTest("two different tests failing are a flake, though both logs hold the same line with a cross a program printed", async ({ a, time }) => {
  const log = (failed: string) => ({ log: `✗  Installing Claude Code curl: (6) Could not resolve host: claude.ai. Fix: run it again\n(fail) ${failed} [5205.46ms]\n` });
  await gatedRed(a, [log("a sign-in comes back to the workspace's own address"), log("an https address runs on a free port")], time);
  expect(hubOf(a).reverts).toEqual([]);
  expect(await fixOrders(a)).toHaveLength(0);
});

ownTest("the same Playwright test failing on the re-run is a failure, whatever its number and time", async ({ a, time }) => {
  const log = (n: number, took: string) => ({ log: `  ✘  ${n} [screens] › qa/screens.spec.ts:36:3 › artifact · found-club (${took})\n` });
  await gatedRed(a, [log(15, "13.8s"), log(8, "9.7s")], time);
  expect(hubOf(a).reverts.map((r) => r.split(":")[0])).toEqual(["#2"]);
});

ownTest("two reds whose logs can't be read blame no merge until they are read, said in the log without the logs' address", async ({ a, time }) => {
  const warn = spyOn(console, "warn");
  try {
    hubOf(a).unread = () => true;
    await gatedRed(a, ["parser > reads a header", "parser > reads a header"], time);
    expect(hubOf(a).reverts).toEqual([]);
    const said = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("job log not read"));
    expect(said[0]).toMatch(/^train: job log not read \(acme\/web job \d+\), so \w+ red twice on \w+ is not confirmed yet: Error: the log's host answered 403$/);
    hubOf(a).unread = undefined;
    time.ms += MINUTE;
    await settle(a);
    expect(hubOf(a).reverts.map((r) => r.split(":")[0])).toEqual(["#2"]);
  } finally {
    warn.mockRestore();
  }
});

test("the bisect blames the first red commit after the last green, re-runs cancelled ones middle first, and grows as log2", () => {
  expect(bisect(["green", "red"])).toEqual({ kind: "culprit", at: 1 });
  // A commit with no run counts as its parent.
  expect(bisect(["green", "none", "none", "red"])).toEqual({ kind: "culprit", at: 3 });
  expect(bisect(["green", "cancelled", "pending", "red"])).toEqual({ kind: "wait" });
  expect(bisect(["green", "cancelled", "cancelled", "cancelled", "red"])).toEqual({ kind: "probe", at: 2 });
  expect(bisect(["red", "red"])).toEqual({ kind: "unknown" });
  expect(bisect(["green", "green"])).toEqual({ kind: "unknown" });
  // Probes to find a culprit among n cancelled commits, the culprit at each place: about log2(n) at most.
  const probes = (n: number) => {
    let most = 0;
    for (let culprit = 1; culprit <= n; culprit++) {
      const truth = (i: number): Seen => (i === 0 ? "green" : i >= culprit ? "red" : "green");
      const seen: Seen[] = ["green", ...Array<Seen>(n - 1).fill("cancelled"), "red"];
      let count = 0;
      for (;;) {
        const step = bisect(seen);
        if (step.kind !== "probe") break;
        seen[step.at] = truth(step.at);
        count++;
      }
      most = Math.max(most, count);
    }
    return most;
  };
  // 8 times the commits, about 3 more probes: a ratio far under the 8 a walk one by one would take.
  expect(probes(WALK) / probes(4)).toBeLessThan(3);
});
