// What the hub asks of a git host, whichever it is: `HostApi`, the one interface the train, reviews, CI waits,
// watchers, landings and adding a repo call. GitHub's implementation is `TrainGitHub` (github.ts), GitCafe's and Origin's
// are fleetd/src/hosts/, and no other file asks a host a raw question (test/host_api.test.ts). It is pure, so a server
// without a hub imports it too (docs/CONTRIBUTING.md "The package"); hub/train/host_api.ts makes the hub's own readers.
//
// Its shapes are fleetd's own, kept in the words GitHub's API gave them: another host's implementation fills them in.
// What a host can't do it says in the answer, `{ kind: "unsupported" }`: never an invented success, an empty log or a
// check that didn't run. `supported` turns that answer into the error a failed call throws, so a caller holds, tries
// later or hands over as for any failure, and nothing merges or passes on it. An empty list isn't that: it says the host
// has none (a host with no commit statuses, only checks), and a check the base requires stays missing. A method whose type
// has no such answer is one the train can't go without: a host throws a `GhError` while it can't give it.
//
// Issues as orders stay GitHub's alone (issues/github.ts, on github.ts `GitHubIssueReads`).
import { hostOf } from "../../shared/git_host.ts";
import type { CiInfo, ProjectInspect } from "../../shared/contracts.ts";
import type { GhRepos, RepoFacts } from "../../shared/sessions.ts";
import type { RepoCreateCall } from "../projects/repo_create_rules.ts";
import type { PersonFinding } from "../reviews/people_rules.ts";
import type { Check, Deployment, Head, Status } from "../watchers/rules.ts";
import type { MergedPull } from "../work/landing_rules.ts";
import type { CheckRun, CommitStatus } from "./checks.ts";
import type { HeldComment } from "./held_rules.ts";
import type { MergeFile } from "./merge_rules.ts";

/** The host has no way to do it, now or later: nothing was asked and nothing changed. */
export type Unsupported = { kind: "unsupported" };
export const UNSUPPORTED: Unsupported = { kind: "unsupported" };

const isUnsupported = (answer: unknown): answer is Unsupported => (answer as Unsupported | null | undefined)?.kind === "unsupported";

/** `answer`, or the error of a failed call when the host can't do `what` ("merge a commit into a branch"). */
export function supported<T>(answer: T, what: string): Exclude<T, Unsupported> {
  if (isUnsupported(answer)) throw GhError.failed(`the repo's git host can't ${what}`);
  return answer as Exclude<T, Unsupported>;
}

// ---- What a host answers, in fleetd's own shapes. ----

export type GhErrorKind = "auth" | "missing" | "failed" | "unavailable";

export class GhError extends Error {
  constructor(
    readonly kind: GhErrorKind,
    message: string,
    /** GitHub's rate limit is used up until then: unavailable, and nothing is wrong with what was asked. */
    readonly resetMs?: number,
    /** What the host answered, when it did answer: its status and its own words. */
    readonly answer?: { status: number; message: string },
  ) {
    super(message);
    this.name = "GhError";
  }

  static failed(message: string): GhError {
    return new GhError("failed", message);
  }
}

export type PullHead = { ref: string; sha: string; repo?: { full_name: string } | null };
export type Label = { name: string };

export type Pull = {
  node_id?: string;
  number: number;
  title: string;
  state: string;
  /** Absent from a PR list, which has `merged_at` only. */
  merged: boolean;
  merged_at?: string | null;
  created_at?: string | null;
  closed_at?: string | null;
  merge_commit_sha?: string | null;
  body?: string | null;
  head: PullHead;
  base: { ref: string; sha?: string; repo?: { default_branch?: string } };
  labels: Label[];
  /** A draft waits on the train until it is marked ready. */
  draft: boolean;
  /** Who merged it: only a PR's detail says. */
  merged_by?: { login: string; type?: string } | null;
  /** Whether it merges cleanly into its base: only a PR's detail says, and null while GitHub still works it out. */
  mergeable?: boolean | null;
  /** GitHub's word for it: `dirty` when it conflicts, `unknown` while GitHub still works it out. */
  mergeable_state?: string | null;
  /** Whether GitHub can rebase it onto its base: false for a branch with merge commits in it, null while it works it out. */
  rebaseable?: boolean | null;
  /** Lines added/deleted in the PR diff; only a PR's detail says. */
  additions?: number;
  deletions?: number;
};

/** A PR's head, and when it opened, closed and last changed, as a PR and a PR list both tell them. */
export type PullTimes = Pick<Pull, "number" | "head" | "draft" | "created_at"> & { closed_at?: string | null; updated_at?: string | null };

/** The label that keeps a PR off the train until someone takes it off. */
export const HOLD_LABEL = "hold";

export const labelled = (pull: Pull, name: string) => pull.labels.some((l) => l.name.toLowerCase() === name.toLowerCase());
export const held = (pull: Pull) => labelled(pull, HOLD_LABEL);

/** An open PR as the list answers it. */
export type OpenPull = { number: number; draft: boolean; head: PullHead; title: string; body: string; labels: string[] };

export type WorkflowRun = {
  id: number;
  workflow_id: number;
  name?: string | null;
  path?: string | null;
  head_sha: string;
  /** `queued`, `in_progress`, `completed`...; the runs list reads only finished ones. */
  status?: string | null;
  conclusion?: string | null;
  html_url: string;
  updated_at?: string | null;
};

export type RunJob = { name: string; conclusion?: string | null };

/** A workflow run on a commit; one that a rule of the organization requires has `required_workflows` in its `workflow_url`. */
export type ShaRun = {
  id: number;
  event: string;
  workflow_id?: number;
  head_branch?: string;
  path?: string;
  workflow_url?: string;
  status?: string;
  conclusion?: string | null;
  created_at?: string;
};

/** `unclear`: the host may still have taken the merge, or take it yet (`HostMerge.landed`). */
export type MergeOutcome = { kind: "merged"; sha: string } | { kind: "refused"; status: number; message: string; unclear?: true };
/** What `gh pr update-branch --rebase` did to a PR's branch. */
export type BranchUpdate = "current" | "rebased" | "conflict";
/** What merging a PR's head into the train's batch branch on GitHub did. */
export type BranchMerge = { kind: "merged"; sha: string } | { kind: "nothing" } | { kind: "conflict" };

/** How GitHub merges a PR. */
export type MergeMethod = "squash" | "rebase" | "merge";

/** Where a base requires up-to-date branches: the repo's rulesets that do, an organization's that do, classic protection. */
export type UpToDate = { rulesets: number[]; orgRulesets: number[]; classic: boolean };

/** What a base's `RUN_RULES` wait for: the workflow files, each with its own repo's id, the scanning tools and Code Quality's analysis, `off` where the repo hasn't enabled it; `ruled`: any it waits for. */
export type Gates = { ruled: boolean; runs: { path: string; repository_id?: number }[]; scans: string[]; quality?: "on" | "off" };

/** What a base's rules ask of a merge beyond its checks. */
export type BaseRules = {
  /** An approving review is required: a count of them, or the code owners'. */
  approval: boolean;
  /** A push to an approved PR may drop its approval. */
  dismissStale: boolean;
  /** How the train merges: a squash where the repo allows one, else a rebase, else a merge commit. */
  method: MergeMethod;
  /** What couldn't be read, each with why: what the train did before it read these rules stands in. */
  unread: string[];
  /** Where the base requires branches to be up to date (up_to_date.ts); absent where it wasn't read. */
  upToDate?: UpToDate;
  /** Whether the hub's GitHub access administers the repo, and so may edit its rules. */
  admin?: boolean;
};

/**
 * A base's CI config, its rules and its gates (`gatesFromAnswers`). `requiredComplete`: whether `requiredChecks` are all
 * it requires. The names only ever add checks to wait for; whatever waits for less (a merge on the review alone, runs
 * left out) needs the whole list.
 */
export type BaseConfig = CiInfo & { requiredComplete: boolean; rules: BaseRules; disabled?: string[]; gates?: Gates };

/**
 * What a base requires, each source by its own last good read, one never read left out: the repo's workflows, the
 * checks its classic protection names and what its rulesets wait for.
 */
export type ReadRequirements = { workflows?: string[]; classicChecks?: string[]; ruleChecks?: string[]; gates?: Gates };

/** How many of a file's earlier changes on the base are looked at, besides its newest. */
export const DEPTH = 10;
/** A file as one change on the base left it; `blob` undefined where the change deleted it. */
export type Version = { commit: string; subject: string; at: number; blob?: string };

export const isSha = (s: string) => (s.length === 40 || s.length === 64) && /^[0-9a-f]+$/.test(s);

// ---- The interface. ----

/** A file as a comparison or a commit changed it; `blob` absent where the host names none. */
export type ChangedFile = { path: string; previous?: string; blob?: string; status: string };

/** `head` against its merge base with `base`: `base`'s commit, when the merge base was committed, and the files. */
export type Comparison = { base: string; mergeBaseAt: number; files: ChangedFile[] };

/** Where a branch stands: its newest commit (absent when the host gave none), that commit's checks and statuses. */
export type BranchState = { branch: string; head?: Head; checks: Check[]; statuses: Status[] };

/** A repo made, or the host's refusal: its status and its own words. */
export type RepoMade = { kind: "created"; repo: string; url: string } | { kind: "refused"; status: number; said: string };

/** The base branch a merge was tested on, and where it stood. */
export type CheckedBase = { ref: string; sha: string };

/** Pull requests: their state, text, labels and comments. */
export type HostPulls = {
  pull(repo: string, n: number): Promise<Pull>;
  /** Opens a PR from `head` into `base`, or, when one is already open, retitles it. Its number. */
  openPull(repo: string, head: string, base: string, title: string, body: string, draft: boolean): Promise<number>;
  /** The open PR whose head is `branch` of `repo`, if any. */
  openPullFor(repo: string, branch: string): Promise<number | undefined>;
  /** PRs whose head is `branch` of `repo`, in `state` (`open`, `closed`, `all`), newest first. */
  pullsFor(repo: string, branch: string, state: string): Promise<Pull[]>;
  /** The repo's open PRs, newest first (one page). */
  openPulls(repo: string): Promise<OpenPull[]>;
  /** The repo's newest 100 PRs, open or not, the one that changed last first; none when the host doesn't list its pushes. `more`: there may be others. */
  recentPulls(repo: string): Promise<{ pulls: PullTimes[]; more: boolean }>;
  /** Changes the PR's `title`, `body`, `base` or `state`. */
  editPull(repo: string, n: number, fields: [string, string][]): Promise<void>;
  /** Comments with why, then closes it. `once`: no comment when the PR already has that one. */
  close(repo: string, n: number, comment: string, once?: boolean): Promise<void>;
  reopen(repo: string, n: number, comment: string): Promise<void>;
  /** What closed PR `n` when the host did it itself for a landed PR or commit; undefined for a close by someone, the only kind on a host that closes none itself. */
  closedBy(repo: string, n: number): Promise<string | undefined>;
  /** Comments on the PR, marked as the train's, unless one of its comments says that already. */
  commentOnce(repo: string, n: number, comment: string): Promise<void>;
  createLabel(repo: string, name: string, color: string, description: string): Promise<void>;
  addLabel(repo: string, n: number, name: string): Promise<void>;
  removeLabel(repo: string, n: number, name: string): Promise<void>;
  /** The repo's open PRs that carry the label `name` (one page). */
  labelledPulls(repo: string, name: string): Promise<number[]>;
  /** What happened to PR `n` since `sinceMs` (`labeled`, `reopened`…), each with its time; undefined when the host may not list it all. */
  pullEvents(repo: string, n: number, sinceMs: number): Promise<[string, number][] | undefined>;
  /** Who last added label `name` to PR `n`, when the host reports it; undefined otherwise. */
  labelActor?(repo: string, n: number, name: string): Promise<string | undefined>;
  /** Issue/PR comments posted on PR `n` at or after `sinceMs`; undefined when the host cannot list them. */
  pullComments?(repo: string, n: number, sinceMs: number): Promise<HeldComment[] | undefined>;
  /** The paths a PR adds. */
  addedFiles(repo: string, n: number): Promise<string[]>;
  /** A PR's files, each with its diff's hunks where the host gives them; undefined when it may not list them all. */
  pullFiles(repo: string, n: number): Promise<MergeFile[] | undefined>;
};

/**
 * A review comment's id. It is kept across restarts, so it is the host's own, or made from it alone. The column it is
 * kept in turns a text that reads as a number into one, so a host whose ids may look like that marks them (`c-0123`).
 */
export type CommentId = number | string;

/** What people say on a pull request, and the review comment fleetd posts there. */
export type HostReviews = {
  /**
   * `APPROVED`, `REVIEW_REQUIRED` or `CHANGES_REQUESTED`; undefined where the base requires no review or another rule
   * holds the PR. A host that can't say whether a required approval was given is unsupported, never undefined. Where
   * the train may merge what the host lets through (host_rules.ts `provesApproval`), `APPROVED` is said only of an
   * approval known to be by someone other than who ordered the work.
   */
  reviewDecision(repo: string, n: number): Promise<string | undefined | Unsupported>;
  /**
   * Each PR's findings by people that still stand: requests for changes and unresolved threads. They hold a PR, and a
   * PR whose findings aren't read goes on without them, so every host must answer this one.
   */
  people(repo: string, numbers: number[]): Promise<Map<number, PersonFinding[]>>;
  /** Posts the review's comment on PR `n`: its id. */
  postReviewComment(repo: string, n: number, body: string): Promise<CommentId>;
  /** Reply on a person's review thread, where supported. The host supplies the id in its finding. */
  replyToReview?(repo: string, n: number, replyTo: string, body: string): Promise<void>;
  /** Edits that comment, on PR `n`; false when it is gone. */
  editReviewComment(repo: string, id: CommentId, body: string, n: number): Promise<boolean>;
};

/**
 * Checks on a commit, the runs behind them, and fleetd's own. Of two check runs or workflow runs the one with the larger
 * id is the newer: the train picks what counts by it. A host whose ids are texts gives numbers that keep that order and
 * come out the same after a restart, and refuses one it can't trace back to its own.
 */
export type HostChecks = {
  /**
   * The latest run of each check on `sha`. `base`: the branch whose rules say who may report a check, for a host whose
   * runs don't all come from its own CI; without one it leaves out what only those rules could vouch for.
   */
  checkRuns(repo: string, sha: string, base?: string): Promise<CheckRun[]>;
  allCheckRuns(repo: string, sha: string, base?: string): Promise<CheckRun[]>;
  /** GitHub's suites include workflows whose rerun jobs have yet to appear. */
  checkSuites?(repo: string, sha: string): Promise<unknown>;
  /** Every run of check `name` on `sha`, each attempt of its job too. */
  checkAttempts(repo: string, sha: string, name: string): Promise<CheckRun[]>;
  /** The newest commit status of each context on `sha`; none on a host whose check runs hold everything reported. */
  statuses(repo: string, sha: string): Promise<CommitStatus[]>;
  /** The workflow runs on commit `sha`; none on a host whose CI is checks alone. */
  shaRuns(repo: string, sha: string): Promise<ShaRun[]>;
  shaRunEvents(repo: string, sha: string): Promise<[number, string][]>;
  /** The finished runs on `base` that a schedule started, newest first. */
  scheduledRuns(repo: string, base: string): Promise<WorkflowRun[] | Unsupported>;
  workflowRun(repo: string, run: number): Promise<WorkflowRun | Unsupported>;
  runJobs(repo: string, run: number): Promise<RunJob[] | Unsupported>;
  /** The log of `job`, with terminal escapes. Never print it raw. */
  jobLog(repo: string, job: number | string): Promise<string | Unsupported>;
  /** Whether cancelled job `job` was cut off at its time limit, not stopped by someone or a newer push, on a host that re-runs jobs. */
  hitTimeLimit?(repo: string, job: number): Promise<boolean>;
  /** Runs `job` again and the jobs that need it, and nothing else of its run. */
  rerunJob(repo: string, job: number): Promise<void | Unsupported>;
  rerunFailedJobs(repo: string, run: number): Promise<void | Unsupported>;
  rerunRun(repo: string, run: number): Promise<void | Unsupported>;
  /** Stops the queued and running jobs of `run`; done when it has ended already. */
  cancelRun(repo: string, run: number): Promise<void | Unsupported>;
  /** Puts fleetd's own `fleetd/train` check on `sha`, passed. */
  postTrainStatus(repo: string, sha: string, description: string): Promise<void>;
};

/** What a base branch asks of a merge. */
export type HostRules = {
  /** The repo's workflows, the checks `branch` requires, its merge method and approvals. What can't be read is an error or named in `rules.unread`. */
  ciConfig(repo: string, branch: string, keep?: (read: ReadRequirements) => void): Promise<BaseConfig>;
  /** Turns off "require branches to be up to date" on `base`, where `u` says the repo itself requires it. */
  turnOffStrict(repo: string, base: string, u: UpToDate): Promise<void | Unsupported>;
};

/** Commits, branches and files. */
export type HostCode = {
  /** Where `branch` points now. */
  branchSha(repo: string, branch: string): Promise<string>;
  /** The same; undefined when it is gone. */
  branchTip(repo: string, branch: string): Promise<string | undefined>;
  matchingBranches(repo: string, prefix: string): Promise<string[]>;
  defaultBranch(repo: string): Promise<string>;
  /** `base`'s state (the default branch without one), for a watcher of its CI. */
  baseState(repo: string, base?: string): Promise<BranchState>;
  commit(repo: string, sha: string): Promise<{ tree: string; parents: string[] }>;
  contains(repo: string, ancestor: string, sha: string): Promise<boolean>;
  recentCommits(repo: string, branch: string, n: number): Promise<string[]>;
  commitsSince(repo: string, from: string, sha: string): Promise<{ commits: [string, string][]; total: number }>;
  /** The commits `sha` has on its merge base with `from`, oldest first, and that merge base; undefined when partial. */
  range(repo: string, from: string, sha: string): Promise<{ base: string; commits: string[] } | undefined>;
  /** The diff of `sha` against its merge base with the commit `from`. */
  diff(repo: string, from: string, sha: string): Promise<string>;
  patchId(repo: string, base: string, sha: string): Promise<string>;
  patchIdFrom(repo: string, from: string, sha: string): Promise<string>;
  commitPatchId(repo: string, sha: string): Promise<string>;
  /** `head` against its merge base with `base`: its files, and when that merge base was committed. */
  compare(repo: string, base: string, head: string): Promise<Comparison>;
  /** The files commit `sha` changed. */
  commitFiles(repo: string, sha: string): Promise<ChangedFile[]>;
  /** Each path's last changes on the commit `at`, newest first. */
  history(repo: string, at: string, paths: string[]): Promise<Version[][]>;
  /** The newest pushes to `branch`, or to all of the repo's, newest first: each one's commit, branch, when, and the commit before it; none when the host doesn't list them. `more`: older ones may be missing. */
  pushes(repo: string, branch?: string): Promise<{ pushes: { sha: string; at: number; branch: string; before?: string }[]; more: boolean }>;
  /** The push that made `sha` the head of `branch`; undefined when the host doesn't list it. */
  headPush(repo: string, branch: string, sha: string): Promise<{ at: number; before?: string } | undefined>;
  /** The files that differ between `before` and `sha`; undefined when the host may not list them all. */
  pushedFiles(repo: string, base: string, sha: string, before?: string): Promise<string[] | undefined>;
  file(repo: string, path: string, branch: string): Promise<string | undefined>;
  /** The file at commit `sha`: undefined when the commit has none, null when the host has no such commit. */
  reviewFile(repo: string, path: string, sha: string): Promise<string | undefined | null>;
  fileNames(repo: string, dir: string, branch: string): Promise<string[]>;
  /**
   * Each workflow file on `branch`, by path, with its text; none on a host that runs no such files. A PR may merge with
   * no CI on that word, so a host that runs them and can't read them throws.
   */
  workflowFiles(repo: string, branch: string): Promise<[string, string][]>;
};

/** Merging, and the branches the train makes to test a merge. */
export type HostMerge = {
  /**
   * Merges the PR pinned to `sha`: a head that moved is refused. `message`: the commit's title and body.
   * `checkedBase`: the base and its commit the head was tested on, for a host that can pin that too; absent where the
   * train lands it on the base as it is. A refusal that names a parent PR (host_rules.ts `parentFirst`) goes to the
   * lead; one with status `UNEXPECTED_LANDING` says something else landed than was checked, and stops the repo's line.
   */
  merge(repo: string, n: number, sha: string, message?: [string, string], method?: MergeMethod, checkedBase?: CheckedBase): Promise<MergeOutcome>;
  /**
   * What a merge asked for at `sha` on `checkedBase` came to, read from the host in full (host_rules.ts `landedAs`): the
   * head, the base branch, the base's commit it landed on, no parent. Undefined while it isn't known to have merged. Only
   * from a client whose merges are read back (host_rules.ts `readsMergeBack`).
   */
  landed?(repo: string, n: number, sha: string, checkedBase: CheckedBase): Promise<MergeOutcome | undefined>;
  squashMessage(repo: string, pull: Pull): Promise<[string, string]>;
  /** Brings the PR's branch up to date with its base, on the host: a rebase, or the base merged into it. */
  updateBranch(repo: string, n: number, rebase?: boolean): Promise<BranchUpdate | Unsupported>;
  createBranch(repo: string, branch: string, sha: string): Promise<void | Unsupported>;
  /** Merges `sha` into `branch` on the host, a merge commit with `message`. */
  mergeInto(repo: string, branch: string, sha: string, message: string): Promise<BranchMerge | Unsupported>;
  /** Deletes a branch of the train's own; one already gone counts as deleted. */
  deleteBranch(repo: string, branch: string): Promise<void>;
  /** The host's own revert of merged PR `n`, as a PR of its own with `body`. */
  revertPull(repo: string, n: number, body: string): Promise<{ number: number; url: string } | Unsupported>;
  /** Merged PRs, most recently updated first, back to `sinceMs`. */
  mergedPulls(repo: string, sinceMs: number): Promise<MergedPull[]>;
  /** The merged PRs a commit came from. */
  mergedPullsOf(repo: string, sha: string): Promise<MergedPull[]>;
};

/** Repos: looking at one before it is added, making one, and its deployments. */
export type HostRepos = {
  /** The account the host knows fleetd as; `why` when it didn't say, in its words where it gave any. */
  login(): Promise<{ login: string } | { why?: string }>;
  repoExists(repo: string): Promise<boolean>;
  /** The repos that login can add, most of them; `problem` when they can't be listed. */
  repoList(): Promise<GhRepos>;
  /** Makes `want`, with a first commit, as `login`. */
  createRepo(want: RepoCreateCall, login: string): Promise<RepoMade | Unsupported>;
  /** The host's view of a repo, `local` its checkout's own facts when there is one; `no_access` when it can't be seen. */
  inspectRepo(repo: string, local: RepoFacts | undefined): Promise<ProjectInspect | { kind: "no_access" }>;
  hasDeployments(repo: string): Promise<boolean>;
  /** Each environment's newest deployment and its latest status; none on a host without deployments. */
  deployments(repo: string): Promise<Deployment[]>;
};

/** How much may still be asked of the host. */
export type HostLimits = {
  /** When `repo`'s used-up budget resets; undefined while there is some. */
  limitedUntil(repo: string): number | undefined;
  /** `ms`, or longer while the budget for `repo` (any, without one) is low or used up. */
  spread(ms: number, repo?: string): number;
};

export type HostApi = HostPulls & HostReviews & HostChecks & HostRules & HostCode & HostMerge & HostRepos & HostLimits;

/** The hosts one part of the hub reads through, each with its own budget and kept answers there: the train has one. */
export type Hosts = { readonly github: HostApi; readonly gitcafe?: HostApi; readonly origin?: HostApi };

/** The host `repo` is on. Throws while fleetd isn't connected to it: no other host ever answers for it. */
export function hostApi(hosts: Hosts, repo: string): HostApi {
  const { id, name } = hostOf(repo);
  const host = hosts[id];
  if (!host) throw new GhError("missing", `fleetd isn't connected to ${name}`);
  return host;
}
