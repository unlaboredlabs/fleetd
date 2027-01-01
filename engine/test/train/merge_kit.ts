// The train on two instances against a stand-in GitHub: a PR enqueued through one instance is reviewed (the verdict
// recorded through the other) and merged once, pinned to the head its CI ran on, however many instances run the
// jobs. A rebase that keeps the patch merges the new head; red CI and a conflict go back to the author. Another team
// with the same repo and PR number has a train of its own. The adapter's calls are held to GitHub's API on a local
// stand-in.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { CheckRun, CommitStatus } from "fleetd/hub/train/checks";
import type { MergeFile } from "fleetd/hub/train/merge_rules";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { MergeMethod } from "fleetd/hub/train/host_types";
import type { Area } from "../../src/area.ts";
import { GithubError } from "../../src/github/index.ts";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { MERGED } from "../../src/tasks/worktrees.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { forgetRules } from "../../src/train/merge.ts";
import { GithubRateLimited, GithubUnavailable, type HeadRun, MERGE_MODE, type Pull, type RepoFile, REVIEW_TASKS, type TrainGithub, WHO_MERGES } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { AREAS, database, instance, key, project, socket, type TestDb, team } from "../harness.ts";
import { allowLanding, drain, ownTests, planned, simulated } from "./standin.ts";

export const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
export const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;
export const iso = (ms: number) => new Date(ms).toISOString();
/** A commit's own tree, as the stand-in gives it. */
const treeOf = (c: string) => `7${c.slice(1)}`;
export const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

/** GitHub as the stand-in holds it, per team: each PR, the PR each head belongs to, the checks on a head, what was done. */
type Hub = {
  pulls: Map<number, Pull>;
  readMerged?: TrainGithub["pull"];
  heads: Map<string, number>;
  diffOnMain?: string;
  runs: Map<string, CheckRun[]>;
  statuses: string[];
  merges: string[];
  /** GitHub's words refusing the merge of each PR, and how many merges were asked. */
  refuse: Map<number, string>;
  tried: number;
  reached: number;
  required: string[];
  /** GitHub doesn't say what the base's classic protection requires: `required` is its rulesets' alone. */
  protectionUnread?: boolean;
  decisions: Map<number, string>;
  approvalOnRefuse: Set<number>;
  approval: boolean;
  dismissStale: boolean;
  asked: number;
  /** The base's `.fleetd/train.json`, when it has one. */
  file?: RepoFile;
  /** PRs whose base gained commits since their merge base, and each branch update asked: `#n rebase` or `#n merge`. */
  stale: Set<number>;
  updates: string[];
  /** How the repo merges: the tests of a PR alone run where it allows no squash, so no batch forms. */
  method: MergeMethod;
  /** The batch branch: the PRs merged into it; PRs it conflicts with, or its base has; each batch PR's number from 100. */
  batch: number[] | undefined;
  conflicts: Set<number>;
  inBase: Set<number>;
  made: number;
  /** What each merge said (a batch's title and body), each comment closing a PR, and whether closing fails. */
  messages: string[];
  closings: string[];
  closeFails: boolean;
  /** Runs as GitHub takes a merge of PR `n`, before it answers. */
  onMerge?: (n: number) => void;
  onChecks?: (head: string) => void;
  suites?: { status: string; conclusion: string | null; latest_check_runs_count: number }[];
  onSuccess?: (head: string) => void;
  /** Each re-run asked (`job <id>`, `run <id>`), each workflow run's state, each job's log. */
  reruns: string[];
  workflows: Map<number, { status: string; updated_at: string }>;
  logs: Map<number, string>;
  /** The repo's workflow files, and whether the train made its label. */
  workflowFiles: [string, string][];
  /** The default branch's newest commits, and commit statuses other providers left on commits (CircleCI, Vercel). */
  history: string[];
  others: Map<string, CommitStatus[]>;
  /** What the train's last status on each commit says. */
  statusText: Map<string, string>;
  /** When each commit was pushed, where GitHub tells. */
  pushes: Map<string, number>;
  /** Workflow files at a ref that has its own (a PR's head adding one), over the repo's `workflowFiles`. */
  workflowsAt: Map<string, [string, string][]>;
  /** The organization's workflow a rule of the base requires, and the workflow runs on each head. */
  orgWorkflow?: string;
  headRuns: Map<string, HeadRun[]>;
  /** Each run cancelled, and what GitHub says to a cancel instead; each batch PR opens with the CI runs `ciOf` gives it. */
  cancels: number[];
  cancelFails?: Error;
  ciOf?: (n: number, branch: string) => HeadRun[];
  /** The commit every batch branch ends on, where two batches come to the same one. */
  batchHead?: string;
  labelMade: boolean;
  /** Each scratch branch's PR. */
  branchPrs: Map<string, number>;
  /** PRs whose merge goes through while GitHub's answer doesn't come back. */
  unanswered: Set<number>;
  /** PRs whose rebase changes their patch (the base changed what their diff touches). */
  patchMoves: Set<number>;
  /** Each PR's files as GitHub lists them, and how often they were asked. */
  files: Map<number, MergeFile[]>;
  filesRead: number;
  /** Each PR merged, and the base it merged into: `#n into <base>`. */
  mergedInto: string[];
  /** Each PR pointed at another base (`#n <base>`), and GitHub's words refusing that, when it does. */
  retargets: string[];
  retargetRefusal?: string;
  /** PRs whose branch update GitHub answers with nothing, and GitHub's words refusing each PR's update. */
  noAnswer: Set<number>;
  updateRefusals: Map<number, string>;
  /**
   * Each commit's tree and parents where a test sets them; any other is a commit onto main as the train read it (its
   * branchSha) whose tree is its own. Each commit read, and whether GitHub answers those reads.
   */
  commits: Map<string, { tree: string; parents: string[] }>;
  commitsRead: string[];
  commitsUnread: boolean;
  /** GitHub's rate limit is spent after this many more calls, until `until`: each call past it is refused, whatever it asks. */
  spent?: { after: number; until: number; refused: number };
  /** Each PR read, by number. */
  pullsRead: number[];
};
const hubs = new Map<string, Hub>();
/** A repo with CI, as most are: one workflow job on its pull requests (a test of a repo with none sets []). */
export const CI_WORKFLOW: [string, string] = [".github/workflows/ci.yml", "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"];
export const hubOf = (teamId: string) => hubs.get(teamId) ?? (hubs.set(teamId, { pulls: new Map(), heads: new Map(), runs: new Map(), statuses: [], merges: [], refuse: new Map(), tried: 0, reached: 0, required: [], decisions: new Map(), approvalOnRefuse: new Set(), approval: false, dismissStale: false, asked: 0, stale: new Set(), updates: [], method: "merge", batch: undefined, conflicts: new Set(), inBase: new Set(), made: 0, messages: [], closings: [], closeFails: false, reruns: [], workflows: new Map(), logs: new Map(), workflowFiles: [CI_WORKFLOW], history: [], others: new Map(), pushes: new Map(), statusText: new Map(), workflowsAt: new Map(), headRuns: new Map(), cancels: [], labelMade: false, branchPrs: new Map(), unanswered: new Set(), patchMoves: new Set(), files: new Map(), filesRead: 0, mergedInto: [], retargets: [], noAnswer: new Set(), updateRefusals: new Map(), commits: new Map(), commitsRead: [], commitsUnread: false, pullsRead: [] }), hubs.get(teamId)!);
const answers: TrainGithub = {
  pull: async (_s, t, _repo, n) => {
    hubOf(t).pullsRead.push(n);
    const pull = structuredClone(hubOf(t).pulls.get(n)!);
    const read = hubOf(t).readMerged;
    if (pull.merged && read) return read(_s, t, _repo, n);
    pull.base.repo ??= { default_branch: "main" };
    return pull;
  },
  diff: async (_s, t, _repo, base, head) => diffOf(hubOf(t).heads.get(head) ?? 0) + (base === "main" ? hubOf(t).diffOnMain ?? "" : ""),
  checkSuites: async (_s, t) => {
    const check_suites = hubOf(t).suites ?? [{ status: "completed", conclusion: "success", latest_check_runs_count: 1 }];
    return { total_count: check_suites.length, check_suites };
  },
  checks: async (_s, t, _repo, head) => {
    const hub = hubOf(t);
    hub.onChecks?.(head);
    return { runs: hub.runs.get(head) ?? [], statuses: hub.others.get(head) ?? [] };
  },
  rebase: async (_s, t, _repo, pull, merge) => {
    if (pull.mergeable_state === "dirty") return { kind: "conflict" };
    const h = hubOf(t);
    // Behind its base whatever its protection says: GitHub's `behind`, or a base that gained commits since (`stale`).
    if (pull.mergeable_state !== "behind" && !h.stale.has(pull.number)) return { kind: "current" };
    if (h.noAnswer.has(pull.number)) return { kind: "unknown" };
    const refused = h.updateRefusals.get(pull.number);
    if (refused !== undefined) throw new GithubError(`GitHub refused: ${refused}`, 200);
    h.updates.push(`#${pull.number} ${merge ? "merge" : "rebase"}`);
    const moved = sha(pull.head.sha === sha("b", pull.number) ? "f" : "b", pull.number);
    h.heads.set(moved, h.patchMoves.has(pull.number) ? pull.number + 1000 : pull.number);
    h.stale.delete(pull.number);
    h.pulls.set(pull.number, { ...pull, mergeable_state: "clean", head: { ...pull.head, sha: moved } });
    return { kind: "rebased", sha: moved };
  },
  comment: async () => 1,
  required: async (_s, t) => ({ names: hubOf(t).required, complete: !hubOf(t).protectionUnread }),
  rules: async (_s, t) => ({ approval: hubOf(t).approval, dismissStale: hubOf(t).dismissStale, method: hubOf(t).method }),
  reviewDecision: async (_s, t, _repo, n) => {
    hubOf(t).asked++;
    return hubOf(t).decisions.get(n);
  },
  branchSha: async () => "b".repeat(40),
  recentCommits: async (_s, t) => hubOf(t).history,
  recentPulls: async (_s, t) => ({ pulls: [...hubOf(t).pulls.values()], more: false }),
  // Only a stale PR's head: from the base it was cut from, not the base's tip.
  range: async (_s, t, _repo, _from, head) => {
    const n = hubOf(t).heads.get(head);
    return n !== undefined && hubOf(t).stale.has(n) ? { base: "1".repeat(40), commits: [head] } : undefined;
  },
  // A stale PR's head (a batch's too, by its PR) hasn't its base's tip in it.
  contains: async (_s, t, _repo, _ancestor, head) => !hubOf(t).stale.has(hubOf(t).heads.get(head) ?? -1),
  commit: async (_s, t, _repo, c) => {
    const h = hubOf(t);
    h.commitsRead.push(c);
    if (h.commitsUnread) throw new GithubUnavailable("GitHub didn't answer (502)");
    return h.commits.get(c) ?? { tree: treeOf(c), parents: ["b".repeat(40)] };
  },
  commitDiff: async () => "",
  people: async (_s, _t, _repo, numbers) => ({ repository: Object.fromEntries(numbers.map((n) => [`p${n}`, { reviews: { nodes: [] }, reviewThreads: { nodes: [] } }])) }),
  reach: async (_s, t) => {
    hubOf(t).reached++;
  },
  file: async (_s, t, _repo, path, ref) => path === "f84.ts" ? { text: ref === sha("b", 84) ? "return 1;" : "return 2;" } : hubOf(t).file,
  addedFiles: async () => [],
  pullFiles: async (_s, t, _repo, n) => {
    hubOf(t).filesRead++;
    return hubOf(t).files.get(n) ?? [{ path: `f${n}.ts`, status: "modified" }];
  },
  fileNames: async () => [],
  status: async (_s, t, _repo, head, state, description) => {
    hubOf(t).statuses.push(`${state} ${head}`);
    hubOf(t).statusText.set(head, description);
    if (state === "success") hubOf(t).onSuccess?.(head);
  },
  merge: async (_s, t, _repo, n, head, _method, message) => {
    const h = hubOf(t);
    h.tried++;
    h.onMerge?.(n);
    if (message) h.messages.push(`${message.title}\n\n${message.body}`);
    // Merged, but GitHub's answer never came: the step that asked fails, and the next finds the PR merged.
    if (h.unanswered.has(n)) {
      h.unanswered.delete(n);
      h.merges.push(`#${n} at ${head}`);
      h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed", merged: true, merge_commit_sha: sha("c", n) });
      throw new GithubUnavailable("GitHub didn't answer (502)");
    }
    const refusal = h.refuse.get(n);
    if (refusal !== undefined) {
      if (h.approvalOnRefuse.has(n)) h.decisions.set(n, "REVIEW_REQUIRED");
      throw new GithubError(refusal, 405);
    }
    h.merges.push(`#${n} at ${head}`);
    h.mergedInto.push(`#${n} into ${h.pulls.get(n)!.base.ref}`);
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed", merged: true, merge_commit_sha: sha("c", n) });
    return sha("c", n);
  },
  createBranch: async (_s, t) => {
    hubOf(t).batch = [];
  },
  deleteBranch: async (_s, t, _repo, branch) => {
    const h = hubOf(t);
    // Its open PR closes with it.
    const n = h.branchPrs.get(branch);
    const p = n === undefined ? undefined : h.pulls.get(n);
    if (n !== undefined && p?.state === "open") h.pulls.set(n, { ...p, state: "closed", closed_at: new Date(clock.now()).toISOString() });
    h.branchPrs.delete(branch);
  },
  mergeInto: async (_s, t, _repo, _branch, head) => {
    const h = hubOf(t);
    const n = h.heads.get(head)!;
    if (h.conflicts.has(n)) return { kind: "conflict" };
    if (h.inBase.has(n)) return { kind: "nothing" };
    h.batch!.push(n);
    h.made++;
    return { kind: "merged", sha: h.batchHead ?? sha("e", h.made) };
  },
  openPull: async (_s, t, _repo, head, base, title) => {
    const h = hubOf(t);
    const n = 100 + h.made;
    const at = h.batchHead ?? sha("e", h.made);
    if (h.ciOf) h.headRuns.set(at, [...(h.headRuns.get(at) ?? []), ...h.ciOf(n, head)]);
    h.heads.set(at, n);
    h.pulls.set(n, { number: n, state: "open", merged: false, draft: false, title, node_id: `PR_${n}`, mergeable_state: "clean", head: { ref: head, sha: at, repo: { full_name: "acme/web" } }, base: { ref: base } });
    h.branchPrs.set(head, n);
    return n;
  },
  reopen: async () => { throw new Error("unexpected reopen"); },
  close: async (_s, t, _repo, n, comment) => {
    const h = hubOf(t);
    if (h.closeFails) throw new GithubError("GitHub refused (403): Resource not accessible by integration", 403);
    h.closings.push(`#${n}: ${comment}`);
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed" });
  },
  rerunJob: async (_s, t, _repo, job) => void hubOf(t).reruns.push(`job ${job}`),
  rerunRun: async (_s, t, _repo, run) => void hubOf(t).reruns.push(`run ${run}`),
  cancelRun: async (_s, t, _repo, run) => {
    const h = hubOf(t);
    h.cancels.push(run);
    if (h.cancelFails) throw h.cancelFails;
    for (const runs of h.headRuns.values()) for (const r of runs) if (r.id === run) Object.assign(r, { status: "completed", conclusion: "cancelled" });
  },
  workflowRun: async (_s, t, _repo, run) => hubOf(t).workflows.get(run) ?? { status: "in_progress", updated_at: "" },
  jobLog: async (_s, t, _repo, job) => hubOf(t).logs.get(job) ?? "",
  workflowFiles: async (_s, t, _repo, ref) => hubOf(t).workflowsAt.get(ref) ?? hubOf(t).workflowFiles,
  ciRules: async (_s, t) => {
    const path = hubOf(t).orgWorkflow;
    return { disabled: [], waits: path !== undefined, runs: path === undefined ? [] : [{ path, repository_id: 7 }], scans: [], quality: false };
  },
  headRuns: async (_s, t, _repo, head) => hubOf(t).headRuns.get(head) ?? [],
  pushes: async (_s, t, _repo, branch) => {
    const h = hubOf(t);
    const on = (sha: string) => (h.history.includes(sha) ? "main" : ([...h.pulls.values()].find((p) => p.head.sha === sha)?.head.ref ?? "gone"));
    return { pushes: [...h.pushes].sort((x, y) => y[1] - x[1]).map(([sha, at]) => ({ sha, at, branch: on(sha) })).filter((p) => branch === undefined || p.branch === branch), more: false };
  },
  headPush: async (_s, t, _repo, _branch, head) => {
    const at = hubOf(t).pushes.get(head);
    return at === undefined ? undefined : { at };
  },
  pushedFiles: async () => undefined,
  pullEvents: async () => [],
  createLabel: async (_s, t) => {
    hubOf(t).labelMade = true;
  },
  addLabel: async (_s, t, _repo, n, name) => {
    const p = hubOf(t).pulls.get(n)!;
    hubOf(t).pulls.set(n, { ...p, labels: [...(p.labels ?? []).filter((l) => l.name !== name), { name }] });
  },
  removeLabel: async (_s, t, _repo, n, name) => {
    const p = hubOf(t).pulls.get(n);
    if (p) hubOf(t).pulls.set(n, { ...p, labels: (p.labels ?? []).filter((l) => l.name !== name) });
  },
  // The writers' ready PRs are ready.test.ts's: here each PR is enqueued by its test.
  openPulls: async (_s, t) => [...hubOf(t).pulls.values()].filter((p) => p.state === "open"),
  pullsFrom: async (_s, t, _repo, branch) => [...hubOf(t).pulls.values()].filter((p) => p.head.ref === branch).sort((x, y) => y.number - x.number).map((p) => structuredClone(p)),
  // Pointed at another base, a PR is behind it: the base its old one landed in has that merge's commit.
  retarget: async (_s, t, _repo, n, base) => {
    const h = hubOf(t);
    if (h.retargetRefusal !== undefined) throw new GithubError(`GitHub refused (422): ${h.retargetRefusal}`, 422);
    h.retargets.push(`#${n} ${base}`);
    h.pulls.set(n, { ...h.pulls.get(n)!, base: { ref: base } });
    h.stale.add(n);
  },
  editBody: async (_s, t, _repo, n, body) => {
    const h = hubOf(t);
    h.pulls.set(n, { ...h.pulls.get(n)!, body });
  },
  labelledPulls: async (_s, t, _repo, name) => [...hubOf(t).pulls.values()].filter((p) => p.state === "open" && p.labels?.some((l) => l.name === name)).map((p) => p.number),
  holdActor: async () => undefined,
  issueComments: async () => [],
};
/** The stand-in as the train calls it: `answers`, refused as GitHub refuses every call once the limit is spent. */
export const github = new Proxy(answers, {
  get: (of, name: keyof TrainGithub) => async (...args: [unknown, string, ...unknown[]]) => {
    const { spent } = hubOf(args[1]);
    if (spent && clock.now() < spent.until && spent.after-- <= 0) {
      spent.refused++;
      throw new GithubRateLimited(spent.until);
    }
    return await (of[name] as (...of: unknown[]) => unknown)(...args);
  },
});
export const messages: { taskId: string; text: string }[] = [];
/** The writers whose PR the train merged, as it told the tasks area: `<team> <task>`. */
export const writersMerged: string[] = [];
/** Per team: the branch prefix the train's checkout's policy file sets (none: the default), or why it can't be read. */
const policyPrefixes = new Map<string, string | Error>();
/** Per team: each checkout whose policy file was read, `machine/project`. */
const policyReads = new Map<string, string[]>();
export const deps: TrainDeps = {
  host: {
    ...simulated,
    // Its projects' own Who merges, as the service reads it: each test's team starts as a bot made before the setting.
    whoMerges: WHO_MERGES,
    // Its projects' own merge mode: none set, test then merge, but for the test that sets "Merge, then verify".
    mergeMode: MERGE_MODE,
    branchPrefix: async (_s, t, checkout) => {
      policyReads.set(t, [...(policyReads.get(t) ?? []), `${checkout.machineId}/${checkout.projectId}`]);
      const prefix = policyPrefixes.get(t);
      if (prefix instanceof Error) throw prefix;
      return prefix;
    },
  },
  github,
  reviewers: { ...REVIEW_TASKS, message: async (_s, _t, _r, taskId, text) => void messages.push({ taskId, text }) },
};
export const calls = leadCalls(deps);

export let db: TestDb;
export let one: Instance;
export let two: Instance;
export const at: Record<string, { projectRef: { machineId: string; projectId: string }; workstreamId: string; author: string }> = {};

export function setup() {
  beforeAll(async () => {
    hubs.clear();
    policyPrefixes.clear();
    policyReads.clear();
    messages.length = writersMerged.length = 0;
    db = await database();
    // The tasks area's job for a merged writer is the test's: it keeps which task each merge named.
    const merged: Area = { ...AREAS.find((area) => area.name === "tasks")!, jobs: { ...AREAS.find((area) => area.name === "tasks")!.jobs, [MERGED]: async ({ team }, job) => void writersMerged.push(`${team} ${(job.data as { taskId: string }).taskId}`) } };
    const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area.name === "tasks" ? merged : area));
    one = await instance(db, "one", { clock, areas });
    two = await instance(db, "two", { clock, areas });
    allowLanding(one, two);
  });
  afterAll(async () => {
    await Promise.all([one.stop(), two.stop()]);
    await db.drop();
  });
}

// The instances read the running test's clock: each test has teams and a clock of its own (./standin.ts).
export const { clock, ownTest } = ownTests(NOW, () => db, newTeam);
let teams = 0;
/** A team of its own, with its project, an order with a brief, and the task that writes its PRs. */
async function newTeam(name: string): Promise<string> {
  const t = await team(db, `${name}${++teams}`);
  const p = await project(db, t, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it" } }}::jsonb where team_id = ${t}`;
  // A bot made before Who merges, as the migration left every one: fleetd merges its PRs.
  await db.admin`insert into project_settings (team_id, machine_id, project_id, merges) values (${t}, 'm1', 'p1', 'fleetd')`;
  const author = (await tasks(one.service.db, clock).create(t, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await planned(one, t, author);
  at[t] = { ...p, author };
  return t;
}

/** The base's rules change on GitHub, and each instance reads them again (as once the 10 minutes it keeps them are over). */
export function setRules(teamId: string, approval: boolean, dismissStale = false): void {
  const h = hubOf(teamId);
  h.approval = approval;
  h.dismissStale = dismissStale;
  for (const i of [one, two]) forgetRules(i.service, teamId, "acme/web", "main");
}

/** A PR on the stand-in, open at head a…n, merging cleanly unless `mergeable_state` says otherwise. */
export function pr(teamId: string, n: number, more: Partial<Pull> = {}): void {
  const h = hubOf(teamId);
  h.heads.set(sha("a", n), n);
  h.pulls.set(n, { number: n, state: "open", merged: false, draft: false, title: `PR ${n}`, node_id: `PR_${n}`, mergeable_state: "clean", head: { ref: `b${n}`, sha: sha("a", n), repo: { full_name: "acme/web" } }, base: { ref: "main" }, ...more });
}
export const run = (name: string, conclusion: string | null): CheckRun => ({ id: 1, name, status: conclusion === null ? "in_progress" : "completed", conclusion });
/** Both instances run every job of the teams, made due now, a few times over: admit, reviewer, step, CI. */
export const settle = async (...teamIds: string[]) => {
  for (let i = 0; i < 3; i++) {
    // The train's jobs only: a lead's wake is left to its own time, so its trigger stays to be read.
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and team_id = any(${db.admin.array(teamIds, "uuid")})`;
    await drain([one, two]);
  }
};
export const change = async (teamId: string, changeId: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${teamId} and n = ${Number(changeId.slice(1))}`)[0]!.data;
/** The PR enqueued through one instance, its reviewer's clean verdict recorded through the other. */
export async function reviewed(teamId: string, n: number): Promise<string> {
  const x = await enqueue(deps, one.service, teamId, at[teamId]!.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: at[teamId]!.author });
  await settle(teamId);
  // Every reviewer of it passes it: the reviewer, and the panel a risky PR (one touching migrations) gets beside it.
  const rows = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${teamId} and change_id = ${x.changeId} order by task_id`;
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) {
    const caller: LeadCaller = { projectRef: at[teamId]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r.task_id } };
    await calls.review_verdict!(two.service, teamId, caller, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  }
  return x.changeId;
}

/** Each state the Change left, `from→to`, with its reason when it gave one. */
export const moves = async (teamId: string, id: string) =>
  (await db.admin<{ move: string }[]>`select (data -> 'data' ->> 'from') || '→' || (data -> 'data' ->> 'to') || coalesce(' ' || (data -> 'data' ->> 'reason'), '') as move from events where team_id = ${teamId} and type = 'change.state' and data -> 'data' ->> 'changeId' = ${id} order by seq`).map((r) => r.move);

/** A repo whose only workflow deploys what lands on main, its default branch known: no CI runs on its PRs. */
export async function deploysOnly(teamId: string): Promise<Hub> {
  const h = hubOf(teamId);
  h.workflowFiles = [[".github/workflows/deploy.yml", "on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"]];
  // The deploys of what landed before: GitHub Actions' own runs on main.
  h.history = [sha("d", 1)];
  h.runs.set(sha("d", 1), [actionsRun("deploy")]);
  await db.admin`insert into train_main_ci (team_id, repo, base) values (${teamId}, 'acme/web', 'main') on conflict (team_id, repo) do update set base = 'main'`;
  return h;
}
/** A green run of GitHub Actions' own. */
export const actionsRun = (name: string) => ({ ...run(name, "success"), app: { slug: "github-actions" } }) as CheckRun;

/** The repo allows squash merges: two or more ready PRs green on their own heads go as one batch. */
export function squashes(teamId: string): void {
  const h = hubOf(teamId);
  h.method = "squash";
  for (const i of [one, two]) forgetRules(i.service, teamId, "acme/web", "main");
}
/** Ready PRs, each reviewed clean while held by its label, let go together: one step sees them all. */
export async function readyTogether(teamId: string, numbers: number[]): Promise<string[]> {
  const h = hubOf(teamId);
  const ids: string[] = [];
  for (const n of numbers) {
    pr(teamId, n, { labels: [{ name: "hold" }] });
    h.runs.set(sha("a", n), [run("check", "success")]);
    ids.push(await reviewed(teamId, n));
  }
  await settle(teamId);
  for (const n of numbers) h.pulls.set(n, { ...h.pulls.get(n)!, labels: [] });
  return ids;
}
export const batchPr = (h: Hub) => [...h.pulls.keys()].filter((n) => n >= 100).at(-1)!;

export async function priority(teamId: string, n: number, urgent = true): Promise<void> {
  const [team] = await db.admin<{ name: string }[]>`select name from teams where team_id = ${teamId}`;
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${teamId}, 'p_aaaaaaaa', 'Ada', 'owner', 0) on conflict do nothing`;
  const device = await key(db, teamId, "desk", { role: "operate", human: true, person: "p_aaaaaaaa" });
  const { ws } = await socket(one.httpPort, "/app", team!.name, device);
  try {
    await ws.send({ t: "call", id: "priority", tool: "pr_priority", input: { repo: "acme/web", number: n, urgent } });
    expect(await ws.next((f) => f.id === "priority")).toMatchObject({ t: "result", output: { urgent } });
  } finally {
    ws.close();
  }
}

/** A check run of Actions job `job` in workflow run `wf`, as GitHub lists it. */
export const jobRun = (id: number, name: string, conclusion: string | null, wf: number, job: number): CheckRun => ({
  id,
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  html_url: `https://github.com/acme/web/actions/runs/${wf}/job/${job}`,
});

/** A workflow whose `e2e` job skips on the train's batch PR: only a PR's own head runs it. */
export const BATCH_SKIP_WORKFLOW = `name: ci
on: pull_request
jobs:
  unit:
    runs-on: ubuntu-latest
  e2e:
    if: \${{ !endsWith(github.head_ref, 'train/batch') }}
    runs-on: ubuntu-latest
`;

/** A check on a clock of minutes from `t0`: queued with no start (GitHub stamps when it was made), running with no end. */
export const timed = (t0: number, name: string, start?: number, end?: number): CheckRun => {
  const at = (min: number) => new Date(t0 + min * 60_000).toISOString();
  return { id: 1, name, status: start === undefined ? "queued" : end === undefined ? "in_progress" : "completed", conclusion: end === undefined ? null : "success", started_at: at(start ?? 1), completed_at: end === undefined ? null : at(end) };
};
/** The Linux jobs of a batch whose Mac jobs wait behind other PRs': all green ten minutes in. */
export const linux = (t0: number) => [timed(t0, "changes", 1, 1), timed(t0, "linux / unit", 0, 1), timed(t0, "linux / server", 1, 8), timed(t0, "linux / e2e 1/3", 0, 9), timed(t0, "linux / e2e 2/3", 1, 10), timed(t0, "linux / e2e 3/3", 2, 10)];

/**
 * A push to PR `n` on the stand-in: its head moves to b…n. `ready` marks it ready for review too, as its writer does once
 * CI is green.
 */
export function pushed(teamId: string, n: number, ready = false): void {
  const h = hubOf(teamId);
  h.heads.set(sha("b", n), n);
  const pull = h.pulls.get(n)!;
  h.pulls.set(n, { ...pull, head: { ...pull.head, sha: sha("b", n) }, draft: ready ? false : pull.draft });
}

/** PR `n` turned back into a draft on GitHub, or marked ready again. */
export function draft(teamId: string, n: number, draft = true): void {
  const h = hubOf(teamId);
  h.pulls.set(n, { ...h.pulls.get(n)!, draft });
}

/** The `hold` label put on PR `n`, as a person does on GitHub. */
export function hold(teamId: string, n: number): void {
  const h = hubOf(teamId);
  h.pulls.set(n, { ...h.pulls.get(n)!, labels: [{ name: "hold" }] });
}

/** Batch PR `n`'s runs as GitHub lists them on its head: `<n>1` queued, `<n>2` running, `<n>3` finished; `<n>4` is another branch's on that commit. */
export const ciOf = (n: number, branch: string): HeadRun[] =>
  [
    { id: 1, status: "queued", conclusion: null, head_branch: branch },
    { id: 2, status: "in_progress", conclusion: null, head_branch: branch },
    { id: 3, status: "completed", conclusion: "success", head_branch: branch },
    { id: 4, status: "in_progress", conclusion: null, head_branch: "main" },
  ].map((r) => ({ ...r, id: n * 10 + r.id, event: "pull_request", created_at: new Date(clock.now() - 1).toISOString() }));
export const unfinished = (n: number) => [n * 10 + 1, n * 10 + 2];

/** The team's bot comes to people merging its PRs, a new bot's default (NULL), by the default risk rules. */
export const peopleMerge = (teamId: string) => db.admin`update project_settings set merges = null where team_id = ${teamId}`;

/** PR `n` where people merge, reviewed, its checks green unless `conclusion` says otherwise, and looked at a few times. */
export async function theirs(teamId: string, n: number, more: Partial<Pull> = {}): Promise<string> {
  await peopleMerge(teamId);
  pr(teamId, n, more);
  hubOf(teamId).runs.set(sha("a", n), [run("check", "success")]);
  const id = await reviewed(teamId, n);
  for (let i = 0; i < 2; i++) await settle(teamId);
  return id;
}
