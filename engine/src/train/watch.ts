// The watch after a merge (the hub's hub/train/watch.ts, and service.ts's pass that runs it with `mainCiPass` and
// `scheduledPass`). The train waits only for its fast set, so the repo's other checks finish after it merged: it
// watches them on the commit it put on the base. Its fast checks too: they passed before the merge, but the base's own
// run of them can still fail. A check there that fails is re-run once, its own job only, or with the other failed jobs
// of its workflow run when there are some (a check that reports on the jobs it needs passes only with them): a flake
// or a GitHub blip passes then, and opens nothing. A job cut off at its time limit reads cancelled: it is re-run once
// too, before anything red beside it, which may only report it (`cutOff`). A check whose error links another workflow
// run of the commit only reports that run's result (the hub's `repeats`): it is re-run once that run passed on its own
// re-run, and never blamed on a merge while it hasn't. One that fails again opens a fix order for the project's lead (the
// orders area's `intake`, which wakes the lead with it), once per failure, only on the repo's default branch: the same
// check failing on later merges, while its order is still open, is that order's. When the merged-into branch is another
// open PR's head, the watch opens no order and sends that PR's writer one message naming the red check and its run
// instead; any other non-default branch opens nothing. Runs a person or a schedule started on the commit aren't the
// merge's: the watch leaves them. A watch ends once every check on the commit has finished, no re-run is still to
// show, and after WATCH_MAX_MS at most.
//
// What the hub keeps, and where it is here:
// - The watched commits, what the watch did about each check, and the fix orders: the hub's own tables
//   (`train_watches`, `train_watch_checks`, `train_fix_orders`), so a pass on any instance re-runs nothing twice.
// - Its pass, a turn of the repo's loop: the job `train.watch` per repo (./watched.ts), under the lease
//   `train.watch:<repo>` (./lease.ts), renewed while it runs. GitHub is read with no transaction open; every write is
//   a short transaction under the row lock `watch:<repo>` that checks the lease is still this pass's, so a pass whose
//   instance stalled past it writes nothing. The pass reads main CI (./main_ci.ts), the watched commits, the
//   scheduled runs (./scheduled.ts) and the PRs merged outside the train (./outside.ts), each on its own: one
//   failing leaves the others to run.
// - Batches: the hub's watch also follows the checks a batch skips (`batchNames`). The train here merges one PR at a
//   time, so no check is skipped and that list is empty.
//
// "Merge, then verify" (./verify.ts): every check on a merged commit is watched, the fast set or not, as no CI ran on
// that tree before the merge; one red again after its re-run is bisected and its culprit reverted when the same test
// failed both times, nothing done for a flake, and only what that can't pin down opens a fix order.
//
// The hub's texts and rules that aren't in the package (`failedAfter`, `fixOrderText`, its limits) are
// copied here, each saying where from.
import { prUrl as pullUrl } from "fleetd/shared/git_host";
import type { ProjectRef } from "fleetd/contracts";
import { type CheckRun, jobOf, workflowRun } from "fleetd/hub/train/checks";
import { Fast, isRed, short } from "fleetd/hub/train/rules";
import { gatedName } from "fleetd/hub/train/next_rules";
import { pastRerun, rerunsJobs } from "fleetd/hub/train/host_rules";
import { hostOf } from "fleetd/shared/git_host";
import { TRAIN_CONTEXT } from "fleetd/hub/train/text";
import { ToolError } from "fleetd/shared/errors";
import { checkOutcomes, linkedRuns, MAIN_CI_EVERY_MS, NOT_THE_MERGES, repeats } from "fleetd/hub/train/main_ci";
import { writersBranch } from "fleetd/hub/tasks/pr";
import { failure, outsideJob, type Service, type Tx } from "../area.ts";
import { supported } from "../github/unsupported.ts";
import { askedAgain, askedAt } from "./asked.ts";
import type { TrainDeps } from "./changes.ts";
import { attachFailures, healFixOrders, openOrder, type Pass, type Write } from "./fix_orders.ts";
import { anyAfter, anyTrain } from "./any_host.ts";
import { LeaseLost, take as takeLease } from "./lease.ts";
import { lock } from "./locks.ts";
import { ensureStep } from "./merge.ts";
import * as ci from "./main_ci.ts";
import { confirmRed, observeRed, settledRed } from "./main_red.ts";
import { CUT, FLAKY, MANUAL, RECOVERED, RERAN, SKIPPED, TOLD } from "./main_ci.ts";
import { writersOf } from "./ready.ts";
import * as records from "./records.ts";
import { warnHourly } from "./warn.ts";
import { outsidePass } from "./outside.ts";
import { askAgain } from "./rerun.ts";
import { failedTests } from "./reruns.ts";
import { scheduledPass } from "./scheduled.ts";
import { settingsOf } from "./settings.ts";
import { type AfterDeps, endWatching, isWatch, scheduleWatch, WATCH_JOB, WATCH_SECONDS } from "./watched.ts";
import { verifying } from "./lanes.ts";
import { blame, REVERTED } from "./verify.ts";

export { WATCH_JOB } from "./watched.ts";

/** A merged commit is watched at least this long, so checks that start late are seen (the hub's watch.ts). */
const WATCH_SETTLE_MS = 5 * 60_000;
/** And at most this long. */
const WATCH_MAX_MS = 6 * 60 * 60_000;
/** A re-run that shows no newer run of its check this long after the train asked for it counts as failed again. */
const RERUN_SHOW_MS = 15 * 60_000;
const ORDER_DUE = "order_due";

/** The service's own: each repo's git host (./any_host.ts), and the repo's `.fleetd/train.json` as the train reads it (./settings.ts). */
const SETTINGS_GITHUB = anyTrain();
export const AFTER: AfterDeps = { github: anyAfter(), settings: (service, team, repo, base) => settingsOf(SETTINGS_GITHUB, service, team, repo, base) };

/**
 * A watched merged commit (the hub's states.ts `Watch`); `base` is empty until its first pass reads the PR's.
 * `untested`: it landed on a base other than the one the train checked, a tree no CI ran on, watched as one in "Merge,
 * then verify" is.
 */
export type Watch = { repo: string; sha: string; base: string; projectRef: ProjectRef; prUrl: string; sinceMs: number; untested: boolean };

/**
 * The checks on a merged commit that failed, in its fast set or not, or that a batch skips: the ones a fix order is
 * for. Outside the checks a batch skips, none for an empty fast set: the train then waited for every check before the
 * merge, except in "Merge, then verify" (`verify`), where the merged tree is one no CI ran on yet. Each with whether it
 * passed on the batch (the hub's watch.ts `failedAfter`). A cancelled one didn't fail, but for those in `cut`.
 */
export function failedAfter(runs: CheckRun[], fast: Fast, batch: string[], verify = false, cut: CheckRun[] = []): [CheckRun, boolean][] {
  const skippedByBatch = (r: CheckRun) => batch.some((n) => gatedName(n, r.name));
  return runs
    .filter((r) => skippedByBatch(r) || ((verify || fast.set.length > 0) && r.name !== TRAIN_CONTEXT))
    .filter((r) => isRed(r) && (r.conclusion !== "cancelled" || cut.includes(r)))
    .map((r) => [r, fast.holds(r.name) && !skippedByBatch(r)]);
}

/**
 * The fix order's text (the hub's watch.ts `fixOrderText`, its words): what failed, where, the run's link, and what
 * to do. `reran`: the train re-ran it once, and it failed again. `onBatch`: it passed on the batch before the merge.
 */
export function fixOrderText(w: Pick<Watch, "base" | "prUrl" | "sha"> & { untested?: boolean }, check: CheckRun, reran: boolean, onBatch: boolean): string {
  const link = check.html_url ? ` Its run: ${check.html_url}` : "";
  const again = reran ? ", and again when the train re-ran it once" : "";
  const failed = check.conclusion === "cancelled" ? "was cut off at its time limit" : "failed";
  const why = w.untested
    ? `It merged onto ${w.base} after a merge outside the train landed there, once its CI had passed: no CI ran on the tree it made before the merge.`
    : onBatch
    ? `It passed on the merge train's batch, but failed on ${w.base}'s own run: look at what that run does differently ` +
      "(a check scoped to some paths runs there on changes the batch's run skipped it for)."
    : "The train doesn't wait for this check on what it merges, or its batches skip it, so it ran there only after the merge.";
  return (
    `Fix the check \`${check.name}\` on ${w.base}: it ${failed} after the merge train merged ${w.prUrl} as ${short(w.sha)}${again}.${link} ` +
    `${why} Find why it fails on ${w.base} and make it pass again there.`
  );
}

/** A check on a non-default branch that failed (again, when `reran`) and is ready to report to the base PR's writer. */
type BasePrFailure = { check: CheckRun; reran: boolean };

/**
 * The message to the base PR's writer when a check fails on its branch after the train merged a stacked PR into it
 * (the hub's watch.ts `basePrCheckText`, its words): names each red check and its run URL.
 */
export function basePrCheckText(w: Pick<Watch, "base" | "prUrl" | "sha">, basePrUrl: string, failed: BasePrFailure[]): string {
  if (failed.length === 1) {
    const { check, reran } = failed[0]!;
    const again = reran ? ", and again when the train re-ran it once" : "";
    const link = check.html_url ? ` Its run: ${check.html_url}` : "";
    return (
      `Check \`${check.name}\` failed on your PR ${basePrUrl} (branch ${w.base}) after the merge train merged ${w.prUrl} into it as ${short(w.sha)}${again}.${link} ` +
      `Check why it failed on ${w.base} and push a fix there.`
    );
  }
  const items = failed
    .map(({ check, reran }) => {
      const again = reran ? " (failed again after one re-run)" : "";
      const link = check.html_url ? `: ${check.html_url}` : "";
      return `- \`${check.name}\`${again}${link}`;
    })
    .join("\n");
  return (
    `Checks failed on your PR ${basePrUrl} (branch ${w.base}) after the merge train merged ${w.prUrl} into it as ${short(w.sha)}:\n` +
    `${items}\n` +
    `Check why they failed on ${w.base} and push a fix there.`
  );
}

/** Reads main-branch CI when due: the row, and `ci.main` on a change of state (the hub's `mainCiPass`). */
export async function mainCiPass(p: Pass): Promise<void> {
  const { service, team, repo } = p;
  if (!(await p.write((tx) => ci.takeDue(tx, repo, service.clock.now(), MAIN_CI_EVERY_MS)))) return;
  const base = await defaultBranch(p);
  if (base === undefined) return;
  const readAt = service.clock.now();
  let runs: CheckRun[];
  try {
    runs = await p.after.github.checkRuns(service, team, repo, base);
  } catch (error) {
    return warnHourly(service, `${team} train: main CI not read ${repo}`, failure(error), `train: main CI of ${repo} not read: ${failure(error)}`);
  }
  const due = await p.write(async (tx) => {
    await ci.record(tx, service.clock, repo, p.projectRef, runs, readAt);
    await healFixOrders(p, tx, base);
    return observeRed(tx, p, runs);
  });
  if (due.length) await confirmRed(p, base, due, runs);
}

/** The repo's default branch, read once and kept on its row; undefined while GitHub can't say. */
export async function defaultBranch(p: Pass): Promise<string | undefined> {
  const { service, team, repo } = p;
  const kept = await p.write((tx) => ci.baseOf(tx, repo));
  if (kept !== undefined) return kept;
  try {
    const base = await p.after.github.defaultBranch(service, team, repo);
    await p.write((tx) => ci.setBase(tx, repo, base));
    return base;
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    warnHourly(service, `${team} train: default branch not read ${repo}`, failure(error), `train: default branch of ${repo} not read: ${failure(error)}`);
    return undefined;
  }
}

type WatchRow = { repo: string; sha: string; base: string; machine_id: string; project_id: string; pr_url: string; since_ms: string; untested: string };

async function watches(tx: Tx, repo: string): Promise<Watch[]> {
  const rows = await tx<WatchRow[]>`select repo, sha, base, machine_id, project_id, pr_url, since_ms, untested from train_watches where repo = ${repo} order by since_ms, sha`;
  return rows.map((r) => ({
    repo: r.repo,
    sha: r.sha,
    base: r.base,
    projectRef: { machineId: r.machine_id, projectId: r.project_id },
    prUrl: r.pr_url,
    sinceMs: Number(r.since_ms),
    untested: Number(r.untested) === 1,
  }));
}

async function endWatch(tx: Tx, repo: string, sha: string): Promise<void> {
  await tx`delete from train_watches where repo = ${repo} and sha = ${sha}`;
  await tx`delete from train_watch_checks where repo = ${repo} and sha = ${sha}`;
}

/** Records that the watch did `did` about run `runId` of `check` on merged commit `sha`. */
async function putWatchCheck(tx: Tx, repo: string, sha: string, check: string, runId: number, did: string, atMs: number): Promise<void> {
  await tx`insert into train_watch_checks (repo, sha, check_name, run_id, did, at_ms) values (${repo}, ${sha}, ${check}, ${runId}, ${did}, ${atMs}) on conflict do nothing`;
}

/** The base a watched commit was merged into, from its PR the first time; undefined while GitHub can't say. */
async function baseOfWatch(p: Pass, w: Watch): Promise<string | undefined> {
  if (w.base !== "") return w.base;
  const pr = records.parsePrUrl(w.prUrl);
  if (!pr) return undefined;
  try {
    const pull = await p.deps.github.pull(p.service, p.team, p.repo, pr.number);
    await p.write((tx) => tx`update train_watches set base = ${pull.base.ref} where repo = ${w.repo} and sha = ${w.sha}`);
    return pull.base.ref;
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    warnHourly(p.service, `${p.team} watch.pull ${w.repo} ${w.sha}`, failure(error), `train: the merged PR of ${w.repo}@${w.sha} not read: ${failure(error)}`);
    return undefined;
  }
}

/** The checks the train judges a merge by at `base` (the hub's `t.fast`); undefined when the rules or settings can't be read. */
async function fastOf(p: Pass, base: string): Promise<Fast | undefined> {
  const { service, team, repo } = p;
  try {
    const required = await p.deps.github.required(service, team, repo, base);
    const settings = await p.after.settings(service, team, repo, base);
    // After the merge a partial list can identify failures to follow up. It cannot authorize a merge here.
    return settings !== undefined ? new Fast(required.names, settings) : undefined;
  } catch (error) {
    warnHourly(service, `${team} watch.fast ${repo} ${base}`, failure(error), `train: the checks of ${repo}@${base} not read: ${failure(error)}`);
    return undefined;
  }
}

/**
 * Each watched commit's checks read, each new failure re-run once or given its fix order on the default branch (or
 * told to the base PR's writer on another open PR's branch; `failedCheck`), and the watch ended once they all finished
 * and no re-run is still to show (the hub's `watchPass`). One commit GitHub can't answer for leaves the others to go on.
 */
export async function watchPass(p: Pass): Promise<void> {
  const { service, team, repo } = p;
  const list = await p.write((tx) => watches(tx, repo));
  if (list.length === 0) return;
  const def = await defaultBranch(p);
  if (def === undefined) return;
  const newerPending = new Set<string>();
  const newerRed = new Set<string>();
  const newerHandling = new Set<string>();
  const newerOrdered = new Set<string>();
  let recordedPassed = false;
  // Newest first so a newer watched commit on the default branch records its passed/pending/ordered checks before
  // older commits decide whether to re-run or open a fix order.
  for (const w of [...list].reverse()) {
    try {
      const now = service.clock.now();
      if (now - w.sinceMs >= WATCH_MAX_MS) {
        await p.write((tx) => endWatch(tx, repo, w.sha));
        continue;
      }
      const base = await baseOfWatch(p, w);
      if (base === undefined) continue;
      const watch = { ...w, base };
      const isDefault = base === def;
      const fast = await fastOf(p, base);
      if (!fast) continue;
      let runs: CheckRun[];
      try {
        runs = await unshown(p, watch, await p.after.github.checkRuns(service, team, repo, w.sha, base));
      } catch (error) {
        warnHourly(service, `${team} watch.checks ${repo} ${w.sha}`, failure(error), `train: merged commit's checks not read (${repo}@${w.sha}): ${failure(error)}`);
        continue;
      }
      await recovered(p, watch, runs);
      let outcomes: ReturnType<typeof checkOutcomes> | undefined;
      if (isDefault) {
        outcomes = checkOutcomes(runs);
        if (outcomes.passed.length > 0 && (await p.write((tx) => ci.recordPassed(tx, repo, w.sha, w.sinceMs, outcomes!.passed)))) {
          recordedPassed = true;
        }
      }
      const events: Events = { read: undefined };
      // The workflow runs it re-ran a job of in this pass: going again, though `runs` read them done.
      const reranNow = new Set<number>();
      let waiting = false;
      // A merge that landed on a base other than the one the train checked is no tested tree: watched as one in "Merge,
      // then verify" is (the hub's watchPass).
      const verify = w.untested || (await p.write((tx) => verifying(tx, p.deps.host, repo)));
      const cut = isDefault ? await cutOff(p, watch, runs, events, reranNow) : undefined;
      if (cut?.waiting) waiting = true;
      const failed = failedAfter(runs, fast, [], verify, cut?.failed);
      if (isDefault) {
        const thisRed = new Set<string>();
        const thisHandling = new Set<string>();
        const thisOrdered = new Set<string>();
        const reds = failed.map(([r]) => r);
        for (const [check, onBatch] of failed) {
          // Red beside a job that runs again: maybe only for it, as a check that reports CI's result. It is looked at after.
          if (cut?.waiting && check.conclusion !== "cancelled") {
            thisRed.add(check.name);
            continue;
          }
          if (await failedCheck(p, watch, check, onBatch, runs, events, reranNow, true, undefined, newerPending, newerRed, newerHandling, newerOrdered, thisRed, thisHandling, thisOrdered, reds)) {
            waiting = true;
          }
        }
        for (const name of thisOrdered) newerOrdered.add(name);
        for (const name of thisHandling) newerHandling.add(name);
        for (const name of thisRed) newerRed.add(name);
        if (outcomes) {
          for (const name of outcomes.pending) newerPending.add(name);
          if (outcomes.pending.length > 0) {
            for (const name of await p.write((tx) => ci.rerunning(tx, repo, w.sha))) {
              if (outcomes.pending.includes(name)) newerHandling.add(name);
            }
          }
        }
      } else if (failed.length > 0) {
        const seenAll = await p.write((tx) => ci.watchChecks(tx, repo, w.sha));
        const unhandled = failed.filter(([check]) => !nonDefaultSettled(seenAll, check));
        if (unhandled.length > 0) {
          const target = await basePrTarget(p, watch);
          if (target === "unread") {
            waiting = true;
          } else if (target === undefined || target.writer === undefined) {
            const why = target === undefined ? "with no open PR" : `(${target.prUrl}, which has no writer task)`;
            console.info(`train: check(s) failed on non-default branch ${base} (${repo}@${w.sha}) ${why}; no fix order`);
            await p.write(async (tx) => {
              for (const [check] of unhandled) await putWatchCheck(tx, repo, w.sha, check.name, 0, SKIPPED, now);
            });
          } else {
            const toTell: BasePrFailure[] = [];
            for (const [check, onBatch] of failed) {
              if (await failedCheck(p, watch, check, onBatch, runs, events, reranNow, false, toTell)) waiting = true;
            }
            if (toTell.length > 0 && (await tellBasePrWriter(p, watch, target.prUrl, target.writer, toTell, now))) waiting = true;
          }
        }
      }
      const done = runs.every((r) => r.status === "completed");
      if (done && !waiting && now - w.sinceMs >= WATCH_SETTLE_MS) await p.write((tx) => endWatch(tx, repo, w.sha));
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      console.warn(`train: the watch of ${repo}@${w.sha} failed: ${failure(error)}`);
    }
  }
  if (recordedPassed) await p.write((tx) => healFixOrders(p, tx, def));
}

/** Whether a check on a non-default branch has already been settled for `check`. */
function nonDefaultSettled(seenAll: ci.WatchCheck[], check: CheckRun): boolean {
  const seen = seenAll.filter((s) => s.name === check.name);
  return seen.some((s) => s.did === FLAKY || s.did === TOLD || s.did === SKIPPED || (s.did === MANUAL && s.runId === check.id));
}

type WriterRef = { projectRef: ProjectRef; taskId: string };

/**
 * When `w.base` is another open PR's head in `w.repo`, that PR and the write task owning it (from its Change on the
 * train, a live write task pointed at it, or a writer whose branch is `w.base`). `"unread"` when GitHub couldn't be
 * read; undefined when no open PR has `w.base` as its head.
 */
async function basePrTarget(p: Pass, w: Watch): Promise<{ prUrl: string; writer?: WriterRef } | "unread" | undefined> {
  const { service, team } = p;
  const repo = w.repo.toLowerCase();
  let pulls;
  try {
    pulls = await p.deps.github.pullsFrom(service, team, repo, w.base);
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    warnHourly(service, `${team} watch.base_pr ${repo} ${w.sha}`, failure(error), `train: open PR for ${w.base} on ${repo} not read: ${failure(error)}`);
    return "unread";
  }
  const pull = pulls.find((pr) => pr.state === "open" && pr.head.ref === w.base && (pr.head.repo?.full_name.toLowerCase() ?? repo) === repo);
  if (!pull) return undefined;
  const prUrl = pullUrl(repo, pull.number);
  const writer = await p.write(async (tx): Promise<WriterRef | undefined> => {
    const change = (await records.openFor(tx, repo, pull.number)) ?? (await records.latestFor(tx, repo, pull.number));
    if (change?.taskId !== undefined) {
      const taskId = (await records.currentWriter(tx, change))!;
      const task = await p.deps.host.task(tx, taskId);
      if (task !== undefined && task.state !== "cancelled") return { projectRef: change.projectRef, taskId };
    }
    const [live] = await tx<{ task_id: string; machine_id: string; project_id: string }[]>`
      select data ->> 'taskId' as task_id, machine_id, project_id from tasks
      where data ->> 'kind' = 'write' and state in ('queued', 'running', 'idle') and data ->> 'pr' = ${prUrl}
      order by n desc limit 1`;
    const writers = live ? [] : await writersOf(tx, repo);
    const matched = live ? { projectRef: { machineId: live.machine_id, projectId: live.project_id }, taskId: live.task_id }
      : writers.find((wr) => wr.branch === w.base) ?? writers.find((wr) => writersBranch(wr.taskId, wr.branch, w.base));
    if (!matched) return;
    const task = await p.deps.host.task(tx, matched.taskId);
    return { projectRef: matched.projectRef, taskId: task ? (await records.currentWriter(tx, { ...task, prUrl }))! : matched.taskId };
  });
  return { prUrl, ...(writer ? { writer } : {}) };
}

/**
 * Tells the base PR's writer once about the red check(s) on its branch, and records `TOLD` so no second message goes.
 * True when messaging failed transiently and the watch must stay to try again next pass.
 */
async function tellBasePrWriter(p: Pass, w: Watch, prUrl: string, writer: WriterRef, failed: BasePrFailure[], now: number): Promise<boolean> {
  const { service, team, repo } = p;
  const names = failed.map((f) => f.check.name).join(", ");
  // Still the pass's own before sending the message.
  await p.write(async () => {});
  try {
    await p.deps.reviewers.message(service, team, writer.projectRef, writer.taskId, basePrCheckText(w, prUrl, failed));
    console.info(`train: ${names} failed on ${w.base} (${repo}@${w.sha}); messaged ${writer.taskId} of ${prUrl}, no fix order`);
    await p.write(async (tx) => {
      for (const { check } of failed) await putWatchCheck(tx, repo, w.sha, check.name, 0, TOLD, now);
    });
    return false;
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    const cancelled = (error instanceof ToolError && error.code === "invalid") || (await p.write((tx) => p.deps.host.task(tx, writer.taskId)))?.state === "cancelled";
    if (cancelled) {
      console.warn(`train: ${names} failed on ${w.base} (${repo}@${w.sha}); writer ${writer.taskId} of ${prUrl} cannot take messages; no fix order: ${failure(error)}`);
      await p.write(async (tx) => {
        for (const { check } of failed) await putWatchCheck(tx, repo, w.sha, check.name, 0, SKIPPED, now);
      });
      return false;
    }
    warnHourly(service, `${team} watch.base_pr_writer ${repo} ${w.sha} ${writer.taskId}`, failure(error), `train: writer ${writer.taskId} of ${prUrl} not messaged about ${names} on ${w.base}; tried again next pass: ${failure(error)}`);
    return true;
  }
}

/** The commit's workflow runs (id, event), read once a pass when a failed check needs them. */
type Events = { read: [number, string][] | undefined };

/**
 * `runs` with each check whose re-run hasn't shown `RERUN_SHOW_MS` after the train asked for it as it ended before (the
 * hub's `unshown`): until then it reads as running (fleetd/hub/train/host_rules `awaitReruns`). One whose earlier result
 * is gone counts as failed only if it was red when the watch asked (`RERAN`): one that passed beside it, or that someone
 * else asked for, never does.
 */
async function unshown(p: Pass, w: Watch, runs: CheckRun[]): Promise<CheckRun[]> {
  if (!runs.some((r) => r.asked_again)) return runs;
  const { floors, at, seen } = await p.write(async (tx) => ({
    floors: await askedAgain(tx, w.repo, w.sha),
    at: await askedAt(tx, w.repo, w.sha),
    seen: await ci.watchChecks(tx, w.repo, w.sha),
  }));
  const late = (ms: number | undefined) => ms !== undefined && p.service.clock.now() - ms >= RERUN_SHOW_MS;
  const ended = (r: CheckRun): string | undefined => {
    if (!r.asked_again || pastRerun(w.repo, r, floors.get(r.name) ?? r.id)) return undefined;
    if (r.was !== undefined) return late(at.get(r.name)) ? r.was : undefined;
    const mine = seen.filter((s) => s.name === r.name);
    return mine.some((s) => s.did === RERAN && late(s.atMs)) && !mine.some((s) => s.did === RECOVERED) ? "failure" : undefined;
  };
  return runs.map((r) => {
    const conclusion = ended(r);
    return conclusion === undefined ? r : { ...r, status: "completed", conclusion };
  });
}

/** Each check the watch re-ran on `w`'s commit whose newer run passed: recorded, so the status no longer says it is re-run. */
async function recovered(p: Pass, w: Watch, runs: CheckRun[]): Promise<void> {
  await p.write(async (tx) => {
    const seen = await ci.watchChecks(tx, w.repo, w.sha);
    for (const { name, runId, did } of seen) {
      const settled = seen.some((s) => s.name === name && s.did === RECOVERED);
      if ((did !== RERAN && did !== CUT) || settled) continue;
      const passed = runs.find((r) => r.name === name && r.id !== runId && r.status === "completed" && !isRed(r));
      if (passed) {
        console.info(`train: ${name} re-run after the merge of ${w.repo}@${w.sha} passed; no fix order`);
        await putWatchCheck(tx, w.repo, w.sha, name, passed.id, RECOVERED, p.service.clock.now());
      }
    }
  });
}

/**
 * Re-runs each job of `w`'s commit that was cut off at its time limit, once, when its workflow run is done; `runs`, the
 * commit's checks (the hub's `cutOff`). GitHub reports it cancelled, as it does a job someone or a newer push stopped:
 * that one is left. `waiting` while a cut-off job is still to run again or finish; `failed`, those cut off again, or
 * whose re-run hasn't shown.
 */
async function cutOff(p: Pass, w: Watch, runs: CheckRun[], events: Events, reranNow: Set<number>): Promise<{ failed: CheckRun[]; waiting: boolean }> {
  const { service, team, repo } = p;
  const { sha } = w;
  const now = service.clock.now();
  const out = { failed: [] as CheckRun[], waiting: false };
  if (!rerunsJobs(repo)) return out;
  const all = await p.write((tx) => ci.watchChecks(tx, repo, sha));
  const put = (r: CheckRun, did: string) => p.write((tx) => putWatchCheck(tx, repo, sha, r.name, r.id, did, now));
  for (const r of runs) {
    const seen = all.filter((s) => s.name === r.name);
    const before = seen.some((s) => s.did === CUT && s.runId !== r.id);
    if (r.status !== "completed" && before) out.waiting = true;
    if (r.status !== "completed" || r.conclusion !== "cancelled") continue;
    const mine = seen.find((s) => s.runId === r.id);
    if (mine) {
      if (mine.did !== CUT) continue;
      if (!before && now - mine.atMs < RERUN_SHOW_MS) out.waiting = true;
      out.failed.push(r);
      continue;
    }
    const run = workflowRun(r);
    const job = jobOf(r);
    if (run === undefined || job === undefined) continue;
    if (reranNow.has(run) || runs.some((x) => x.status !== "completed" && workflowRun(x) === run)) {
      out.waiting = true;
      continue;
    }
    // What GitHub doesn't answer is asked again next pass, for as long as a re-run may take to show: from the end of the
    // whole workflow run, as nothing is asked before.
    const ended = runs.filter((x) => workflowRun(x) === run).map((x) => Date.parse(x.completed_at ?? "") || 0);
    const recent = now - Math.max(...ended) < RERUN_SHOW_MS;
    let cut: boolean;
    try {
      const read = (events.read ??= await p.after.github.shaRunEvents(service, team, repo, sha));
      cut = !read.some(([id, event]) => id === run && NOT_THE_MERGES.includes(event)) && (await p.after.github.hitTimeLimit?.(service, team, repo, job)) === true;
    } catch (error) {
      console.warn(`train: why ${r.name} was cancelled on ${repo}@${sha} not read: ${failure(error)}`);
      out.waiting = true;
      // Never told: it counts as cut off with no re-run, so it gets a fix order and no merge is blamed beside it.
      if (!recent) await put(r, CUT);
      continue;
    }
    if (!cut) {
      await put(r, MANUAL);
      continue;
    }
    if (before) {
      await put(r, CUT);
      out.failed.push(r);
      continue;
    }
    out.waiting = true;
    // Still the pass's own, right before the re-run: a pass that lost its lease asks GitHub for nothing.
    await p.write(async () => {});
    try {
      supported(await p.after.github.rerunJob(service, team, repo, job), "re-run a job");
      console.info(`train: ${r.name} was cut off at its time limit after the merge of ${repo}@${sha}; re-ran it once`);
    } catch (error) {
      console.warn(`train: ${r.name} was cut off at its time limit after the merge of ${repo}@${sha} and ${hostOf(repo).name} refused its re-run: ${failure(error)}`);
      if (recent) continue;
    }
    await put(r, CUT);
    reranNow.add(run);
  }
  return out;
}

/**
 * What the watch does about `check` failing on `w`'s commit (the hub's `failedCheck`): nothing more once its failure
 * there has a fix order, or it is a manual or scheduled run. Otherwise the open fix order of the same check takes it;
 * failed again after the train re-ran it, it opens one; failed the first time, its job is re-run once, when its
 * workflow run is done. True while the watch still has to see that re-run.
 */
async function failedCheck(
  p: Pass,
  w: Watch,
  check: CheckRun,
  onBatch: boolean,
  runs: CheckRun[],
  events: Events,
  reranNow: Set<number>,
  isDefault: boolean,
  toTell?: BasePrFailure[],
  newerPending?: ReadonlySet<string>,
  newerRed?: ReadonlySet<string>,
  newerHandling?: ReadonlySet<string>,
  newerOrdered?: ReadonlySet<string>,
  thisRed?: Set<string>,
  thisHandling?: Set<string>,
  thisOrdered?: Set<string>,
  reds: CheckRun[] = [],
): Promise<boolean> {
  const { service, team, repo } = p;
  const { sha } = w;
  const name = check.name;
  const now = service.clock.now();
  const known = await p.write(async (tx) => {
    if (isDefault && (await ci.fixOrderAt(tx, repo, name, sha)) !== undefined) return undefined;
    return (await ci.watchChecks(tx, repo, sha)).filter((s) => s.name === name);
  });
  if (!known) return false;
  if (known.some((s) => s.did === FLAKY || s.did === TOLD || s.did === SKIPPED)) return false;
  if (isDefault) {
    const newer = await p.write((tx) => ci.newerCheckStatus(tx, repo, name, sha, w.sinceMs));
    if (newer?.kind === "passed") {
      console.info(`train: ${name} failed on ${repo}@${short(sha)}, but already passed on ${w.base} at newer commit ${short(newer.sha)}; no fix order`);
      await p.write((tx) => putWatchCheck(tx, repo, sha, name, check.id, SKIPPED, now));
      return false;
    }
    if (newerOrdered?.has(name)) {
      await p.write((tx) => putWatchCheck(tx, repo, sha, name, check.id, SKIPPED, now));
      return false;
    }
    const latestOrder = await p.write(async (tx) => {
      const ord = await ci.fixOrder(tx, repo, name);
      if (!ord || ord.sha === sha || ord.commitMs <= w.sinceMs) return undefined;
      return (await p.deps.host.workstream(tx, ord.order))?.open ? ord : undefined;
    });
    if (latestOrder) {
      console.info(`train: ${name} failed on ${repo}@${short(sha)}, but open fix order ${latestOrder.order} already tracks newer ${short(latestOrder.sha)}; no fix order`);
      await p.write((tx) => putWatchCheck(tx, repo, sha, name, check.id, SKIPPED, now));
      return false;
    }
    const alreadyTried = known.some((s) => s.did === RERAN || s.did === CUT || s.did === ORDER_DUE);
    if (!alreadyTried && newerHandling?.has(name)) {
      thisRed?.add(name);
      return true;
    }
    if ((newer?.kind === "pending" || newerPending?.has(name)) && !newerRed?.has(name)) {
      thisRed?.add(name);
      return true;
    }
  }
  const active = await handleFailedCheck(p, w, check, onBatch, runs, events, reranNow, isDefault, known, now, toTell, thisOrdered, reds);
  if (active && thisHandling && rerunGoing(name, runs, await p.write((tx) => ci.watchChecks(tx, repo, sha)))) thisHandling.add(name);
  return active;
}

/**
 * Whether the run of `name` the watch asked for on a commit is still to end: its checks `runs` have one going, or none
 * since the one it ran again (`seen`, what it did there). One that ended holds the check back on no other commit, even
 * while its log can't be read.
 */
function rerunGoing(name: string, runs: CheckRun[], seen: { name: string; runId: number; did: string }[]): boolean {
  const mine = runs.filter((r) => r.name === name).sort((a, b) => b.id - a.id);
  return mine.some((r) => r.status !== "completed") || seen.some((s) => s.name === name && s.runId === mine[0]?.id && (s.did === RERAN || s.did === CUT));
}

async function handleFailedCheck(
  p: Pass,
  w: Watch,
  check: CheckRun,
  onBatch: boolean,
  runs: CheckRun[],
  events: Events,
  reranNow: Set<number>,
  isDefault: boolean,
  known: ci.WatchCheck[],
  now: number,
  toTell?: BasePrFailure[],
  newerOrdered?: Set<string>,
  reds: CheckRun[] = [],
): Promise<boolean> {
  const { service, team, repo } = p;
  const { sha } = w;
  const name = check.name;
  const report = (reran: boolean): Promise<boolean> | boolean => {
    if (!isDefault) {
      toTell?.push({ check, reran });
      return false;
    }
    return fixOrder(p, w, check, reran, onBatch, runs, newerOrdered);
  };
  const mine = known.find((s) => s.runId === check.id);
  const cutAgain = mine?.did === CUT && known.some((s) => s.did === CUT && s !== mine);
  if (mine && mine.did !== ORDER_DUE && !cutAgain) {
    if (mine.did !== RERAN && mine.did !== CUT) return false;
    if (now - mine.atMs < RERUN_SHOW_MS) return true;
    console.warn(`train: ${name} re-run after the merge of ${repo}@${sha} never showed; ${isDefault ? "opening its fix order" : "telling the base PR's writer"}`);
    return await report(true);
  }
  const reran = cutAgain || known.some((s) => s.did === RERAN);
  const run = workflowRun(check);
  const busy = (id: number) => runs.some((r) => r.status !== "completed" && workflowRun(r) === id);
  if (!mine && run !== undefined) {
    if (!reran && reranNow.has(run)) return true;
    if (!reran && busy(run)) return false;
    if (events.read === undefined) {
      try {
        events.read = await p.after.github.shaRunEvents(service, team, repo, sha);
      } catch (error) {
        console.warn(`train: merged commit's workflow runs not read (${repo}@${sha}): ${failure(error)}`);
        return false;
      }
    }
    if (events.read.some(([r, event]) => r === run && NOT_THE_MERGES.includes(event))) {
      console.info(`train: a manual or scheduled run ${run} of ${name} failed on ${repo}@${sha}; not the merge's, left to it`);
      await p.write((tx) => putWatchCheck(tx, repo, sha, name, check.id, MANUAL, now));
      return false;
    }
  }
  if (isDefault) {
    // The open fix order of the same check takes this failure too.
    const remaining = await p.write(tx => attachFailures(p, tx, sha, [name], now, w.sinceMs));
    if (!remaining.length) return false;
  }
  // The other checks of its workflow run that failed too: re-run with it, as a check that only reports on the jobs it
  // needs (a `check` job with `needs: part`) re-run alone fails again on their old results without re-running any test,
  // which would falsely trigger reverts.
  const beside = run === undefined ? [] : runs.filter((r) => r.id !== check.id && workflowRun(r) === run && isRed(r) && r.conclusion !== "cancelled");
  // They go again together: with one that repeats another run's result, once that run is done.
  if (isDefault && !mine && run !== undefined) {
    for (const r of reran ? [check] : [check, ...beside]) {
      const what = await repeating(p, w, r, reran, runs, reds, events.read ?? [], r !== check);
      if (what === "waits") return true;
      if (what === "left" && r === check) {
        console.info(`train: ${name} failed after the merge of ${repo}@${sha} only for another workflow run's result; left to that`);
        await p.write((tx) => putWatchCheck(tx, repo, sha, name, check.id, SKIPPED, now));
        return false;
      }
    }
  }
  if (mine || reran) return await report(reran);
  if (!rerunsJobs(repo)) {
    // Its whole run goes again, or its reporter is asked for it: the checks read as running until that result is in.
    // Asked for before, it reads as failed only with a red result since, or none in time (`unshown`).
    const asked = () => p.write(async (tx) => (await askedAgain(tx, repo, sha, "asked")).has(name));
    if (await asked()) return await report(true);
    // Which checks were red is kept before the request goes out, as the request is.
    await p.write(async (tx) => {
      for (const r of [check, ...beside]) await putWatchCheck(tx, repo, sha, r.name, r.id, RERAN, now);
    });
    const out = await askAgain(p.deps.github, service, team, repo, [check], runs, (key, line) => warnHourly(service, `${team} watch.rerun ${repo} ${sha} ${key}`, line, line));
    // A request with no answer may have been taken: its result is waited for as well.
    if (!out.now && !(await asked())) {
      await p.write(async (tx) => {
        for (const r of [check, ...beside]) await tx`delete from train_watch_checks where repo = ${repo} and sha = ${sha} and check_name = ${r.name} and run_id = ${r.id} and did = ${RERAN}`;
      });
      return out.busy || (await report(false));
    }
    if (run !== undefined) reranNow.add(run);
    return true;
  }
  // A check no Actions job reports: nothing re-runs it.
  const job = jobOf(check);
  if (job === undefined) return await report(false);
  // Still the pass's own, right before the re-run: a pass that lost its lease asks GitHub for nothing.
  await p.write(async () => {});
  try {
    if (run !== undefined && beside.length > 0) supported(await p.after.github.rerunFailedJobs(service, team, repo, run), "re-run a workflow run's failed jobs");
    else supported(await p.after.github.rerunJob(service, team, repo, job), "re-run a job");
  } catch (error) {
    console.warn(`train: ${name} failed after the merge of ${repo}@${sha} and ${hostOf(repo).name} refused its re-run; ${isDefault ? "opening its fix order" : "telling the base PR's writer"}: ${failure(error)}`);
    return await report(false);
  }
  const what = beside.length > 0 ? `the failed jobs of run ${run} (${[name, ...beside.map((r) => r.name)].join(", ")})` : `job ${job}`;
  console.info(`train: ${name} failed after the merge of ${repo}@${sha}; re-ran ${what} once`);
  await p.write(async (tx) => {
    for (const r of [check, ...beside]) await putWatchCheck(tx, repo, sha, r.name, r.id, RERAN, now);
  });
  if (run !== undefined) reranNow.add(run);
  return true;
}

/**
 * Whether red `check` on `w`'s commit only repeats the result of another workflow run there (the hub's `repeats`), by its
 * log, when that names no failing test. The log is read only while it matters: when no other run there could hold
 * `check` back, none it links does. One that can't be read settles nothing: `check` is run again once, which makes a new
 * log, and holds no job beside it back; red again, it waits, blamed on no merge, for the next pass to read it, until the
 * watch ends. `beside`: `check` only goes again with another job, which waits for no run whose red jobs ran again already.
 */
async function repeating(p: Pass, w: Watch, check: CheckRun, reran: boolean, runs: CheckRun[], failed: CheckRun[], events: [number, string][], beside: boolean): Promise<"waits" | "left" | undefined> {
  const { service, team, repo } = p;
  const job = jobOf(check);
  if (job === undefined || check.conclusion === "cancelled") return undefined;
  const [seen, ordered] = await p.write(async (tx) => [await ci.watchChecks(tx, repo, w.sha), await ci.orderedAt(tx, repo, w.sha)] as const);
  const open = beside ? failed.filter((r) => !seen.some((s) => s.name === r.name && s.did === RERAN) || rerunGoing(r.name, runs, seen)) : failed;
  const comes = (linked: number[]) => repeats(linked, check, reran, runs, open, events, seen, ordered);
  if (comes(runs.flatMap((r) => workflowRun(r) ?? [])) === undefined) return undefined;
  try {
    const log = supported(await p.after.github.jobLog(service, team, repo, job), "read a job's log");
    return comes(failedTests(log).length > 0 ? [] : linkedRuns(log));
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    warnHourly(service, `${team} watch.repeating ${repo} ${w.sha} ${check.name}`, failure(error), `train: the log of ${check.name} on ${repo}@${short(w.sha)} not read for the workflow run it may report; ${reran ? "looked at again next pass" : "run again first"}: ${failure(error)}`);
    return reran ? "waits" : undefined;
  }
}

/**
 * Opens the fix order for `check` failing on `w`'s commit, and records it in the same transaction; in "Merge, then
 * verify", reverts the merge that broke it instead where it can (./verify.ts). True while the watch must stay for it:
 * a bisect still waits on a run. One cut off at its time limit is no merge's to blame.
 */
async function fixOrder(p: Pass, w: Watch, check: CheckRun, reran: boolean, fastCheck: boolean, runs: CheckRun[], newerOrdered?: Set<string>): Promise<boolean> {
  const { service, team, repo } = p;
  // Only a failure seen again on a re-run can be a merge's to revert; one the train couldn't re-run gets its fix order.
  // "Merge, then verify", or a merge that landed a tree no CI ran on: the merge that broke it is found and reverted
  // instead, where it can be.
  if (reran && check.conclusion !== "cancelled" && (w.untested || (await p.write((tx) => verifying(tx, p.deps.host, repo))))) {
    const blamed = await blame(p, w, check, runs);
    if (blamed === "waiting") return true;
    if (blamed === "taken" || blamed === "flaky") {
      await p.write(async (tx) => {
        await putWatchCheck(tx, repo, w.sha, check.name, check.id, blamed === "taken" ? REVERTED : FLAKY, service.clock.now());
        await settledRed(tx, repo, w.sha, check, service.clock.now());
      });
      return false;
    }
  }
  try {
    // Passed before the merge: a check of the fast set, which the train waited for (./settings.ts), as the hub says.
    const onBatch = fastCheck;
    const order = await p.write(async (tx) => {
      const id = await openOrder(tx, service.clock, w.projectRef, fixOrderText(w, check, reran, onBatch), `train-fix:${repo}:${w.sha}:${check.name}`);
      await ci.putFixOrder(tx, repo, check.name, w.sha, id, service.clock.now(), w.sinceMs);
      return id;
    });
    newerOrdered?.add(check.name);
    console.info(`train: ${check.name} failed after the merge of ${repo}@${w.sha}; fix order ${order} opened`);
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    warnHourly(service, `${team} watch.fix_order ${repo} ${w.sha} ${check.name}`, failure(error), `train: fix order for ${check.name} on ${repo} not opened; tried again next pass: ${failure(error)}`);
    if (!reran) await p.write((tx) => putWatchCheck(tx, repo, w.sha, check.name, check.id, ORDER_DUE, service.clock.now()));
    return true;
  }
  return false;
}

/**
 * `train.watch`: one pass of the repo's watch, when this job is still the repo's own, under the lease
 * `train.watch:<repo>`; a job that finds it held looks again later. A repo whose train is gone ends its watch. The
 * next pass is added in the pass's last write, so a pass that throws is this same job again, with the jobs' backoff.
 */
export const watchJob = (deps: TrainDeps, after: AfterDeps) =>
  outsideJob(async ({ team, service }, job) => {
    const { repo } = job.data as { repo: string };
    const { db, clock } = service;
    const taken = await db.transaction(team, async (tx) => {
      await lock(tx, `watch:${repo}`);
      if (!(await isWatch(tx, repo, job.jobId))) return undefined;
      const train = await records.train(tx, repo);
      if (!train) {
        await endWatching(tx, repo, job.jobId);
        return undefined;
      }
      const lease = await takeLease(tx, service, team, `train.watch:${repo}`);
      // Another pass of the repo still runs: this one looks again after it.
      if (!lease) await scheduleWatch(tx, repo, clock.now(), WATCH_SECONDS);
      return lease ? { lease, projectRef: train.projectRef } : undefined;
    });
    if (!taken) return;
    const { lease, projectRef } = taken;
    // Renewed only now that the lease's taking is committed.
    lease.start();
    try {
      const write: Write = (work) =>
        db.transaction(team, async (tx) => {
          await lock(tx, `watch:${repo}`);
          if (!(await lease.holds(tx))) throw new LeaseLost(`the watch of ${repo} lost its lease`);
          return await work(tx);
        });
      const pass: Pass = { service, team, repo, projectRef, deps, after, write };
      for (const [what, part] of [["main CI", mainCiPass], ["merged commits", watchPass], ["scheduled runs", scheduledPass], ["merges outside the train", outsidePass]] as const) {
        try {
          await part(pass);
        } catch (error) {
          if (error instanceof LeaseLost) throw error;
          console.warn(`train: the watch of ${repo}'s ${what} failed: ${failure(error)}`);
        }
      }
      await write(async (tx) => {
        if (await isWatch(tx, repo, job.jobId)) await scheduleWatch(tx, repo, clock.now(), WATCH_SECONDS);
        // The repo's steps, revived if they stopped: each pass, so a train never stays stopped past a pass.
        await ensureStep(tx, repo, clock.now());
      });
    } catch (error) {
      // A pass that lost its lease leaves the repo to the one that has it, if any: while the watch is still this
      // job's, none took it on, so its next pass is added here.
      if (!(error instanceof LeaseLost)) throw error;
      await db.transaction(team, async (tx) => {
        if (await isWatch(tx, repo, job.jobId)) await scheduleWatch(tx, repo, clock.now(), WATCH_SECONDS);
      });
    } finally {
      await lease.release();
    }
  });
