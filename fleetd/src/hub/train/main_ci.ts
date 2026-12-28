// What Status needs from GitHub beyond the train's own reads: main-branch CI
// per train repo, read in the train's pass at most once a minute.
import type { CiState } from "../../shared/contracts.ts";
import { type CheckRun, workflowRun } from "./checks.ts";
import { checks, isRed } from "./rules.ts";
import { TRAIN_CONTEXT } from "./text.ts";

export const MAIN_CI_EVERY_MS = 60_000;

/** The events of workflow runs a person or a schedule started (a release build, a nightly), not a push or a merge. */
export const NOT_THE_MERGES = ["workflow_dispatch", "schedule"];

/**
 * The workflow runs on a PR's head as `mergesOwn` reads them: a manual run of a workflow that also ran for the PR there
 * is the PR's own CI. A push with a workflow's own token gets a pull_request run that waits for an approval and never
 * starts, so the workflow that pushed starts CI itself (fleetd-cloud's pin bump: #1037 waited on CI over an hour while
 * that run was red, 2026-11-27). A Nightly someone ran on the branch has no pull_request run, and stays left out.
 */
export function prRunEvents(runs: { id: number; event: string; workflow_id?: number }[]): [number, string][] {
  const prs = new Set(runs.filter((r) => r.event.startsWith("pull_request") && r.workflow_id !== undefined).map((r) => r.workflow_id));
  return runs.map((r) => [r.id, NOT_THE_MERGES.includes(r.event) && prs.has(r.workflow_id) ? "pull_request" : r.event]);
}

/**
 * The base's own checks among `runs` on its head: without those of the workflow runs a person or a schedule started
 * there (`events`, the commit's runs and their events), which check nothing the merges did.
 */
export function mergesOwn(runs: CheckRun[], events: [number, string][]): CheckRun[] {
  const theirs = new Set(events.filter(([, event]) => NOT_THE_MERGES.includes(event)).map(([id]) => id));
  return runs.filter((r) => {
    const run = workflowRun(r);
    return run === undefined || !theirs.has(run);
  });
}

/** How many of a failing step's last lines may name the workflow run it reports. */
const LAST_LINES = 5;

/**
 * The workflow runs a job's `log` links as why it failed: one that only reports how another run ended names it so
 * (`CI ended failure on <sha> (<url>)`), in an error line, or in plain output as the last thing its step says before the
 * error of its exit. A link further up, or in the step's own script (its `##[group]`), is no reason.
 */
export function linkedRuns(log: string): number[] {
  const lines = log.split("\n");
  const why = lines.flatMap((line, i) => {
    if (!line.includes("##[error]")) return [];
    if (!line.includes("##[error]Process completed with exit code")) return [line];
    const last = lines.slice(Math.max(0, i - LAST_LINES), i);
    return last.slice(last.findLastIndex((l) => /##\[(?:end)?group\]/.test(l)) + 1);
  });
  return [...new Set(why.flatMap((line) => [...line.matchAll(/\/actions\/runs\/(\d+)/g)].map((m) => Number(m[1]))))];
}

/** What the watch records about a check it is done with on a commit: flaky, reverted, being fixed, skipped or told. */
const SETTLED = ["flaky", "reverted", "fixing", "skipped", "told"];

/**
 * What red `check`, whose failure is about the workflow runs `linked`, comes to: it repeats their result, so it is no
 * failure of its own. `waits`: one of them still runs, or has a red job (among `failed`, those the watch judges) the
 * watch isn't done with. `left`: that run stays red, for the watch to have dealt with there, or passed only since
 * `check` was run again (`reran`) and read it. Undefined for a failure of its own: it links no run of the merge's on
 * the commit, or they passed, and it is run again, or that is what it ran again after. `events`, the commit's workflow
 * runs; `seen`, what the watch did there (`train_watch_checks`); `ordered`, the checks with a fix order there.
 */
export function repeats(
  linked: number[],
  check: CheckRun,
  reran: boolean,
  runs: CheckRun[],
  failed: CheckRun[],
  events: [number, string][],
  seen: { name: string; did: string }[],
  ordered: ReadonlySet<string>,
): "waits" | "left" | undefined {
  const own = workflowRun(check);
  const theirs = mergesOwn(runs, events).filter((r) => workflowRun(r) !== own && linked.includes(workflowRun(r) ?? -1));
  if (theirs.length === 0) return undefined;
  const settled = (r: CheckRun) => ordered.has(r.name) || seen.some((s) => s.name === r.name && SETTLED.includes(s.did));
  if (theirs.some((r) => r.status !== "completed" || (failed.includes(r) && !settled(r)))) return "waits";
  if (theirs.some(isRed)) return "left";
  const passed = Math.max(...theirs.map((r) => Date.parse(r.completed_at ?? "") || 0));
  return reran && Date.parse(check.started_at ?? "") < passed ? "left" : undefined;
}

/** Main-branch CI of one repo as last read. */
export type MainCi = {
  sha: string;
  state: CiState;
  /** Failing check names, at most 10. */
  failing: string[];
  runs: CheckRun[];
  /** When `state` last changed. */
  sinceMs: number;
  /** The last answer from GitHub for it. */
  asOfMs: number;
};

/** The train's rule for a head, applied to the base: no runs yet is pending. */
export function ciState(runs: CheckRun[]): [CiState, string[]] {
  const c = checks(runs);
  if (c.kind === "red") return ["red", c.runs.map((r) => r.name).slice(0, 10)];
  if (c.kind === "green") return ["green", []];
  return ["pending", []];
}

/** The newest commit on the default branch where a check passed, and when that commit was observed. */
export type PassedCheck = { sha: string; atMs: number };
export type PassedMap = Record<string, PassedCheck>;
/** Checks still queued or running on the default branch's latest commit. */
export type PendingChecks = { sha: string; atMs: number; checks: string[] };
export type NewerCheckStatus = "passed" | "pending" | "none";

/**
 * Splits a commit's check runs into checks that passed, finished red, or are still queued or running.
 * A check with any unfinished run counts as pending (not passed). Path-filtered `skipped` checks
 * do not count as passed because they did not run.
 */
export function checkOutcomes(runs: readonly CheckRun[]): { passed: string[]; pending: string[]; failed: string[] } {
  const byName = new Map<string, CheckRun[]>();
  for (const r of runs) {
    if (r.name === TRAIN_CONTEXT) continue;
    let group = byName.get(r.name);
    if (!group) {
      group = [];
      byName.set(r.name, group);
    }
    group.push(r);
  }
  const passed: string[] = [];
  const pending: string[] = [];
  const failed: string[] = [];
  for (const [name, group] of byName) {
    if (group.some((r) => r.status !== "completed")) {
      pending.push(name);
      continue;
    }
    let latest = group[0]!;
    for (const r of group) {
      if (r.id > latest.id) latest = r;
    }
    if (isRed(latest) && latest.conclusion !== "cancelled") failed.push(name);
    else if (!isRed(latest) && latest.conclusion !== "skipped") passed.push(name);
  }
  return { passed, pending, failed };
}

/**
 * Merges `names` that passed on `sha` at `atMs` into `prev`, keeping the newest commit per check.
 * Re-reading the same `sha` never bumps its timestamp; an older commit never overwrites a newer one.
 */
export function mergePassed(prev: PassedMap | undefined, sha: string, atMs: number, names: readonly string[]): { next: PassedMap; changed: boolean } {
  const norm = sha.toLowerCase();
  const base = prev ?? {};
  if (norm === "" || names.length === 0) return { next: base, changed: false };
  let next: PassedMap | undefined;
  for (const name of names) {
    const cur = base[name];
    if (cur && (cur.sha === norm || cur.atMs > atMs)) continue;
    next ??= { ...base };
    next[name] = { sha: norm, atMs };
  }
  return next ? { next, changed: true } : { next: base, changed: false };
}

type RepoCi = { base?: string; lastTryMs?: number; latest?: MainCi; passed?: PassedMap; failed?: PassedMap; pending?: PendingChecks };

export type PassedStore = {
  passedChecks(repo: string): PassedMap;
  putPassedChecks(repo: string, sha: string, atMs: number, names: readonly string[]): boolean;
};

export class GithubSync {
  private readonly ci = new Map<string, RepoCi>();

  constructor(private readonly store?: PassedStore) {}

  private entry(repo: string): RepoCi {
    let e = this.ci.get(repo);
    if (!e) {
      e = {};
      this.ci.set(repo, e);
    }
    return e;
  }

  private loadPassed(repo: string, e: RepoCi): PassedMap | undefined {
    if (e.passed === undefined && this.store) {
      e.passed = this.store.passedChecks(repo);
    }
    return e.passed;
  }

  /** Whether this pass reads main CI; marks the try when it does. */
  takeDue(repo: string, nowMs: number): boolean {
    const e = this.entry(repo);
    const due = e.lastTryMs === undefined || nowMs - e.lastTryMs >= MAIN_CI_EVERY_MS;
    if (due) e.lastTryMs = nowMs;
    return due;
  }

  base(repo: string): string | undefined {
    return this.ci.get(repo)?.base;
  }

  setBase(repo: string, base: string): void {
    this.entry(repo).base = base;
  }

  /** Keeps a read; true when the state changed. `observedMs` is captured before the read so concurrent merges are never stamped older. */
  record(repo: string, sha: string, state: CiState, failing: string[], nowMs: number, runs: CheckRun[] = [], observedMs = nowMs): boolean {
    const e = this.entry(repo);
    const changed = e.latest === undefined || e.latest.state !== state;
    const sinceMs = e.latest && !changed ? e.latest.sinceMs : nowMs;
    e.latest = { sha, state, failing, runs, sinceMs, asOfMs: nowMs };
    const norm = sha.toLowerCase();
    if (norm !== "") {
      const stampMs = Math.min(observedMs, nowMs);
      const outcomes = checkOutcomes(runs);
      const merged = mergePassed(this.loadPassed(repo, e), norm, stampMs, outcomes.passed);
      if (merged.changed) {
        e.passed = merged.next;
        this.store?.putPassedChecks(repo, norm, stampMs, outcomes.passed);
      }
      const mergedFailed = mergePassed(e.failed, norm, stampMs, outcomes.failed);
      if (mergedFailed.changed) e.failed = mergedFailed.next;
      if (outcomes.pending.length > 0) {
        const atMs = e.pending?.sha === norm ? Math.min(e.pending.atMs, stampMs) : stampMs;
        e.pending = { sha: norm, atMs, checks: outcomes.pending };
      } else {
        e.pending = undefined;
      }
    }
    return changed;
  }

  /** Records checks that passed on a default-branch commit (e.g. a watched merge); true if any entry advanced. */
  recordPassed(repo: string, sha: string, atMs: number, names: readonly string[]): boolean {
    const e = this.entry(repo);
    const merged = mergePassed(this.loadPassed(repo, e), sha, atMs, names);
    if (merged.changed) {
      e.passed = merged.next;
      this.store?.putPassedChecks(repo, sha, atMs, names);
    }
    return merged.changed;
  }

  /** Newest known passing commit per check on the default branch. */
  passedChecks(repo: string): PassedMap {
    const e = this.entry(repo);
    return this.loadPassed(repo, e) ?? {};
  }

  /** Whether a strictly newer default-branch commit than `sha` (watched since `sinceMs`) passed or is still running `check`. */
  newerCheckStatus(repo: string, check: string, sha: string, sinceMs: number): NewerCheckStatus {
    const e = this.entry(repo);
    const passed = this.loadPassed(repo, e);
    const norm = sha.toLowerCase();
    const hit = passed?.[check];
    if (hit && hit.sha !== norm && hit.atMs > sinceMs) return "passed";
    const pending = e.pending;
    if (pending && pending.sha !== norm && pending.atMs > sinceMs && pending.checks.includes(check)) {
      const red = e.failed?.[check];
      if (red && red.sha !== norm && red.atMs > sinceMs) return "none";
      return "pending";
    }
    return "none";
  }

  mainCi(repo: string): MainCi | undefined {
    return this.ci.get(repo)?.latest;
  }
}
