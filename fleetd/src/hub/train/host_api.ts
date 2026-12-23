// What the hub asks of a git host, whichever it is: `HostApi`, the one interface the train, reviews, CI waits,
// watchers, landings and adding a repo call. GitHub's implementation is `TrainGitHub` (github.ts), the only one today,
// and no other file asks a host a raw question (test/host_api.test.ts).
//
// Its shapes are fleetd's own, kept in the words GitHub's API gave them: another host's implementation fills them in.
// What a host can't do it says in the answer, `{ kind: "unsupported" }`: never an invented success, an empty log or a
// check that didn't run. `supported` turns that answer into the error a failed call throws, so a caller holds, tries
// later or hands over as for any failure, and nothing merges or passes on it. An empty list isn't that: it says the host
// has none (a host with no commit statuses, only checks), and a check the base requires stays missing. A method whose type
// has no such answer is one the train can't go without: a host throws a `GhError` while it can't give it.
//
// Issues as orders stay GitHub's alone (issues/github.ts, on github.ts `GitHubIssueReads`).
import type { ProjectInspect } from "../../shared/contracts.ts";
import type { GhRepos, RepoFacts } from "../../shared/sessions.ts";
import type { RepoCreateCall } from "../projects/repo_create_rules.ts";
import type { PersonFinding } from "../reviews/people_rules.ts";
import type { Check, Deployment, Head, Status } from "../watchers/rules.ts";
import type { GhRunner } from "./gh.ts";
import {
  type BaseConfig,
  type BranchMerge,
  type BranchUpdate,
  type CheckRun,
  type CommitStatus,
  GhError,
  type MergedPull,
  type MergeMethod,
  type MergeOutcome,
  type OpenPull,
  type Pull,
  type ReadRequirements,
  type RunJob,
  type ShaRun,
  type Sleep,
  TrainGitHub,
  type WorkflowRun,
} from "./github.ts";
import type { MergeFile } from "./merge_rules.ts";
import type { Version } from "./reverts.ts";
import type { FreshLike } from "./seams.ts";
import type { UpToDate } from "./up_to_date.ts";

/** The host has no way to do it, now or later: nothing was asked and nothing changed. */
export type Unsupported = { kind: "unsupported" };
export const UNSUPPORTED: Unsupported = { kind: "unsupported" };

const isUnsupported = (answer: unknown): answer is Unsupported => (answer as Unsupported | null | undefined)?.kind === "unsupported";

/** `answer`, or the error of a failed call when the host can't do `what` ("merge a commit into a branch"). */
export function supported<T>(answer: T, what: string): Exclude<T, Unsupported> {
  if (isUnsupported(answer)) throw GhError.failed(`the repo's git host can't ${what}`);
  return answer as Exclude<T, Unsupported>;
}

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
  /** What happened to PR `n` since `sinceMs` (`labeled`, `reopened`…); undefined when the host may not list it all. */
  pullEvents(repo: string, n: number, sinceMs: number): Promise<string[] | undefined>;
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
   * holds the PR. A host that can't say whether a required approval was given is unsupported, never undefined.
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
  /** Runs `job` again and the jobs that need it, and nothing else of its run. */
  rerunJob(repo: string, job: number): Promise<void | Unsupported>;
  rerunFailedJobs(repo: string, run: number): Promise<void | Unsupported>;
  rerunRun(repo: string, run: number): Promise<void | Unsupported>;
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
   * train lands it on the base as it is.
   */
  merge(repo: string, n: number, sha: string, message?: [string, string], method?: MergeMethod, checkedBase?: CheckedBase): Promise<MergeOutcome>;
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
export type Hosts = { readonly github: HostApi };

/** A part's own readers of the hosts: `gh` GitHub's calls, `fresh` where it says whether GitHub answers. */
export const hostReaders = (gh: GhRunner, fresh: FreshLike, now: () => number, sleep: Sleep): { readonly github: TrainGitHub } => ({
  github: new TrainGitHub(gh, fresh, now, sleep),
});

/** The host `repo` is on. */
export function hostApi(hosts: Hosts, _repo: string): HostApi {
  return hosts.github;
}
