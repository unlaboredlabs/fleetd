// The train on two instances against a stand-in GitHub: a PR enqueued through one instance is reviewed (the verdict
// recorded through the other) and merged once, pinned to the head its CI ran on, however many instances run the
// jobs. A rebase that keeps the patch merges the new head; red CI and a conflict go back to the author. Another team
// with the same repo and PR number has a train of its own. The adapter's calls are held to GitHub's API on a local
// stand-in.
import { afterAll, beforeAll, expect } from "bun:test";
import type { ChatMessage, Change, PrListOutput, PrQueue } from "fleetd/contracts";
import type { CheckRun, CommitStatus } from "fleetd/hub/train/checks";
import type { MergeFile } from "fleetd/hub/train/merge_rules";
import { approvalNote, BASE_MOVED, CHECKS_START_WAIT_MS, HELD, PEOPLE } from "fleetd/hub/train/notes";
import { DRAFT } from "fleetd/hub/train/states";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { MergeMethod } from "fleetd/hub/train/host_types";
import type { Area } from "../../src/area.ts";
import { add, chatStates, state as chatStateOf } from "../../src/chat/messages.ts";
import { GithubError } from "../../src/github/index.ts";
import type { Instance } from "../../src/instance.ts";
import { leadCalls as orderCalls } from "../../src/orders/lead_calls.ts";
import { SOURCES } from "../../src/orders/sources.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { MERGED } from "../../src/tasks/worktrees.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { listRounds } from "../../src/train/council_store.ts";
import { forgetRules } from "../../src/train/merge.ts";
import { runOf } from "../../src/train/plan.ts";
import { putRevert, toFront } from "../../src/train/records.ts";
import { GithubRateLimited, GithubUnavailable, type HeadRun, MERGE_MODE, type Pull, type RepoFile, REVIEW_TASKS, type TrainGithub, WHO_MERGES } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { AREAS, database, instance, key, mcpClient, project, socket, type TestDb, team } from "../harness.ts";
import { until } from "../link/fixtures.ts";
import { drain, ownTests, planned, simulated } from "./standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;
const iso = (ms: number) => new Date(ms).toISOString();
/** A commit's own tree, as the stand-in gives it. */
const treeOf = (c: string) => `7${c.slice(1)}`;
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

/** GitHub as the stand-in holds it, per team: each PR, the PR each head belongs to, the checks on a head, what was done. */
type Hub = {
  pulls: Map<number, Pull>;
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
const CI_WORKFLOW: [string, string] = [".github/workflows/ci.yml", "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"];
const hubOf = (teamId: string) => hubs.get(teamId) ?? (hubs.set(teamId, { pulls: new Map(), heads: new Map(), runs: new Map(), statuses: [], merges: [], refuse: new Map(), tried: 0, reached: 0, required: [], decisions: new Map(), approvalOnRefuse: new Set(), approval: false, dismissStale: false, asked: 0, stale: new Set(), updates: [], method: "merge", batch: undefined, conflicts: new Set(), inBase: new Set(), made: 0, messages: [], closings: [], closeFails: false, reruns: [], workflows: new Map(), logs: new Map(), workflowFiles: [CI_WORKFLOW], history: [], others: new Map(), pushes: new Map(), statusText: new Map(), workflowsAt: new Map(), headRuns: new Map(), cancels: [], labelMade: false, branchPrs: new Map(), unanswered: new Set(), patchMoves: new Set(), files: new Map(), filesRead: 0, mergedInto: [], retargets: [], noAnswer: new Set(), updateRefusals: new Map(), commits: new Map(), commitsRead: [], commitsUnread: false, pullsRead: [] }), hubs.get(teamId)!);
const answers: TrainGithub = {
  pull: async (_s, t, _repo, n) => {
    hubOf(t).pullsRead.push(n);
    const pull = structuredClone(hubOf(t).pulls.get(n)!);
    pull.base.repo ??= { default_branch: "main" };
    return pull;
  },
  diff: async (_s, t, _repo, base, head) => diffOf(hubOf(t).heads.get(head) ?? 0) + (base === "main" ? hubOf(t).diffOnMain ?? "" : ""),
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
const github = new Proxy(answers, {
  get: (of, name: keyof TrainGithub) => async (...args: [unknown, string, ...unknown[]]) => {
    const { spent } = hubOf(args[1]);
    if (spent && clock.now() < spent.until && spent.after-- <= 0) {
      spent.refused++;
      throw new GithubRateLimited(spent.until);
    }
    return await (of[name] as (...of: unknown[]) => unknown)(...args);
  },
});
const messages: { taskId: string; text: string }[] = [];
/** The writers whose PR the train merged, as it told the tasks area: `<team> <task>`. */
const writersMerged: string[] = [];
/** Per team: the branch prefix the train's checkout's policy file sets (none: the default), or why it can't be read. */
const policyPrefixes = new Map<string, string | Error>();
/** Per team: each checkout whose policy file was read, `machine/project`. */
const policyReads = new Map<string, string[]>();
const deps: TrainDeps = {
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
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;
const at: Record<string, { projectRef: { machineId: string; projectId: string }; workstreamId: string; author: string }> = {};

beforeAll(async () => {
  db = await database();
  // The tasks area's job for a merged writer is the test's: it keeps which task each merge named.
  const merged: Area = { ...AREAS.find((area) => area.name === "tasks")!, jobs: { ...AREAS.find((area) => area.name === "tasks")!.jobs, [MERGED]: async ({ team }, job) => void writersMerged.push(`${team} ${(job.data as { taskId: string }).taskId}`) } };
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area.name === "tasks" ? merged : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
});
afterAll(async () => {
  await Promise.all([one.stop(), two.stop()]);
  await db.drop();
});

// The instances read the running test's clock: each test has teams and a clock of its own (./standin.ts).
const { clock, ownTest } = ownTests(NOW, () => db, newTeam);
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
function setRules(teamId: string, approval: boolean, dismissStale = false): void {
  const h = hubOf(teamId);
  h.approval = approval;
  h.dismissStale = dismissStale;
  for (const i of [one, two]) forgetRules(i.service, teamId, "acme/web", "main");
}

/** A PR on the stand-in, open at head a…n, merging cleanly unless `mergeable_state` says otherwise. */
function pr(teamId: string, n: number, more: Partial<Pull> = {}): void {
  const h = hubOf(teamId);
  h.heads.set(sha("a", n), n);
  h.pulls.set(n, { number: n, state: "open", merged: false, draft: false, title: `PR ${n}`, node_id: `PR_${n}`, mergeable_state: "clean", head: { ref: `b${n}`, sha: sha("a", n), repo: { full_name: "acme/web" } }, base: { ref: "main" }, ...more });
}
const run = (name: string, conclusion: string | null): CheckRun => ({ id: 1, name, status: conclusion === null ? "in_progress" : "completed", conclusion });
/** Both instances run every job of the teams, made due now, a few times over: admit, reviewer, step, CI. */
const settle = async (...teamIds: string[]) => {
  for (let i = 0; i < 3; i++) {
    // The train's jobs only: a lead's wake is left to its own time, so its trigger stays to be read.
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and team_id = any(${db.admin.array(teamIds, "uuid")})`;
    await drain([one, two]);
  }
};
const change = async (teamId: string, changeId: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${teamId} and n = ${Number(changeId.slice(1))}`)[0]!.data;
/** The PR enqueued through one instance, its reviewer's clean verdict recorded through the other. */
async function reviewed(teamId: string, n: number): Promise<string> {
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

ownTest("a PR enqueued through one instance is reviewed and merged once, pinned to the head its CI passed on", async ({ a }) => {
  pr(a, 1);
  const id = await reviewed(a, 1);
  expect((await change(a, id)).state).toBe("ready");
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  hubOf(a).runs.set(sha("a", 1), [run("check", null)]);
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  hubOf(a).runs.set(sha("a", 1), [run("check", "success"), run("fleetd/train", "failure")]);
  await settle(a);
  await settle(a);
  const merged = await change(a, id);
  expect(merged).toMatchObject({ state: "merged", mergedSha: sha("c", 1), headSha: sha("a", 1) });
  expect(hubOf(a).merges).toEqual([`#1 at ${sha("a", 1)}`]);
  expect(hubOf(a).statuses).toEqual([`success ${sha("a", 1)}`]);
  const events = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'pr.merged'`;
  expect(events.map((e) => e.summary)).toEqual([`${id} merged: acme/web#1 as ${sha("c", 1).slice(0, 12)}`]);
  // The tasks area hears of it once, for the writer's worktree.
  expect(writersMerged.filter((w) => w.startsWith(`${a} `))).toEqual([`${a} ${at[a]!.author}`]);
  // The project's lead hears of it, as the hub's train wakes it.
  const woken = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
  expect(woken.some((w) => w.text.includes("merged as") && w.text.includes("https://github.com/acme/web/pull/1"))).toBe(true);
  // Nothing is left for the repo's train to do: it looks again a minute later, idle, and reads live to the status area.
  const [next] = await db.admin<{ due: boolean }[]>`select due_at > now() + interval '30 seconds' as due from jobs where team_id = ${a} and kind = 'train.step'`;
  expect(next?.due).toBe(true);
  const [source] = await db.admin<{ as_of_ms: string | null }[]>`select as_of_ms from status_sources where team_id = ${a} and source = 'train:acme/web'`;
  expect(Number(source?.as_of_ms)).toBe(NOW);
  // The idle repo's step still reads GitHub for it, so the repo's GitHub source is kept live while it answers.
  const reached = hubOf(a).reached;
  await settle(a);
  expect(hubOf(a).reached).toBeGreaterThan(reached);
});

ownTest("red CI and conflicts after takeover go only to each PR's new writer", async ({ a }) => {
  pr(a, 3);
  pr(a, 4, { mergeable_state: "dirty" });
  await reviewed(a, 3);
  await reviewed(a, 4);
  const { projectRef, workstreamId, author } = at[a]!;
  const take = (number: number) => tasks(one.service.db, clock).create(a, {
    projectRef, workstreamId, title: "Take over", kind: "write", prompt: "Continue.", notDuplicateOf: [author], pr: `https://github.com/acme/web/pull/${number}`,
  });
  const red = await take(3);
  const dirty = await take(4);
  const before = messages.length;
  await settle(a);
  hubOf(a).runs.set(sha("a", 3), [run("test", "failure")]);
  await settle(a);
  const recipients = (part: string) => messages.slice(before).filter(({ text }) => text.includes(part)).map(({ taskId }) => taskId);
  expect(recipients("its CI is red at")).toEqual([red.taskId]);
  expect(recipients("it conflicts with its base")).toEqual([dirty.taskId]);
});

/** The agent's finished `git push` to `branch`, as its thread brings it to the instance that follows it. */
async function pushes(teamId: string, taskId: string, branch: string): Promise<void> {
  const threadRef = { machineId: "m1", threadId: `thread-${taskId}` };
  await db.admin`update tasks set thread_id = ${threadRef.threadId}, data = data || ${{ threadRef }}::jsonb where team_id = ${teamId} and n = ${Number(taskId.slice(1))}`;
  const said = iso(clock.now());
  executors(one.service).pushes(teamId, threadRef, [{ id: `push-${branch}`, runId: "r1", title: "git push", startedAt: said, updatedAt: said, status: "completed", kind: { type: "command", command: "git push", exitCode: 0, output: `To https://github.com/acme/web.git\n   aaaa111..bbbb222  HEAD -> ${branch}\n` } }]);
  await until(async () => (await db.admin`select 1 from train_waits where team_id = ${teamId} and kind = 'pushed' and state = ${branch} and head = ${taskId}`).length > 0, "the push");
}

ownTest("red CI and conflicts go once to the agent that took the PR over by pushing to its branch, though nobody named it", async ({ a }) => {
  pr(a, 3);
  pr(a, 4, { mergeable_state: "dirty" });
  pr(a, 5);
  for (const n of [3, 4, 5]) await reviewed(a, n);
  const { projectRef, workstreamId, author } = at[a]!;
  const taker = await tasks(one.service.db, clock).create(a, { projectRef, workstreamId, title: "Take over", kind: "write", prompt: "Continue #3 and #4 on their branches.", notDuplicateOf: [author] });
  await pushes(a, taker.taskId, "b3");
  await pushes(a, taker.taskId, "b4");
  const before = messages.length;
  await settle(a);
  for (const n of [3, 5]) hubOf(a).runs.set(sha("a", n), [run("test", "failure")]);
  await settle(a);
  await settle(a);
  const told = (n: number, part: string) => messages.slice(before).filter(({ text }) => text.includes(`/pull/${n}`) && text.includes(part)).map(({ taskId }) => taskId);
  expect(told(3, "its CI is red at")).toEqual([taker.taskId]);
  expect(told(4, "it conflicts with its base")).toEqual([taker.taskId]);
  // The PR it didn't push to stays its own writer's, who hears of nothing else.
  expect(told(5, "its CI is red at")).toEqual([author]);
  expect(messages.slice(before).filter((m) => m.taskId === author)).toHaveLength(1);
});

ownTest("another team's train is its own: the same repo and PR number merge there, once", async ({ a, b }) => {
  // Team a's #1 waits in CI while b's merges.
  pr(a, 1);
  pr(b, 1);
  const waits = await reviewed(a, 1);
  const id = await reviewed(b, 1);
  await settle(a, b);
  hubOf(b).runs.set(sha("a", 1), [run("check", "success")]);
  await settle(a, b);
  expect(await change(b, id)).toMatchObject({ changeId: "X1", state: "merged" });
  expect(hubOf(b).merges).toEqual([`#1 at ${sha("a", 1)}`]);
  expect(await change(a, waits)).toMatchObject({ changeId: "X1", state: "ci" });
  expect(hubOf(a).merges).toEqual([]);
});

ownTest("a ready PR whose update GitHub never answers, or refuses, waits saying so, then goes back to its author: never left ready", async ({ a, time }) => {
  const h = hubOf(a);
  pr(a, 31, { mergeable_state: "behind" });
  pr(a, 32, { mergeable_state: "behind" });
  h.noAnswer.add(31);
  h.updateRefusals.set(32, "Pull request branch could not be updated");
  const silent = await reviewed(a, 31);
  const refused = await reviewed(a, 32);
  await settle(a);
  // Asked again each step meanwhile, saying why it waits; the PR behind it in line waits for it.
  expect(await change(a, silent)).toMatchObject({ state: "ready", lastError: "waiting for GitHub to bring it up to date with its base: GitHub hasn't said whether it merges into its base" });
  expect(await change(a, refused)).toMatchObject({ state: "ready", lastError: expect.stringContaining("X1 goes first") });
  time.ms += 10 * 60_000;
  await settle(a);
  expect((await change(a, silent)).state).toBe("ready");
  // Past the limit it goes back, and the line goes on: the next PR is taken, and GitHub's refusal is said.
  time.ms += 6 * 60_000;
  await settle(a);
  expect(await change(a, silent)).toMatchObject({ state: "needs_rebase", lastError: "GitHub didn't bring it up to date with main: GitHub hasn't said whether it merges into its base" });
  expect(await change(a, refused)).toMatchObject({ state: "ready", lastError: "waiting for GitHub to bring it up to date with its base: Pull request branch could not be updated" });
  time.ms += 16 * 60_000;
  await settle(a);
  expect(await change(a, refused)).toMatchObject({ state: "needs_rebase", lastError: "GitHub didn't bring it up to date with main: Pull request branch could not be updated" });
  const told = messages.filter((m) => m.taskId === at[a]!.author).map((m) => m.text);
  expect(told.filter((t) => t.includes("the merge train could not bring it up to date with main for 16 minutes"))).toHaveLength(2);
  expect(h.merges).toEqual([]);
});

/** Each state the Change left, `from→to`, with its reason when it gave one. */
const moves = async (teamId: string, id: string) =>
  (await db.admin<{ move: string }[]>`select (data -> 'data' ->> 'from') || '→' || (data -> 'data' ->> 'to') || coalesce(' ' || (data -> 'data' ->> 'reason'), '') as move from events where team_id = ${teamId} and type = 'change.state' and data -> 'data' ->> 'changeId' = ${id} order by seq`).map((r) => r.move);

ownTest("main moves outside the train while a PR's CI runs, on a base with no up-to-date rule: it is rebased and tested again on the new main, and only that head merges, no failed try", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 7);
  const id = await reviewed(a, 7);
  await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "ci", headSha: sha("a", 7) });
  // A person merges on GitHub while its CI runs: main moves, and GitHub, with no up-to-date rule, would still take the
  // old head and squash it onto the new main, a tree no CI ran on.
  h.stale.add(7);
  h.runs.set(sha("a", 7), [run("check", "success")]);
  await settle(a);
  // Back in line before any merge, then rebased onto the new main and in CI there.
  expect(h.merges).toEqual([]);
  expect(await moves(a, id)).toContain(`merging→ready ${BASE_MOVED}main`);
  expect(h.updates).toEqual(["#7 rebase"]);
  expect(await change(a, id)).toMatchObject({ state: "ci", headSha: sha("b", 7) });
  h.runs.set(sha("b", 7), [run("check", "success")]);
  await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "merged", headSha: sha("b", 7) });
  expect(h.merges).toEqual([`#7 at ${sha("b", 7)}`]);
  // No failed try: nothing to its author or the lead about it.
  expect((await moves(a, id)).some((m) => m.includes("ci_failed"))).toBe(false);
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
  expect(told.filter((t) => t.text.includes("not merged"))).toEqual([]);
});

// A person's merge in the train's own window, after it checked the base and before GitHub merged, has
// GitHub squash onto the moved base: a tree no CI ran on. The train reads the merged commit right after its merge, finds
// its parent isn't the base it checked, and watches it as untested (./watch.test.ts: a check red there is the merge's).

/** The watches of the team's merged commits: sha and whether each is untested. */
const watched = async (teamId: string) =>
  (await db.admin<{ sha: string; untested: string }[]>`select sha, untested from train_watches where team_id = ${teamId} order by since_ms, sha`).map((w) => [w.sha, w.untested === "1"]);

/** PR `n` reviewed, green on its head, and merged by the train alone. */
async function mergedAlone(teamId: string, n: number): Promise<string> {
  pr(teamId, n);
  const id = await reviewed(teamId, n);
  hubOf(teamId).runs.set(sha("a", n), [run("check", "success")]);
  await settle(teamId);
  await settle(teamId);
  expect(await change(teamId, id)).toMatchObject({ state: "merged", mergedSha: sha("c", n) });
  return id;
}

ownTest("a person's merge between the train's base check and a PR's merge: the merged tree is watched as untested, and so is one GitHub won't say", async ({ a }) => {
  const h = hubOf(a);
  // GitHub squashes it onto the person's merge: its parent isn't the main the train checked, its tree not the head's.
  h.onMerge = (n) => {
    h.onMerge = undefined;
    h.commits.set(sha("c", n), { tree: "9".repeat(40), parents: ["8".repeat(40)] });
  };
  await mergedAlone(a, 7);
  expect(h.commitsRead).toEqual([sha("c", 7), sha("a", 7)]);
  expect(await watched(a)).toEqual([[sha("c", 7), true]]);
  // The merged commit not read: watched as the merge's all the same.
  h.commitsUnread = true;
  await mergedAlone(a, 8);
  expect(await watched(a)).toEqual([
    [sha("c", 7), true],
    [sha("c", 8), true],
  ]);
});

ownTest("a merge GitHub refuses goes back to its place in line, and is given up after three refusals in a row; the next one merges", async ({ a }) => {
  pr(a, 5);
  pr(a, 6);
  const h = hubOf(a);
  h.refuse.set(5, "Base branch was modified. Review and try the merge again.");
  const refused = await reviewed(a, 5);
  const next = await reviewed(a, 6);
  h.runs.set(sha("a", 5), [run("check", "success")]);
  h.runs.set(sha("a", 6), [run("check", "success")]);
  await db.admin`delete from lead_triggers where team_id = ${a}`;
  const tried = h.tried;
  for (let i = 0; i < 10 && (await change(a, refused)).state !== "ci_failed"; i++) await settle(a);
  const why = "GitHub refused the merge (HTTP 405): Base branch was modified. Review and try the merge again.";
  expect(await change(a, refused)).toMatchObject({ state: "ci_failed", lastError: `${why}; gave up after 3 tries` });
  expect(h.tried - tried).toBeGreaterThanOrEqual(3);
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
  expect(told.filter((t) => t.text.includes(`not merged: ${why}; the train gave up after 3 tries`))).toHaveLength(1);
  await settle(a);
  expect((await change(a, next)).state).toBe("merged");
  expect(h.merges.filter((m) => m.startsWith("#5"))).toEqual([]);
});

ownTest("a push while CI runs sends the new head back to review; a PR a person merged on GitHub counts as merged", async ({ a }) => {
  pr(a, 7);
  const pushed = await reviewed(a, 7);
  await settle(a);
  expect((await change(a, pushed)).state).toBe("ci");
  const h = hubOf(a);
  h.heads.set(sha("d", 7), 7);
  h.pulls.set(7, { ...h.pulls.get(7)!, head: { ...h.pulls.get(7)!.head, sha: sha("d", 7) } });
  h.runs.set(sha("a", 7), [run("check", "success")]);
  await settle(a);
  // Admitted again at the new head: the same patch keeps its clean review, so it goes back to CI on that head.
  expect(await change(a, pushed)).toMatchObject({ headSha: sha("d", 7), state: "ci" });
  expect(h.merges.filter((m) => m.startsWith("#7"))).toEqual([]);
  h.runs.set(sha("d", 7), [run("check", "success")]);
  await settle(a);
  expect(h.merges.filter((m) => m.startsWith("#7"))).toEqual([`#7 at ${sha("d", 7)}`]);
  pr(a, 8);
  const outside = await reviewed(a, 8);
  // A person merges it on GitHub: it counts as merged, as the train's own merge does (the hub's `mergedOnGitHub`).
  h.pulls.set(8, { ...h.pulls.get(8)!, state: "closed", merged: true, merge_commit_sha: sha("e", 8) });
  await settle(a);
  expect(await change(a, outside)).toMatchObject({ state: "merged", mergedSha: sha("e", 8), byHand: true });
  expect((await change(a, outside)).lastError).toBeUndefined();
  expect(h.merges.filter((m) => m.startsWith("#8"))).toEqual([]);
});

ownTest("a PR waiting on another (`after`) says on which; a failed upstream tells the lead once; once it merges, the PR goes", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 19);
  pr(a, 20);
  h.runs.set(sha("a", 19), [run("check", null)]);
  h.runs.set(sha("a", 20), [run("check", "success")]);
  const upstream = await reviewed(a, 19);
  // #20 waits on #19, which is in CI and red.
  const x = await enqueue(deps, one.service, a, at[a]!.projectRef, { prUrl: "https://github.com/acme/web/pull/20", taskId: at[a]!.author, after: ["https://github.com/acme/web/pull/19"] });
  await settle(a);
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${x.changeId}`;
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } }, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  h.runs.set(sha("a", 19), [run("check", "failure")]);
  await db.admin`delete from lead_triggers where team_id = ${a}`;
  await settle(a);
  await settle(a);
  expect((await change(a, upstream)).state).toBe("ci_failed");
  expect(await change(a, x.changeId)).toMatchObject({ state: "ready", lastError: "held: waiting on acme/web#19: its CI failed" });
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
  const words = "held, waiting on acme/web#19: its CI failed. It merges only after that PR does: get it fixed and back on the train, or close this one.";
  expect(told.filter((t) => t.text.includes(words))).toHaveLength(1);
  // The upstream is fixed and merges: the PR waiting on it goes, its note gone.
  await db.admin`update changes set state = 'merged', data = data || ${{ state: "merged" }}::jsonb where team_id = ${a} and n = ${Number(upstream.slice(1))}`;
  await settle(a);
  await settle(a);
  const gone = await change(a, x.changeId);
  expect(gone.state).toBe("merged");
  expect(gone.lastError).toBeUndefined();
});

ownTest("a check the base requires holds the merge until it reports green", async ({ a }) => {
  hubOf(a).required = ["lint"];
  pr(a, 11);
  const id = await reviewed(a, 11);
  await settle(a);
  hubOf(a).runs.set(sha("a", 11), [run("check", "success")]);
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  hubOf(a).runs.set(sha("a", 11), [run("check", "success"), run("lint", "success")]);
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

/** A writer waiting on the train. Its wake and the fallback to its lead are durable, whichever instance steps. */
async function finishWriter(t: string, state = "done") {
  await db.admin`update tasks set state = ${state}, data = data || ${{ state, threadRef: { machineId: "m1", threadId: "w" } }}::jsonb
    where team_id = ${t} and n = ${Number(at[t]!.author.slice(1))}`;
}
const writerWake = async (t: string) => (await db.admin<{ pending_message: string | null }[]>`select pending_message from tasks where team_id = ${t} and n = ${Number(at[t]!.author.slice(1))}`)[0]!.pending_message;
const leadWakes = (t: string) => db.admin`select 1 from lead_triggers where team_id = ${t} and trigger ->> 'text' like '%git commit --amend --no-edit%'`;
const expectRestart = (message: string | null) => {
  expect(message).toContain("base is main");
  expect(message).toMatch(/rebase only if .*conflict/i);
  expect(message?.match(/git commit --amend --no-edit/g)).toHaveLength(1);
  expect(message).toContain("git push --force-with-lease");
};

ownTest("a reviewed CI head missing all checks for 15 minutes wakes its writer once, or its lead if cancelled", async ({ a, b, time }) => {
  for (const t of [a, b]) {
    const h = await deploysOnly(t);
    h.others.set(h.history[0]!, [{ context: "build", state: "success", target_url: "https://ci.example.com/1" }]);
    pr(t, 40);
    await reviewed(t, 40);
    await settle(t);
    await finishWriter(t, t === a ? "done" : "cancelled");
  }
  time.ms += CHECKS_START_WAIT_MS - 1;
  await settle(a, b);
  expect(await writerWake(a)).toBeNull();
  expect(await leadWakes(b)).toHaveLength(0);
  time.ms++;
  for (const i of [one, two]) {
    await db.admin`update jobs set due_at = now() where kind = 'train.step' and team_id in (${a}, ${b})`;
    await drain([i]);
  }
  expectRestart(await writerWake(a));
  expect(await writerWake(a)).toContain(`The last check seen was build (ci.example.com), on ${sha("d", 1).slice(0, 12)}.`);
  expect(await leadWakes(a)).toHaveLength(0);
  expect(await writerWake(b)).toBeNull();
  expect(await leadWakes(b)).toHaveLength(1);
  expect(hubOf(a).tried).toBe(0);
  // A subsequent manual run on the same head mustn't earn a second message.
  const h = hubOf(a);
  h.runs.set(sha("a", 40), [run("build", "success")]);
  h.refuse.set(40, 'Required status check "build" is expected.');
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a);
  expectRestart(await writerWake(a));
  expect(h.merges).toEqual([]);
});

ownTest("a green manual run but a required PR check still expected for 15 minutes wakes the writer once without repeating green", async ({ a, time }) => {
  const h = hubOf(a);
  const head = sha("a", 41);
  pr(a, 41);
  const id = await reviewed(a, 41);
  await settle(a);
  await finishWriter(a);
  // Count from GitHub's first refusal, even if the apparently green runs took a while.
  time.ms += 12 * 60_000;
  h.headRuns.set(head, [{ id: 1, event: "workflow_dispatch", status: "completed", conclusion: "success" }]);
  h.runs.set(head, [run("build", "success")]);
  h.refuse.set(41, 'Required status check "build" is expected.');
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS - 1;
  await settle(a);
  expect(await writerWake(a)).toBeNull();
  time.ms++;
  await settle(a);
  expectRestart(await writerWake(a));
  expect(await writerWake(a)).toContain("build");
  time.ms += 5 * 60_000;
  await settle(a);
  expectRestart(await writerWake(a));
  expect(h.statuses.filter((s) => s === `success ${head}`)).toHaveLength(1);
  expect(h.merges).toEqual([]);
  h.refuse.clear();
  time.ms += 5 * 60_000;
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

for (const merged of [false, true]) {
  ownTest(`PR-only required test on another head (${merged ? "merged" : "open"} PR)`, async ({ a, time }) => {
    const h = hubOf(a);
    h.required = ["test"];
    h.history = [sha("d", 1), sha("d", 2)];
    pr(a, 43, merged ? { state: "closed", merged: true } : {});
    h.runs.set(sha("a", 43), [run("test", "success")]);
    // A merged one's head is among the repo's pushes.
    if (merged) h.pushes.set(sha("a", 43), time.ms);
    await db.admin`insert into train_main_ci (team_id, repo, base) values (${a}, 'acme/web', 'main') on conflict (team_id, repo) do update set base = 'main'`;
    pr(a, 44);
    const id = await reviewed(a, 44);
    await settle(a);
    await finishWriter(a);
    time.ms += CHECKS_START_WAIT_MS;
    await settle(a);
    expect((await change(a, id)).state).toBe("ci");
    expectRestart(await writerWake(a));
  });
}

ownTest("hold removed after deadline", async ({ a, time }) => {
  const h = hubOf(a);
  h.required = ["test"];
  h.history = [sha("d", 1)];
  h.runs.set(h.history[0]!, [run("test", "success")]);
  pr(a, 45, { labels: [{ name: "hold" }] });
  const id = await reviewed(a, 45);
  await settle(a);
  await finishWriter(a);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a);
  time.ms += 16 * 60_000;
  await settle(a);
  expect((await change(a, id)).state).toBe("ready");
  expect(await writerWake(a)).toBeNull();
  h.pulls.get(45)!.labels = [];
  time.ms += 60_000;
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  expectRestart(await writerWake(a));
});

ownTest("same green head after a long run and 15 minutes of refusals", async ({ a, time }) => {
  const h = hubOf(a);
  const head = sha("a", 47);
  pr(a, 47);
  await reviewed(a, 47);
  await settle(a);
  await finishWriter(a);
  h.runs.set(head, [run("test", null)]);
  await settle(a);
  time.ms += 35 * 60_000;
  h.headRuns.set(head, [{ id: 1, event: "workflow_dispatch", status: "completed", conclusion: "success" }]);
  h.runs.set(head, [run("test", "success")]);
  h.refuse.set(47, 'GitHub refused (405): Required status check "test" is expected.');
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a);
  expectRestart(await writerWake(a));
  time.ms += 15_000;
  await settle(a);
  expect(h.statuses.filter((s) => s === `success ${head}`)).toHaveLength(1);
  // The writer's amended head still needs its own green status before GitHub will merge it.
  pushed(a, 47);
  h.refuse.clear();
  await settle(a);
  h.runs.set(sha("b", 47), [run("test", "success")]);
  await settle(a);
  expect(h.statuses.filter((s) => s === `success ${sha("b", 47)}`)).toHaveLength(1);
  expect(h.merges).toEqual([`#47 at ${sha("b", 47)}`]);
});

ownTest("queued workflows without jobs, slow checks and a pending required check never ask for a new push", async ({ a, b, time }) => {
  for (const t of [a, b]) {
    const h = hubOf(t);
    h.history = [sha("d", 1)];
    h.runs.set(h.history[0]!, [run("test", "success")]);
    pr(t, 42);
    await reviewed(t, 42);
    await settle(t);
    await finishWriter(t);
  }
  const head = sha("a", 42);
  time.ms += CHECKS_START_WAIT_MS - 1;
  await settle(a, b);
  hubOf(a).headRuns.set(head, [{ id: 1, status: "queued" }]);
  hubOf(b).runs.set(head, [{ ...run("test", null), status: "queued" }]);
  time.ms++;
  await settle(a, b);
  hubOf(a).runs.set(head, [run("manual", "success")]);
  hubOf(a).refuse.set(42, 'Required status check "build" is expected.');
  hubOf(b).runs.set(head, [run("test", "success")]);
  hubOf(b).refuse.set(42, 'Required status check "build" is in progress.');
  await settle(a, b);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a, b);
  for (const t of [a, b]) {
    expect(await writerWake(t)).toBeNull();
    expect(await leadWakes(t)).toHaveLength(0);
    expect(hubOf(t).merges).toEqual([]);
  }
});

ownTest("a clean re-review while CI is empty wakes the writer for the rebased head", async ({ a, time }) => {
  const h = hubOf(a);
  pr(a, 48, { mergeable_state: "behind" });
  h.patchMoves.add(48);
  h.runs.set(sha("a", 48), [run("test", "success")]);
  const id = await reviewed(a, 48);
  await settle(a);
  await finishWriter(a);
  time.ms += CHECKS_START_WAIT_MS;
  await settle(a);
  expect(await writerWake(a)).toBeNull();
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${id} order by task_id desc`;
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } }, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  await settle(a);
  expectRestart(await writerWake(a));
  expect(h.tried).toBe(0);
  h.runs.set(sha("b", 48), [run("test", "success")]);
  await settle(a);
  expect(h.merges).toEqual([`#48 at ${sha("b", 48)}`]);
});

ownTest("a repo with no CI at all (no workflow, no required check, no CI ever on its default branch, a Pages run of GitHub's own): a reviewed PR merges, and the lead hears why", async ({ a }) => {
  const h = hubOf(a);
  h.workflowFiles = [];
  h.history = [sha("d", 1), sha("d", 2)];
  h.runs.set(sha("d", 2), [run("fleetd/train", "success")]);
  // GitHub Pages ("Deploy from a branch") leaves GitHub Actions' own run on the default branch, with no workflow file:
  // not CI that ever reports on a PR.
  h.runs.set(sha("d", 1), [{ ...run("pages build and deployment", "success"), app: { slug: "github-actions" }, html_url: "https://github.com/acme/web/actions/runs/9/job/1" } as CheckRun]);
  // The default branch is the one the watch keeps.
  await db.admin`insert into train_main_ci (team_id, repo, base) values (${a}, 'acme/web', 'main') on conflict (team_id, repo) do update set base = 'main'`;
  try {
    pr(a, 40);
    const id = await reviewed(a, 40);
    await settle(a);
    await settle(a);
    expect(await change(a, id)).toMatchObject({ state: "merged", headSha: sha("a", 40) });
    expect(h.merges.at(-1)).toBe(`#40 at ${sha("a", 40)}`);
    const woken = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
    expect(woken.some((w) => w.text.includes("PR #40 in acme/web merged on its review alone: no CI runs on it."))).toBe(true);
  } finally {
    h.workflowFiles = [CI_WORKFLOW];
    h.history = [];
    h.runs.delete(sha("d", 1));
    h.runs.delete(sha("d", 2));
  }
});

ownTest("a PR that adds the repo's first workflow waits for that workflow's run, never merged on its review alone", async ({ a }) => {
  const h = hubOf(a);
  h.workflowFiles = [];
  await db.admin`insert into train_main_ci (team_id, repo, base) values (${a}, 'acme/web', 'main') on conflict (team_id, repo) do update set base = 'main'`;
  // The base has no workflow; the PR's head brings one.
  h.workflowsAt.set(sha("a", 46), [CI_WORKFLOW]);
  try {
    pr(a, 46);
    const id = await reviewed(a, 46);
    await settle(a);
    await settle(a);
    expect((await change(a, id)).state).toBe("ci");
    expect(h.merges).toEqual([]);
    // Its run reports green: then it merges, on CI.
    h.runs.set(sha("a", 46), [run("test", "success")]);
    await settle(a);
    await settle(a);
    expect((await change(a, id)).state).toBe("merged");
  } finally {
    h.workflowFiles = [CI_WORKFLOW];
    h.workflowsAt.clear();
    h.runs.delete(sha("a", 46));
  }
});

/** A repo whose only workflow deploys what lands on main, its default branch known: no CI runs on its PRs. */
async function deploysOnly(teamId: string): Promise<Hub> {
  const h = hubOf(teamId);
  h.workflowFiles = [[".github/workflows/deploy.yml", "on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"]];
  // The deploys of what landed before: GitHub Actions' own runs on main.
  h.history = [sha("d", 1)];
  h.runs.set(sha("d", 1), [actionsRun("deploy")]);
  await db.admin`insert into train_main_ci (team_id, repo, base) values (${teamId}, 'acme/web', 'main') on conflict (team_id, repo) do update set base = 'main'`;
  return h;
}
/** A green run of GitHub Actions' own. */
const actionsRun = (name: string) => ({ ...run(name, "success"), app: { slug: "github-actions" } }) as CheckRun;

// When a repo's workflows run on no PR, the current PR must not stay stuck in CI with no check while
// approved PRs behind it wait.
ownTest("a repo whose workflows run on no PR: the current PR merges on its review alone, and the next goes", async ({ a }) => {
  const h = await deploysOnly(a);
  pr(a, 2);
  pr(a, 8);
  const first = await reviewed(a, 2);
  const next = await reviewed(a, 8);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(await change(a, first)).toMatchObject({ state: "merged" });
  expect(await change(a, next)).toMatchObject({ state: "merged" });
  expect(h.merges).toEqual([`#2 at ${sha("a", 2)}`, `#8 at ${sha("a", 8)}`]);
});

/** A repo whose only other provider, Vercel, is gone, with PR 2 just reviewed. */
async function goneVercel(a: string, time: { ms: number }) {
  const h = await deploysOnly(a);
  const vercel = (n: number): CommitStatus[] => [{ context: "Vercel", state: "success", target_url: "https://vercel.com/acme/web/1", updated_at: new Date(time.ms - n * 60_000).toISOString() }];
  // It reported on main three hours ago, on another PR two hours ago, and not on a third, pushed an hour ago.
  h.others.set(sha("d", 1), vercel(180));
  h.pushes.set(sha("d", 1), time.ms - 181 * 60_000);
  pr(a, 11, { created_at: new Date(time.ms - 121 * 60_000).toISOString() });
  pr(a, 12, { created_at: new Date(time.ms - 60 * 60_000).toISOString() });
  h.others.set(sha("a", 11), vercel(120));
  h.pushes.set(sha("a", 11), time.ms - 121 * 60_000);
  h.pushes.set(sha("a", 12), time.ms - 60 * 60_000);
  pr(a, 2, { created_at: new Date(time.ms).toISOString() });
  h.pushes.set(sha("a", 2), time.ms);
  const id = await reviewed(a, 2);
  return { h, id, vercel };
}

ownTest("a repo whose only other provider is gone: the PR merges on its review alone once it was silent on its head for 15 minutes too, and its status and the lead's one note name it", async ({ a, time }) => {
  const { h, id } = await goneVercel(a, time);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  time.ms += CHECKS_START_WAIT_MS;
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
  const gone = `no longer waits for Vercel (vercel.com), last seen on ${sha("a", 11).slice(0, 12)}`;
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a} and trigger ->> 'text' like '%merged on its review alone: no CI runs on it%'`;
  expect(told.map((t) => t.text.includes(`The train ${gone}.`))).toEqual([true]);
  expect(h.statusText.get(sha("a", 2))).toBe(`reviewed; ${gone}`);
});

for (const late of ["failure", "failed read"]) ownTest(`a ${late} on the head while the other commits are read for the last time keeps a PR whose provider was gone from merging on its review alone`, async ({ a, time }) => {
  const { h, id, vercel } = await goneVercel(a, time);
  for (let i = 0; i < 2; i++) await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  // PR 12's silent head is read twice: by what may be kept for ten minutes, then afresh for the merge.
  let [reads, unread] = [0, late === "failed read"];
  h.onChecks = (head) => {
    if (head === sha("a", 12)) reads++;
    if (reads < 2) return;
    if (late === "failure") h.others.set(sha("a", 2), [{ ...vercel(0)[0]!, state: "failure" }]);
    else if (head === sha("a", 2) && unread) throw new Error("GitHub gave no answer");
  };
  for (let i = 0; i < 2; i++) await settle(a);
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(h.merges).toEqual([]);
  expect(h.statusText.get(sha("a", 2)) ?? "").not.toContain("reviewed;");
  expect((await change(a, id)).state).toBe(late === "failure" ? "ci_failed" : "ci");
  if (late === "failure") return;
  unread = false;
  for (let i = 0; i < 3; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

for (const then of ["the train", "a person"]) ownTest(`GitHub refuses a PR whose provider was gone until its check reports, and it does: ${then} merges it as one with CI`, async ({ a, time }) => {
  const { h, id, vercel } = await goneVercel(a, time);
  h.refuse.set(2, 'Required status check "Vercel" is expected.');
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  for (let i = 0; i < 2; i++) await settle(a);
  expect(h.tried).toBe(1);
  expect(h.statusText.get(sha("a", 2))).toContain("reviewed; no longer waits for Vercel");
  h.others.set(sha("a", 2), vercel(0));
  h.refuse.clear();
  if (then === "a person") h.pulls.set(2, { ...h.pulls.get(2)!, state: "closed", merged: true, merge_commit_sha: sha("c", 2) });
  time.ms += CHECKS_START_WAIT_MS;
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
  if (then === "the train") expect(h.statusText.get(sha("a", 2))).toStartWith("CI green on this head");
  expect(await db.admin`select 1 from lead_triggers where team_id = ${a} and trigger ->> 'text' like '%merged on its review alone%'`).toHaveLength(0);
});

ownTest("a PR whose provider was gone, its merge unanswered by GitHub, isn't merged before its checks are read again", async ({ a, time }) => {
  const { h, id, vercel } = await goneVercel(a, time);
  let asked = 0;
  h.onMerge = () => {
    asked++;
    if (asked > 1) return;
    h.others.set(sha("a", 2), [{ ...vercel(0)[0]!, state: "failure" }]);
    throw new GithubUnavailable("GitHub didn't answer (502)");
  };
  await settle(a);
  time.ms += CHECKS_START_WAIT_MS;
  for (let i = 0; i < 4; i++) await settle(a).catch(() => time.ms += 60_000);
  expect(asked).toBe(1);
  expect(h.merges).toEqual([]);
  expect((await change(a, id)).state).toBe("ci_failed");
});

ownTest("an organization's required workflow is waited for until it passed: another app's green check, or a run of the repo's own of its path, isn't it", async ({ a }) => {
  const h = await deploysOnly(a);
  h.orgWorkflow = ".github/workflows/org.yml";
  pr(a, 2);
  const id = await reviewed(a, 2);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  h.runs.set(sha("a", 2), [run("preview", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  const ran = (id: number, conclusion: string | null, required: boolean): HeadRun => ({
    id, event: "pull_request", workflow_id: required ? 9 : 8, path: h.orgWorkflow, status: conclusion === null ? "in_progress" : "completed", conclusion,
    workflow_url: `https://api.github.com/repos/acme/web/actions/${required ? "required_workflows" : "workflows"}/9`,
  });
  h.headRuns.set(sha("a", 2), [ran(1, "success", false)]);
  for (let i = 0; i < 2; i++) await settle(a);
  h.headRuns.set(sha("a", 2), [ran(1, "success", false), ran(2, null, true)]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  expect(h.tried).toBe(0);
  h.headRuns.set(sha("a", 2), [ran(1, "success", false), ran(2, "success", true)]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("GitHub refusing a merge for a required workflow that hasn't reported yet is waited out, no failed try", async ({ a, time }) => {
  const h = hubOf(a);
  pr(a, 3);
  const id = await reviewed(a, 3);
  h.runs.set(sha("a", 3), [run("check", "success")]);
  h.refuse.set(3, 'Required workflow "ci" is expected.');
  for (let i = 0; i < 6; i++) {
    time.ms += 60_000;
    await settle(a);
  }
  expect(h.tried).toBeGreaterThan(2);
  expect(await change(a, id)).toMatchObject({ state: "ci", lastError: expect.stringContaining("the train waits for those checks") });
  h.refuse.delete(3);
  for (let i = 0; i < 6 && (await change(a, id)).state !== "merged"; i++) {
    time.ms += 5 * 60_000;
    await settle(a);
  }
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("a fast check the base gained since its file was last read holds a PR nothing reported on", async ({ a }) => {
  const h = await deploysOnly(a);
  pr(a, 4, { labels: [{ name: "hold" }] });
  const id = await reviewed(a, 4);
  await settle(a);
  const [kept] = await db.admin<{ state: string }[]>`select state from train_files where team_id = ${a} and path = '.fleetd/train.json'`;
  expect(kept?.state).toBe("none");
  h.file = { text: JSON.stringify({ fastChecks: ["smoke"] }) };
  h.pulls.set(4, { ...h.pulls.get(4)!, labels: [] });
  for (let i = 0; i < 3; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  expect(h.merges).toEqual([]);
  h.runs.set(sha("a", 4), [run("smoke", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("rulesets that name only the train's own check, the base's classic protection unread: a PR nothing reported on waits", async ({ a }) => {
  const h = await deploysOnly(a);
  h.required = ["fleetd/train"];
  h.protectionUnread = true;
  pr(a, 5);
  const id = await reviewed(a, 5);
  for (let i = 0; i < 3; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  expect(h.tried).toBe(0);
  h.protectionUnread = false;
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("a green status alone cannot stand in for a workflow while classic protection is unread", async ({ a }) => {
  const h = hubOf(a);
  h.protectionUnread = true;
  pr(a, 6);
  h.others.set(sha("a", 6), [{ context: "preview", state: "success" }]);
  const id = await reviewed(a, 6);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  expect(h.tried).toBe(0);
  h.required = ["preview"];
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("a ruleset's check passed, the base's classic protection unread: every other check on the head is waited for, and the ruleset's too", async ({ a }) => {
  const h = hubOf(a);
  h.required = ["smoke"];
  h.protectionUnread = true;
  pr(a, 6);
  const id = await reviewed(a, 6);
  const waits = async (...runs: CheckRun[]) => {
    h.runs.set(sha("a", 6), runs);
    for (let i = 0; i < 2; i++) await settle(a);
    expect((await change(a, id)).state).toBe("ci");
    expect(h.tried).toBe(0);
  };
  await waits(run("preview", "success"));
  await waits(run("smoke", "success"), { ...run("integration", "success"), status: "in_progress", conclusion: null });
  h.runs.set(sha("a", 6), [run("smoke", "success"), run("integration", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

/** CI on pushes to the PRs' own branches (`b32`…) alone: none ever runs on a batch's. */
const OWN_BRANCHES: [string, string] = [".github/workflows/ci.yml", "on:\n  push:\n    branches: ['b*']\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"];
for (const required of [[], ["check"]]) {
  ownTest(`a batch no CI runs on, its PRs' own branches alone having some, sends each PR alone at once${required.length > 0 ? ", the base requiring that check" : ""}`, async ({ a }) => {
    const h = await deploysOnly(a);
    h.workflowFiles = [OWN_BRANCHES];
    h.required = required;
    squashes(a);
    const ids = await readyTogether(a, [32, 33]);
    for (const n of [32, 33]) h.runs.set(sha("a", n), [actionsRun("check")]);
    for (let i = 0; i < 4; i++) await settle(a);
    for (const id of ids) expect((await change(a, id)).state).toBe("merged");
    const batch = batchPr(h);
    expect(h.merges).toEqual([`#32 at ${sha("a", 32)}`, `#33 at ${sha("a", 33)}`]);
    expect((await moves(a, ids[0]!)).filter((m) => m.includes(`batch #${batch}'s CI never runs on its branch; each of its PRs goes alone`))).toHaveLength(1);
  });
}

ownTest("a green PR doesn't wait for the batch behind it when no CI runs on that one", async ({ a, time }) => {
  const h = await deploysOnly(a);
  h.workflowFiles = [OWN_BRANCHES];
  squashes(a);
  pr(a, 31);
  const lead = await reviewed(a, 31);
  h.runs.set(sha("a", 31), [{ ...actionsRun("check"), status: "in_progress", conclusion: null }]);
  await settle(a);
  expect((await change(a, lead)).state).toBe("ci");
  const behind = await readyTogether(a, [32, 33]);
  for (const n of [32, 33]) h.runs.set(sha("a", n), [actionsRun("check")]);
  await settle(a);
  const follower = batchPr(h);
  for (const id of behind) expect((await change(a, id)).state).toBe("ci");
  time.ms += 10 * 60_000;
  h.runs.set(sha("a", 31), [actionsRun("check")]);
  await settle(a);
  expect((await change(a, lead)).state).toBe("merged");
  expect((await moves(a, behind[0]!)).some((m) => m.includes(`batch #${follower}'s CI never runs on its branch`))).toBe(true);
  for (let i = 0; i < 4; i++) await settle(a);
  for (const id of behind) expect((await change(a, id)).state).toBe("merged");
});

ownTest("a base that requires a person's approval: the PR waits for it, the lead hears once, and it merges once approved", async ({ a }) => {
  pr(a, 14);
  const h = hubOf(a);
  setRules(a, true);
  h.decisions.set(14, "REVIEW_REQUIRED");
  h.runs.set(sha("a", 14), [run("check", "success")]);
  const id = await reviewed(a, 14);
  await db.admin`delete from lead_triggers where team_id = ${a}`;
  await settle(a);
  await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: "held: waiting for a person's approval on GitHub; the train merges it once it is approved" });
  const told = await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${a}`;
  expect(told.filter((w) => w.text.includes("waiting for a person's approval on GitHub, which its base requires"))).toHaveLength(1);
  expect(h.merges.filter((m) => m.startsWith("#14"))).toEqual([]);
  // Approved, its CI still running: in CI, it no longer reads as waiting for an approval.
  h.decisions.set(14, "APPROVED");
  h.runs.set(sha("a", 14), [run("check", null)]);
  await settle(a);
  const inCi = await change(a, id);
  expect(inCi.state).toBe("ci");
  expect(inCi.lastError).toBeUndefined();
  h.runs.set(sha("a", 14), [run("check", "success")]);
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

/** The repo allows squash merges: two or more ready PRs green on their own heads go as one batch. */
function squashes(teamId: string): void {
  const h = hubOf(teamId);
  h.method = "squash";
  for (const i of [one, two]) forgetRules(i.service, teamId, "acme/web", "main");
}
/** Ready PRs, each reviewed clean while held by its label, let go together: one step sees them all. */
async function readyTogether(teamId: string, numbers: number[]): Promise<string[]> {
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
const batchPr = (h: Hub) => [...h.pulls.keys()].filter((n) => n >= 100).at(-1)!;

async function priority(teamId: string, n: number, urgent = true): Promise<void> {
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

ownTest("only a person's device can mark a PR urgent; removal restores its place even with an urgent GitHub label", async ({ a, b }) => {
  const queue = async (t: string, n: number) => {
    pr(t, n, { labels: n === 31 ? [{ name: "urgent" }] : [] });
    return (await enqueue(deps, one.service, t, at[t]!.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: at[t]!.author })).changeId;
  };
  const first = await queue(a, 11);
  const second = await queue(a, 31);
  await queue(b, 11);
  const other = await queue(b, 31);
  const h = hubOf(a);
  const [team] = await db.admin<{ name: string }[]>`select name from teams where team_id = ${a}`;
  const client = async (secret: string) => mcpClient([two.httpPort], team!.name, secret);
  const agent = await client(await key(db, a, "agent", { role: "admin" }));
  const shared = await client(await key(db, a, "shared", { role: "admin", human: true }));
  const target = { repo: "acme/web", number: 31 };
  for (const caller of [agent, shared]) {
    expect(await caller.call("pr_priority", { ...target, urgent: true })).toMatchObject({ refused: { code: "forbidden", message: "Only a person may mark a PR urgent." } });
  }
  expect(calls.pr_priority).toBeUndefined();
  const listed = async () => (await agent.call<PrListOutput>("pr_list", { projectRef: at[a]!.projectRef })).prs.find((row) => row.number === 31);
  expect(await listed()).toMatchObject({ queue: { position: 1 } });
  const before = await change(a, second);
  expect(before.urgent).toBeUndefined();
  await priority(a, 31);
  const wrong = await client(await key(db, a, "elsewhere", { role: "operate", machines: ["m2"], human: true, person: "p_aaaaaaaa" }));
  expect(await wrong.call("pr_priority", { ...target, urgent: false })).toMatchObject({ refused: { code: "forbidden" } });
  expect(await agent.call("pr_get", target)).toMatchObject({ pr: { urgent: true, queue: { position: 0 } } });
  expect(await listed()).toMatchObject({ urgent: true, queue: { position: 0 } });
  expect((await change(a, second)).reviews).toEqual(before.reviews);
  expect((await change(b, other)).urgent).toBeUndefined();
  await priority(a, 31, false);
  expect((await change(a, second)).urgent).toBeUndefined();
  expect(await agent.call("pr_get", target)).toMatchObject({ pr: { queue: { position: 1 } } });
  const restored = await listed();
  expect(restored?.urgent).toBeUndefined();
  expect(restored?.queue?.position).toBe(1);
  const audit = await db.admin<{ person_id: string }[]>`select person_id from audit_log where team_id = ${a} and target = 'acme/web#31' and outcome = 'ok'`;
  expect(audit.map((r) => r.person_id)).toEqual(["p_aaaaaaaa", "p_aaaaaaaa"]);
  await reviewed(a, 11);
  await reviewed(a, 31);
  for (const n of [11, 31]) h.runs.set(sha("a", n), [run("check", "success")]);
  await settle(a);
  expect((await change(a, first)).state).toBe("merged");
  expect(h.merges).toEqual([`#11 at ${sha("a", 11)}`, `#31 at ${sha("a", 31)}`]);
});

ownTest("a failed batch's solo retries: a held urgent PR doesn't stop them; a runnable one takes the next turn without cancelling the retry in CI", async ({ a }) => {
  squashes(a);
  const h = hubOf(a);
  const [x, y] = await readyTogether(a, [32, 33]);
  await settle(a);
  const failed = batchPr(h);
  expect(h.batch).toEqual([32, 33]);
  for (const n of [31, 34]) {
    pr(a, n, { labels: [{ name: "hold" }] });
    h.runs.set(sha("a", n), [run("check", null)]);
  }
  const held = await reviewed(a, 31);
  const urgent = await reviewed(a, 34);
  for (const n of [31, 34]) await priority(a, n);
  h.runs.set(sha("a", 32), [run("check", null)]);
  h.runs.set(h.pulls.get(failed)!.head.sha, [run("check", "failure")]);
  await settle(a);
  expect(h.pulls.get(failed)!.state).toBe("closed");
  expect((await change(a, x!)).state).toBe("ci");
  expect((await change(a, held)).lastError).toBe(HELD);
  // Runnable now: the retry in CI keeps going, and the urgent PR goes before the other retry.
  pr(a, 34);
  await settle(a);
  expect((await change(a, x!)).state).toBe("ci");
  expect((await change(a, urgent)).state).toBe("ready");
  h.runs.set(sha("a", 32), [run("check", "success")]);
  await settle(a);
  expect((await change(a, urgent)).state).toBe("ci");
  expect((await change(a, y!)).state).toBe("ready");
  h.runs.set(sha("a", 34), [run("check", "success")]);
  await settle(a);
  expect(h.merges).toEqual([`#32 at ${sha("a", 32)}`, `#34 at ${sha("a", 34)}`, `#33 at ${sha("a", 33)}`]);
  expect((await change(a, held)).state).toBe("ready");
});

ownTest("merge then verify: a train revert and an urgent PR green at once, the revert merges first", async ({ a }) => {
  await db.admin`update project_settings set merge_mode = 'verify_after' where team_id = ${a}`;
  const h = hubOf(a);
  h.file = { text: JSON.stringify({ ciAtOnce: 2 }) };
  const [ordinary, rollback] = await readyTogether(a, [11, 12]);
  await one.service.db.transaction(a, async (tx) => {
    await putRevert(tx, "acme/web", sha("c", 1), "test", sha("d", 2), 12, NOW);
    await toFront(tx, rollback!);
  });
  await priority(a, 11);
  for (const n of [11, 12]) h.runs.set(sha("a", n), [run("check", null)]);
  await settle(a);
  for (const id of [ordinary, rollback]) expect((await change(a, id!)).state).toBe("ci");
  for (const n of [11, 12]) h.runs.set(sha("a", n), [run("check", "success")]);
  await settle(a);
  expect(h.merges).toEqual([`#12 at ${sha("a", 12)}`, `#11 at ${sha("a", 11)}`]);
});

ownTest("ready PRs green on their own heads land as one batch: one CI run on its head, one squash with each trailer, each member closed as merged", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  const ids = await readyTogether(a, [30, 31]);
  await settle(a);
  // Built on GitHub: the batch branch with both heads, one PR; both members in CI on its head.
  expect(h.batch).toEqual([30, 31]);
  const opened = batchPr(h);
  const head = h.pulls.get(opened)!.head.sha;
  for (const id of ids) expect((await change(a, id)).state).toBe("ci");
  // Its CI passes; the members' PRs can't be closed at first.
  h.closeFails = true;
  h.runs.set(head, [run("check", "success")]);
  await settle(a);
  expect(h.statuses).toContain(`success ${head}`);
  expect(h.merges.filter((m) => m.startsWith(`#${opened}`))).toEqual([`#${opened} at ${head}`]);
  const message = h.messages.at(-1)!;
  expect(message).toStartWith(`batch: PR 30 (#30); PR 31 (#31) (#${opened})\n\n- #30 PR 30\n- #31 PR 31\n\n`);
  for (const id of ids) expect(message).toContain(`Fleetd-Change: ${id} (${at[a]!.author}, ${at[a]!.workstreamId})`);
  for (const id of ids) expect(await change(a, id)).toMatchObject({ state: "merged", mergedSha: sha("c", opened), lastError: "landed, but its PR is not closed yet: GitHub: GitHub refused (403): Resource not accessible by integration" });
  const events = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and data ->> 'type' = 'pr.merged'`;
  expect(events.filter((e) => e.summary.endsWith(` in batch #${opened}`))).toHaveLength(2);
  // Closed on a later step, each marked merged: GitHub shows it Closed, its label and comment name the batch's commit.
  h.closeFails = false;
  await settle(a);
  const merged = `Merged by the train in ${sha("c", opened).slice(0, 12)}: the fleetd merge train landed it in batch #${opened} together with`;
  const after = "after one CI run on the batch, so GitHub shows it Closed, not Merged.";
  expect(h.closings.filter((c) => c.startsWith("#30: ") || c.startsWith("#31: "))).toEqual([`#30: ${merged} #31 ${after}`, `#31: ${merged} #30 ${after}`]);
  for (const n of [30, 31]) expect(h.pulls.get(n)!).toMatchObject({ state: "closed", labels: [{ name: "merged" }] });
  expect(h.labelMade).toBe(true);
  for (const id of ids) expect((await change(a, id)).lastError).toBeUndefined();
  expect((await db.admin`select 1 from train_waits where team_id = ${a} and kind = 'batch'`).length).toBe(0);
});

// When GitHub's hourly rate limit is exhausted with a batch in CI, the train must keep its place and carry on once the
// limit renews: `after` is how many more calls GitHub answers once the batch is due to form, or its CI passed.
for (const [when, after] of [["is due to form", 3], ["is due to form", 14], ["passed its CI", 0], ["passed its CI", 9], ["passed its CI", 18]] as const) {
  ownTest(`GitHub's rate limit is spent ${after} calls after a batch ${when}: nothing is read as red, gone or failed, and the batch merges once it lifts`, async ({ a, time }) => {
    const h = hubOf(a);
    squashes(a);
    const ids = await readyTogether(a, [35, 36]);
    const told = messages.length;
    const spend = async () => {
      h.spent = { after, until: time.ms + 20 * 60_000, refused: 0 };
      await settle(a);
      time.ms += 10 * 60_000;
      await settle(a);
      expect(h.spent.refused).toBeGreaterThan(0);
      for (const id of ids) expect(["ready", "rebasing", "ci", "merging", "merged"]).toContain((await change(a, id)).state);
      time.ms = h.spent.until;
    };
    if (when === "is due to form") await spend();
    await settle(a);
    const opened = batchPr(h);
    const head = h.pulls.get(opened)!.head.sha;
    h.runs.set(head, [run("check", "success")]);
    if (when === "passed its CI") await spend();
    // It lifted: no person did anything, and the batch lands, once.
    await settle(a);
    expect(h.merges).toEqual([`#${opened} at ${head}`]);
    for (const id of ids) expect(await change(a, id)).toMatchObject({ state: "merged", mergedSha: sha("c", opened) });
    for (const id of ids) expect((await moves(a, id)).filter((m) => /→(ci_failed|needs_rebase|changes_requested|refused|abandoned)/.test(m))).toEqual([]);
    for (const n of [35, 36]) expect(h.pulls.get(n)!).toMatchObject({ state: "closed", labels: [{ name: "merged" }] });
    expect(messages.slice(told).filter((m) => m.taskId === at[a]!.author)).toEqual([]);
  });
}

ownTest("a batch in CI reads its PR once while no webhook says it changed; what lands it is read then, whatever was kept", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  // GitHub's webhook speaks of the repo (../github/told.test.ts holds what each delivery says).
  await db.admin`insert into github_reads (team_id, repo, subject, told_ms) values (${a}, 'acme/web', 'heard', ${NOW})`;
  const ids = await readyTogether(a, [37, 38]);
  await settle(a);
  const opened = batchPr(h);
  const { head } = h.pulls.get(opened)!;
  h.runs.set(head.sha, [run("check", null)]);
  await settle(a);
  h.pullsRead = [];
  for (let step = 0; step < 4; step++) {
    time.ms += 15_000;
    await settle(a);
  }
  expect(h.pullsRead.filter((n) => n === opened).length).toBeLessThanOrEqual(1);
  // Someone pushes to its branch, and that webhook is lost: green on the commit the train knew, it doesn't land.
  h.pulls.set(opened, { ...h.pulls.get(opened)!, head: { ...head, sha: sha("9", opened) } });
  h.runs.set(head.sha, [run("check", "success")]);
  await settle(a);
  expect(h.merges.filter((m) => m.startsWith(`#${opened} `))).toEqual([]);
  for (const id of ids) expect((await change(a, id)).state).not.toBe("merged");
});

ownTest("a batch whose main moved outside the train during its CI never lands: its PRs go back in line, no failed try, and land as one batch tested on the new main", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  const ids = await readyTogether(a, [40, 41]);
  await settle(a);
  const first = batchPr(h);
  const head = h.pulls.get(first)!.head.sha;
  for (const id of ids) expect((await change(a, id)).state).toBe("ci");
  // A person's merge on main while the batch's CI runs; the batch's CI passes on the old main.
  h.stale.add(first);
  h.runs.set(head, [run("check", "success")]);
  await settle(a);
  expect(h.merges).toEqual([]);
  for (const id of ids) expect((await moves(a, id)).filter((m) => m.startsWith("ci→ready"))).toEqual([`ci→ready ${BASE_MOVED}main`]);
  // Its branch went, closing its PR; a new batch formed on the new main, both members in it.
  expect(h.pulls.get(first)!.state).toBe("closed");
  const again = batchPr(h);
  expect(again).not.toBe(first);
  expect(h.batch).toEqual([40, 41]);
  for (const id of ids) expect((await change(a, id)).state).toBe("ci");
  h.runs.set(h.pulls.get(again)!.head.sha, [run("check", "success")]);
  await settle(a);
  expect(h.merges).toEqual([`#${again} at ${h.pulls.get(again)!.head.sha}`]);
  for (const id of ids) expect(await change(a, id)).toMatchObject({ state: "merged", mergedSha: sha("c", again) });
  for (const id of ids) expect((await moves(a, id)).some((m) => m.includes("ci_failed"))).toBe(false);
});

ownTest("a batch whose CI is red sends each member alone; one that conflicts with its base goes back to its author", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  pr(a, 34);
  h.conflicts.add(34);
  const [x, y, z] = await readyTogether(a, [32, 33, 34]);
  h.pulls.set(34, { ...h.pulls.get(34)!, mergeable: false });
  const told = messages.length;
  await settle(a);
  expect(h.batch).toEqual([32, 33]);
  expect(await change(a, z!)).toMatchObject({ state: "needs_rebase", lastError: "it conflicts with main" });
  expect(messages.slice(told).filter((m) => m.text.includes("the merge train could not rebase it: it conflicts with main"))).toHaveLength(1);
  const opened = batchPr(h);
  h.runs.set(h.pulls.get(opened)!.head.sha, [run("check", "failure")]);
  await settle(a);
  // Back in line, each alone: merged at its own head, no batch again, the batch PR closed.
  expect(h.pulls.get(opened)!.state).toBe("closed");
  for (let i = 0; i < 10 && (await change(a, y!)).state !== "merged"; i++) await settle(a);
  expect((await change(a, x!)).state).toBe("merged");
  expect((await change(a, y!)).state).toBe("merged");
  expect(h.merges.filter((m) => m.startsWith("#32") || m.startsWith("#33"))).toEqual([`#32 at ${sha("a", 32)}`, `#33 at ${sha("a", 33)}`]);
  expect([...h.pulls.keys()].filter((n) => n >= 100).at(-1)).toBe(opened);
});

/** A check run of Actions job `job` in workflow run `wf`, as GitHub lists it. */
const jobRun = (id: number, name: string, conclusion: string | null, wf: number, job: number): CheckRun => ({
  id,
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  html_url: `https://github.com/acme/web/actions/runs/${wf}/job/${job}`,
});
const told = async (teamId: string, text: string) => (await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${teamId}`).filter((t) => t.text.includes(text));

ownTest("a check that failed on a PR's own head runs again once: passing, the PR merges and its author and the lead hear it was flaky; failing again, it goes back", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 36);
  h.runs.set(sha("a", 36), [jobRun(10, "unit", "failure", 500, 600)]);
  h.logs.set(600, "2031-05-06T07:08:09.0000000Z \u001b[31m(fail) parser > reads a header [12.00ms]\u001b[0m\n");
  const id = await reviewed(a, 36);
  await db.admin`delete from lead_triggers where team_id = ${a}`;
  await settle(a);
  // Re-run, not red: still in CI.
  expect(h.reruns).toContain("job 600");
  expect((await change(a, id)).state).toBe("ci");
  // GitHub lists the latest run of each check.
  h.runs.set(sha("a", 36), [jobRun(11, "unit", "success", 500, 601)]);
  const before = messages.length;
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
  const text = `flaky CI on ${sha("a", 36).slice(0, 12)}: unit (test parser > reads a header) failed, then passed when the train re-ran it, so the train carries on; nothing to do`;
  expect(await told(a, text)).toHaveLength(1);
  expect(messages.slice(before).filter((m) => m.text === `Your PR https://github.com/acme/web/pull/36 (${id}): ${text}.`)).toHaveLength(1);
  // Red on its re-run too: it goes back to its author.
  pr(a, 37);
  h.runs.set(sha("a", 37), [jobRun(20, "unit", "failure", 510, 610)]);
  const red = await reviewed(a, 37);
  await settle(a);
  expect(h.reruns.filter((r) => r === "job 610")).toHaveLength(1);
  h.runs.set(sha("a", 37), [jobRun(21, "unit", "failure", 510, 611)]);
  await settle(a);
  expect(await change(a, red)).toMatchObject({ state: "ci_failed", lastError: "unit" });
  expect(h.reruns.filter((r) => r.startsWith("job 61"))).toHaveLength(1);
});

for (const [retargeted, when] of [["member", "status"], ["batch", "checks"]] as const) {
  ownTest(`a green batch never lands after its ${retargeted} PR is retargeted off the default branch during ${when}`, async ({ a }) => {
    const hub = hubOf(a);
    squashes(a);
    const ids = await readyTogether(a, [44, 45]);
    await settle(a);
    const opened = batchPr(hub);
    const number = retargeted === "member" ? 45 : opened;
    const head = hub.pulls.get(opened)!.head.sha;
    const retarget = (sha: string) => {
      if (sha === head) hub.pulls.get(number)!.base.ref = "release";
    };
    if (when === "status") hub.onSuccess = retarget;
    else hub.onChecks = retarget;
    hub.runs.set(head, [run("check", "success")]);
    await settle(a);
    expect(hub.merges.some((merge) => merge.startsWith(`#${opened} `))).toBe(false);
    expect(hub.pulls.get(opened)!.state).toBe("closed");
    if (retargeted === "member") {
      expect(hub.pulls.get(45)!.state).toBe("open");
      expect((await change(a, ids[1]!)).lastError).toBe("held: its base is release; waiting for the PR to target main");
    }
  });
}

/** A workflow whose `e2e` job skips on the train's batch PR: only a PR's own head runs it. */
const BATCH_SKIP_WORKFLOW = `name: ci
on: pull_request
jobs:
  unit:
    runs-on: ubuntu-latest
  e2e:
    if: \${{ !endsWith(github.head_ref, 'train/batch') }}
    runs-on: ubuntu-latest
`;

ownTest("a check the batch skips must pass on a member's own head first: one that hasn't reported it stays out, and alone waits for it", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.workflowFiles = [[".github/workflows/ci.yml", BATCH_SKIP_WORKFLOW]];
  // Past the 10 minutes the train keeps a repo's workflows: it reads them again.
  time.ms += 11 * 60_000;
  const ids = await readyTogether(a, [41, 42, 43]);
  h.runs.set(sha("a", 41), [jobRun(51, "unit", "success", 560, 661), jobRun(52, "e2e", "success", 560, 662)]);
  h.runs.set(sha("a", 42), [jobRun(53, "unit", "success", 561, 663)]);
  h.runs.set(sha("a", 43), [jobRun(54, "unit", "success", 562, 664), jobRun(55, "e2e", "success", 562, 665)]);
  await settle(a);
  expect(h.batch).toEqual([41, 43]);
  expect(await change(a, ids[1]!)).toMatchObject({ state: "ready", lastError: "not in this batch: its own head hasn't reported `e2e` yet" });
  // The batch's head skips e2e: no failure.
  const opened = batchPr(h);
  h.runs.set(h.pulls.get(opened)!.head.sha, [jobRun(56, "unit", "success", 563, 666), jobRun(57, "e2e", "skipped", 563, 667)]);
  await settle(a);
  expect((await change(a, ids[0]!)).state).toBe("merged");
  expect((await change(a, ids[2]!)).state).toBe("merged");
  // Alone, it waits for e2e on its own head, then merges.
  await settle(a);
  expect((await change(a, ids[1]!)).state).toBe("ci");
  h.runs.set(sha("a", 42), [jobRun(53, "unit", "success", 561, 663), jobRun(58, "e2e", "success", 561, 668)]);
  await settle(a);
  expect((await change(a, ids[1]!)).state).toBe("merged");
});

ownTest("a second batch whose squash GitHub merged without answering is finished by the next step, every PR recorded merged", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  const ahead = await readyTogether(a, [72, 73]);
  await settle(a);
  const lead = batchPr(h);
  const behind = await readyTogether(a, [74, 75]);
  await settle(a);
  const follower = batchPr(h);
  expect(follower).not.toBe(lead);
  time.ms += 5 * 60_000;
  h.unanswered.add(follower);
  h.runs.set(h.pulls.get(lead)!.head.sha, [run("check", "success")]);
  h.runs.set(h.pulls.get(follower)!.head.sha, [run("check", "success")]);
  await settle(a);
  await settle(a);
  // Landed once, and every PR of both stages is merged with its squash, none back in line.
  expect(h.merges.filter((m) => m.startsWith(`#${follower}`))).toHaveLength(1);
  for (const id of [...ahead, ...behind]) expect(await change(a, id)).toMatchObject({ state: "merged", mergedSha: sha("c", follower) });
  expect(h.merges.filter((m) => m.startsWith("#72") || m.startsWith("#74"))).toEqual([]);
});

/** A check on a clock of minutes from `t0`: queued with no start (GitHub stamps when it was made), running with no end. */
const timed = (t0: number, name: string, start?: number, end?: number): CheckRun => {
  const at = (min: number) => new Date(t0 + min * 60_000).toISOString();
  return { id: 1, name, status: start === undefined ? "queued" : end === undefined ? "in_progress" : "completed", conclusion: end === undefined ? null : "success", started_at: at(start ?? 1), completed_at: end === undefined ? null : at(end) };
};
/** The Linux jobs of a batch whose Mac jobs wait behind other PRs': all green ten minutes in. */
const linux = (t0: number) => [timed(t0, "changes", 1, 1), timed(t0, "linux / unit", 0, 1), timed(t0, "linux / server", 1, 8), timed(t0, "linux / e2e 1/3", 0, 9), timed(t0, "linux / e2e 2/3", 1, 10), timed(t0, "linux / e2e 3/3", 2, 10)];

ownTest("a batch whose Mac jobs wait for a free machine past 45 minutes stays in CI, and merges once they are green", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  const ids = await readyTogether(a, [72, 73]);
  await settle(a);
  const batch = batchPr(h);
  const head = h.pulls.get(batch)!.head.sha;
  const t0 = time.ms;
  const look = async (min: number, macs: CheckRun[]) => {
    time.ms = t0 + min * 60_000;
    h.runs.set(head, [...linux(t0), ...macs]);
    await settle(a);
    return await Promise.all(ids.map(async (id) => (await change(a, id)).state));
  };
  expect(await look(20, [timed(t0, "mac 1/3"), timed(t0, "mac 2/3"), timed(t0, "mac 3/3")])).toEqual(["ci", "ci"]);
  // Past 45 minutes: one Mac job green, two still queued.
  expect(await look(46, [timed(t0, "mac 1/3"), timed(t0, "mac 2/3"), timed(t0, "mac 3/3", 26, 39)])).toEqual(["ci", "ci"]);
  expect(await look(75, [timed(t0, "mac 1/3", 48, 62), timed(t0, "mac 2/3", 63), timed(t0, "mac 3/3", 26, 39)])).toEqual(["ci", "ci"]);
  expect(h.pulls.get(batch)!.state).toBe("open");
  expect(await look(78, [timed(t0, "mac 1/3", 48, 62), timed(t0, "mac 2/3", 63, 77), timed(t0, "mac 3/3", 26, 39)])).toEqual(["merged", "merged"]);
  expect(h.merges).toEqual([`#${batch} at ${head}`]);
});

for (const [what, mac, limit, why] of [
  ["a job that hangs", 50, 95, "mac 1/3 ran for 45 min without finishing"],
  ["a queue that stands still", undefined, 130, "mac 1/3 waited for a runner, and no check started or finished for 120 min"],
] as const) {
  ownTest(`${what} still ends the wait of a batch and of a PR alone, saying so`, async ({ a, b, time }) => {
    squashes(a);
    const ids = await readyTogether(a, [72, 73]);
    pr(b, 72);
    const alone = await reviewed(b, 72);
    await settle(a, b);
    const batch = batchPr(hubOf(a));
    const t0 = time.ms;
    const checks = [...linux(t0), timed(t0, "mac 1/3", mac)];
    hubOf(a).runs.set(hubOf(a).pulls.get(batch)!.head.sha, checks);
    hubOf(b).runs.set(sha("a", 72), checks);
    time.ms = t0 + (limit - 1) * 60_000;
    await settle(a, b);
    expect((await change(a, ids[0]!)).state).toBe("ci");
    expect((await change(b, alone)).state).toBe("ci");
    time.ms = t0 + limit * 60_000;
    await settle(a, b);
    expect(hubOf(a).pulls.get(batch)!.state).toBe("closed");
    expect((await moves(a, ids[0]!)).some((m) => m.includes(`batch #${batch}'s CI timed out: ${why}; each of its PRs goes alone`))).toBe(true);
    expect(await change(b, alone)).toMatchObject({ state: "ci_failed", lastError: `CI timed out on ${sha("a", 72).slice(0, 12)}: ${why}` });
  });
}

ownTest("a batch out of time doesn't take down the one built on it: that one lands both once green, or goes with it once out of time too", async ({ a, b, time }) => {
  const stage: Record<string, { ids: string[]; lead: number; follower: number }> = {};
  for (const t of [a, b]) {
    squashes(t);
    const ahead = await readyTogether(t, [72, 73]);
    await settle(t);
    const lead = batchPr(hubOf(t));
    const behind = await readyTogether(t, [74, 75]);
    await settle(t);
    stage[t] = { ids: [...ahead, ...behind], lead, follower: batchPr(hubOf(t)) };
    expect(stage[t]!.follower).not.toBe(lead);
  }
  const t0 = time.ms;
  const checks = (t: string, n: number, macs: CheckRun[]) => hubOf(t).runs.set(hubOf(t).pulls.get(n)!.head.sha, [...linux(t0), ...macs]);
  const states = async (t: string) => await Promise.all(stage[t]!.ids.map(async (id) => (await change(t, id)).state));
  for (const t of [a, b]) {
    checks(t, stage[t]!.lead, [timed(t0, "mac 1/3", 5)]);
    checks(t, stage[t]!.follower, [timed(t0, "mac 1/3", 40)]);
  }
  // The first batch's job hangs, and the second's still runs in its own time.
  time.ms = t0 + 52 * 60_000;
  await settle(a, b);
  for (const t of [a, b]) {
    expect(await states(t)).toEqual(["ci", "ci", "ci", "ci"]);
    expect(hubOf(t).pulls.get(stage[t]!.follower)!.state).toBe("open");
  }
  checks(a, stage[a]!.follower, [timed(t0, "mac 1/3", 40, 54)]);
  time.ms = t0 + 55 * 60_000;
  await settle(a);
  expect(await states(a)).toEqual(["merged", "merged", "merged", "merged"]);
  expect(hubOf(a).merges).toEqual([expect.stringContaining(`#${stage[a]!.follower} at `)]);
  time.ms = t0 + 86 * 60_000;
  await settle(b);
  for (const [i, n] of [[0, stage[b]!.lead], [2, stage[b]!.follower]] as const) {
    expect(hubOf(b).pulls.get(n)).toMatchObject({ state: "closed", merged: false });
    expect((await moves(b, stage[b]!.ids[i]!)).some((m) => m.includes(`batch #${n}'s CI timed out: mac 1/3 ran for 45 min without finishing; each of its PRs goes alone`))).toBe(true);
  }
});

ownTest("a PR alone out of time never lands with the batch behind it on a check that batch skips", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.workflowFiles = [[".github/workflows/ci.yml", BATCH_SKIP_WORKFLOW]];
  // Past the 10 minutes the train keeps a repo's workflows: it reads them again.
  time.ms += 11 * 60_000;
  pr(a, 42);
  const t0 = time.ms;
  const [unit, e2e] = [timed(t0, "unit", 0, 1), timed(t0, "e2e", 0, 1)];
  h.runs.set(sha("a", 42), [unit, timed(t0, "e2e", 1)]);
  const alone = await reviewed(a, 42);
  await settle(a);
  const behind = await readyTogether(a, [74, 75]);
  for (const n of [74, 75]) h.runs.set(sha("a", n), [unit, e2e]);
  await settle(a);
  const follower = batchPr(h);
  h.runs.set(h.pulls.get(follower)!.head.sha, [unit, { ...e2e, conclusion: "skipped" }]);
  time.ms = t0 + 47 * 60_000;
  await settle(a);
  expect(h.pulls.get(follower)).toMatchObject({ state: "closed", merged: false });
  expect(await change(a, alone)).toMatchObject({ state: "ci_failed", lastError: expect.stringContaining("e2e ran for 45 min without finishing") });
  expect((await moves(a, behind[0]!)).some((m) => m.includes(`batch #${follower} doesn't run e2e, which #42 ahead still needs`))).toBe(true);
  expect(h.merges.filter((m) => m.startsWith("#42") || m.startsWith(`#${follower} `))).toEqual([]);
});

ownTest("a PR alone out of time on a required check that never reported doesn't land with a batch that skipped it", async ({ a, b, time }) => {
  // Team a: other checks finished and the required check never came. Team b: one required check hung while another never came.
  for (const t of [a, b]) {
    const h = hubOf(t);
    squashes(t);
    h.required = ["unit", "e2e"];
    pr(t, 42);
    const t0 = time.ms;
    const [unit, e2e] = [timed(t0, "unit", 0, 1), timed(t0, "e2e", 0, 1)];
    h.runs.set(sha("a", 42), [t === a ? unit : timed(t0, "unit", 1)]);
    const alone = await reviewed(t, 42);
    await settle(t);
    const behind = await readyTogether(t, [74, 75]);
    for (const n of [74, 75]) h.runs.set(sha("a", n), [unit, e2e]);
    await settle(t);
    const follower = batchPr(h);
    h.runs.set(h.pulls.get(follower)!.head.sha, [unit, { ...e2e, conclusion: "skipped" }]);
    time.ms = t0 + 47 * 60_000;
    await settle(t);
    expect(h.pulls.get(follower)).toMatchObject({ state: "closed", merged: false });
    expect(await change(t, alone)).toMatchObject({
      state: "ci_failed",
      lastError: expect.stringContaining(t === a ? "the required check e2e never reported" : "unit ran for 45 min without finishing"),
    });
    expect((await moves(t, behind[0]!)).some((m) => m.includes(`batch #${follower} doesn't run e2e, which #42 ahead still needs`))).toBe(true);
    expect(h.merges.filter((m) => m.startsWith("#42") || m.startsWith(`#${follower} `))).toEqual([]);
  }
});

ownTest("a PR alone out of time on another CI provider's status lands with the batch behind it that has it green", async ({ a, b, time }) => {
  // Team a: base rules readable and require the commit status. Team b: base rules unreadable so every status counts.
  for (const t of [a, b]) {
    const h = hubOf(t);
    squashes(t);
    if (t === a) h.required = ["unit", "circle/e2e"];
    else h.protectionUnread = true;
    pr(t, 42);
    const t0 = time.ms;
    const unit = timed(t0, "unit", 0, 1);
    h.runs.set(sha("a", 42), [unit]);
    h.others.set(sha("a", 42), [{ context: "circle/e2e", state: "pending" }]);
    const alone = await reviewed(t, 42);
    await settle(t);
    const behind = await readyTogether(t, [74, 75]);
    for (const n of [74, 75]) {
      h.runs.set(sha("a", n), [unit]);
      h.others.set(sha("a", n), [{ context: "circle/e2e", state: "success" }]);
    }
    await settle(t);
    const follower = batchPr(h);
    h.runs.set(h.pulls.get(follower)!.head.sha, [timed(t0, "unit", 20, 48)]);
    h.others.set(h.pulls.get(follower)!.head.sha, [{ context: "circle/e2e", state: "success" }]);
    time.ms = t0 + 49 * 60_000;
    await settle(t);
    expect(h.pulls.get(follower)).toMatchObject({ merged: true });
    for (const id of [alone, ...behind]) expect((await change(t, id)).state).toBe("merged");
  }
});

ownTest("a job the train re-runs in the batch behind one out of time gets its own time, at the next steps too", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  await readyTogether(a, [72, 73]);
  await settle(a);
  const lead = batchPr(h);
  const behind = await readyTogether(a, [74, 75]);
  await settle(a);
  const follower = batchPr(h);
  const t0 = time.ms;
  const head = h.pulls.get(follower)!.head.sha;
  h.runs.set(h.pulls.get(lead)!.head.sha, [timed(t0, "mac 1/3", 1)]);
  h.runs.set(head, [{ ...jobRun(91, "mac 1/3", "cancelled", 900, 901), started_at: new Date(t0).toISOString(), completed_at: new Date(t0 + 4 * 60_000).toISOString() }]);
  time.ms = t0 + 50 * 60_000;
  await settle(a);
  expect(h.reruns).toEqual(["job 901"]);
  // GitHub doesn't list the new run yet.
  time.ms += 60_000;
  await settle(a);
  expect(h.pulls.get(follower)!.state).toBe("open");
  h.runs.set(head, [jobRun(92, "mac 1/3", "success", 900, 902)]);
  await settle(a);
  for (const id of behind) expect((await change(a, id)).state).toBe("merged");
  expect(h.merges).toEqual([expect.stringContaining(`#${follower} at `)]);
});

ownTest("a PR alone whose rebase changed its patch lands with the batch behind it only once its re-review is clean", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  // Behind its base, and its rebase changes its patch: in CI at the new head, its re-review riding along.
  pr(a, 84, { mergeable_state: "behind" });
  h.patchMoves.add(84);
  h.runs.set(sha("a", 84), [run("check", "success")]);
  const lead = await reviewed(a, 84);
  await settle(a);
  expect(await change(a, lead)).toMatchObject({ state: "ci", headSha: sha("b", 84) });
  // Ready PRs behind it go in a batch built on its head.
  const behind = await readyTogether(a, [85, 86]);
  await settle(a);
  const follower = batchPr(h);
  expect(h.batch).toEqual([85, 86]);
  time.ms += 5 * 60_000;
  h.runs.set(sha("b", 84), [run("check", "success")]);
  h.runs.set(h.pulls.get(follower)!.head.sha, [run("check", "success")]);
  await settle(a);
  // Both green, but its re-review hasn't spoken: nothing lands.
  expect(h.merges.filter((m) => m.startsWith(`#${follower}`) || m.startsWith("#84"))).toEqual([]);
  expect((await change(a, lead)).state).toBe("ci");
  // Its re-review is clean: the batch behind lands both, one squash.
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${lead} order by task_id desc`;
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } }, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  await settle(a);
  expect(h.merges.filter((m) => m.startsWith(`#${follower}`))).toHaveLength(1);
  for (const id of [lead, ...behind]) expect(await change(a, id)).toMatchObject({ state: "merged", mergedSha: sha("c", follower) });
});

const reviewersAt = async (teamId: string, id: string, head: string) =>
  (await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${teamId} and change_id = ${id} and head_sha = ${head} and role = 'reviewer' order by substr(task_id, 2)::int`).map((r) => r.task_id);
/** PRs in line together, the last one pushed to with a new patch since its approval: its re-review is at work. */
async function readyWithRereview(teamId: string, numbers: number[]): Promise<{ ids: string[]; id: string; reviewer: string }> {
  const h = hubOf(teamId);
  const ids = await readyTogether(teamId, numbers);
  const n = numbers.at(-1)!;
  const id = ids.at(-1)!;
  const label = (labels: { name: string }[]) => numbers.forEach((x) => h.pulls.set(x, { ...h.pulls.get(x)!, labels }));
  label([{ name: "hold" }]);
  const head = sha("d", n);
  h.heads.set(head, n + 2000);
  h.runs.set(head, [run("check", "success")]);
  h.pulls.set(n, { ...h.pulls.get(n)!, head: { ...h.pulls.get(n)!.head, sha: head } });
  await settle(teamId);
  expect(await change(teamId, id)).toMatchObject({ state: "reviewing", headSha: head });
  label([]);
  return { ids, id, reviewer: (await reviewersAt(teamId, id, head))[0]! };
}

for (const [state, place] of [["cancelled", "the batch in CI"], ["failed", "the batch in CI"], ["done", "the batch behind it"]] as const) {
  ownTest(`a reviewer ${state} without a verdict while its PR is in ${place}: the lead is asked while CI runs, and its answer counts`, async ({ a }) => {
    const h = hubOf(a);
    squashes(a);
    const behind = place === "the batch behind it";
    if (behind) {
      await readyTogether(a, [70, 71]);
      await settle(a);
    }
    const { ids, id, reviewer } = await readyWithRereview(a, [72, 73]);
    // Only an urgent PR goes in a batch behind another with its re-review at work.
    if (behind) for (const n of [72, 73]) await priority(a, n);
    await settle(a);
    const batch = batchPr(h);
    for (const x of ids) expect((await change(a, x)).state).toBe("ci");
    // Its reviewer is in line for a computer: nothing to ask.
    const asked = async () => (await db.admin<{ state: string }[]>`select state from train_waits where team_id = ${a} and change_id = ${id} and kind = 'review_decision'`).map((r) => r.state);
    expect(await asked()).toEqual([]);
    await db.admin`update tasks set state = ${state}, data = data || ${{ state }}::jsonb where team_id = ${a} and n = ${Number(reviewer.slice(1))}`;
    await settle(a);
    expect(await asked()).toEqual([expect.stringContaining(`Review ${state} without a verdict`)]);
    const lead: LeadCaller = { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "lead" } };
    const { prs } = (await calls.review_read!(one.service, a, lead, { pr: "73" })) as { prs: { decision?: { kind: string; request: string; why: string } }[] };
    expect(prs[0]!.decision).toMatchObject({ kind: "failure", why: expect.stringContaining(`Review ${state} without a verdict`) });
    // The lead asks for another: it starts while CI runs, and the batch goes on.
    await calls.review_plan!(two.service, a, lead, { repo: "acme/web", number: 73, headSha: sha("d", 73), action: "retry", request: prs[0]!.decision!.request });
    await settle(a);
    const again = (await reviewersAt(a, id, sha("d", 73))).at(-1)!;
    expect(again).not.toBe(reviewer);
    expect(h.pulls.get(batch)!.state).toBe("open");
    for (const x of ids) expect((await change(a, x)).state).toBe("ci");
    // Its clean verdict and green CI land the batch.
    await calls.review_verdict!(two.service, a, { ...lead, agent: { kind: "task", taskId: again } }, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
    for (const p of h.pulls.values()) if (p.number >= 100) h.runs.set(p.head.sha, [run("check", "success")]);
    for (let i = 0; i < 3; i++) await settle(a);
    for (const x of ids) expect((await change(a, x)).state).toBe("merged");
  });
}

// ---- Who merges (the hub's train_who_merges.test.ts): where people merge a bot's PRs, the train reviews each
// and keeps it up to date but merges none with no label, except one whose every file matches a merges-itself rule.

/** The team's bot comes to people merging its PRs, a new bot's default (NULL), by the default risk rules. */
const peopleMerge = (teamId: string) => db.admin`update project_settings set merges = null where team_id = ${teamId}`;

ownTest("where people merge, a PR touching a migration always waits for a person, even beside docs", async ({ a }) => {
  const h = hubOf(a);
  await peopleMerge(a);
  pr(a, 64);
  h.files.set(64, [
    { path: "docs/a.md", status: "added", patch: "@@ -0,0 +1 @@\n+a" },
    { path: "db/migrations/0002_add.sql", status: "added", patch: "@@ -0,0 +1 @@\n+-- add" },
  ]);
  h.runs.set(sha("a", 64), [run("check", "success")]);
  const id = await reviewed(a, 64);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: PEOPLE, mergeRule: "waits for a person: db/migrations/0002_add.sql always waits for a person" });
  expect(h.merges).toEqual([]);
});

ownTest("a PR whose bot came to people merging while it was in CI isn't merged at the end of its CI", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 66);
  const id = await reviewed(a, 66);
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  await peopleMerge(a);
  h.runs.set(sha("a", 66), [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: PEOPLE });
});

ownTest("a PR held by its `hold` label or closed while it was in CI isn't merged at the end of its CI", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 67);
  const held = await reviewed(a, 67);
  await settle(a);
  expect((await change(a, held)).state).toBe("ci");
  // The label comes on while CI runs, after the train took it: the merge step reads it again and leaves it in line.
  h.pulls.set(67, { ...h.pulls.get(67)!, labels: [{ name: "hold" }] });
  h.runs.set(sha("a", 67), [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([]);
  expect(h.tried).toBe(0);
  expect(await change(a, held)).toMatchObject({ state: "ready", lastError: HELD });
  // Once the label is gone it merges, as any held PR does.
  h.pulls.set(67, { ...h.pulls.get(67)!, labels: [] });
  for (let i = 0; i < 3 && (await change(a, held)).state !== "merged"; i++) await settle(a);
  expect(h.merges).toEqual([`#67 at ${sha("a", 67)}`]);
  // Closed while in CI: no merge is tried, and it leaves the train.
  pr(a, 68);
  const closed = await reviewed(a, 68);
  await settle(a);
  expect((await change(a, closed)).state).toBe("ci");
  h.pulls.set(68, { ...h.pulls.get(68)!, state: "closed" });
  h.runs.set(sha("a", 68), [run("check", "success")]);
  const tried = h.tried;
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.tried).toBe(tried);
  expect(await change(a, closed)).toMatchObject({ state: "abandoned", lastError: "its PR was closed" });
});

/** PR `n` held by its label, reviewed and green, after four hours in which main moved on: left at its head, and said once. */
async function heldFor4Hours(a: string, n: number, time: { ms: number }): Promise<string> {
  const h = hubOf(a);
  pr(a, n, { labels: [{ name: "hold" }] });
  h.runs.set(sha("a", n), [run("check", "success")]);
  const id = await reviewed(a, n);
  h.stale.add(n);
  let told = 0;
  for (let i = 0; i < 5; i++) {
    if (i > 0) time.ms += 61 * 60_000;
    await settle(a);
    told += await heldTold(a);
  }
  expect(h.updates).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: HELD, headSha: sha("a", n) });
  expect(told).toBe(1);
  return id;
}
/** How often the lead heard, since this was last asked, that a PR is reviewed and green, and held by its label. */
const heldTold = async (a: string) => (await db.admin<{ text: string }[]>`delete from lead_triggers where team_id = ${a} returning trigger ->> 'text' as text`).filter((r) => r.text.includes("held by its `hold` label")).length;

ownTest("a held PR isn't brought up to date while main moves on; with the label off it is, and is tested there before it merges", async ({ a, time }) => {
  const h = hubOf(a);
  const id = await heldFor4Hours(a, 121, time);
  // The label comes off: brought up to date with the main of now, whose checks haven't run yet, so it isn't merged.
  h.pulls.set(121, { ...h.pulls.get(121)!, labels: [] });
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.updates).toEqual(["#121 rebase"]);
  expect(h.merges).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ci", headSha: sha("b", 121) });
  // Green on that main, it merges at that head.
  h.runs.set(sha("b", 121), [run("check", "success")]);
  for (let i = 0; i < 3 && h.merges.length === 0; i++) await settle(a);
  expect(h.merges).toEqual([`#121 at ${sha("b", 121)}`]);
  expect(h.updates).toEqual(["#121 rebase"]);
  expect((await change(a, id)).state).toBe("merged");
});

ownTest("a held PR that conflicts with main goes back to its writer once the label is off", async ({ a, time }) => {
  const h = hubOf(a);
  const id = await heldFor4Hours(a, 122, time);
  const before = messages.length;
  h.pulls.set(122, { ...h.pulls.get(122)!, labels: [], mergeable_state: "dirty" });
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, id)).state).toBe("needs_rebase");
  expect(messages.slice(before).filter((m) => m.taskId === at[a]!.author && m.text.includes("it conflicts with its base"))).toHaveLength(1);
  expect(h.updates).toEqual([]);
  expect(h.merges).toEqual([]);
});

ownTest("a held PR its writer pushes to is reviewed and held at its new head, and one a person merges is still brought up to date", async ({ a, b, time }) => {
  const h = hubOf(a);
  const id = await heldFor4Hours(a, 123, time);
  h.stale.delete(123);
  h.heads.set(sha("b", 123), 1123);
  h.pulls.set(123, { ...h.pulls.get(123)!, head: { ...h.pulls.get(123)!.head, sha: sha("b", 123) } });
  h.runs.set(sha("b", 123), [run("check", "success")]);
  await settle(a);
  await reviewed(a, 123);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: HELD, headSha: sha("b", 123) });
  expect(await heldTold(a)).toBe(1);
  expect(h.updates).toEqual([]);

  const p = hubOf(b);
  const people = await theirs(b, 124);
  p.stale.add(124);
  time.ms += 61 * 60_000;
  await settle(b);
  expect(p.updates).toEqual(["#124 rebase"]);
  p.runs.set(sha("b", 124), [run("check", "success")]);
  for (let i = 0; i < 2; i++) await settle(b);
  expect(await change(b, people)).toMatchObject({ state: "ready", lastError: PEOPLE, headSha: sha("b", 124) });
  expect(p.merges).toEqual([]);
});

// ---- The Merge button (the hub's merge_button.test.ts): the chat says once that a change is a person's to merge, and
// one press has the train merge it with every check it makes of any other. Leads and agents never press it.

/** Every message in the team's chat, oldest first, and the ones that say a change is ready. */
const inChat = async (teamId: string) => (await db.admin<{ data: ChatMessage }[]>`select data from chat_messages where team_id = ${teamId} order by seq`).map((r) => r.data);
const saidReady = async (teamId: string) => (await inChat(teamId)).filter((m) => m.author === "lead" && m.text.includes("ready to merge:"));
const leadTold = async (teamId: string) => (await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${teamId}`).map((r) => r.text).filter((text) => text.includes("fleetd told them in the chat"));
/** The lead writes in the chat, and whether the chat waits on a person. */
const leadSays = (teamId: string, text: string) => one.service.db.transaction(teamId, (tx) => add(tx, clock, at[teamId]!.projectRef, { author: "lead", text }));
const needsYou = async (teamId: string) => (await one.service.db.transaction(teamId, (tx) => chatStateOf(tx, clock, at[teamId]!.projectRef, false))).needsYou;

/** How many changes the chat's state says wait for a person's merge: read alone, read with every bot's, and as last told to the apps. */
async function toMerge(teamId: string): Promise<(number | undefined)[]> {
  const r = at[teamId]!.projectRef;
  const [alone, all] = await one.service.db.transaction(teamId, async (tx) => [await chatStateOf(tx, clock, r, false), await chatStates(tx, clock, [r])] as const);
  const [told] = await db.admin<{ n: number | null }[]>`select (data #>> '{data,toMerge}')::int as n from events where team_id = ${teamId} and type = 'chat.waiting' order by seq desc limit 1`;
  return [alone.toMerge, all[0]?.toMerge, told?.n ?? undefined];
}

/** A caller of the team's tools: a person on their own device with `role`, or with no `person` a lead's or an agent's key. */
async function presser(teamId: string, role: "read" | "operate" | "admin", person?: string) {
  const [team] = await db.admin<{ name: string }[]>`select name from teams where team_id = ${teamId}`;
  if (person) await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${teamId}, ${person}, ${person === "p_dana" ? "Dana" : "Sam"}, 'owner', 0) on conflict do nothing`;
  const secret = await key(db, teamId, `${role}-${person ?? "agent"}`, person ? { role, human: true, person } : { role });
  const client = await mcpClient([one.httpPort, two.httpPort], team!.name, secret);
  return {
    press: async (number: number) => await client.call<{ asked?: true; refused?: { code: string; message: string } }>("pr_merge", { repo: "acme/web", number }),
    queue: async (number: number) => (await client.call<{ pr: { queue?: PrQueue } }>("pr_get", { repo: "acme/web", number })).pr.queue,
  };
}
/** PR `n` where people merge, reviewed, its checks green unless `conclusion` says otherwise, and looked at a few times. */
async function theirs(teamId: string, n: number, more: Partial<Pull> = {}): Promise<string> {
  await peopleMerge(teamId);
  pr(teamId, n, more);
  hubOf(teamId).runs.set(sha("a", n), [run("check", "success")]);
  const id = await reviewed(teamId, n);
  for (let i = 0; i < 2; i++) await settle(teamId);
  return id;
}

ownTest("the chat says once that a change is ready, and one press merges it in the person's name", async ({ a }) => {
  const h = hubOf(a);
  await peopleMerge(a);
  pr(a, 70, { title: "Add a `sign-up` page" });
  const dana = await presser(a, "operate", "p_dana");
  const id = await reviewed(a, 70);
  // Reviewed, its checks not in: nothing is said and there is nothing to press.
  await settle(a);
  expect(await saidReady(a)).toEqual([]);
  expect((await dana.queue(70))?.canMerge).toBeUndefined();
  expect(await toMerge(a)).toEqual([undefined, undefined, undefined]);
  expect(await dana.press(70)).toMatchObject({ refused: { code: "failed", message: "acme/web#70's checks haven't passed yet." } });

  h.runs.set(sha("a", 70), [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  const [said, ...again] = await saidReady(a);
  expect(again).toEqual([]);
  expect(said!.text).toContain("“Add a sign-up page” is ready to merge: it passed review and its checks.");
  // The card the apps draw the button on, and no answer to anyone's message.
  expect(said!.parts?.some((p) => p.block?.kind === "pr" && p.block.number === 70)).toBe(true);
  expect((said as { addressed?: string[] }).addressed).toEqual([]);
  expect(await leadTold(a)).toHaveLength(1);
  expect(h.merges).toEqual([]);
  // The last word on it is that it waits for a person: a page already open reads it again on this.
  const held = await db.admin<{ data: unknown }[]>`select data -> 'data' as data from events where team_id = ${a} and type = 'change.held' order by seq`;
  expect(held.length).toBeGreaterThan(1);
  expect(held.at(-1)!.data).toMatchObject({ prNumber: 70, heldFor: "person" });

  // Its bot waits on a person in the list until it is pressed.
  expect(await toMerge(a)).toEqual([1, 1, 1]);

  // Only a person who may operate the bot is offered it, and only they can press it.
  expect(await dana.queue(70)).toMatchObject({ canMerge: true });
  for (const [role, person] of [["read", "p_dana"], ["operate"], ["admin"]] as const) {
    const who = await presser(a, role, person);
    expect((await who.queue(70))?.canMerge).toBeUndefined();
    expect(await who.press(70)).toMatchObject({ refused: { code: "forbidden" } });
  }
  expect(calls.pr_merge).toBeUndefined();
  expect((await change(a, id)).mergeAsked).toBeUndefined();

  // What the lead asked about merging it waits until it is merged; its other question goes on waiting.
  await leadSays(a, "https://github.com/acme/web/pull/70 is ready. Do you want to merge it now?");
  expect(await needsYou(a)).toBe(true);

  // Pressed again, by them or by someone else, it is pressed once: the first press stands.
  const sam = await presser(a, "operate", "p_sam");
  expect(await dana.press(70)).toMatchObject({ asked: true });
  expect(await Promise.all([sam.press(70), dana.press(70)])).toMatchObject([{ asked: true }, { asked: true }]);
  const by = (await change(a, id)).mergeAsked!.by;
  expect(by).toMatchObject({ personId: "p_dana", name: "Dana" });
  expect(await toMerge(a)).toEqual([undefined, undefined, undefined]);
  expect(await sam.queue(70)).toMatchObject({ askedBy: by });
  for (let i = 0; i < 4; i++) await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "merged" });
  expect(h.merges).toEqual([`#70 at ${sha("a", 70)}`]);
  expect(await saidReady(a)).toHaveLength(1);
  expect(await needsYou(a)).toBe(false);

  // The record says who pressed, and whom it was merged for.
  const [merged] = await db.admin<{ data: unknown }[]>`select data -> 'data' as data from events where team_id = ${a} and type = 'pr.merged'`;
  expect(merged!.data).toMatchObject({ askedBy: by });
  const lines = await db.admin<{ summary: string; person_id: string | null }[]>`select summary, person_id from audit_log where team_id = ${a} and outcome = 'ok' order by n`;
  expect(lines).toContainEqual({ summary: "Pressed Merge on acme/web#70", person_id: by.personId });
  expect(lines).toContainEqual({ summary: "Merged #70 into acme/web", person_id: by.personId });
  // Nothing left to press.
  expect(await dana.press(70)).toMatchObject({ refused: { code: "not_found" } });
});

ownTest("a press is for the change as it stood: new work is reviewed, said again and needs its own press", async ({ a }) => {
  const h = hubOf(a);
  const id = await theirs(a, 71);
  const dana = await presser(a, "operate", "p_dana");
  // New work lands right after the press, before the train looks again.
  expect(await dana.press(71)).toMatchObject({ asked: true });
  h.heads.set(sha("b", 71), 1071);
  h.pulls.set(71, { ...h.pulls.get(71)!, head: { ...h.pulls.get(71)!.head, sha: sha("b", 71) } });
  h.runs.set(sha("b", 71), [run("check", "success")]);
  await settle(a);
  await reviewed(a, 71);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", headSha: sha("b", 71), lastError: PEOPLE });
  expect(await saidReady(a)).toHaveLength(2);
  expect(await dana.queue(71)).toMatchObject({ canMerge: true });
  expect((await dana.queue(71))?.askedBy).toBeUndefined();
});

ownTest("a press stays through a rebase that keeps the change as it was, tested again on the new main", async ({ a }) => {
  const h = hubOf(a);
  const id = await theirs(a, 77);
  const dana = await presser(a, "operate", "p_dana");
  expect(await dana.press(77)).toMatchObject({ asked: true });
  // Main moves right after the press, before the train looks again.
  h.stale.add(77);
  await settle(a);
  expect(h.updates).toEqual(["#77 rebase"]);
  expect(h.merges).toEqual([]);
  h.runs.set(sha("b", 77), [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  expect(await change(a, id)).toMatchObject({ state: "merged", headSha: sha("b", 77), mergeAsked: { by: { personId: "p_dana" } } });
  expect(h.merges).toEqual([`#77 at ${sha("b", 77)}`]);
  expect(await saidReady(a)).toHaveLength(1);
});

ownTest("a press never merges a change whose checks fail", async ({ a }) => {
  const h = hubOf(a);
  const id = await theirs(a, 72);
  const dana = await presser(a, "operate", "p_dana");
  h.runs.set(sha("a", 72), [run("check", "failure")]);
  expect(await dana.press(72)).toMatchObject({ asked: true });
  for (let i = 0; i < 4; i++) await settle(a);
  expect(h.merges).toEqual([]);
  expect((await change(a, id)).state).not.toBe("merged");
  // One whose checks turned red while it waited has no Merge.
  const waits = await theirs(a, 73);
  expect(await dana.queue(73)).toMatchObject({ canMerge: true });
  h.runs.set(sha("a", 73), [run("check", "failure")]);
  await settle(a);
  expect((await dana.queue(73))?.canMerge).toBeUndefined();
  expect(await dana.press(73)).toMatchObject({ refused: { code: "failed" } });
  expect((await change(a, waits)).mergeAsked).toBeUndefined();
});

ownTest("a change whose checks went red and then green on the same head can be merged", async ({ a }) => {
  const h = hubOf(a);
  const dana = await presser(a, "operate", "p_dana");
  const held = async () => (await db.admin<{ n: number }[]>`select count(*)::int as n from events where team_id = ${a} and type = 'change.held'`)[0]!.n;
  // Red before anybody was told: said to be ready once green, and it is.
  await peopleMerge(a);
  pr(a, 91);
  h.runs.set(sha("a", 91), [run("check", "failure")]);
  await reviewed(a, 91);
  for (let i = 0; i < 2; i++) await settle(a);
  expect(await saidReady(a)).toHaveLength(0);
  h.runs.set(sha("a", 91), [run("check", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect(await saidReady(a)).toHaveLength(1);
  expect(await dana.queue(91)).toMatchObject({ canMerge: true });
  // Red after they were told: it has its Merge back once green, an open page hears of it, and the chat doesn't repeat it.
  await theirs(a, 92);
  expect(await saidReady(a)).toHaveLength(2);
  h.runs.set(sha("a", 92), [run("check", "failure")]);
  await settle(a);
  expect((await dana.queue(92))?.canMerge).toBeUndefined();
  expect(await toMerge(a)).toEqual([1, 1, 1]);
  const before = await held();
  h.runs.set(sha("a", 92), [run("check", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect(await dana.queue(92)).toMatchObject({ canMerge: true });
  expect(await toMerge(a)).toEqual([2, 2, 2]);
  expect(await held()).toBe(before + 1);
  expect(await saidReady(a)).toHaveLength(2);
  expect(await dana.press(92)).toMatchObject({ asked: true });
  for (let i = 0; i < 4; i++) await settle(a);
  expect(h.merges).toHaveLength(1);
});

ownTest("a change on hold has no Merge, and is said to be ready once its hold is off", async ({ a }) => {
  const h = hubOf(a);
  const id = await theirs(a, 74, { labels: [{ name: "hold" }] });
  const dana = await presser(a, "operate", "p_dana");
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: HELD });
  expect(await saidReady(a)).toEqual([]);
  expect((await dana.queue(74))?.canMerge).toBeUndefined();
  expect(await dana.press(74)).toMatchObject({ refused: { message: "acme/web#74 is on hold." } });
  h.pulls.set(74, { ...h.pulls.get(74)!, labels: [] });
  for (let i = 0; i < 2; i++) await settle(a);
  expect(await saidReady(a)).toHaveLength(1);
  expect(await dana.queue(74)).toMatchObject({ canMerge: true });
  // The label put back after the press still holds it.
  expect(await dana.press(74)).toMatchObject({ asked: true });
  h.pulls.set(74, { ...h.pulls.get(74)!, labels: [{ name: "hold" }] });
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([]);
});

ownTest("a press doesn't stand in for the approval the base requires: it merges once approved, with no second press", async ({ a }) => {
  const h = hubOf(a);
  setRules(a, true);
  h.decisions.set(78, "REVIEW_REQUIRED");
  const id = await theirs(a, 78);
  const dana = await presser(a, "operate", "p_dana");
  expect(await dana.press(78)).toMatchObject({ asked: true });
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: approvalNote("acme/web"), mergeAsked: { by: { personId: "p_dana" } } });
  expect((await dana.queue(78))?.canMerge).toBeUndefined();
  h.decisions.set(78, "APPROVED");
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([`#78 at ${sha("a", 78)}`]);
});

ownTest("a repo whose checks run on no PR: ready on its review alone, with no word of checks to the person or the lead", async ({ a }) => {
  const h = await deploysOnly(a);
  await peopleMerge(a);
  pr(a, 75);
  await reviewed(a, 75);
  for (let i = 0; i < 2; i++) await settle(a);
  const said = await saidReady(a);
  expect(said).toHaveLength(1);
  expect(said[0]!.text).toContain("is ready to merge: it passed review.");
  expect(said[0]!.text).not.toContain("checks");
  const [told, ...more] = await leadTold(a);
  expect(more).toEqual([]);
  expect(told).toContain("never say its tests or checks passed");
  expect(told).not.toContain("green");
  expect(await (await presser(a, "operate", "p_dana")).press(75)).toMatchObject({ asked: true });
  for (let i = 0; i < 3; i++) await settle(a);
  expect(h.merges).toEqual([`#75 at ${sha("a", 75)}`]);
});

for (const [how, end] of [["closed without merging", {}], ["merged on GitHub", { merged: true, merge_commit_sha: sha("c", 76) }]] as const) {
  ownTest(`a change ${how}: what the chat asks about merging it is over, and other questions still wait`, async ({ a }) => {
    await theirs(a, 76);
    await leadSays(a, "Which colour should the button be?");
    await leadSays(a, "Shall I wait, or will you merge #76?");
    const open = async () => (await inChat(a)).filter((m) => m.text.endsWith("?") && !m.parts?.some((p) => p.reply === "info")).map((m) => m.text);
    expect(await open()).toHaveLength(2);
    const h = hubOf(a);
    h.pulls.set(76, { ...h.pulls.get(76)!, state: "closed", ...end });
    for (let i = 0; i < 2; i++) await settle(a);
    expect(await open()).toEqual(["Which colour should the button be?"]);
    expect(await needsYou(a)).toBe(true);
  });
}

/** PR `n` on the writer's branch `fleetd/w-<n>`, based on `base`: a stacked PR when that is another PR's branch. */
function stacked(teamId: string, n: number, base: string): void {
  pr(teamId, n, { head: { ref: `fleetd/w-${n}`, sha: sha("a", n), repo: { full_name: "acme/web" } }, base: { ref: base } });
}

ownTest("a green stacked PR waits for its open parent to land, then is pointed at main and merges there", async ({ a, time }) => {
  const h = hubOf(a);
  stacked(a, 18, "main");
  stacked(a, 21, "fleetd/w-18");
  const id = await reviewed(a, 21);
  h.runs.set(sha("a", 21), [run("check", "success")]);
  await settle(a);
  expect(h.mergedInto).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: "held: its base is fleetd/w-18; waiting for the PR to target main" });
  h.pulls.get(21)!.mergeable_state = "dirty";
  time.ms += 2 * 60_000;
  await settle(a);
  expect((await change(a, id)).state).toBe("ready");
  h.pulls.get(21)!.mergeable_state = "clean";
  h.pulls.set(18, { ...h.pulls.get(18)!, state: "closed", merged: true, merged_at: iso(NOW) });
  await settle(a);
  expect(h.retargets).toEqual(["#21 main"]);
  expect(await change(a, id)).toMatchObject({ state: "ci", headSha: sha("b", 21) });
  h.runs.set(sha("b", 21), [run("check", "success")]);
  await settle(a);
  expect(h.mergedInto).toEqual(["#21 into main"]);
});

ownTest("a manual retarget at the same head with a no-op push during review reviews the new patch and keeps a blocker on newly included code", async ({ a }) => {
  const hub = hubOf(a);
  stacked(a, 18, "main");
  stacked(a, 21, "fleetd/w-18");
  hub.diffOnMain = diffOf(84);
  const id = await reviewed(a, 21);
  const initial = await change(a, id);
  expect(initial.state).toBe("ready");
  hub.pulls.get(21)!.base.ref = "main";
  hub.runs.set(initial.headSha, [run("check", "success")]);
  await settle(a);
  expect(hub.mergedInto).toEqual([]);
  const current = await change(a, id);
  expect(current.headSha).toBe(initial.headSha);
  expect(current.patchId).not.toBe(initial.patchId);
  pushed(a, 21);
  hub.runs.set(sha("b", 21), [run("check", "success")]);
  await settle(a);
  expect((await change(a, id)).headSha).toBe(sha("b", 21));
  expect(await reviewers(a, id)).toBe(3);
  const [review] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${id} and patch_id = ${current.patchId!} and role = 'reviewer'`;
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: review!.task_id } }, {
    summary: "The retarget includes the parent's broken total.",
    findings: [{ severity: "blocking", claim: "Wrong total.", path: "f84.ts", line: 1, repro: { command: "bun test", output: "expected 1, got 2" } }],
  });
  await settle(a);
  const rounds = await two.service.db.transaction(a, (tx) => listRounds(tx, id));
  expect(rounds.at(-1)?.findings).toMatchObject([{ bucket: "must", claim: "Wrong total." }]);
  expect((await change(a, id)).state).toBe("reviewing");
  expect(hub.mergedInto).toEqual([]);
});

ownTest("a manual retarget with a byte-identical patch needs full review after a delta review", async ({ a }) => {
  const hub = hubOf(a);
  stacked(a, 21, "release");
  const id = await reviewed(a, 21);
  pushed(a, 21);
  hub.heads.set(sha("b", 21), 1021);
  await settle(a);
  const plan = () => two.service.db.transaction(a, (tx) => runOf(tx, id));
  const delta = (await plan())!;
  expect(delta.previous).toBe(sha("a", 21));
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: delta.slots[0]!.taskId! } }, {
    summary: "Checked the delta and the tests since the first round.", findings: [],
  });
  expect((await change(a, id)).state).toBe("ready");
  hub.pulls.get(21)!.base.ref = "main";
  hub.runs.set(delta.headSha, [run("check", "success")]);
  await settle(a);
  const full = (await plan())!;
  expect(full.patchId).toBe(delta.patchId);
  expect(full.previous).toBeUndefined();
  expect(await reviewers(a, id)).toBe(3);
  expect(hub.mergedInto).toEqual([]);
  await calls.review_verdict!(two.service, a, { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: full.slots[0]!.taskId! } }, {
    summary: "Checked the complete diff against the new base and its tests.", findings: [],
  });
  await settle(a);
  expect(hub.mergedInto).toEqual(["#21 into main"]);
});

ownTest("a PR retargeted while posting green status waits instead of merging into the new base", async ({ a }) => {
  const hub = hubOf(a);
  pr(a, 21);
  const id = await reviewed(a, 21);
  hub.onSuccess = () => {
    hub.pulls.get(21)!.base.ref = "release";
  };
  hub.runs.set(sha("a", 21), [run("check", "success")]);
  await settle(a);
  expect(hub.mergedInto).toEqual([]);
  expect(await change(a, id)).toMatchObject({ state: "ready", lastError: "held: its base is release; waiting for the PR to target main" });
});

ownTest("a stacked PR whose base's PR was closed without merging is held, and merges nowhere", async ({ a }) => {
  const h = hubOf(a);
  stacked(a, 18, "main");
  stacked(a, 21, "fleetd/w-18");
  h.pulls.set(18, { ...h.pulls.get(18)!, state: "closed" });
  const id = await reviewed(a, 21);
  h.runs.set(sha("a", 21), [run("check", "success")]);
  await settle(a);
  await settle(a);
  expect(h.merges).toEqual([]);
  expect(h.retargets).toEqual([]);
  expect((await change(a, id)).lastError).toBe("held: its base fleetd/w-18 is the branch of #18, closed without merging; point the PR at the branch it should land on, or close it");
});

/**
 * A push to PR `n` on the stand-in: its head moves to b…n. `ready` marks it ready for review too, as its writer does once
 * CI is green.
 */
function pushed(teamId: string, n: number, ready = false): void {
  const h = hubOf(teamId);
  h.heads.set(sha("b", n), n);
  const pull = h.pulls.get(n)!;
  h.pulls.set(n, { ...pull, head: { ...pull.head, sha: sha("b", n) }, draft: ready ? false : pull.draft });
}
/** The review tasks the gate started for a Change. */
const reviewers = async (teamId: string, changeId: string) => (await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${teamId} and change_id = ${changeId}`).length;

ownTest("close never counts an unread or merged queued PR as closed without merging", async ({ a }) => {
  const { author, projectRef, workstreamId } = at[a]!;
  pr(a, 7, { draft: true });
  const x = await enqueue(deps, one.service, a, projectRef, { prUrl: "https://github.com/acme/web/pull/7", taskId: author });
  const close = (pull: TrainGithub["pull"]) => orderCalls(SOURCES, { pull }).close!(two.service, a,
    { projectRef, by: "lead:m1/p1", agent: { kind: "lead" } }, { workstreamId, why: "done" });
  await expect(close(async () => { throw new GithubUnavailable("502"); })).rejects.toThrow("#7 queued");
  pr(a, 7, { state: "closed", merged: true });
  await expect(close(github.pull)).rejects.toThrow("#7 queued");
  expect(await change(a, x.changeId)).toMatchObject({ state: "queued", lastError: DRAFT });
});

// A PR enqueued as a draft, pushed to and marked ready with green CI must not stay stuck as "draft, waiting to be
// marked ready" at its first head.
ownTest("a queued draft follows its pushes, and moves on by itself once it is marked ready", async ({ a, time }) => {
  pr(a, 30, { draft: true });
  const x = await enqueue(deps, one.service, a, at[a]!.projectRef, { prUrl: "https://github.com/acme/web/pull/30", taskId: at[a]!.author });
  expect(x).toMatchObject({ state: "queued", lastError: DRAFT, headSha: sha("a", 30) });
  await settle(a);
  expect(await reviewers(a, x.changeId)).toBe(0);
  pushed(a, 30);
  time.ms += 2 * 60_000;
  await settle(a);
  expect(await change(a, x.changeId)).toMatchObject({ state: "queued", lastError: DRAFT, headSha: sha("b", 30) });
  expect(await reviewers(a, x.changeId)).toBe(0);
  // Marked ready on GitHub, with no enqueue again: the step's next look at its line takes it to review.
  hubOf(a).pulls.set(30, { ...hubOf(a).pulls.get(30)!, draft: false });
  time.ms += 2 * 60_000;
  await settle(a);
  const moved = await change(a, x.changeId);
  expect(moved).toMatchObject({ state: "reviewing", headSha: sha("b", 30) });
  expect(moved.lastError).not.toBe(DRAFT);
  expect(await reviewers(a, x.changeId)).toBe(1);
});

/** PR `n` turned back into a draft on GitHub, or marked ready again. */
function draft(teamId: string, n: number, draft = true): void {
  const h = hubOf(teamId);
  h.pulls.set(n, { ...h.pulls.get(n)!, draft });
}

ownTest("a batch whose member was turned back into a draft during its CI never lands: the others form again without it", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  const ids = await readyTogether(a, [36, 37, 38]);
  await settle(a);
  const first = batchPr(h);
  expect(h.batch).toEqual([36, 37, 38]);
  for (const id of ids) expect((await change(a, id)).state).toBe("ci");
  draft(a, 37);
  h.runs.set(h.pulls.get(first)!.head.sha, [run("check", "success")]);
  await settle(a);
  expect(h.merges.some((m) => m.startsWith(`#${first} `))).toBe(false);
  expect(await change(a, ids[1]!)).toMatchObject({ state: "queued", lastError: DRAFT });
  const second = batchPr(h);
  expect(second).not.toBe(first);
  expect(h.batch).toEqual([36, 38]);
  h.runs.set(h.pulls.get(second)!.head.sha, [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  for (const id of [ids[0]!, ids[2]!]) expect((await change(a, id)).state).toBe("merged");
  expect(await change(a, ids[1]!)).toMatchObject({ state: "queued", lastError: DRAFT });
  expect(h.merges.some((m) => m.startsWith("#37 "))).toBe(false);
});

ownTest("a PR waiting in line that no CI runs on is never told that no check started on it; one its workflows run on is", async ({ a, b, time }) => {
  await deploysOnly(a);
  for (const t of [a, b]) {
    pr(t, 9, { labels: [{ name: "hold" }] });
    await reviewed(t, 9);
    await settle(t);
  }
  const before = messages.length;
  for (let i = 0; i < 2; i++) {
    time.ms += 16 * 60_000;
    await settle(a, b);
  }
  const told = messages.slice(before).filter((m) => m.text.includes("no check started on its head"));
  expect(told.map((m) => m.taskId)).toEqual([at[b]!.author]);
  expect(told[0]!.text).toContain("No earlier check is known on this repo.");
  const woken = await db.admin<{ team_id: string }[]>`select team_id from lead_triggers where team_id in (${a}, ${b}) and trigger ->> 'text' like '%no check started on its head%'`;
  expect(woken.map((w) => w.team_id)).toEqual([b]);
});

/** The `hold` label put on PR `n`, as a person does on GitHub. */
function hold(teamId: string, n: number): void {
  const h = hubOf(teamId);
  h.pulls.set(n, { ...h.pulls.get(n)!, labels: [{ name: "hold" }] });
}

ownTest("a person's word in the chat holds one ready PR while the others merge, and a later one lets it merge; nobody else's word does", async ({ a }) => {
  const h = hubOf(a);
  const { projectRef } = at[a]!;
  const lead: LeadCaller = { projectRef, by: "lead:m1/p1", agent: { kind: "lead" } };
  const ask = (n: number, input: Record<string, unknown>) =>
    calls.change_enqueue!(two.service, a, lead, { prUrl: `https://github.com/acme/web/pull/${n}`, ...input }) as Promise<{ held?: boolean; change?: Change; next: string }>;
  const refused = (n: number, input: Record<string, unknown>) => ask(n, input).then(() => undefined, (e: unknown) => (e as Error).message);
  await one.service.db.transaction(a, async (tx) => {
    await tx`insert into people (person_id, name, role, created_ms) values ('p_dana', 'Dana', 'member', 1)`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', 'p1', 'web', 'm1', 'p1', 'github.com/acme/web')`;
  });
  const says = async (text: string) => (await one.service.db.transaction(a, (tx) => add(tx, clock, projectRef, { author: "human", person: { personId: "p_dana", name: "Dana" }, text }))).message.messageId;
  pr(a, 2);
  pr(a, 8);
  const waits = await reviewed(a, 2);
  const goes = await reviewed(a, 8);
  const holds = () => h.pulls.get(2)!.labels!.map((l) => l.name).filter((name) => /^hold$/i.test(name));
  expect(await ask(2, { hold: true })).toMatchObject({ held: true, change: { prNumber: 2 } });
  expect(holds()).toEqual(["hold"]);
  for (const n of [2, 8]) h.runs.set(sha("a", n), [run("check", "success")]);
  for (let i = 0; i < 3; i++) await settle(a);
  expect((await change(a, goes)).state).toBe("merged");
  expect(await change(a, waits)).toMatchObject({ state: "ready", lastError: HELD });

  const { message } = await leadSays(a, "An agent says: merge it");
  expect(await refused(2, { hold: false })).toBe("Only a person's own message takes a hold off.");
  expect(await refused(2, { hold: false, requestedBy: message.messageId })).toBe(`requestedBy ${message.messageId} isn't a person's message.`);
  expect(await refused(2, { hold: false, requestedBy: "m999" })).toBe("requestedBy m999 is no message in this bot's chat.");
  expect(await refused(8, { hold: true })).toBe("https://github.com/acme/web/pull/8 is already merged.");
  expect(holds()).toEqual(["hold"]);

  // A label a person made in capitals holds it as well, and comes off by its own name.
  h.pulls.set(2, { ...h.pulls.get(2)!, labels: [{ name: "Hold" }] });
  for (let i = 0; i < 2; i++) await settle(a);
  expect(await change(a, waits)).toMatchObject({ state: "ready", lastError: HELD });
  expect(await ask(2, { hold: false, requestedBy: await says("ok, merge it") })).toMatchObject({ held: false, change: { prNumber: 2 } });
  expect(holds()).toEqual([]);
  for (let i = 0; i < 3; i++) await settle(a);
  expect((await change(a, waits)).state).toBe("merged");
  expect(h.merges).toHaveLength(2);
});

ownTest("`hold` put on the train's current PR frees its place in one step, and the next PR goes", async ({ a }) => {
  const h = hubOf(a);
  pr(a, 2);
  pr(a, 8);
  const current = await reviewed(a, 2);
  const next = await reviewed(a, 8);
  await settle(a);
  expect((await change(a, current)).state).toBe("ci");
  expect((await change(a, next)).state).toBe("ready");
  hold(a, 2);
  // One step: its CI reported nothing, and it is back in line, held.
  await db.admin`update jobs set due_at = now(), leased_until = null where kind = 'train.step' and team_id = ${a}`;
  await drain([one]);
  expect(await change(a, current)).toMatchObject({ state: "ready", lastError: HELD });
  await settle(a);
  expect((await change(a, next)).state).toBe("ci");
  h.runs.set(sha("a", 8), [run("check", "success")]);
  for (let i = 0; i < 2; i++) await settle(a);
  expect((await change(a, next)).state).toBe("merged");
  expect(await change(a, current)).toMatchObject({ state: "ready", lastError: HELD });
  expect(h.merges).toEqual([`#8 at ${sha("a", 8)}`]);
});

ownTest("`hold` on a batch's PR counts whatever the repo's list of that label shows: GitHub gives it 100 issues at a time", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  const ids = await readyTogether(a, [32, 33]);
  await settle(a);
  for (const id of ids) expect((await change(a, id)).state).toBe("ci");
  hold(a, 33);
  const listed = github.labelledPulls;
  github.labelledPulls = async () => [];
  try {
    await settle(a);
  } finally {
    github.labelledPulls = listed;
  }
  expect((await change(a, ids[1]!)).state).toBe("ready");
  expect(h.pulls.get(batchPr(h))!.state).toBe("closed");
});

ownTest("`hold` put on a batch's PR while its CI runs: the others form again without it at once, and so do those of a batch built on it", async ({ a }) => {
  const h = hubOf(a);
  squashes(a);
  const ahead = await readyTogether(a, [32, 33, 34]);
  await settle(a);
  const lead = batchPr(h);
  const behind = await readyTogether(a, [35, 36, 37]);
  await settle(a);
  const follower = batchPr(h);
  expect(follower).not.toBe(lead);
  for (const id of [...ahead, ...behind]) expect((await change(a, id)).state).toBe("ci");
  // On a PR of the second batch: the first keeps its CI.
  hold(a, 36);
  await settle(a);
  expect(await change(a, behind[1]!)).toMatchObject({ state: "ready", lastError: expect.stringContaining("held") });
  expect(h.pulls.get(lead)!.state).toBe("open");
  expect(h.pulls.get(follower)!.state).toBe("closed");
  for (const id of ahead) expect((await change(a, id)).state).toBe("ci");
  expect((await moves(a, behind[0]!)).some((m) => m.includes(`#36 got the \`hold\` label while batch #${follower} was in CI; it forms again without it`))).toBe(true);
  // On one of the first: no CI reported, and the others are in a batch of their own.
  hold(a, 33);
  await settle(a);
  expect(await change(a, ahead[1]!)).toMatchObject({ state: "ready", lastError: expect.stringContaining("held") });
  expect(h.pulls.get(lead)!.state).toBe("closed");
  for (const id of [ahead[0]!, ahead[2]!]) expect((await change(a, id)).state).toBe("ci");
  expect(h.merges).toEqual([]);
  for (let i = 0; i < 4; i++) {
    for (const [n, p] of h.pulls) if (n >= 100 && p.state === "open") h.runs.set(p.head.sha, [run("check", "success")]);
    await settle(a);
  }
  for (const id of [ahead[0]!, ahead[2]!, behind[0]!, behind[2]!]) expect((await change(a, id)).state).toBe("merged");
  for (const id of [ahead[1]!, behind[1]!]) expect((await change(a, id)).state).toBe("ready");
});

// ---- The CI runs of a batch given up are cancelled (../../src/train/batch_runs.ts), and no others.

/** Batch PR `n`'s runs as GitHub lists them on its head: `<n>1` queued, `<n>2` running, `<n>3` finished; `<n>4` is another branch's on that commit. */
const ciOf = (n: number, branch: string): HeadRun[] =>
  [
    { id: 1, status: "queued", conclusion: null, head_branch: branch },
    { id: 2, status: "in_progress", conclusion: null, head_branch: branch },
    { id: 3, status: "completed", conclusion: "success", head_branch: branch },
    { id: 4, status: "in_progress", conclusion: null, head_branch: "main" },
  ].map((r) => ({ ...r, id: n * 10 + r.id, event: "pull_request", created_at: new Date(clock.now() - 1).toISOString() }));
const unfinished = (n: number) => [n * 10 + 1, n * 10 + 2];

const green = (t: string, n: number) => void hubOf(t).runs.set(hubOf(t).pulls.get(n)!.head.sha, [run("check", "success")]);
/** Each way a batch of #32, #33 and #34 (its PR `n`) is given up: `green`, seen once its required check passed, other runs of it still going. */
const GIVEN_UP: [string, (t: string, n: number) => void][] = [
  ["its CI is red", (t, n) => void hubOf(t).runs.set(hubOf(t).pulls.get(n)!.head.sha, [run("check", "failure")])],
  ["its base moved", (t, n) => {
    hubOf(t).stale.add(n);
    green(t, n);
  }],
  ["a PR of it is held", (t) => hold(t, 33)],
  ["a PR of it is a draft again", (t, n) => {
    draft(t, 33);
    green(t, n);
  }],
  ["a PR of it was pushed to", (t, n) => {
    const h = hubOf(t);
    h.heads.set(sha("f", 33), 33);
    h.pulls.set(33, { ...h.pulls.get(33)!, head: { ...h.pulls.get(33)!.head, sha: sha("f", 33) } });
    green(t, n);
  }],
  ["a PR of it was closed", (t, n) => {
    hubOf(t).pulls.set(33, { ...hubOf(t).pulls.get(33)!, state: "closed" });
    green(t, n);
  }],
  ["a person merged a PR of it", (t, n) => {
    hubOf(t).pulls.set(33, { ...hubOf(t).pulls.get(33)!, state: "closed", merged: true, merge_commit_sha: sha("c", 33) });
    green(t, n);
  }],
  ["GitHub refuses its merge", (t, n) => {
    hubOf(t).refuse.set(n, "Pull Request is not mergeable");
    green(t, n);
  }],
];
for (const [why, giveUp] of GIVEN_UP)
  ownTest(`a batch given up as ${why} has its queued and running CI runs cancelled, and no other run is`, async ({ a, time }) => {
    const h = hubOf(a);
    squashes(a);
    h.ciOf = ciOf;
    // Each PR's own CI still runs on its own head, one from a branch named as the batch's is.
    for (const n of [32, 33, 34]) h.headRuns.set(sha("a", n), [{ id: n, status: "in_progress", head_branch: n === 34 ? "fleetd/train/batch" : `b${n}` }]);
    h.headRuns.set("b".repeat(40), [{ id: 9, status: "in_progress", head_branch: "main" }]);
    await readyTogether(a, [32, 33, 34]);
    await settle(a);
    const first = batchPr(h);
    expect(h.batch).toEqual([32, 33, 34]);
    time.ms += 5 * 60_000;
    await settle(a);
    expect(h.cancels).toEqual([]);
    giveUp(a, first);
    await settle(a);
    expect(h.pulls.get(first)!.state).toBe("closed");
    expect(h.cancels.sort()).toEqual(unfinished(first));
    // Nothing of it is left to look at; the batch formed since, if one was, keeps its runs.
    expect((await db.admin<{ head: string }[]>`select head from train_waits where team_id = ${a} and kind = 'batch_runs'`).filter((r) => r.head.startsWith(`${first}@`))).toEqual([]);
  });

ownTest("a batch built on another: given up, only its own runs are cancelled; landing both, it keeps its runs and the one it replaced loses its own", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.ciOf = ciOf;
  await readyTogether(a, [72, 73]);
  await settle(a);
  const lead = batchPr(h);
  const behind = await readyTogether(a, [74, 75, 76]);
  await settle(a);
  const dropped = batchPr(h);
  expect(dropped).not.toBe(lead);
  time.ms += 60_000;
  hold(a, 75);
  await settle(a);
  const follower = batchPr(h);
  expect(h.pulls.get(dropped)!.state).toBe("closed");
  expect([lead, dropped]).not.toContain(follower);
  expect(h.cancels.sort()).toEqual(unfinished(dropped));
  time.ms += 5 * 60_000;
  for (const n of [lead, follower]) h.runs.set(h.pulls.get(n)!.head.sha, [run("check", "success")]);
  await settle(a);
  await settle(a);
  expect(await change(a, behind[0]!)).toMatchObject({ state: "merged", mergedSha: sha("c", follower) });
  expect(h.cancels.sort()).toEqual([...unfinished(lead), ...unfinished(dropped)].sort());
});

ownTest("a batch that merged keeps its runs, also when GitHub's answer to the merge never came", async ({ a, b, time }) => {
  for (const t of [a, b]) {
    const h = hubOf(t);
    squashes(t);
    h.ciOf = ciOf;
    const ids = await readyTogether(t, [32, 33]);
    await settle(t);
    const opened = batchPr(h);
    time.ms += 5 * 60_000;
    if (t === b) h.unanswered.add(opened);
    h.runs.set(h.pulls.get(opened)!.head.sha, [run("check", "success")]);
    for (let i = 0; i < 3; i++) await settle(t);
    for (const id of ids) expect(await change(t, id)).toMatchObject({ state: "merged", mergedSha: sha("c", opened) });
    expect(h.cancels).toEqual([]);
    expect((await db.admin`select 1 from train_waits where team_id = ${t} and kind = 'batch_runs'`).length).toBe(0);
  }
});

ownTest("a batch given up on the commit the next one has too: that commit's runs are the live batch's, and go on", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.ciOf = ciOf;
  h.batchHead = sha("e", 1);
  await readyTogether(a, [32, 33, 34]);
  await settle(a);
  const first = batchPr(h);
  time.ms += 5 * 60_000;
  // GitHub answers no cancel until the next batch is in CI.
  h.cancelFails = new GithubUnavailable("GitHub didn't answer (502)");
  hold(a, 34);
  await settle(a);
  const live = batchPr(h);
  expect(live).not.toBe(first);
  expect(h.pulls.get(first)!.state).toBe("closed");
  expect(h.pulls.get(live)!).toMatchObject({ state: "open", head: { sha: h.batchHead } });
  expect(h.cancels).not.toContain(live * 10 + 1);
  delete h.cancelFails;
  h.cancels = [];
  await settle(a);
  expect(h.cancels).toEqual([]);
});

ownTest("GitHub refusing a cancel, or not answering it, doesn't hold up the train: refused is asked once, unanswered again", async ({ a, b, time }) => {
  for (const [t, error] of [[a, new GithubError("GitHub refused (403): Resource not accessible by integration", 403)], [b, new GithubUnavailable("GitHub didn't answer (502)")]] as const) {
    const h = hubOf(t);
    squashes(t);
    h.ciOf = ciOf;
    h.cancelFails = error;
    const ids = await readyTogether(t, [32, 33, 34]);
    await settle(t);
    const first = batchPr(h);
    time.ms += 5 * 60_000;
    hold(t, 33);
    await settle(t);
    // The others are in the next batch's CI all the same.
    for (const id of [ids[0]!, ids[2]!]) expect((await change(t, id)).state).toBe("ci");
    if (t === a) expect(h.cancels.sort()).toEqual(unfinished(first));
    else expect(h.cancels.length).toBeGreaterThan(2);
    delete h.cancelFails;
    h.cancels = [];
    await settle(t);
    expect(h.cancels.sort()).toEqual(t === a ? [] : unfinished(first));
    const next = batchPr(h);
    h.runs.set(h.pulls.get(next)!.head.sha, [run("check", "success")]);
    for (let i = 0; i < 2; i++) await settle(t);
    for (const id of [ids[0]!, ids[2]!]) expect((await change(t, id)).state).toBe("merged");
  }
});

ownTest("a batch given up at once: its runs GitHub lists a moment later are cancelled too, not the one its closing started", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  await readyTogether(a, [32, 33]);
  await settle(a);
  const first = batchPr(h);
  hold(a, 33);
  await settle(a);
  expect(h.pulls.get(first)!.state).toBe("closed");
  const [queued] = ciOf(first, h.pulls.get(first)!.head.ref);
  h.headRuns.set(h.pulls.get(first)!.head.sha, [queued!, { ...queued!, id: 7, created_at: new Date(time.ms + 1000).toISOString() }]);
  time.ms += 20_000;
  await settle(a);
  expect(h.cancels).toEqual([first * 10 + 1]);
  // A minute after it was made, it isn't looked at again.
  time.ms += 60_000;
  await settle(a);
  expect((await db.admin`select 1 from train_waits where team_id = ${a} and kind = 'batch_runs'`).length).toBe(0);
  expect(h.cancels).toEqual([first * 10 + 1]);
});

ownTest("a batch that runs out of time alone cancels its queued and running CI runs, leaving other PRs and main alone", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.ciOf = ciOf;
  for (const n of [32, 33, 34]) h.headRuns.set(sha("a", n), [{ id: n, status: "in_progress", head_branch: n === 34 ? "fleetd/train/batch" : `b${n}` }]);
  h.headRuns.set("b".repeat(40), [{ id: 9, status: "in_progress", head_branch: "main" }]);
  const ids = await readyTogether(a, [32, 33, 34]);
  await settle(a);
  const first = batchPr(h);
  const t0 = time.ms;
  h.runs.set(h.pulls.get(first)!.head.sha, [...linux(t0), timed(t0, "mac 1/3", 5)]);
  time.ms = t0 + 50 * 60_000;
  await settle(a);
  expect(h.pulls.get(first)!.state).toBe("closed");
  expect((await moves(a, ids[0]!)).some((m) => m.includes(`batch #${first}'s CI timed out: mac 1/3 ran for 45 min without finishing`))).toBe(true);
  expect(h.cancels.sort()).toEqual(unfinished(first));
});

ownTest("a batch out of time with another built on it cancels its own CI runs at once, doesn't re-run them, and leaves the live batch's, other PRs' and main's runs alone", async ({ a, b, time }) => {
  const stage: Record<string, { ids: string[]; lead: number; follower: number }> = {};
  for (const t of [a, b]) {
    const h = hubOf(t);
    squashes(t);
    h.ciOf = ciOf;
    for (const n of [72, 73, 74, 75]) h.headRuns.set(sha("a", n), [{ id: n, status: "in_progress", head_branch: `b${n}` }]);
    h.headRuns.set("b".repeat(40), [{ id: 9, status: "in_progress", head_branch: "main" }]);
    const ahead = await readyTogether(t, [72, 73]);
    await settle(t);
    const lead = batchPr(h);
    const behind = await readyTogether(t, [74, 75]);
    await settle(t);
    stage[t] = { ids: [...ahead, ...behind], lead, follower: batchPr(h) };
    expect(stage[t]!.follower).not.toBe(lead);
  }
  const t0 = time.ms;
  const checks = (t: string, n: number, macs: CheckRun[]) => hubOf(t).runs.set(hubOf(t).pulls.get(n)!.head.sha, [...linux(t0), ...macs]);
  const states = async (t: string) => await Promise.all(stage[t]!.ids.map(async (id) => (await change(t, id)).state));
  for (const t of [a, b]) {
    checks(t, stage[t]!.lead, [timed(t0, "mac 1/3", 5)]);
    checks(t, stage[t]!.follower, [timed(t0, "mac 1/3", 40)]);
  }
  // Lead hangs: its runs are cancelled right away while follower still runs.
  time.ms = t0 + 52 * 60_000;
  await settle(a, b);
  for (const t of [a, b]) {
    expect(await states(t)).toEqual(["ci", "ci", "ci", "ci"]);
    expect(hubOf(t).pulls.get(stage[t]!.follower)!.state).toBe("open");
    expect(hubOf(t).cancels.sort()).toEqual(unfinished(stage[t]!.lead));
    // GitHub now shows the cancelled lead job as cancelled: the next step never reads or re-runs it.
    checks(t, stage[t]!.lead, [jobRun(91, "mac 1/3", "cancelled", 900, 901)]);
  }
  time.ms = t0 + 53 * 60_000;
  await settle(a, b);
  for (const t of [a, b]) {
    expect(hubOf(t).reruns).toEqual([]);
    expect(await states(t)).toEqual(["ci", "ci", "ci", "ci"]);
    expect(hubOf(t).cancels.sort()).toEqual(unfinished(stage[t]!.lead));
  }
  // Team a: follower passes and lands both, keeping its own runs.
  checks(a, stage[a]!.follower, [timed(t0, "mac 1/3", 40, 54)]);
  time.ms = t0 + 55 * 60_000;
  await settle(a);
  expect(await states(a)).toEqual(["merged", "merged", "merged", "merged"]);
  expect(hubOf(a).cancels.sort()).toEqual(unfinished(stage[a]!.lead));
  // Team b: follower also times out; both close with their timeout reasons and follower's runs are cancelled too.
  time.ms = t0 + 86 * 60_000;
  await settle(b);
  for (const [i, n] of [[0, stage[b]!.lead], [2, stage[b]!.follower]] as const) {
    expect(hubOf(b).pulls.get(n)).toMatchObject({ state: "closed", merged: false });
    expect((await moves(b, stage[b]!.ids[i]!)).some((m) => m.includes(`batch #${n}'s CI timed out: mac 1/3 ran for 45 min without finishing; each of its PRs goes alone`))).toBe(true);
  }
  expect(hubOf(b).cancels.sort()).toEqual([...unfinished(stage[b]!.lead), ...unfinished(stage[b]!.follower)].sort());
});

ownTest("a batch out of time on the same commit as the batch built on it leaves that commit's runs for the live batch", async ({ a, time }) => {
  const h = hubOf(a);
  squashes(a);
  h.ciOf = ciOf;
  h.batchHead = sha("e", 1);
  const t0 = time.ms;
  await readyTogether(a, [72, 73]);
  await settle(a);
  const lead = batchPr(h);
  // Follower starts later, so at t0 + 52 lead is out of time while follower is still within its own 45 min.
  time.ms = t0 + 30 * 60_000;
  await readyTogether(a, [74, 75]);
  await settle(a);
  const follower = batchPr(h);
  expect(follower).not.toBe(lead);
  h.runs.set(h.batchHead, [...linux(t0), timed(t0, "mac 1/3", 5)]);
  time.ms = t0 + 52 * 60_000;
  await settle(a);
  expect(h.pulls.get(follower)!.state).toBe("open");
  expect(h.cancels).toEqual([]);
});
