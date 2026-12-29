// The watch after a merge. The train waits only for its fast set, so the repo's
// other checks finish after it merged: it watches them on the commit it put on the base, and the checks a batch skips,
// which never ran on the merged tree before. Its fast checks too: they passed on the batch, but the base's own run of
// them can still fail (a check scoped to some paths runs there on a change it skipped on the batch). A check there that
// fails is re-run once, with the other failed jobs of its workflow run and the jobs that need them: a flake or a GitHub
// blip passes then, and opens nothing. One that fails again
// opens a fix order for the project's lead, once per failure, only on the repo's default branch: the same check failing
// on later merges, while its order is still open, is that order's, not a new one, and isn't re-run. When the
// merged-into branch is another open PR's head, the watch opens no order and sends that PR's writer one message naming
// the red check and its run instead; any other non-default branch opens nothing. Runs a person or a schedule started on
// the commit aren't the merge's: the watch leaves them. Nor does it open one for a failure a fix is already under way
// for: an open PR or a write task under way that names the failing test or the run. A job cut off at its time limit reads
// cancelled: it is re-run once too, before anything red beside it, which may only report it (`cutOff`). A check whose error
// links another workflow run of the commit only reports that run's result (`repeats`): it is re-run once that run passed on
// its own re-run, and never blamed on a merge while it hasn't. What it did is kept per commit, so a restart re-runs nothing twice. A watch ends once every check on the commit has finished, no re-run is still to
// show, and after `WATCH_MAX_MS` at most.
import { prUrl as buildPrUrl } from "../../shared/git_host.ts";
import type { ProjectRef } from "../../shared/contracts.ts";
import type { WorkstreamView } from "./host.ts";
import { logOf } from "./checks.ts";
import { failedTests, testLeaf } from "./flaky.ts";
import { type CheckRun, jobOf, TRAIN_CONTEXT, workflowRun } from "./github.ts";
import { hostApi, supported } from "./host_api.ts";
import { pastRerun, rerunsJobs } from "./host_rules.ts";
import { batchNames, defaultBase, gatedName, workflows } from "./next.ts";
import { checkOutcomes, linkedRuns, NOT_THE_MERGES, repeats } from "./main_ci.ts";
import type { Watch } from "./records.ts";
import { askAgain } from "./rerun.ts";
import { type Fast, isRed, short } from "./rules.ts";
import { TRAIN_BY, type Train, writersBranch } from "./service.ts";
import { blame, CUT, repoVerifying } from "./verify.ts";

/** A merged commit is watched at least this long, so checks that start late are seen. */
const WATCH_SETTLE_MS = 5 * 60_000;
/** And at most this long. */
const WATCH_MAX_MS = 6 * 60 * 60_000;
/** A re-run that shows no newer run of its check this long after the train asked for it counts as failed again. */
const RERUN_SHOW_MS = 15 * 60_000;

/** What the watch did about a check's run on a merged commit: re-ran it once, saw that re-run pass, or left it. */
const RERAN = "reran";
const ORDER_DUE = "order_due";
const RECOVERED = "recovered";
const MANUAL = "manual";
/** A fix already under way named its failure: kept once per check and commit, as run 0. */
const FIXING = "fixing";
/** In "Merge, then verify", its failure didn't repeat on the re-run (verify.ts `confirm`): kept as run 0, and left. */
const FLAKY = "flaky";
/** On another open PR's branch, its writer was told of the failure: kept once per check and commit, as run 0. */
const TOLD = "told";
/** On a non-default branch with no open PR or no writer task: no order opened, kept once per check and commit, as run 0. */
const SKIPPED = "skipped";
/** A test name shorter than this names nothing reliably in a PR's or a task's words. */
const NAME_MIN = 8;

/**
 * The checks on a merged commit that failed, in its fast set or not, or that a batch skips: the ones a fix order is
 * for. Outside the checks a batch skips, none for an empty fast set: the train then waited for every check before the
 * merge, except in "Merge, then verify" (`verify`), where the merged tree is one no CI ran on yet. Each with whether it
 * passed on the batch: a fast check the batch doesn't skip. A cancelled one didn't fail, but for those in `cut`.
 */
export function failedAfter(runs: CheckRun[], fast: Fast, batch: string[], verify = false, cut: CheckRun[] = []): [CheckRun, boolean][] {
  const skippedByBatch = (r: CheckRun) => batch.some((n) => gatedName(n, r.name));
  return runs
    .filter((r) => skippedByBatch(r) || ((verify || fast.set.length > 0) && r.name !== TRAIN_CONTEXT))
    .filter((r) => isRed(r) && (r.conclusion !== "cancelled" || cut.includes(r)))
    .map((r) => [r, fast.holds(r.name) && !skippedByBatch(r)]);
}

/**
 * The fix order's text: what failed, where, the run's link, and what to do. `reran`: the train re-ran it once, and it
 * failed again. `onBatch`: it passed on the batch before the merge.
 */
export function fixOrderText(w: Watch, check: CheckRun, reran: boolean, onBatch: boolean): string {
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
 * The message to the base PR's writer when a check fails on its branch after the train merged a stacked PR into it:
 * names each red check and its run URL.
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

/** After a merge onto `base` as `sha`: its checks outside the fast set are watched there from now on. */
export function watchMerge(t: Train, repo: string, base: string, sha: string, prUrl: string, untested = false): void {
  const train = t.records.train(repo);
  if (!train) return;
  const projectRef = t.trainProject(repo, train.projectRef);
  t.records.watchMerge({ repo, sha: sha.toLowerCase(), base, projectRef, prUrl, sinceMs: t.nowMs(), untested });
}

/**
 * In "Test, then merge", right after GitHub merged `tested` (the head CI passed on) as `merged`: whether it landed a
 * tree no CI ran on. The train checked that `checked`, the base then, was in the tested head, but a person's merge to
 * the base after that check and before the merge has GitHub squash onto the moved base where it doesn't require
 * branches up to date. Landed as tested when the merged commit's first parent is the checked base (a squash or a merge
 * commit onto it), or its tree is the tested head's (a rebase merge, whose parent is the PR's own commit before it).
 * Unread, it counts as untested: the watch then takes every check red on it as the merge's, which on a tested merge
 * costs no more than a re-run of a red check. Its watch (`watchMerge`'s `untested`) does the rest, as for a "Merge,
 * then verify" merge.
 */
export async function landedUntested(t: Train, repo: string, merged: string, checked: string | undefined, tested: string): Promise<boolean> {
  const on = checked === undefined ? `the tree of ${short(tested)}, the head its CI passed on` : `${short(checked)}, the base its CI was checked against`;
  try {
    const landed = await hostApi(t, repo).commit(repo, merged);
    if (checked !== undefined && landed.parents[0] === checked.toLowerCase()) return false;
    if (landed.tree === (await hostApi(t, repo).commit(repo, tested)).tree) return false;
    console.warn(
      `train: ${repo}@${short(merged)} landed on ${short(landed.parents[0] ?? "no parent")}, not on ${on}: a tree no CI ran on; its checks are watched as the merge's`,
    );
  } catch (error) {
    console.warn(`train: the merged commit ${repo}@${short(merged)} not read to check it landed on ${on}; its checks are watched as the merge's: ${(error as Error).message}`);
  }
  return true;
}

/**
 * A merge of `tested` the train made but finished only after a restart (the hub died once GitHub merged it, before its
 * watch began): watched now as `watchMerge` would have right after it. The base the train checked went with the hub,
 * so in "Test, then merge" it counts as tested only where it landed the tree CI passed on, `tested`'s. A commit already
 * watched is left as it is.
 */
export async function watchFinished(t: Train, repo: string, base: string, merged: string, prUrl: string, tested: string): Promise<void> {
  const sha = merged.toLowerCase();
  const train = t.records.train(repo);
  if (sha === "" || !train || t.records.watches(repo).some((w) => w.sha === sha)) return;
  const untested = !repoVerifying(t, repo, t.trainProject(repo, train.projectRef)) && (await landedUntested(t, repo, sha, undefined, tested));
  watchMerge(t, repo, base, sha, prUrl, untested);
}

/**
 * Closes open train-opened fix orders whose failing check(s) have since passed on a newer commit on `base`
 * when nothing is running in them (and they are not marked as incidents), or wakes the lead once if they are busy.
 */
export async function healFixOrders(t: Train, repo: string, base: string): Promise<void> {
  const passed = t.sync.passedChecks(repo);
  if (Object.keys(passed).length === 0) return;
  const rows = t.records.fixOrders(repo);
  if (rows.length === 0) return;
  const byOrder = new Map<string, { checks: Set<string>; shas: Set<string>; latestMs: number; healed: boolean }>();
  for (const r of rows) {
    let g = byOrder.get(r.workstreamId);
    if (!g) {
      g = { checks: new Set(), shas: new Set(), latestMs: r.commitMs, healed: false };
      byOrder.set(r.workstreamId, g);
    }
    g.checks.add(r.checkName);
    g.shas.add(r.sha.toLowerCase());
    if (r.commitMs > g.latestMs) g.latestMs = r.commitMs;
    if (r.healedAtMs !== null) g.healed = true;
  }
  for (const [orderId, group] of byOrder) {
    const w = t.host.workstream(orderId);
    if (!w?.open || !w.fromFix) continue;
    const hits: [string, string][] = [];
    let allPassed = true;
    for (const check of group.checks) {
      const hit = passed[check];
      if (!hit || group.shas.has(hit.sha) || hit.atMs <= group.latestMs) {
        allPassed = false;
        break;
      }
      hits.push([check, short(hit.sha)]);
    }
    if (!allPassed || hits.length === 0) continue;
    const summary =
      hits.length === 1
        ? `\`${hits[0]![0]}\` passed on ${base} (${hits[0]![1]}).`
        : `${hits.map(([name, sha]) => `\`${name}\` (${sha})`).join(", ")} passed on ${base}.`;
    if (!t.host.orderBusy(w.projectRef, orderId) && !w.incident && t.host.closeOrder) {
      try {
        await t.host.closeOrder(w.projectRef, orderId, `${summary} Main is green for this check now; no fix needed.`);
        console.info(`train: closed idle fix order ${orderId} on ${repo}: ${summary}`);
        continue;
      } catch (error) {
        console.warn(`train: idle fix order ${orderId} on ${repo} not closed: ${(error as Error).message}`);
      }
    }
    if (!group.healed) {
      const line = `${summary} Fix order ${orderId} may no longer be needed; close it if nothing is left to do.`;
      try {
        await t.host.wakeLead(w.projectRef, line, undefined, orderId);
        t.records.markFixOrderHealed(repo, orderId, t.nowMs());
      } catch (error) {
        console.warn(`train: lead not woken about healed fix order ${orderId} on ${repo}: ${(error as Error).message}`);
      }
    }
  }
}

/**
 * Each pass: every watched commit's checks read, each new failure re-run once or given its fix order on the default
 * branch (or told to the base PR's writer on another open PR's branch; `failedCheck`), and the watch ended once they
 * all finished and no re-run is still to show.
 */
export async function watchPass(t: Train, repo: string): Promise<void> {
  const list = t.records.watches(repo);
  if (list.length === 0) return;
  let def: string;
  try {
    def = await defaultBase(t, repo);
  } catch (error) {
    const message = (error as Error).message;
    t.warnHourly(["watch.default_branch", repo], message, `train: default branch of ${repo} not read for watch: ${message}`);
    return;
  }
  // Iterate newest-first so checks that passed, are still running, finished red, or opened a fix order on a newer
  // watched commit inform older watched commits in the same pass without extra GitHub calls.
  const newerPending = new Set<string>();
  const newerRed = new Set<string>();
  const newerOrdered = new Set<string>();
  const rerunningChecks = new Set<string>();
  const read = new Map<string, CheckRun[]>();
  for (const w of list) {
    const names = w.base === def ? rerunning(t, repo, w.sha) : [];
    if (names.length === 0) continue;
    try {
      read.set(w.sha, await hostApi(t, repo).checkRuns(repo, w.sha, w.base));
    } catch {
      continue; // Read again, and warned of, in its turn below.
    }
    const runs = unshown(t, w, read.get(w.sha)!);
    for (const name of names) if (rerunGoing(name, runs, t.records.watchChecks(repo, w.sha))) rerunningChecks.add(name);
  }
  let recordedPass = false;
  for (const w of [...list].reverse()) {
    const now = t.nowMs();
    if (now - w.sinceMs >= WATCH_MAX_MS) {
      t.records.endWatch(repo, w.sha);
      continue;
    }
    const isDefault = w.base === def;
    const fast = await t.fast(repo, w.base, true);
    if (!fast) continue;
    const wf = await workflows(t, repo, w.base);
    const batch = wf ? batchNames(wf) : [];
    let runs: CheckRun[];
    try {
      runs = unshown(t, w, read.get(w.sha) ?? (await hostApi(t, repo).checkRuns(repo, w.sha, w.base)));
    } catch (error) {
      const message = (error as Error).message;
      t.warnHourly(["watch.checks", repo, w.sha], message, `train: merged commit's checks not read (${repo}@${w.sha}): ${message}`);
      continue;
    }
    recovered(t, w, runs);
    let outcomes: ReturnType<typeof checkOutcomes> | undefined;
    if (isDefault) {
      outcomes = checkOutcomes(runs);
      if (t.sync.recordPassed(repo, w.sha, w.sinceMs, outcomes.passed)) recordedPass = true;
    }
    const events: Events = { read: undefined };
    // The workflow runs it re-ran a job of in this pass: going again, though `runs` read them done.
    const reranNow = new Set<number>();
    let waiting = false;
    // A merge that landed on a base other than the one the train checked is no tested tree: watched as one in "Merge,
    // then verify" is.
    const cut = isDefault ? await cutOff(t, w, runs, events, reranNow, rerunningChecks) : undefined;
    if (cut?.waiting) waiting = true;
    const failed = failedAfter(runs, fast, batch, w.untested || repoVerifying(t, repo, w.projectRef), cut?.failed);
    if (isDefault) {
      const thisRed = new Set<string>();
      const thisOrdered = new Set<string>();
      const reds = failed.map(([r]) => r);
      for (const [check, onBatch] of failed) {
        // Red beside a job that runs again: maybe only for it, as a check that reports CI's result. It is looked at after.
        if (cut?.waiting && check.conclusion !== "cancelled") {
          thisRed.add(check.name);
          continue;
        }
        if (await failedCheck(t, w, check, onBatch, runs, events, reranNow, true, undefined, newerPending, newerRed, rerunningChecks, newerOrdered, thisRed, thisOrdered, reds)) waiting = true;
      }
      for (const name of thisRed) newerRed.add(name);
      for (const name of thisOrdered) newerOrdered.add(name);
    } else if (failed.length > 0) {
      const seenAll = t.records.watchChecks(repo, w.sha);
      const unhandled = failed.filter(([check]) => !nonDefaultSettled(seenAll, check));
      if (unhandled.length > 0) {
        const target = await basePrTarget(t, w);
        if (target === "unread") {
          waiting = true;
        } else if (target === undefined || target.writer === undefined) {
          const why = target === undefined ? "with no open PR" : `(${target.prUrl}, which has no writer task)`;
          console.info(`train: check(s) failed on non-default branch ${w.base} (${repo}@${w.sha}) ${why}; no fix order`);
          for (const [check] of unhandled) t.records.putWatchCheck(repo, w.sha, check.name, 0, SKIPPED, now);
        } else {
          const toTell: BasePrFailure[] = [];
          for (const [check, onBatch] of failed) {
            if (await failedCheck(t, w, check, onBatch, runs, events, reranNow, false, toTell)) waiting = true;
          }
          if (toTell.length > 0 && (await tellBasePrWriter(t, w, target.prUrl, target.writer, toTell, now))) waiting = true;
        }
      }
    }
    if (outcomes) {
      for (const name of outcomes.pending) newerPending.add(name);
    }
    const done = runs.every((r) => r.status === "completed");
    if (done && !waiting && now - w.sinceMs >= WATCH_SETTLE_MS) t.records.endWatch(repo, w.sha);
  }
  if (recordedPass) await healFixOrders(t, repo, def);
}

/** Whether a check on a non-default branch has already been settled for `check`. */
function nonDefaultSettled(seenAll: ReturnType<Train["records"]["watchChecks"]>, check: CheckRun): boolean {
  const seen = seenAll.filter((s) => s.name === check.name);
  return seen.some((s) => s.did === FIXING || s.did === FLAKY || s.did === TOLD || s.did === SKIPPED || (s.did === MANUAL && s.runId === check.id));
}

const sameRef = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

type WriterRef = { projectRef: ProjectRef; taskId: string };

/**
 * When `w.base` is another open PR's head in `w.repo`, that PR and the write task owning it (from its Change on the
 * train, a live write task pointed at it, or a writer whose branch is `w.base`). `"unread"` when GitHub couldn't be
 * read; undefined when no open PR has `w.base` as its head.
 */
async function basePrTarget(t: Train, w: Watch): Promise<{ prUrl: string; writer?: WriterRef } | "unread" | undefined> {
  const repo = w.repo.toLowerCase();
  let pulls;
  try {
    pulls = await hostApi(t, repo).pullsFor(repo, w.base, "open");
  } catch (error) {
    const message = (error as Error).message;
    t.warnHourly(["watch.base_pr", repo, w.sha], message, `train: open PR for ${w.base} on ${repo} not read: ${message}`);
    return "unread";
  }
  const pull = pulls.find((p) => p.head.ref === w.base && (p.head.repo?.full_name.toLowerCase() ?? repo) === repo);
  if (!pull) return undefined;
  const prUrl = buildPrUrl(repo, pull.number);
  const stored = t.records.openFor(repo, pull.number) ?? t.records.latestFor(repo, pull.number);
  const change = stored && t.withWriter(stored);
  const task = change?.taskId !== undefined ? t.host.task(change.taskId) : undefined;
  if (change?.taskId !== undefined && task !== undefined && task.state !== "cancelled") {
    return { prUrl, writer: { projectRef: change.projectRef, taskId: change.taskId } };
  }
  const projects = [w.projectRef, ...t.host.repoProjects(repo).filter((p) => !sameRef(p, w.projectRef))];
  for (const p of projects) {
    const live = t.host.tasksUnderWay?.(p).find((v) => v.pr === prUrl);
    if (live) return { prUrl, writer: { projectRef: p, taskId: live.taskId } };
  }
  const writers = projects.flatMap((p) => t.host.writers(p).map(([taskId, branch]) => [p, taskId, branch] as const));
  const exact = writers.find(([, , branch]) => branch === w.base);
  if (exact) return { prUrl, writer: { projectRef: exact[0], taskId: exact[1] } };
  const matched = writers.find(([, taskId, branch]) => writersBranch(taskId, branch, w.base));
  if (matched) return { prUrl, writer: { projectRef: matched[0], taskId: matched[1] } };
  return { prUrl };
}

/**
 * Tells the base PR's writer once about the red check(s) on its branch, and records `TOLD` so no second message goes.
 * True when messaging failed transiently and the watch must stay to try again next pass.
 */
async function tellBasePrWriter(t: Train, w: Watch, prUrl: string, writer: WriterRef, failed: BasePrFailure[], now: number): Promise<boolean> {
  const names = failed.map((f) => f.check.name).join(", ");
  try {
    await t.host.messageTask(writer.projectRef, TRAIN_BY, writer.taskId, basePrCheckText(w, prUrl, failed));
    console.info(`train: ${names} failed on ${w.base} (${w.repo}@${w.sha}); messaged ${writer.taskId} of ${prUrl}, no fix order`);
    for (const { check } of failed) t.records.putWatchCheck(w.repo, w.sha, check.name, 0, TOLD, now);
    return false;
  } catch (error) {
    const message = (error as Error).message;
    if (t.host.task(writer.taskId)?.state === "cancelled") {
      console.warn(`train: ${names} failed on ${w.base} (${w.repo}@${w.sha}); writer ${writer.taskId} of ${prUrl} was cancelled; no fix order`);
      for (const { check } of failed) t.records.putWatchCheck(w.repo, w.sha, check.name, 0, SKIPPED, now);
      return false;
    }
    t.warnHourly(["watch.base_pr_writer", w.repo, w.sha, writer.taskId], message, `train: writer ${writer.taskId} of ${prUrl} not messaged about ${names} on ${w.base}; tried again next pass: ${message}`);
    return true;
  }
}

/** The commit's workflow runs (id, event), read once a pass when a failed check needs them. */
type Events = { read: [number, string][] | undefined };

/**
 * `runs` with each check whose re-run hasn't shown `RERUN_SHOW_MS` after the train asked for it as it ended before: until
 * then it reads as running (host_rules.ts `awaitReruns`). One whose earlier result is gone counts as failed only if it
 * was red when the watch asked (`RERAN`): one that passed beside it, or that someone else asked for, never does.
 */
function unshown(t: Train, w: Watch, runs: CheckRun[]): CheckRun[] {
  if (!runs.some((r) => r.asked_again)) return runs;
  const floors = t.records.askedAgain(w.repo, w.sha);
  const at = t.records.askedAt(w.repo, w.sha);
  const seen = t.records.watchChecks(w.repo, w.sha);
  const late = (ms: number | undefined) => ms !== undefined && t.nowMs() - ms >= RERUN_SHOW_MS;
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
function recovered(t: Train, w: Watch, runs: CheckRun[]): void {
  const seen = t.records.watchChecks(w.repo, w.sha);
  for (const { name, runId, did } of seen) {
    const settled = seen.some((s) => s.name === name && s.did === RECOVERED);
    if ((did !== RERAN && did !== CUT) || settled) continue;
    const passed = runs.find((r) => r.name === name && r.id !== runId && r.status === "completed" && !isRed(r));
    if (passed) {
      console.info(`train: ${name} re-run after the merge of ${w.repo}@${w.sha} passed; no fix order`);
      t.records.putWatchCheck(w.repo, w.sha, name, passed.id, RECOVERED, t.nowMs());
    }
  }
}

/**
 * Re-runs each job of `w`'s commit that was cut off at its time limit, once, when its workflow run is done; `runs`, the
 * commit's checks. GitHub reports it cancelled, as it does a job someone or a newer push stopped: that one is left.
 * `waiting` while a cut-off job is still to run again or finish; `failed`, those cut off again, or whose re-run hasn't shown.
 */
async function cutOff(t: Train, w: Watch, runs: CheckRun[], events: Events, reranNow: Set<number>, rerunningChecks: Set<string>): Promise<{ failed: CheckRun[]; waiting: boolean }> {
  const { repo, sha } = w;
  const now = t.nowMs();
  const out = { failed: [] as CheckRun[], waiting: false };
  if (!rerunsJobs(repo)) return out;
  for (const r of runs) {
    const seen = t.records.watchChecks(repo, sha).filter((s) => s.name === r.name);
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
    try {
      const read = (events.read ??= await hostApi(t, repo).shaRunEvents(repo, sha));
      const merges = !read.some(([id, event]) => id === run && NOT_THE_MERGES.includes(event));
      if (!merges || !(await hostApi(t, repo).hitTimeLimit?.(repo, job))) {
        t.records.putWatchCheck(repo, sha, r.name, r.id, MANUAL, now);
        continue;
      }
    } catch (error) {
      console.warn(`train: why ${r.name} was cancelled on ${repo}@${sha} not read: ${(error as Error).message}`);
      out.waiting = true;
      // Never told: it counts as cut off with no re-run, so it gets a fix order and no merge is blamed beside it.
      if (!recent) t.records.putWatchCheck(repo, sha, r.name, r.id, CUT, now);
      continue;
    }
    if (before) {
      t.records.putWatchCheck(repo, sha, r.name, r.id, CUT, now);
      out.failed.push(r);
      continue;
    }
    out.waiting = true;
    try {
      supported(await hostApi(t, repo).rerunJob(repo, job), "run one check again");
      console.info(`train: ${r.name} was cut off at its time limit after the merge of ${repo}@${sha}; re-ran it once`);
    } catch (error) {
      console.warn(`train: ${r.name} was cut off at its time limit after the merge of ${repo}@${sha} and GitHub refused its re-run: ${(error as Error).message}`);
      if (recent) continue;
    }
    t.records.putWatchCheck(repo, sha, r.name, r.id, CUT, now);
    reranNow.add(run);
    rerunningChecks.add(r.name);
  }
  return out;
}

/**
 * What the watch does about `check` failing on `w`'s commit (`runs`, its checks; `onBatch`, whether it passed on the
 * batch): nothing more once its failure there has a fix order, or it is a manual or scheduled run. Otherwise the open
 * fix order of the same check takes it; failed again after the train re-ran it, it opens one; failed the first time,
 * its workflow run's failed jobs are re-run once (its own job, outside a workflow run), when that run is done (GitHub
 * re-runs none before, so a run re-run this pass, `reranNow`, waits for the next), each of its red checks recorded. True while the watch still has to see that re-run.
 */
async function failedCheck(
  t: Train,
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
  rerunningChecks?: Set<string>,
  newerOrdered?: ReadonlySet<string>,
  thisRed?: Set<string>,
  thisOrdered?: Set<string>,
  reds: CheckRun[] = [],
): Promise<boolean> {
  const { repo, sha } = w;
  const name = check.name;
  const now = t.nowMs();
  if (isDefault && t.records.fixOrderAt(repo, name, sha) !== undefined) return false;
  const seen = t.records.watchChecks(repo, sha).filter((s) => s.name === name);
  if (seen.some((s) => s.did === FIXING || s.did === FLAKY || s.did === TOLD || s.did === SKIPPED)) return false;
  const due = isDefault && seen.some((s) => s.did === ORDER_DUE);
  const mine = seen.find((s) => s.runId === check.id);
  if (mine && !due && mine.did !== RERAN && mine.did !== CUT) return false;
  if (isDefault) {
    const newer = t.sync.newerCheckStatus(repo, name, sha, w.sinceMs);
    if (newer === "passed") {
      console.info(`train: ${name} failed on older commit ${repo}@${sha}, but already passed on a newer commit on ${w.base}; no fix order`);
      t.records.putWatchCheck(repo, sha, name, 0, SKIPPED, now);
      return false;
    }
    if (!newerRed?.has(name) && (newer === "pending" || newerPending?.has(name))) {
      thisRed?.add(name);
      return true;
    }
  }
  const report = (reran: boolean): Promise<boolean> | boolean => {
    if (!isDefault) {
      toTell?.push({ check, reran });
      return false;
    }
    return fixOrder(t, w, check, reran, onBatch, false, thisOrdered);
  };
  const cutAgain = mine?.did === CUT && seen.some((s) => s.did === CUT && s !== mine);
  if (mine && !due && !cutAgain) {
    if (now - mine.atMs < RERUN_SHOW_MS) return true;
    console.warn(`train: ${name} re-run after the merge of ${repo}@${sha} never showed; ${isDefault ? "opening its fix order" : "telling the base PR's writer"}`);
    thisRed?.add(name);
    return report(true);
  }
  const reran = cutAgain || seen.some((s) => s.did === RERAN);
  const run = workflowRun(check);
  const busy = (id: number) => runs.some((r) => r.status !== "completed" && workflowRun(r) === id);
  if (!reran && run !== undefined && reranNow.has(run)) return true;
  if (!reran && run !== undefined && busy(run)) return due;
  if (run !== undefined) {
    if (events.read === undefined) {
      try {
        events.read = await hostApi(t, repo).shaRunEvents(repo, sha);
      } catch (error) {
        console.warn(`train: merged commit's workflow runs not read (${repo}@${sha}): ${(error as Error).message}`);
        return due;
      }
    }
    if (events.read.some(([r, event]) => r === run && NOT_THE_MERGES.includes(event))) {
      console.info(`train: a manual or scheduled run ${run} of ${name} failed on ${repo}@${sha}; not the merge's, left to it`);
      t.records.putWatchCheck(repo, sha, name, check.id, MANUAL, now);
      return false;
    }
  }
  if (isDefault) {
    if (newerOrdered?.has(name)) {
      t.records.putWatchCheck(repo, sha, name, 0, SKIPPED, now);
      return false;
    }
    const known = t.records.fixOrder(repo, name);
    const order = known && t.host.workstream(known.order);
    if (known && order?.open) {
      if (known.commitMs > w.sinceMs && known.sha !== sha) {
        t.records.putWatchCheck(repo, sha, name, 0, SKIPPED, now);
        return false;
      }
      await attachFailure(t, repo, sha, [name], order, w.sinceMs);
      return false;
    }
    if (due) {
      thisRed?.add(name);
      return fixOrder(t, w, check, reran, onBatch, true, thisOrdered);
    }
  }
  // Its workflow run's failed jobs go again together: with one that repeats another run's result, once that run is done.
  const going = run === undefined ? [check] : runs.filter((r) => workflowRun(r) === run && isRed(r) && r.conclusion !== "cancelled");
  if (isDefault && run !== undefined) {
    for (const r of reran ? [check] : going) {
      const what = await repeating(t, w, r, reran, runs, reds, events.read ?? [], r !== check);
      if (what === "waits") {
        thisRed?.add(name);
        return true;
      }
      if (what === "left" && r === check) {
        console.info(`train: ${name} failed after the merge of ${repo}@${sha} only for another workflow run's result; left to that`);
        t.records.putWatchCheck(repo, sha, name, 0, SKIPPED, now);
        thisRed?.add(name);
        return false;
      }
    }
  }
  if (reran) {
    thisRed?.add(name);
    return report(true);
  }
  // One re-run at a time per check; its own as a cut-off job is over by now, and this failure is a new one.
  if (isDefault && rerunningChecks?.has(name) && !seen.some((s) => s.did === CUT)) {
    thisRed?.add(name);
    return true;
  }
  if (!rerunsJobs(repo)) {
    // Its whole run goes again, or its reporter is asked for it: the checks read as running until that result is in.
    // Asked for before, it reads as failed only with a red result since, or none in time (`unshown`).
    if (t.records.askedAgain(repo, sha, "asked").has(name)) return report(true);
    // Which checks were red is kept before the request goes out, as the request is.
    for (const r of going) t.records.putWatchCheck(repo, sha, r.name, r.id, RERAN, now);
    const out = await askAgain(t, repo, [check], runs);
    // A request with no answer may have been taken: its result is waited for as well.
    if (!out.now && !t.records.askedAgain(repo, sha, "asked").has(name)) {
      for (const r of going) t.records.dropWatchCheck(repo, sha, r.name, r.id, RERAN);
      return out.busy || report(false);
    }
    if (run !== undefined) reranNow.add(run);
    if (isDefault) for (const r of going) rerunningChecks?.add(r.name);
    thisRed?.add(name);
    return true;
  }
  // A check no Actions job reports: nothing re-runs it.
  const job = jobOf(check);
  if (job === undefined) {
    thisRed?.add(name);
    return report(false);
  }
  // Every failed job of its workflow run goes again at once, with the jobs that need them: a gate job that only reports a
  // shard's result never re-runs alone, red again with no test run again (W1096).
  try {
    if (run !== undefined) supported(await hostApi(t, repo).rerunFailedJobs(repo, run), "run a failed check again");
    else supported(await hostApi(t, repo).rerunJob(repo, job), "run one check again");
  } catch (error) {
    console.warn(`train: ${name} failed after the merge of ${repo}@${sha} and GitHub refused its re-run; ${isDefault ? "opening its fix order" : "telling the base PR's writer"}: ${(error as Error).message}`);
    thisRed?.add(name);
    return report(false);
  }
  console.info(`train: ${name} failed after the merge of ${repo}@${sha}; re-ran ${run !== undefined ? `the failed jobs of workflow run ${run}` : `job ${job}`} once`);
  for (const r of going) {
    if (!t.records.watchChecks(repo, sha).some((s) => s.name === r.name && s.did === RERAN)) t.records.putWatchCheck(repo, sha, r.name, r.id, RERAN, now);
    if (isDefault) rerunningChecks?.add(r.name);
  }
  if (run !== undefined) reranNow.add(run);
  thisRed?.add(name);
  return true;
}

/**
 * Whether red `check` on `w`'s commit only repeats the result of another workflow run there (main_ci.ts `repeats`), by
 * its log, when that names no failing test. The log is read only while it matters: when no other run there could hold
 * `check` back, none it links does. One that can't be read settles nothing: `check` is run again once, which makes a new
 * log, and holds no job beside it back; red again, it waits, blamed on no merge, for the next pass to read it, until the
 * watch ends. `beside`: `check` only goes again with another job, which waits for no run whose red jobs ran again already.
 */
async function repeating(t: Train, w: Watch, check: CheckRun, reran: boolean, runs: CheckRun[], failed: CheckRun[], events: [number, string][], beside: boolean): Promise<"waits" | "left" | undefined> {
  const { repo, sha } = w;
  const job = jobOf(check);
  if (job === undefined || check.conclusion === "cancelled") return undefined;
  const ordered = new Set(runs.map((r) => r.name).filter((n) => t.records.fixOrderAt(repo, n, sha) !== undefined));
  const seen = t.records.watchChecks(repo, sha);
  const open = beside ? failed.filter((r) => !seen.some((s) => s.name === r.name && s.did === RERAN) || rerunGoing(r.name, runs, seen)) : failed;
  const comes = (linked: number[]) => repeats(linked, check, reran, runs, open, events, seen, ordered);
  if (comes(runs.flatMap((r) => workflowRun(r) ?? [])) === undefined) return undefined;
  try {
    const log = supported(await hostApi(t, repo).jobLog(repo, job), "show the log of a check");
    return comes(failedTests(log).length > 0 ? [] : linkedRuns(log));
  } catch (error) {
    const message = (error as Error).message;
    t.warnHourly(["watch.repeating", repo, sha, check.name], message, `train: the log of ${check.name} on ${repo}@${short(sha)} not read for the workflow run it may report; ${reran ? "looked at again next pass" : "run again first"}: ${message}`);
    return reran ? "waits" : undefined;
  }
}

export async function attachFailure(t: Train, repo: string, sha: string, checks: string[], { projectRef, workstreamId: order }: WorkstreamView, commitMs = t.nowMs()): Promise<void> {
  const known = t.records.hasFixCommit(repo, sha, order);
  const now = t.nowMs();
  const added = checks.filter(check => t.records.putFixOrder(repo, check, sha, order, now, commitMs));
  if (known || !added.length || t.host.orderBusy(projectRef, order)) return;
  const line = `${added.join(", ")} failed again on ${repo}@${short(sha)}. Nothing is running in ${order}. Resume the fix there if still needed.`;
  await t.host.wakeLead(projectRef, line, undefined, order);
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

/** The checks the watch re-ran on merged commit `sha` that haven't passed or got a fix order since: what the status says is being re-run. */
export function rerunning(t: Train, repo: string, rawSha: string): string[] {
  const sha = rawSha.toLowerCase();
  const seen = t.records.watchChecks(repo, sha);
  const names: string[] = [];
  for (const { name, did } of seen) {
    const settled = seen.some((s) => s.name === name && [RECOVERED, FIXING, FLAKY, TOLD, SKIPPED].includes(s.did)) || t.records.fixOrderAt(repo, name, sha) !== undefined;
    if ((did === RERAN || did === CUT) && !settled && !names.includes(name)) names.push(name);
  }
  return names;
}

/** The checks failing on merged commit `sha` that a fix already under way names: what the status says is being fixed. */
export function fixing(t: Train, repo: string, rawSha: string): string[] {
  const names = t.records.watchChecks(repo, rawSha.toLowerCase()).filter((s) => s.did === FIXING).map((s) => s.name);
  return [...new Set(names)];
}

export async function fixNames(t: Train, repo: string, check: CheckRun): Promise<string[]> {
  const names: string[] = [];
  const run = workflowRun(check);
  if (run !== undefined) names.push(String(run));
  const job = logOf(check);
  if (job !== undefined) {
    try {
      for (const test of failedTests(supported(await hostApi(t, repo).jobLog(repo, job), "show the log of a check"))) {
        const leaf = testLeaf(test);
        if ([...leaf].length >= NAME_MIN && !names.includes(leaf)) names.push(leaf);
      }
    } catch (error) {
      console.warn(`train: job log not read (${repo} job ${job}): ${(error as Error).message}`);
    }
  }
  return names;
}

/**
 * The fix already under way for `check` failing on `w`'s commit: the first open PR (`#n`) or write task under way
 * (its id) whose words name a failing test its job's log names, or its workflow run's id. Undefined for none, and when
 * the open PRs can't be read: a fix order then rather than none.
 */
export async function fixUnderWay(t: Train, w: Watch, check: CheckRun): Promise<string | undefined> {
  const names = await fixNames(t, w.repo, check);
  if (names.length === 0) return undefined;
  const named = (text: string) => names.some((n) => text.includes(n));
  const task = (t.host.tasksUnderWay?.(w.projectRef) ?? []).find((v) => named(v.text));
  if (task) return task.taskId;
  try {
    const pull = (await hostApi(t, w.repo).openPulls(w.repo)).find((p) => named(`${p.title}\n${p.body}`));
    return pull ? `#${pull.number}` : undefined;
  } catch (error) {
    console.warn(`train: open PRs of ${w.repo} not read for a fix under way: ${(error as Error).message}`);
    return undefined;
  }
}

/**
 * Opens the fix order for `check` failing on `w`'s commit (`reran`: again, after its re-run; `onBatch`: it passed on the
 * batch), and records it; in "Merge, then verify", reverts the merge that broke it instead where it can, and leaves a
 * failure that didn't repeat on the re-run as flaky (verify.ts). One cut off at its time limit is no merge's to blame.
 * True while the watch must stay for it: a bisect still waits on a run.
 */
async function fixOrder(t: Train, w: Watch, check: CheckRun, reran: boolean, onBatch: boolean, retry = false, newerOrdered?: Set<string>): Promise<boolean> {
  const repo = w.repo;
  const fix = await fixUnderWay(t, w, check);
  if (fix !== undefined) {
    console.info(`train: ${check.name} failed after the merge of ${repo}@${w.sha}; ${fix} already names it, so no fix order`);
    t.records.putWatchCheck(repo, w.sha, check.name, 0, FIXING, t.nowMs());
    return false;
  }
  // "Merge, then verify", or a merge that landed a tree no CI ran on: the merge that broke it is found and reverted
  // instead, where it can be.
  if (!retry && check.conclusion !== "cancelled" && (w.untested || repoVerifying(t, repo, w.projectRef))) {
    const reran = t.records.watchChecks(repo, w.sha).filter((s) => s.did === RERAN);
    const blamed = await blame(t, w, check, reran);
    if (blamed === "waiting") return true;
    if (blamed === "flaky") {
      t.records.putWatchCheck(repo, w.sha, check.name, 0, FLAKY, t.nowMs());
      t.mainRed.flaky(repo, w.sha, check);
      return false;
    }
    if (blamed === "taken") {
      t.records.putWatchCheck(repo, w.sha, check.name, 0, FIXING, t.nowMs());
      return false;
    }
  }
  try {
    const order = await t.host.openOrder(w.projectRef, fixOrderText(w, check, reran, onBatch), `train-fix:${repo}:${w.sha}:${check.name}`);
    console.info(`train: ${check.name} failed after the merge of ${repo}@${w.sha}; fix order ${order} opened`);
    t.records.putFixOrder(repo, check.name, w.sha, order, t.nowMs(), w.sinceMs);
    newerOrdered?.add(check.name);
  } catch (error) {
    const message = (error as Error).message;
    t.warnHourly(["watch.fix_order", repo, w.sha, check.name], message, `train: fix order for ${check.name} on ${repo} not opened; tried again next pass: ${message}`);
    t.records.putWatchCheck(repo, w.sha, check.name, -1, ORDER_DUE, t.nowMs());
    return true;
  }
  return false;
}
