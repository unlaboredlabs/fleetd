// What the train takes from other areas (the hub's hub/train/host.ts, `TrainHost`), and what it asks of GitHub: one
// port each, so `trainArea(deps)` runs on the real ones and the tests give stand-ins.
//
// Each read runs in the caller's transaction, as the team, read-only, over the owning area's rows in the hub's own
// shape, as the hub's train/seams.ts does:
// - a task, and the PRs a project's tasks name: the tasks area (src/tasks/), its `tasks` rows;
// - a workstream (an order): the orders area (src/orders/), its `workstreams` rows;
// - a project's repos: the projects area's rows of them (src/projects/store.ts `repos`).
// Who merges a project's PRs (`whoMerges`) is the projects area's (`WHO_MERGES`): the service's train has it
// (./deps.ts); a host without it is one whose every bot fleetd merges, as the hub's tests have it. How the train
// merges them (`mergeMode`) is the projects area's too (`MERGE_MODE`); a host without it tests, then merges.
import { mergeRefused } from "fleetd/hub/train/host_rules";
import type { CheckedBase, MergeMethod, MergeOutcome, PullTimes, UpToDate } from "fleetd/hub/train/host_types";
import { parsePrUrl, repoKeyOf, repoOfKey } from "fleetd/shared/git_host";
import { randomUUID } from "node:crypto";
import type { Change, Merger, MergeMode, ModelChip, ProjectRef, RiskRules, Task, TaskScreens } from "fleetd/contracts";
import type { MergeFile } from "fleetd/hub/train/merge_rules";
import { requestId } from "fleetd/hub/tasks/launch";
import { parseMs } from "fleetd/hub/store/time";
import { testRefusalOf } from "fleetd/shared/ai_models";
import { ToolError } from "fleetd/shared/errors";
import { chipMismatch } from "fleetd/shared/model_chips";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { CheckRun, CommitStatus } from "fleetd/hub/train/checks";
import type { Service, Tx } from "../area.ts";
import type { Unsupported } from "../github/unsupported.ts";
import { profileUnfit } from "../plugs/tasks.ts";
import { branchPrefix } from "../projects/policy.ts";
import { mergeModeOf, mergesOf, repos, riskRulesOf } from "../projects/store.ts";
import { cancel } from "../tasks/cancel.ts";
import { linked, starts } from "../tasks/launch.ts";
import { send } from "../tasks/queue/index.ts";
import { SIGNED_OUT, waitsFor } from "../tasks/signed_out.ts";
import { add as addTask, closedOrder, locked, message as messageTask, retryDue } from "../tasks/tasks.ts";
import { continueUndelivered } from "../tasks/usage/port.ts";
import { requireReviewOrders } from "./order_account.ts";
import { exactNode, type Run, runsOn, waiting } from "./plan.ts";
import { thread } from "../tasks/executor/store.ts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Reviewer } from "fleetd/hub/reviews/plan";
import { startsOn } from "./picked.ts";
import type { Clock } from "fleetd/shared/clock";

/** The parts of a Task the train and reviews read. */
export type TaskView = {
  taskId: string;
  projectRef: ProjectRef;
  workstreamId: string;
  /** "write", "review", ... */
  kind: string;
  /** "done", "failed", "running", ... */
  state: string;
  /** The current attempt, not an earlier thread of this task. */
  threadRef?: Task["threadRef"];
  /** The writer’s own branch, used to verify a PR discovered from its output. */
  branch?: string;
  /** `result.prUrl`. */
  prUrl?: string;
  /** `result.tail`: its final words, and its error line when it failed. */
  resultTail?: string;
  /** When it ended, ms. */
  endedMs?: number;
  /** The PR it reviews (a review task's `pr`). */
  pr?: string;
  /** A check on screens' run (./screens.ts): its verdict is its own, out of the PR's reviews. */
  screens?: true;
  /** Parked on a usage limit: it runs on at the limit's reset. */
  parked?: true;
  resumeFailed?: true;
  /** Queued behind its login's open usage breaker: it starts only once the limit resets (../tasks/usage/usage.ts `held`). */
  usagePaused?: true;
  creditLimited?: true;
  /**
   * Queued until a sign-in or the workspace's key is there for it (../tasks/signed_out.ts); or a review that starts on
   * fleetd's computers whose model's company has no sign-in there for it, so it has nowhere to start.
   */
  signedOut?: true;
};

export type WorkstreamView = {
  workstreamId: string;
  projectRef: ProjectRef;
  hasBrief: boolean;
  /** Neither done nor stopped. */
  open: boolean;
};

export type TrainHost = {
  task(tx: Tx, taskId: string, usage?: Service): Promise<TaskView | undefined>;
  verifySession(tx: Tx, task: TaskView, caller: LeadCaller, slot: Reviewer): Promise<void>;
  workstream(tx: Tx, workstreamId: string): Promise<WorkstreamView | undefined>;
  /** The PRs the project's tasks name (a task's `pr`), newest task first. */
  projectPrs(tx: Tx, projectRef: ProjectRef): Promise<string[]>;
  /** The project's repos whose host is known, each as a PR's URL names it (`owner/name`, another host's with its host first), lowercased. */
  githubRepos(tx: Tx, projectRef: ProjectRef): Promise<string[]>;
  /**
   * The branch prefix the checkout's policy file sets (`.fleetd/policy.yaml`), undefined for the default; throws while
   * the file can't be read. Read on its machine, with no transaction open (the hub's `host.branchPrefix`).
   */
  branchPrefix(service: Service, team: string, checkout: ProjectRef): Promise<string | undefined>;
  /**
   * Who merges the project's PRs (its Who merges) and its risk rules (the hub's `whoMerges`): where people merge, the
   * train reviews them and keeps them up to date, and merges only one its rules let merge itself (./who_merges.ts).
   * Absent: fleetd merges.
   */
  whoMerges?(tx: Tx, projectRef: ProjectRef): Promise<{ merges: Merger; rules: RiskRules }>;
  /** How the train merges the project's PRs (the hub's `mergeMode`; ./verify.ts, ./lanes.ts). Absent: test, then merge. */
  mergeMode?(tx: Tx, projectRef: ProjectRef): Promise<MergeMode>;
};

/** The projects area's Who merges and risk rules of a project, as the service's train reads them. */
export const WHO_MERGES: NonNullable<TrainHost["whoMerges"]> = async (tx, r) => ({ merges: await mergesOf(tx, r), rules: await riskRulesOf(tx, r) });

/** The projects area's How it merges of a project, as the service's train reads it. */
export const MERGE_MODE: NonNullable<TrainHost["mergeMode"]> = (tx, r) => mergeModeOf(tx, r);

const numberAfter = (prefix: string, id: string): number | undefined => (new RegExp(`^${prefix}[1-9][0-9]*$`).test(id) ? Number(id.slice(1)) : undefined);

/** A review that starts on fleetd's computers (./picked.ts `startsOn`) whose model's company has no sign-in there for
 * it: it can't start anywhere. */
async function nowhereToStart(tx: Tx, t: Task): Promise<boolean> {
  if (t.kind !== "review" || (await startsOn(tx, t)) !== RUNNER_ID) return false;
  return (await profileUnfit(tx, t))?.why === "signin";
}

export const HOST: TrainHost = {
  async verifySession(tx, task, caller, slot) {
    const ref = task.threadRef;
    if (!ref || ref.threadId !== caller.threadId || ref.machineId !== caller.via || !(await exactNode(tx, ref.machineId))) {
      throw new ToolError("forbidden", "Only the current review session on an updated node may report.");
    }
    const current = await runsOn(tx, ref);
    // Not known yet is not another model: the verdict is asked for again, never lost with the review.
    if (!current) {
      console.warn(`train: ${task.taskId}'s verdict not taken yet: ${ref.machineId} doesn't name its session now`);
      throw new ToolError("machine_offline", "fleetd can't read yet which model this session runs on, so the verdict wasn't recorded.", "Call report again with the same verdict in a minute.");
    }
    if (current.model !== slot.model || current.effort !== slot.effort) {
      console.warn(`train: ${task.taskId}'s verdict refused: its session on ${ref.machineId} runs on ${current.model} at ${current.effort}, assigned ${slot.model} at ${slot.effort}`);
      throw new ToolError("invalid", "The session does not match the assigned review model and effort.");
    }
  },
  async task(tx, taskId, usage) {
    const n = numberAfter("T", taskId);
    if (n === undefined) return undefined;
    const [row] = await tx<{ data: Task }[]>`select data from tasks where n = ${n}`;
    if (!row) return undefined;
    const t = row.data;
    const ended = t.result?.at !== undefined ? parseMs(t.result.at) : undefined;
    const machines = usage && t.state === "queued" ? linked(usage) : undefined;
    const machine = t.threadRef?.machineId ?? await machines?.runsOn?.(tx, t) ?? t.projectRef.machineId;
    const error = usage && t.kind === "review" && t.threadRef && (t.state === "failed" || t.state === "queued")
      ? (await thread(tx, t.threadRef))?.thread.lastError : undefined;
    return {
      taskId: t.taskId,
      projectRef: t.projectRef,
      workstreamId: t.workstreamId,
      kind: t.kind,
      state: t.state,
      ...(t.threadRef ? { threadRef: t.threadRef } : {}),
      ...(t.branch ? { branch: t.branch } : {}),
      ...(t.result?.prUrl !== undefined ? { prUrl: t.result.prUrl } : {}),
      ...(t.result?.tail !== undefined ? { resultTail: t.result.tail } : {}),
      ...(ended !== undefined ? { endedMs: ended } : {}),
      ...(t.pr !== undefined ? { pr: t.pr } : {}),
      ...(t.screens !== undefined ? { screens: true as const } : {}),
      ...(t.parked !== undefined ? { parked: true as const } : {}),
      ...(usage && t.kind === "review" && t.parked && t.threadRef && await continueUndelivered(tx, t.threadRef, t.parked.since) ? { resumeFailed: true as const } : {}),
      ...(machines && await machines.usagePaused?.(tx, t, machine) !== undefined ? { usagePaused: true as const } : {}),
      ...(error && testRefusalOf(error.message) === "billing" ? { creditLimited: true as const } : {}),
      ...(t.state === "queued" && ((t.recovery?.signature === SIGNED_OUT && await waitsFor(tx, t, machine) !== undefined) || await nowhereToStart(tx, t)) ? { signedOut: true as const } : {}),
    };
  },
  async workstream(tx, workstreamId) {
    const n = numberAfter("W", workstreamId);
    if (n === undefined) return undefined;
    const [row] = await tx<{ machine_id: string; project_id: string; state: string; brief: boolean }[]>`
      select machine_id, project_id, state, (data -> 'brief') is not null and data -> 'brief' <> 'null'::jsonb as brief from workstreams where n = ${n}`;
    if (!row) return undefined;
    return { workstreamId: `W${n}`, projectRef: { machineId: row.machine_id, projectId: row.project_id }, hasBrief: row.brief, open: row.state === "open" };
  },
  async projectPrs(tx, r) {
    const rows = await tx<{ pr: string }[]>`
      select data ->> 'pr' as pr from tasks where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ? 'pr' order by n desc`;
    return rows.map((row) => row.pr);
  },
  githubRepos: async (tx, r) => (await repos.of(tx, r)).flatMap((x) => (x.repoKey === undefined ? undefined : repoOfKey(x.repoKey))?.toLowerCase() ?? []),
  branchPrefix: (service, team, checkout) => branchPrefix(service, team, checkout),
};

/** A PR as the train reads it from GitHub (`GET /repos/{repo}/pulls/{n}`). */
export type Pull = {
  user?: { login?: string } | null;
  number: number;
  state: string;
  merged: boolean;
  draft: boolean;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  /** Its base branch, and the repo's default branch, as GitHub gives it with the PR. */
  base: { ref: string; repo?: { default_branch?: string } | null };
  title?: string;
  /** Lines it adds and deletes: Auto's panel reads a large PR as risky (./panel.ts). */
  additions?: number;
  deletions?: number;
  /** Its description: the reviewer's prompt carries its `Unsure:` line. */
  body?: string | null;
  /** GitHub's word for whether it merges into its base as it is: `clean`, `behind`, `dirty` (conflicts), `unknown`… */
  mergeable_state?: string;
  /** The PR's GraphQL id, which the rebase mutation names it by. */
  node_id?: string;
  labels?: { name: string }[];
  /** The commit a merge put on the base, once it merged. */
  merge_commit_sha?: string | null;
  /** When it was opened. */
  created_at?: string;
  /** When it closed, merged or not. */
  closed_at?: string | null;
  /** When it merged, and who merged it: a person, or another tool, when it merged without the train. */
  merged_at?: string | null;
  merged_by?: { login: string; type?: string; id?: number } | null;
  /** Numeric user id of the configured App's bot, distinct from its App id. */
  trainBotId?: number;
  /** GitHub's word for whether it merges into its base: false when it conflicts, null while it works it out. */
  mergeable?: boolean | null;
  /**
   * GitHub's word for whether it rebases onto its base: false when it can't (a branch with merge commits in it), null
   * while it works it out. GitHub refuses a rebase of one that can't, so the train merges its base into it instead.
   */
  rebaseable?: boolean | null;
};

/** What bringing a PR's branch up to date with its base did (the hub's `gh pr update-branch`). */
export type BranchUpdate = { kind: "current" } | { kind: "rebased"; sha: string } | { kind: "conflict" } | { kind: "unknown"; /** What stopped git, where git does it. */ why?: string };

/** What the checks `base` requires are kept as (../github/told.ts). */
export const requiredOf = (base: string) => `required:${base}`;

/** The hub's `BaseRules` (its train/github.ts): what a base's rules ask of a merge beyond its checks. */
export type BaseRules = {
  /** An approving review is required: a count of them, or the code owners'. */
  approval: boolean;
  /** A push to an approved PR may drop its approval. */
  dismissStale: boolean;
  /** How the train merges: a squash where the repo allows one, else a rebase, else a merge commit. */
  method: MergeMethod;
  /** Where the base requires branches to be up to date (the hub's up_to_date.ts); absent where it wasn't read. */
  upToDate?: UpToDate;
  /** Whether the team's App administers the repo, and so may edit its rules. */
  admin?: boolean;
  /** Rules of it that couldn't be read, or that no PR of fleetd's can meet, each in its host's words; never GitHub's. */
  unmet?: string[];
};

/** A file of a repo as the train reads it (`TrainGithub.file`): its text, or why it can't be read as one. */
export type RepoFile = { text: string } | { refused: string };
/** What merging a head into a branch on GitHub did (the hub's `BranchMerge`). */
export type BranchMerge = { kind: "merged"; sha: string } | { kind: "conflict" } | { kind: "nothing" };

/**
 * The checks a base requires, as far as GitHub says: those it is known to, and whether that is all of them. The names
 * only ever add checks to wait for; whatever waits for less (a merge on the review alone, runs left out) needs `complete`.
 */
export type RequiredChecks = { names: string[]; complete: boolean; sources?: { name: string; appId: number }[] };

/** What decides, beside its files and required checks, whether CI runs on a PR into a base (`TrainGithub.ciRules`). */
export type CiRules = {
  /** The workflow files switched off in the repo's Actions settings, by path; undefined when GitHub doesn't tell. */
  disabled: string[] | undefined;
  /** Whether a rule of the base waits for a run no required check names (./ruled.ts), and for which. */
  waits: boolean;
  /** An organization's required workflows, each with its own repo's id. */
  runs: { path: string; repository_id?: number }[];
  /** The scanning tools whose results it needs. */
  scans: string[];
  /** Code Quality's analysis, where the repo has it on. */
  quality: boolean;
};
/** GitHub's own workflow that analyses a PR for Code Quality, listed among a repo's once that is switched on there. */
export const QUALITY_PATH = "dynamic/github-code-quality/codeql";
/** A workflow run on a commit; one that a rule of the organization requires has `required_workflows` in its `workflow_url`. */
export type HeadRun = { id: number; event?: string; workflow_id?: number; path?: string; workflow_url?: string; status?: string | null; conclusion?: string | null; head_branch?: string | null; created_at?: string };
/** The text of a workflow file the train doesn't read: no YAML mapping, so nothing says it doesn't run on a PR. */
export const UNREAD_WORKFLOW = "not read";

/** The merged tree (or a PR's own tree after rebasing) is identical to its base. */
export class AlreadyOnBase extends Error {
  constructor(readonly base: string, readonly head: string, readonly tip?: string) {
    super(`The changes are already on ${base}.`);
  }
}

/** GitHub didn't answer, or answered 5xx, through every try: nothing is wrong with what was asked. */
export class GithubUnavailable extends Error {}

/**
 * GitHub's rate limit for the workspace's App is spent until `retryAtMs` (ms since the epoch): nothing is wrong with
 * what was asked, and it is asked again then. Every caller that waits for GitHub to answer waits for this too; a job
 * that throws it is tried again at `retryAtMs` (src/jobs.ts), as no failure.
 */
export class GithubRateLimited extends GithubUnavailable {
  constructor(readonly retryAtMs: number, host = "GitHub") {
    super(`waiting for ${host}'s rate limit, which lifts at ${new Date(retryAtMs).toISOString().slice(11, 16)} UTC`);
  }
}

/**
 * The workspace has no GitHub login to ask as (a self-hosted fleetd without an App whose `gh` is signed out): GitHub said
 * nothing of what was asked, and it is asked again. The message says what to run.
 */
export class GithubSignedOut extends GithubUnavailable {}

/**
 * A merge a host other than GitHub refused (fleetd's `MergeOutcome`, its status and words). `unclear`: the host may
 * still have taken it, so nothing else of the repo merges before the PR is read anew.
 */
export class MergeRefused extends Error {
  constructor(repo: string, readonly status: number, readonly said: string, readonly unclear = false) {
    super(mergeRefused(repo, status, said));
  }
}

/**
 * What the train asks of GitHub, as the team's GitHub App (the github area's client, src/github/). Throws
 * `GithubUnavailable` when GitHub didn't answer, any other error when it refused. A method another host may have no way
 * to do says so in its type (`Unsupported`): its caller asks through `supported`, and never merges, approves or passes
 * anything on it (./host_api.ts).
 */
export type TrainGithub = {
  pull(service: Service, team: string, repo: string, number: number): Promise<Pull>;
  /** The diff of `sha` against its merge base with the branch `base` (`GET /repos/{repo}/compare/{base}...{sha}`). */
  diff(service: Service, team: string, repo: string, base: string, sha: string): Promise<string>;
  /** GitHub's check suites on a parked head, including any whose jobs are being rerun. */
  checkSuites?(service: Service, team: string, repo: string, sha: string): Promise<unknown>;
  /** The check runs and commit statuses on `sha`; `base`, the branch whose rules say who may report one, where a host asks. */
  checks(service: Service, team: string, repo: string, sha: string, base?: string, complete?: boolean): Promise<{ runs: CheckRun[]; statuses: CommitStatus[] }>;
  /**
   * Brings the PR's branch up to date with its base when it is behind, pinned to the head it has now: rebased onto it,
   * or with `merge` the base merged into it, which rewrites none of its commits.
   */
  rebase(service: Service, team: string, repo: string, pull: Pull, merge?: boolean): Promise<BranchUpdate | Unsupported>;
  /** Posts the train's own status (`fleetd/train`) on `sha`. */
  status(service: Service, team: string, repo: string, sha: string, state: "success" | "failure" | "pending", description: string): Promise<void>;
  /**
   * Edits the PR's comment `id` to `body`, or posts a new one when there is none or it was deleted: the comment's id.
   * `ref`: the id of a host whose comments aren't numbered, instead of `id`.
   */
  comment(service: Service, team: string, repo: string, number: number, body: string, id: number | undefined, ref?: string): Promise<number | string>;
  /** People's reviews on the repo's PRs. A complete read asks the change adapter for findings across all pages. */
  people(service: Service, team: string, repo: string, numbers: number[], options?: { reviews?: string; threads?: string; complete?: boolean }): Promise<unknown>;
  /** The checks the base requires: its branch protection's and its rulesets' required status checks. */
  required(service: Service, team: string, repo: string, base: string, fresh?: boolean): Promise<RequiredChecks>;
  /**
   * What the base's rules ask of a merge beyond its checks (its rulesets' pull request rule, its branch protection's
   * reviews): neither where GitHub won't say, as the hub reads unreadable rules.
   */
  rules(service: Service, team: string, repo: string, base: string): Promise<BaseRules>;
  /** GitHub's own answer on the PR's reviews (`reviewDecision`): undefined where its base requires none. */
  reviewDecision(service: Service, team: string, repo: string, number: number): Promise<string | undefined | Unsupported>;
  /** The commit the branch `ref` is at. */
  branchSha(service: Service, team: string, repo: string, ref: string): Promise<string>;
  /** The branch `ref`'s newest `count` commits, newest first (GitHub's commit list). */
  recentCommits(service: Service, team: string, repo: string, ref: string, count: number): Promise<string[]>;
  /** The repo's newest 100 pull requests, open or not, the one that changed last first; none when the host doesn't list its pushes. `more`: there may be others. */
  recentPulls(service: Service, team: string, repo: string): Promise<{ pulls: PullTimes[]; more: boolean }>;
  /** `head`'s merge base with `from` and its commits since, oldest first; undefined when GitHub doesn't list them all. */
  range(service: Service, team: string, repo: string, from: string, head: string): Promise<{ base: string; commits: string[] } | undefined>;
  /** Whether `sha` has `ancestor` in it: their merge base is `ancestor`, however many commits `sha` adds on it. */
  contains(service: Service, team: string, repo: string, ancestor: string, sha: string): Promise<boolean>;
  /** A commit's tree and parents, in order (a merge commit's first is the branch it merged into; the hub's `commit`). */
  commit(service: Service, team: string, repo: string, sha: string): Promise<{ tree: string; parents: string[] }>;
  /** The commit `sha`'s own diff, against its first parent. */
  commitDiff(service: Service, team: string, repo: string, sha: string): Promise<string>;
  /** Reads the repo itself: a step with nothing else to ask GitHub still finds whether it answers for the repo. */
  reach(service: Service, team: string, repo: string): Promise<void>;
  /**
   * The file `path` on the branch `ref`: its text, or why it isn't read (over `maxBytes`, not a file); undefined when the
   * branch has none.
   */
  file(service: Service, team: string, repo: string, path: string, ref: string, maxBytes: number): Promise<RepoFile | undefined>;
  /** The paths the PR adds, by GitHub's list of its files (up to 3,000, as the hub reads them). */
  addedFiles(service: Service, team: string, repo: string, number: number): Promise<string[]>;
  /**
   * The PR's files as GitHub lists them, each with its diff's hunks where GitHub gives them (the hub's `pullFiles`);
   * undefined past the 3,000 GitHub lists at most, as the list is cut there.
   */
  pullFiles(service: Service, team: string, repo: string, number: number): Promise<MergeFile[] | undefined>;
  /** The names of the files in the directory `dir` on the branch `ref`; none when it has no such directory. */
  fileNames(service: Service, team: string, repo: string, dir: string, ref: string): Promise<string[]>;
  /**
   * Merges the PR pinned to `sha` by `method`, with `message` (a squash's title and body, a merge commit's body):
   * the commit it put on the base. `checkedBase`: the base and its commit the head was checked on, which a host other
   * than GitHub pins too. Such a host's refusal is a `MergeRefused`.
   */
  merge(service: Service, team: string, repo: string, number: number, sha: string, method: MergeMethod, message?: { title: string; body: string }, checkedBase?: CheckedBase): Promise<string>;
  /**
   * What a merge asked for at `sha` on `checkedBase` came to, read from the host in full: undefined while it isn't
   * known to have merged. Absent on GitHub, whose answer to the merge is enough (fleetd/hub/train/host_rules `readsMergeBack`).
   */
  landed?(service: Service, team: string, repo: string, number: number, sha: string, checkedBase: CheckedBase): Promise<MergeOutcome | undefined>;
  /** Creates the branch `branch` at `sha`; deletes it (none there counts as deleted). The batch's scratch branch. */
  createBranch(service: Service, team: string, repo: string, branch: string, sha: string): Promise<void | Unsupported>;
  /** For a direct change, only drop a temporary ref still at the supplied commit. */
  deleteBranch(service: Service, team: string, repo: string, branch: string, before?: string): Promise<void>;
  /** Merges `sha` into `branch` on GitHub, a merge commit with `message`. */
  mergeInto(service: Service, team: string, repo: string, branch: string, sha: string, message: string): Promise<BranchMerge | Unsupported>;
  /** Opens a PR from `head` into `base`: its number. */
  openPull(service: Service, team: string, repo: string, head: string, base: string, title: string, body: string, draft?: boolean): Promise<number>;
  reopen(service: Service, team: string, repo: string, number: number, comment: string): Promise<void>;
  /** Comments `comment` on the PR, and closes it. */
  close(service: Service, team: string, repo: string, number: number, comment: string): Promise<void>;
  /** Re-runs Actions job `job` on its own; re-runs every job of finished workflow run `run`, as a new attempt. */
  rerunJob(service: Service, team: string, repo: string, job: number): Promise<void | Unsupported>;
  rerunRun(service: Service, team: string, repo: string, run: number): Promise<void | Unsupported>;
  /** Cancels workflow run `run`; one that has ended already counts as cancelled. */
  cancelRun(service: Service, team: string, repo: string, run: number): Promise<void | Unsupported>;
  /** Workflow run `run` at its latest attempt: whether it finished, and when it last changed. */
  workflowRun(service: Service, team: string, repo: string, run: number): Promise<{ status?: string | null; updated_at?: string | null } | Unsupported>;
  /** The log of Actions job `job`, as text: never logged. `log`: the host's own name for it, where that isn't its number. */
  jobLog(service: Service, team: string, repo: string, job: number, log?: string | number): Promise<string | Unsupported>;
  /**
   * Each workflow file in `.github/workflows` at `ref`, by path, with its text; none without the directory. One the
   * train doesn't read (past its limits) has `UNREAD_WORKFLOW` as its text.
   */
  workflowFiles(service: Service, team: string, repo: string, ref: string): Promise<[string, string][]>;
  /**
   * The workflow files switched off in the repo's Actions settings, and whether a rule of `base` waits for a run no
   * required check names: an organization's required workflow, a code scan, or Code Quality where the repo has it on.
   */
  ciRules(service: Service, team: string, repo: string, base: string): Promise<CiRules>;
  /** The workflow runs on commit `sha`. */
  headRuns(service: Service, team: string, repo: string, sha: string): Promise<HeadRun[]>;
  /** The newest 100 pushes to `branch`, or to all of the repo's, newest first: each one's commit, branch, when, and the head before it (none: it made the branch); none when the host doesn't list them. `more`: the page was full, so older ones may be missing. */
  pushes(service: Service, team: string, repo: string, branch?: string): Promise<{ pushes: { sha: string; at: number; branch: string; before?: string }[]; more: boolean }>;
  /** The push that made `sha` the head of `branch`: when, and the head before it (none: it made the branch); undefined when GitHub doesn't list it. */
  headPush(service: Service, team: string, repo: string, branch: string, sha: string): Promise<{ at: number; before?: string } | undefined>;
  /**
   * The files a push of `sha` over `before` changed, or with no `before` (it made its branch) those since the parent of
   * its first commit over `base`; undefined when GitHub may not list them all.
   */
  pushedFiles(service: Service, team: string, repo: string, base: string, sha: string, before?: string): Promise<string[] | undefined>;
  /** What happened to PR `n` since `sinceMs`, by GitHub's names of its events (`labeled`, `reopened`…), each with its time; undefined past 3,000 of them. */
  pullEvents(service: Service, team: string, repo: string, n: number, sinceMs: number): Promise<[string, number][] | undefined>;
  /** Who most recently put the `hold` label on PR `n`, when GitHub's issue events name an actor. */
  holdActor(service: Service, team: string, repo: string, n: number): Promise<string | undefined>;
  /** Issue comments on PR `n` updated since `sinceMs`, with body and creation timestamp in epoch ms (`HeldComment`). */
  issueComments(service: Service, team: string, repo: string, n: number, sinceMs: number): Promise<{ atMs: number; body: string }[]>;
  /** Creates the repo's label `name` (one it has counts as created); puts it on PR `n`; takes it off (none on, done). */
  createLabel(service: Service, team: string, repo: string, name: string, color: string, description: string): Promise<void>;
  addLabel(service: Service, team: string, repo: string, n: number, name: string): Promise<void>;
  removeLabel(service: Service, team: string, repo: string, n: number, name: string): Promise<void>;
  /** The open PRs that carry the label `name`. */
  labelledPulls(service: Service, team: string, repo: string, name: string): Promise<number[]>;
  /** The repo's open PRs, newest first (one page): the writers' ready PRs among them go on the train (./ready.ts). */
  openPulls(service: Service, team: string, repo: string): Promise<Pull[]>;
  /** The repo's PRs, open or closed, whose head is its branch `branch`, newest first (one page; ./restack.ts). */
  pullsFrom(service: Service, team: string, repo: string, branch: string): Promise<Pull[]>;
  /** Points PR `number` at the base branch `base` (`PATCH /repos/{repo}/pulls/{n}`; ./restack.ts). */
  retarget(service: Service, team: string, repo: string, number: number, base: string): Promise<void>;
  /** Sets PR `number`'s description to `body` (`PATCH /repos/{repo}/pulls/{n}`; the check on screens' line, ./screens.ts). */
  editBody(service: Service, team: string, repo: string, number: number, body: string): Promise<void>;
};

/** With no GitHub client given: GitHub is never reached, and says so. */
const unserved = async (): Promise<never> => {
  throw new Error("no GitHub client is given");
};
export const NO_GITHUB: TrainGithub = { pull: unserved, diff: unserved, checks: unserved, rebase: unserved, status: unserved, comment: unserved, people: unserved, required: unserved, rules: unserved, reviewDecision: unserved, branchSha: unserved, recentCommits: unserved, recentPulls: unserved, range: unserved, contains: unserved, commit: unserved, commitDiff: unserved, reach: unserved, file: unserved, addedFiles: unserved, pullFiles: unserved, fileNames: unserved, merge: unserved, createBranch: unserved, deleteBranch: unserved, mergeInto: unserved, openPull: unserved, close: unserved, reopen: unserved, rerunJob: unserved, rerunRun: unserved, cancelRun: unserved, workflowRun: unserved, jobLog: unserved, workflowFiles: unserved, ciRules: unserved, headRuns: unserved, pushes: unserved, headPush: unserved, pushedFiles: unserved, pullEvents: unserved, holdActor: unserved, issueComments: unserved, createLabel: unserved, addLabel: unserved, removeLabel: unserved, labelledPulls: unserved, openPulls: unserved, pullsFrom: unserved, retarget: unserved, editBody: unserved };

/** A review task as the gate starts it (kind "review"); `profile`, a review panel's lane's, else the default. */
export type ReviewSpawn = {
  projectRef: ProjectRef;
  workstreamId: string;
  taskId?: string;
  title: string;
  prompt: string;
  pr: string;
  profile?: string;
  chip?: ModelChip;
  chips?: ModelChip[];
  /** A check on screens (./screens.ts): a QA review that tries the order's user steps on the PR's app. */
  screens?: TaskScreens;
};

/**
 * The review tasks the gate starts, messages and stops: the tasks area's (src/tasks/): starting (`starts(service)`,
 * `create` then `start`) and stopping (`cancel`, which waits on the task's machine: never called in a transaction).
 * A message to a task goes as a lead's `message_agent` does: held, sent to its run under way, or the ended task
 * started again with it.
 */
export type ReviewTasks = {
  spawn(service: Service, team: string, spawn: ReviewSpawn): Promise<TaskView>;
  /**
   * Makes a review task queued in the caller's transaction, refused as a start is (its order's starter has no Claude);
   * the task queue starts it once that transaction commits (src/tasks/tasks.ts `add`, `retryDue`). A review panel's
   * lanes are made this way, with their rows (./panel.ts).
   */
  create(tx: Tx, clock: Clock, spawn: ReviewSpawn): Promise<TaskView>;
  /** Start a committed assignment now, in parallel with its peers. The durable queue backs this up. */
  start(service: Service, team: string, taskId: string): Promise<void>;
  message(service: Service, team: string, projectRef: ProjectRef, taskId: string, text: string): Promise<void>;
  cancel(service: Service, team: string, projectRef: ProjectRef, taskId: string, reason: string): Promise<void>;
};

export async function staleWait(tx: Tx, run: Run, service: Service): Promise<boolean> {
  if (!run.pending || run.pending.kind === "dispute") return false;
  for (const slot of run.slots) {
    if (waiting(slot) && slot.taskId && !(await HOST.task(tx, slot.taskId, service))?.signedOut) return true;
  }
  return false;
}

export async function queueMessage(tx: Tx, clock: Clock, projectRef: ProjectRef, taskId: string, text: string, change?: Change) {
  if (change) {
    const writer = await locked(tx, numberAfter("T", taskId) ?? 0);
    if (!writer || writer.kind !== "write" || writer.taskId !== taskId || writer.workstreamId !== change.workstreamId ||
        (writer.state === "running" && !writer.threadRef) || await closedOrder(tx, writer)) {
      throw new ToolError("invalid", "The original writer is no longer available on this order.");
    }
  }
  const original = change?.taskId === taskId && !("writerAfter" in change);
  const sent = await messageTask(tx, clock, projectRef, taskId, text, original ? undefined : "train");
  if (sent.how === "running" && sent.task.threadRef) {
    const request = requestId(sent.task, change ? ["review", change.changeId, randomUUID()] : ["msg", randomUUID()]);
    await send({ tx, clock }, sent.task.threadRef, text, request);
    return { start: false, request };
  }
  return { start: sent.how === "starts" };
}

export const REVIEW_TASKS: ReviewTasks = {
  async spawn(service, team, s) {
    // The instance's own starts (src/tasks/launch.ts): on a linked machine the reviewer launches now.
    const tasks = starts(service);
    // The PR's repo among the bot's: a repo added to it (not its own folder) is where its reviewer's worktree is made,
    // at the PR's head, as a writer's is; with none named it would run in the bot's own folder, with no PR to read.
    const prRepo = parsePrUrl(s.pr)?.repo.toLowerCase();
    const repoId = prRepo === undefined ? undefined : await service.db.transaction(team, async (tx) => (await repos.of(tx, s.projectRef)).find((r) => r.repoKey?.toLowerCase() === repoKeyOf(prRepo))?.repoId);
    const made = await tasks.create(team, { projectRef: s.projectRef, workstreamId: s.workstreamId, title: s.title, kind: "review", prompt: s.prompt, pr: s.pr, chip: s.chip, ...(s.profile !== undefined ? { profile: s.profile } : {}), ...(s.screens !== undefined ? { screens: s.screens, qa: true } : {}), ...(repoId !== undefined ? { repoId } : {}) });
    const t = (await tasks.start(team, made.taskId)) ?? made;
    return { taskId: t.taskId, projectRef: t.projectRef, workstreamId: t.workstreamId, kind: t.kind, state: t.state, ...(t.result?.tail !== undefined ? { resultTail: t.result.tail } : {}) };
  },
  async start(service, team, taskId) {
    await starts(service).start(team, taskId);
  },
  async create(tx, clock, s) {
    const { assigned } = await requireReviewOrders(tx, s.projectRef, s);
    const chips = s.chips ?? assigned;
    if (chips.length) {
      const why = s.chip ? chipMismatch(chips, s.chip) : "Choose one of the person's model chips.";
      if (why) throw new ToolError("invalid", `Reviewer not assigned: ${why}`);
    }
    const prRepo = parsePrUrl(s.pr)?.repo.toLowerCase();
    const repoId = prRepo === undefined ? undefined : (await repos.of(tx, s.projectRef)).find((r) => r.repoKey?.toLowerCase() === repoKeyOf(prRepo))?.repoId;
    const t = await addTask(tx, clock, {
      projectRef: s.projectRef,
      workstreamId: s.workstreamId,
      title: s.title,
      kind: "review",
      prompt: s.prompt,
      pr: s.pr,
      chip: chips.length ? s.chip : undefined,
      ...(s.profile !== undefined ? { profile: s.profile } : {}),
      ...(s.screens !== undefined ? { screens: s.screens, qa: true } : {}),
      ...(repoId !== undefined ? { repoId } : {}),
    });
    // The queue tries it as soon as this commits.
    await retryDue(tx);
    return { taskId: t.taskId, projectRef: t.projectRef, workstreamId: t.workstreamId, kind: t.kind, state: t.state, pr: s.pr };
  },
  // As a lead's message_agent (src/tasks/tasks.ts `message`): held for the task, sent at once to a run under way, and
  // an ended writer started again with it, so a PR's blocking findings reach its writer, which pushes the fix.
  async message(service, team, projectRef, taskId, text) {
    const { start } = await service.db.transaction(team, (tx) => queueMessage(tx, service.clock, projectRef, taskId, text));
    // An ended task goes on with them: started now, or by the queue's next try if this start doesn't.
    if (start) await starts(service).start(team, taskId).catch((e: unknown) => console.warn(`train: ${taskId} not started now, the queue's next try starts it: ${e instanceof Error ? e.message : String(e)}`));
  },
  async cancel(service, team, projectRef, taskId, reason) {
    try {
      await cancel(service, team, { projectRef, by: "the train" }, taskId, reason);
    } catch (error) {
      // One that ended meanwhile is stopped already.
      if (error instanceof ToolError && error.code === "invalid") return;
      throw error;
    }
  },
};
