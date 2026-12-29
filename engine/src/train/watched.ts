// What the train's step calls after a merge, and what the watch's pass asks of GitHub (the hub's hub/train/watch.ts
// `watchMerge` and the `TrainGitHub` reads its watch, main CI and scheduled passes make). Its own file, importing
// no other area, so the step (./merge.ts) records a merge's watch without loading the watch's pass.
//
// What the hub runs in its loop per repo, and what does here: its pass reads the base's CI, the merged commits
// watched and the scheduled runs on every turn of the repo's loop. Here that is the job `train.watch` per repo
// (./watch.ts), one per repo by a `train_waits` row of kind `train_watch` naming the job that is the repo's, as the
// step's own; any other ends at once. It runs every WATCH_SECONDS while the repo has a train.
import type { Change } from "fleetd/contracts";
import type { MergedPull } from "fleetd/hub/work/landing_rules";
import type { CheckRun } from "fleetd/hub/train/checks";
import type { TrainSettings } from "fleetd/hub/train/settings";
import type { Clock } from "fleetd/shared/clock";
import type { RunJob, WorkflowRun } from "fleetd/hub/train/host_types";
import { addJob, type Service, type Tx } from "../area.ts";
import type { Unsupported } from "../github/unsupported.ts";
import type { RevertsGithub } from "./reverts.ts";
import type { VerifyGithub } from "./verify.ts";
import * as records from "./records.ts";

export const WATCH_JOB = "train.watch";
/** How often a repo's watch passes: the hub reads main CI at most once a minute (its main_ci.ts MAIN_CI_EVERY_MS). */
export const WATCH_SECONDS = 60;
const WATCH_WAIT = "train_watch";
export const watchKey = (repo: string) => `repo:${repo.toLowerCase()}`;

/** The repo's next pass is a new job; any older one ends when it finds it isn't the repo's. */
export async function scheduleWatch(tx: Tx, repo: string, atMs: number, inSeconds = 0): Promise<void> {
  const jobId = await addJob(tx, WATCH_JOB, { repo: repo.toLowerCase() }, inSeconds);
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${watchKey(repo)}, ${WATCH_WAIT}, ${repo.toLowerCase()}, ${jobId}, ${atMs}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`;
}

/**
 * Whether a chain's row (`key`, `kind` in `train_waits`) names a job that still exists. A job is deleted as it ends,
 * in the write that adds the next and names it, so a row naming a gone job is a chain that stopped: one whose step
 * left without adding its next (for example after losing its lease, leaving the train stalled).
 */
export async function chainAlive(tx: Tx, key: string, kind: string): Promise<boolean> {
  const found = await tx`select 1 from jobs where job_id = (
    select case when head ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then head::uuid end
    from train_waits where change_id = ${key} and kind = ${kind})`;
  return found.length > 0;
}

/** Adds the repo's watch pass unless it has one alive: every train repo's base is watched, merged into or not. */
export async function ensureWatch(tx: Tx, repo: string, atMs: number): Promise<void> {
  if (!(await chainAlive(tx, watchKey(repo), WATCH_WAIT))) await scheduleWatch(tx, repo, atMs);
}

/** Whether `jobId` is the repo's watch pass. */
export async function isWatch(tx: Tx, repo: string, jobId: string): Promise<boolean> {
  return (await tx`select 1 from train_waits where change_id = ${watchKey(repo)} and kind = ${WATCH_WAIT} and head = ${jobId}`).length > 0;
}

/** The repo has no train any more: its pass ends, and what it kept of the base goes. */
export async function endWatching(tx: Tx, repo: string, jobId: string): Promise<void> {
  await tx`delete from train_waits where change_id = ${watchKey(repo)} and kind = ${WATCH_WAIT} and head = ${jobId}`;
  await tx`delete from train_main_ci where repo = ${repo}`;
  await tx`delete from train_main_red where repo = ${repo}`;
  await tx`delete from train_scheduled_seen where repo = ${repo}`;
  await tx`delete from train_change_bases where repo = ${repo}`;
}

/** A commit's tree and parents, as GitHub gives them (`TrainGithub.commit`, read for one repo). */
export type CommitRead = (sha: string) => Promise<{ tree: string; parents: string[] }>;

/**
 * In "Test, then merge", right after GitHub merged `tested` (the head CI passed on) as `merged` (the hub's watch.ts
 * `landedUntested`): whether it landed a tree no CI ran on. The train checked that `checked`, the base then, was in the
 * tested head, but a person's merge to the base after that check and before the merge has GitHub squash onto the moved
 * base where it doesn't require branches up to date. Landed as tested when the merged commit's first parent is the
 * checked base (a squash or a merge commit onto it), or its tree is the tested head's (a rebase merge, whose parent is
 * the PR's own commit before it). Unread, it counts as untested: the watch then takes every check red on it as the
 * merge's, which on a tested merge costs no more than a re-run of a red check. Its watch (`watchMerged`'s `untested`)
 * does the rest, as for a "Merge, then verify" merge. Read with no transaction open.
 */
export async function landedUntested(read: CommitRead, repo: string, merged: string, checked: string, tested: string): Promise<boolean> {
  const short = (s: string) => s.slice(0, 12);
  try {
    const landed = await read(merged);
    if (landed.parents[0] === checked.toLowerCase()) return false;
    if (landed.tree === (await read(tested)).tree) return false;
    console.warn(
      `train: ${repo}@${short(merged)} landed on ${short(landed.parents[0] ?? "no parent")}, not on ${short(checked)}, the base its CI was checked against: a tree no CI ran on; its checks are watched as the merge's`,
    );
  } catch (error) {
    // GitHub not answering is no answer either: the merge is done, and its watch errs on the side of the merge's checks.
    console.warn(`train: the merged commit ${repo}@${short(merged)} not read to check it landed on ${short(checked)}; its checks are watched as the merge's: ${(error as Error).message}`);
  }
  return true;
}

/**
 * After a merge onto its base as `sha`, in the step's transaction that records it: the merged commit's checks are
 * watched from now on (the hub's `watchMerge`), its base read by the watch's first pass. `untested`: it landed a tree
 * no CI ran on, watched as one in "Merge, then verify" is (./watch.ts). A second merge of the same commit changes
 * nothing; a repo with no train watches nothing.
 */
export async function watchMerged(tx: Tx, clock: Clock, change: Pick<Change, "repo" | "prUrl">, sha: string, untested = false): Promise<void> {
  const train = await records.train(tx, change.repo);
  if (!train) return;
  await tx`insert into train_watches (repo, sha, base, machine_id, project_id, pr_url, since_ms, untested)
    values (${train.repo}, ${sha.toLowerCase()}, '', ${train.projectRef.machineId}, ${train.projectRef.projectId}, ${change.prUrl}, ${clock.now()}, ${untested ? 1 : 0})
    on conflict do nothing`;
  await ensureWatch(tx, train.repo, clock.now());
}

/** Who merged a PR: GitHub's `merged_by`, its login and account type (`User`, `Bot`). */
export type MergedBy = { login: string; type: string };

/**
 * What the watch asks of GitHub beyond the train's own reads (`TrainGithub`), as the team's App (./github.ts
 * `afterMergeGithub`). Throws `GithubUnavailable` when GitHub didn't answer, any other error when it refused.
 */
export type AfterGithub = {
  /** The repo's default branch. */
  defaultBranch(service: Service, team: string, repo: string): Promise<string>;
  /** The latest run of each check on `ref` (a commit or a branch), as the hub's `checkRuns`; `base` as `TrainGithub.checks`'s. */
  checkRuns(service: Service, team: string, repo: string, ref: string, base?: string): Promise<CheckRun[]>;
  /** The workflow runs on commit `sha`, each its id and the event that started it: one page of 100. */
  shaRunEvents(service: Service, team: string, repo: string, sha: string, branch?: string): Promise<[number, string][]>;
  /** Whether cancelled job `job` was cut off at its time limit, not stopped by someone or a newer push, on a host that re-runs jobs. */
  hitTimeLimit?(service: Service, team: string, repo: string, job: number): Promise<boolean>;
  /** Every run of check `name` on `sha`, each attempt of its job too, on a host that re-runs jobs (the hub's `checkAttempts`). */
  checkAttempts?(service: Service, team: string, repo: string, sha: string, name: string): Promise<CheckRun[]>;
  /** Re-runs Actions job `job` and the jobs that need it. */
  rerunJob(service: Service, team: string, repo: string, job: number): Promise<void | Unsupported>;
  /** Re-runs every failed job of workflow run `run` and the jobs that need them (`rerun-failed-jobs`). */
  rerunFailedJobs(service: Service, team: string, repo: string, run: number): Promise<void | Unsupported>;
  /** Actions job `job`'s log; `log` as `TrainGithub.jobLog`'s. */
  jobLog(service: Service, team: string, repo: string, job: number, log?: string | number): Promise<string | Unsupported>;
  /** The finished runs on `base` that a schedule started, newest first: one page of 50. */
  scheduledRuns(service: Service, team: string, repo: string, base: string): Promise<WorkflowRun[] | Unsupported>;
  /** The jobs of workflow run `run`, each at its latest attempt. */
  runJobs(service: Service, team: string, repo: string, run: number): Promise<RunJob[] | Unsupported>;
  /** The commits on `sha` since `from`, oldest first, each its short sha and title, and how many in all. */
  commitsSince(service: Service, team: string, repo: string, from: string, sha: string): Promise<{ commits: [string, string][]; total: number }>;
  /** Closed PRs that were merged, most recently updated first, paged until one was last updated before `sinceMs`. */
  mergedPulls(service: Service, team: string, repo: string, sinceMs: number): Promise<MergedPull[]>;
  /** Who merged PR `number`, when GitHub says. */
  mergedBy(service: Service, team: string, repo: string, number: number): Promise<MergedBy | undefined>;
};

/**
 * What the watch and the gate's undone-work check are given beyond the train's own reads: GitHub's reads, and the
 * repo's train settings at a base (its `.fleetd/train.json`, the hub's `repoChecks`; undefined when they can't be
 * read, and the watch then waits for the next pass).
 */
export type AfterDeps = {
  readonly github: AfterGithub;
  /** What the review gate's undone-work check reads (./reverts.ts); absent, the team's App (./github.ts `revertsGithub`). */
  readonly reverts?: RevertsGithub;
  /** What "Merge, then verify"'s bisect asks besides (./verify.ts); absent, the team's App (./github.ts `verifyGithub`). */
  readonly verify?: VerifyGithub;
  settings(service: Service, team: string, repo: string, base: string): Promise<TrainSettings | undefined>;
};
