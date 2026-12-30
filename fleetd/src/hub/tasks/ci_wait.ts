import { noDirectLanding } from "./change.ts";
import { isOwn } from "../../shared/git_host.ts";
// `wait_ci`: a task asks to be woken when a GitHub Actions run, or the checks
// on a PR's head, finish. Each wait is a row in `ci_waits`; every POLL_EVERY_MS the hub reads GitHub for each, and one
// that finished continues its task's thread with one line: the outcome and the failing jobs.
//
// With `merged`, a PR's wait ends only when the PR merges, read from the merge train (a batch merges its PRs by closing
// them, so GitHub alone can't say): a writer whose next step needs another PR in waits on it so. It wakes its task too
// when the PR is closed unmerged (and ends), or is nobody's active work any more (and goes on; train/next_rules.ts
// `adrift`): a failure the PR's own writer is fixing is no news to the others that wait on it. On its own PR, a
// writer's merge wait wakes it when the PR fails on the train, and when the PR's own CI finishes red while the PR waits in the train's line: the
// train sends back only what fails in its own CI, so nothing else would tell the writer (2026-11-23). A writer's CI
// wait on its own PR ends without waking it once the PR passed review and is on the train and its checks passed, or it
// merged: the train sends red CI, conflicts and blocking findings back to it as a new turn, so the writer stays ended
// (2026-12-01, `quietOwnWake`).
import type { Database } from "bun:sqlite";
import type { ChangeState, ProjectRef, TaskId } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { hostOf } from "../../shared/git_host.ts";
import type { Hub } from "../api/hub.ts";
import { parseMs } from "../store/time.ts";
import { limitReset } from "../train/budget.ts";
import { GhError, type CheckRun, type WorkflowRun } from "../train/github.ts";
import { type Hosts, supported } from "../train/host_api.ts";
import type { Tasks } from "./index.ts";
import { taskHooks, taskHost } from "./ports.ts";
import { holdsPr } from "./pr.ts";
import {
  BY,
  HEAD_RED,
  type Merge,
  giveUpMs,
  givenUpLine,
  headRead,
  headRedLine,
  mergeLine,
  notProjectRepo,
  ownPr,
  passed,
  PER_TASK,
  quietOwnWake,
  POLL_EVERY_MS,
  type Read,
  READ_TRIES,
  summary,
  type Target,
  targetFor,
  targetOf,
  targetUrl,
  tooManyWaits,
  type Waiting,
  waitingMerge,
  waitLabel,
  waitNext,
  unreadLine,
} from "./ci_rules.ts";
import { runPool } from "../serve/every.ts";

export {
  CLOSED,
  type Check,
  GIVE_UP_MS,
  headRead,
  type Merge,
  MERGE_GIVE_UP_MS,
  POLL_EVERY_MS,
  type Read,
  READ_TRIES,
  SETTLE_MS,
  summary,
  type Target,
  targetOf,
  targetUrl,
  type Waiting,
  WAITING_ON,
  waitsNote,
} from "./ci_rules.ts";

/** GitHub's reads, and the train's for `merged`; the hub's go through the train and its GitHub reader, tests fake them. */
export type CiReads = {
  read(target: Target): Promise<Read>;
  /** The PR's way to merging, as `by`'s person may see it; `own`, as its writer hears of it, else as others that wait on it do. */
  merge(by: ProjectRef, target: Target, own: boolean): Promise<Merge>;
  /** The task whose PR it is, as the train has it (its Change's writer); undefined when the train doesn't say. */
  writer?(target: Target): string | undefined;
  /** The state of the PR's newest Change on the train; undefined when it has none or doesn't say. */
  state?(target: Target): ChangeState | undefined;
  /** The checks red on the repo's base now, as the train last read its CI. */
  mainFailing?(repo: string): string[];
};

/**
 * Keeps `url` for `taskId` until it finishes, or with `merged` (a PR's only), until it merges. Only a run or PR in one
 * of the task's project's repos, or its own PR's.
 */
export function waitCi(tasks: Tasks, db: Database, now: number, taskId: TaskId, url: string, merged = false): { url: string; next: string } {
  const task = tasks.get(taskId);
  if (!task) throw new ToolError("not_found", `No task ${taskId}.`);
  const target = targetFor(url, merged);
  if (target.kind === "pr" && isOwn(target.number)) throw noDirectLanding();
  const canonical = targetUrl(target);
  if ((hostOf(target.repo).id !== "github" || !ownPr(task, target)) && !tasks.reposOf(task.projectRef).some((repo) => holdsPr(repo, canonical))) throw notProjectRepo(target);
  const open = db.query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM ci_waits WHERE task_id = ? AND url <> ?").get(taskId, canonical)?.n ?? 0;
  if (open >= PER_TASK) throw tooManyWaits(taskId, open);
  // Asked again, a wait keeps its start and the failure it last woke for; the newest call says which kind it is.
  db.query(
    `INSERT INTO ci_waits (rowid, task_id, url, created_ms, merged) VALUES (
       (SELECT rowid FROM ci_waits WHERE task_id = ?1 AND url = ?2 ORDER BY (merged IS NULL) = (?4 IS NULL) DESC LIMIT 1),
       ?1, ?2, ?3, ?4)
     ON CONFLICT DO UPDATE SET
       created_ms = CASE WHEN (excluded.merged IS NULL) = (merged IS NULL) THEN created_ms ELSE excluded.created_ms END,
       merged = CASE WHEN excluded.merged IS NULL THEN NULL ELSE COALESCE(merged, '') END`,
  ).run(taskId, canonical, now, merged ? "" : null);
  const own = target.kind === "pr" && task.kind === "write" && [task.pr, task.result?.prUrl].some((p) => p !== undefined && p.toLowerCase() === canonical.toLowerCase());
  return { url: canonical, next: waitNext(merged, own) };
}

/** A wait with `merged` keeps the failure it last woke its task for ('' none); NULL for a CI wait. */
type WaitRow = { rowid: number; task_id: string; url: string; created_ms: number; errors: number; merged: string | null; progress: string | null };

/** Every open wait: task, URL, when asked, GitHub reads failed in a row, and a merge wait's last told failure. */
function ciWaits(db: Database): WaitRow[] {
  try {
    return db.query<WaitRow, []>("SELECT rowid, task_id, url, created_ms, errors, merged, progress FROM ci_waits ORDER BY created_ms").all();
  } catch (error) {
    console.warn("ci waits not read:", error);
    return [];
  }
}

/** Each task's open wait URLs, by task id; a wait with `merged` says so. Its waits on the PR `except` left out. */
export function openCiWaits(db: Database, except?: string): Map<string, string[]> {
  const target = except === undefined ? undefined : targetOf(except);
  const skip = target === undefined ? undefined : targetUrl(target).toLowerCase();
  const open = new Map<string, string[]>();
  for (const w of ciWaits(db)) {
    if (w.url.toLowerCase() === skip) continue;
    open.set(w.task_id, [...(open.get(w.task_id) ?? []), waitLabel(w.url, w.merged !== null)]);
  }
  return open;
}


/** How far each task's CI waits' checks have got, by task id, then by the wait's URL, as last read: "7 of 12 checks
 * done". A wait with no running checks read yet, or on a merge, has none. */
export function ciProgress(db: Database): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const w of ciWaits(db)) {
    const m = /^(\d+)\/(\d+)$/u.exec(w.progress ?? "");
    if (m === null || w.merged !== null) continue;
    const byUrl = out.get(w.task_id) ?? new Map<string, string>();
    byUrl.set(w.url, `${m[1]} of ${m[2]} checks done`);
    out.set(w.task_id, byUrl);
  }
  return out;
}

/** Keeps how far a CI wait's checks have got, when it moved: the apps say it while the task waits. */
function setProgress(db: Database, wait: WaitRow, read: Read): void {
  if (read.kind !== "running" || read.done === undefined || read.total === undefined) return;
  const progress = `${read.done}/${read.total}`;
  if (progress === wait.progress) return;
  try {
    db.query("UPDATE ci_waits SET progress = ? WHERE rowid = ? AND url = ? AND created_ms = ? AND merged IS NULL")
      .run(progress, wait.rowid, wait.url, wait.created_ms);
  } catch (error) {
    console.warn(`ci wait: progress not kept (${wait.task_id}):`, error);
  }
}

function done(db: Database, wait: WaitRow): void {
  try {
    db.query("DELETE FROM ci_waits WHERE rowid = ? AND url = ? AND created_ms = ? AND merged IS ?")
      .run(wait.rowid, wait.url, wait.created_ms, wait.merged);
  } catch (error) {
    console.warn(`ci wait not cleared (${wait.task_id}):`, error);
  }
}

function told(db: Database, wait: WaitRow, why: string): void {
  try {
    db.query("UPDATE ci_waits SET merged = ? WHERE rowid = ? AND url = ? AND created_ms = ? AND merged IS ?")
      .run(why, wait.rowid, wait.url, wait.created_ms, wait.merged);
  } catch (error) {
    console.warn(`merge wait: failure not kept (${wait.task_id}):`, error);
  }
}

function setErrors(db: Database, wait: WaitRow, errors: number): void {
  try {
    db.query("UPDATE ci_waits SET errors = ? WHERE rowid = ? AND url = ? AND created_ms = ? AND merged IS NULL")
      .run(errors, wait.rowid, wait.url, wait.created_ms);
  } catch (error) {
    console.warn(`ci wait: errors not counted (${wait.task_id}):`, error);
  }
}

/** Bounded concurrency helper for deduplicated GitHub reads inside a single CI-wait pass. */
const CI_READ_CONCURRENCY = 6;

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function waiter(
  db: Database,
  wait: WaitRow,
  target: Target,
  reads: CiReads,
  writerDone?: Set<string>,
) {
  if (target.kind !== "pr" || !reads.writer) return wait.task_id;
  try {
    const key = targetUrl(target).toLowerCase();
    if (!writerDone || !writerDone.has(key)) {
      reads.writer(target);
      writerDone?.add(key);
    }
    return db.query<{ task_id: string }, [number, string, number, string | null]>(
      "SELECT task_id FROM ci_waits WHERE rowid = ? AND url = ? AND created_ms = ? AND merged IS ?")
      .get(wait.rowid, wait.url, wait.created_ms, wait.merged)?.task_id;
  } catch (error) {
    console.warn(`ci wait: writer not read (${wait.url}):`, error);
    return undefined;
  }
}

/**
 * One pass: each finished wait wakes its task and goes. A wait of a failed, cancelled or deleted task, or of one whose
 * order is closed (its token went with it), goes silently.
 * `openBlocking` gives a PR's still-open blocking findings for its line. Returns how many tasks were woken.
 */
export async function pollCiWaits(
  tasks: Tasks,
  db: Database,
  now: number,
  reads: CiReads,
  openBlocking: (prUrl: string) => string = () => "",
): Promise<number> {
  type ActiveWait = {
    wait: WaitRow;
    target: Target;
    key: string;
    taskId: string;
    task: NonNullable<ReturnType<Tasks["get"]>>;
    /** A merge wait on the task's own PR. */
    own: boolean;
  };
  const mergeKey = (w: ActiveWait) => [w.task.projectRef.machineId, w.task.projectRef.projectId, w.key, w.own].join("\u0000");
  const writerDone = new Set<string>();
  const active: ActiveWait[] = [];
  for (const wait of ciWaits(db)) {
    const target = targetOf(wait.url);
    if (!target) {
      done(db, wait);
      continue;
    }
    const taskId = waiter(db, wait, target, reads, writerDone);
    if (!taskId) continue;
    let task: ReturnType<Tasks["get"]>;
    try {
      task = tasks.get(taskId);
    } catch (error) {
      console.warn("ci wait: task not read:", error);
      continue;
    }
    if (!task || task.state === "cancelled" || task.state === "failed" || tasks.closedOrder(task)) {
      done(db, wait);
      continue;
    }
    active.push({ wait, target, key: targetUrl(target).toLowerCase(), taskId, task, own: wait.merged !== null && ownPrWait(task, target, reads) });
  }
  if (active.length === 0) return 0;

  // Deduplicate GitHub reads and train-merge reads across all waits in this pass, and fetch distinct targets
  // with bounded concurrency so many waits sharing a PR/run only hit GitHub once per pass.
  const readTargets = new Map<string, Target>();
  const mergeTargets = new Map<string, { projectRef: ProjectRef; target: Target; own: boolean }>();
  for (const item of active) {
    if (item.wait.merged === null) {
      if (!readTargets.has(item.key)) readTargets.set(item.key, item.target);
    } else {
      const mKey = mergeKey(item);
      if (!mergeTargets.has(mKey)) mergeTargets.set(mKey, { projectRef: item.task.projectRef, target: item.target, own: item.own });
    }
  }
  const readCache = new Map<string, Settled<Read>>();
  const mergeCache = new Map<string, Settled<Merge>>();
  const fetchWork: (() => Promise<void>)[] = [];
  for (const [key, target] of readTargets) {
    fetchWork.push(async () => {
      try {
        readCache.set(key, { ok: true, value: await reads.read(target) });
      } catch (error) {
        readCache.set(key, { ok: false, error });
      }
    });
  }
  for (const [mKey, { projectRef, target, own }] of mergeTargets) {
    fetchWork.push(async () => {
      try {
        mergeCache.set(mKey, { ok: true, value: await reads.merge(projectRef, target, own) });
      } catch (error) {
        mergeCache.set(mKey, { ok: false, error });
      }
    });
  }
  await runPool(fetchWork, CI_READ_CONCURRENCY, (fn) => fn());

  const cachedRead = async (target: Target): Promise<Read> => {
    const key = targetUrl(target).toLowerCase();
    const hit = readCache.get(key);
    if (hit) {
      if (hit.ok) return hit.value;
      throw hit.error;
    }
    try {
      const value = await reads.read(target);
      readCache.set(key, { ok: true, value });
      return value;
    } catch (error) {
      readCache.set(key, { ok: false, error });
      throw error;
    }
  };
  const cachedReads: CiReads = { ...reads, read: cachedRead };

  let woken = 0;
  for (const item of active) {
    const { wait, target, taskId, task, own } = item;
    const { url, created_ms: created, errors, merged } = wait;
    // The line, and for a merge wait that goes on after it, the failure it tells.
    let line: string | undefined;
    let goesOn: string | undefined;
    if (merged === null) {
      try {
        const read = await cachedRead(target);
        if (errors > 0) setErrors(db, wait, 0);
        setProgress(db, wait, read);
        // Its own PR passed review and is on the train, green or merged: no news, so its writer stays ended.
        if (target.kind === "pr" && ownPrWait(task, target, reads) && quietOwnWake(read, reads.state?.(target))) {
          console.info(`ci wait: ${taskId}'s own PR passed review and is on the train; its wait ends without a wake (${url})`);
          done(db, wait);
          continue;
        }
        line = summary(target, read);
        if (line !== undefined && target.kind === "pr") line += sameAsMain(reads, target, read);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        // GitHub's rate limit is used up: no failure of the wait, which reads again once it resets.
        if (limitReset(error) !== undefined) continue;
        if (errors + 1 < READ_TRIES) {
          console.warn(`ci wait: GitHub not read (${url}): ${why}`);
          setErrors(db, wait, errors + 1);
        } else {
          line = unreadLine(url, why);
        }
      }
    } else {
      // A merge read that fails (the train's records busy) leaves the wait as it is, for the next pass.
      const got = mergeCache.get(mergeKey(item));
      let m: Merge;
      try {
        if (got) {
          if (!got.ok) throw got.error;
          m = got.value;
        } else {
          m = await reads.merge(task.projectRef, target, own);
        }
      } catch (error) {
        console.warn(`merge wait: the train not read (${url}):`, error);
        continue;
      }
      if (m.kind === "pending") {
        const red = own ? await headRed(cachedReads, target, url) : undefined;
        if (red !== undefined && merged !== red[0]) [line, goesOn] = [red[1], red[0]];
        // Back on its way, its next failure wakes the task again.
        else if (red === undefined && merged !== "") told(db, wait, "");
      } else if (m.kind === "failed" && m.why !== merged) {
        line = mergeLine(url, m, own);
        goesOn = m.why;
      } else if (m.kind === "merged" || m.kind === "over") line = mergeLine(url, m, own);
    }
    const givenUp = now - created >= giveUpMs(merged !== null);
    if (line === undefined && givenUp) {
      line = givenUpLine(url, merged !== null);
      goesOn = undefined;
    }
    if (line === undefined || waiter(db, wait, target, reads, writerDone) !== taskId) continue;
    // A PR's CI wake carries its still-open blocking findings, so a writer back from a rebase still fixes them.
    const open = target.kind === "pr" && task.kind !== "review" && merged === null ? openBlocking(targetUrl(target)) : "";
    if (open !== "") line = `${line}\n\n${open}`;
    try {
      await tasks.message({ projectRef: task.projectRef, by: BY }, taskId, line);
      woken += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Kept, to try again on the next pass, until it is given up.
      if (!givenUp) {
        console.warn(`ci wait: task not woken (${taskId}): ${message}`);
        continue;
      }
      console.warn(`ci wait: given up unsent (${taskId}): ${message}`);
    }
    if (goesOn !== undefined && !givenUp) told(db, wait, goesOn);
    else done(db, wait);
  }
  return woken;
}

/** Whether a merge wait on `target` is the task's wait on its own PR: a writer's, of the PR the train has as its. */
function ownPrWait(task: NonNullable<ReturnType<Tasks["get"]>>, target: Target, reads: CiReads): boolean {
  if (task.kind === "review") return false;
  const url = targetUrl(target).toLowerCase();
  return reads.writer?.(target) === task.taskId || [task.pr, task.result?.prUrl].some((p) => p !== undefined && p.toLowerCase() === url);
}

/** The PR's own head finished red: what the wait keeps for it, and the writer's line; undefined otherwise or unread. */
async function headRed(reads: CiReads, target: Target, url: string): Promise<[string, string] | undefined> {
  let read: Read;
  try {
    read = await reads.read(target);
  } catch (error) {
    console.warn(`merge wait: the PR's own CI not read (${url}):`, error);
    return undefined;
  }
  const line = headRedLine(url, read);
  return line === undefined || read.kind !== "finished" ? undefined : [`${HEAD_RED}${read.label}`, `${line}${sameAsMain(reads, target, read)}`];
}

/**
 * A PR's red checks that are red on its base too: re-run, each hangs or fails again and takes one of the repo's places
 * in CI from the base's fix, so the line says to leave them ('' otherwise).
 */
function sameAsMain(reads: CiReads, target: Target, read: Read): string {
  if (read.kind !== "finished" || read.failing.length === 0) return "";
  const main = reads.mainFailing?.(target.repo) ?? [];
  const same = read.failing.filter((name) => main.includes(name));
  return same.length === 0 ? "" : ` ${same.join(", ")} ${same.length === 1 ? "is" : "are"} red on main too: don't re-run ${same.length === 1 ? "it" : "them"}, as the train rebases your PR once main's fix lands.`;
}

/** A failed read's error in the host's own answer, "500: Server Error", where it gave one. */
const said = (error: unknown) => (error instanceof GhError && error.answer ? new Error(`${error.answer.status}: ${error.answer.message}`) : error);
const rethrow = (error: unknown): never => {
  throw said(error);
};

/** The train's reads a merge wait needs (train/next.rs `upstream`). */
export type MergeReads = {
  upstream(url: string): Promise<Waiting | undefined>;
  /** The same as an agent of the bot `by` that waits on somebody else's PR hears of it: failed only once nobody works on it. */
  others?(by: ProjectRef, url: string): Promise<Waiting | undefined>;
  /** The task id of the PR's writer on the train. */
  writer?(url: string): string | undefined;
  /** The state of the PR's newest Change on the train. */
  state?(url: string): ChangeState | undefined;
  /** The checks red on the repo's base now. */
  mainFailing?(repo: string): string[];
};

/** A merge wait's answer from the train's reads. */
export async function mergeOf(train: MergeReads | undefined, by: ProjectRef, target: Target, own: boolean): Promise<Merge> {
  // Until the train sets its reads, a merge wait waits (and is given up on after MERGE_GIVE_UP_MS).
  if (!train) return { kind: "pending" };
  const url = targetUrl(target);
  return waitingMerge(await (own || !train.others ? train.upstream(url) : train.others(by, url)));
}

// Some hosts omit completion times. Start the same settling interval when we first see the whole
// completed set. A changed head, result or run starts over. A hub restart only adds a wait.
type Observation = { signature: string; since: number };

export function readHead(hub: Hub, target: Target, sha: string, statuses: string[], runs: CheckRun[]): Read {
  const now = hub.clock.now();
  let observed: number | undefined;
  if (hostOf(target.repo).id !== "github") {
    const seen = hub.area("ci_check_observations", () => new Map<string, Observation>());
    const url = targetUrl(target);
    const complete = statuses.every(s => s === "completed") && runs.every(c => c.status === "completed");
    if (complete && runs.some(c => !c.completed_at)) {
      const signature = JSON.stringify([sha, runs.map(c => JSON.stringify([c.id, c.job_id, c.name, c.conclusion])).sort()]);
      const last = seen.get(url);
      observed = last?.signature === signature ? last.since : now;
      seen.set(url, { signature, since: observed });
    } else seen.delete(url);
  }
  const checks = runs.map(c => ({
    name: c.name, status: c.status, conclusion: c.conclusion ?? undefined,
    completedMs: c.completed_at ? parseMs(c.completed_at) : observed,
  }));
  return headRead(sha, statuses, checks, now);
}

/** The hub's reads of a target's host, through the train's reader, and its merge reads, the train's. */
export function hubReads(hub: Hub, hosts: Hosts, train?: MergeReads): CiReads {
  return {
    async merge(by, target, own) {
      // A disconnected host has no upstream answer. Only a connected train can say the PR merged.
      if (hostOf(target.repo).id !== "github") {
        try {
          taskHost(hosts, target.repo);
        } catch {
          return { kind: "over", disconnected: true, why: `Check the connection to ${hostOf(target.repo).name} and call wait_ci again.` };
        }
      }
      return mergeOf(train, by, target, own);
    },
    writer: (target) => train?.writer?.(targetUrl(target)),
    state: (target) => train?.state?.(targetUrl(target)),
    mainFailing: (repo) => train?.mainFailing?.(repo) ?? [],
    async read(target) {
      const host = taskHost(hosts, target.repo);
      if (target.kind === "run") {
        let r: WorkflowRun;
        try {
          r = supported(await host.workflowRun(target.repo, target.id), "read a workflow run");
        } catch (error) {
          if (error instanceof GhError && error.answer?.status === 404) return { kind: "over", why: "is not a run GitHub has" };
          throw said(error);
        }
        if (r.status !== "completed") return { kind: "running" };
        const list = supported(await host.runJobs(target.repo, target.id).catch(rethrow), "list a workflow run's jobs");
        return {
          kind: "finished",
          ...(typeof r.conclusion === "string" ? { conclusion: r.conclusion } : {}),
          label: r.name ?? "run",
          failing: list.filter((j) => !passed(j.conclusion)).flatMap((j) => (typeof j.name === "string" ? [j.name] : [])),
          total: list.length,
        };
      }
      const pull = await host.pull(target.repo, target.number);
      if (pull.merged === true || (pull.merged_at ?? null) !== null) return { kind: "over", why: "was merged" };
      if (pull.state !== "open") return { kind: "over", why: "was closed" };
      const sha = pull.head.sha;
      const statuses = (await host.shaRuns(target.repo, sha).catch(rethrow)).flatMap((r) => (typeof r.status === "string" ? [r.status] : []));
      const runs = await host.checkRuns(target.repo, sha, pull.base.ref);
      return readHead(hub, target, sha, statuses, runs);
    },
  };
}

/** Every POLL_EVERY_MS: reads GitHub for each open wait and wakes the tasks whose CI finished. */
export async function run(hub: Hub, tasks: Tasks, sleep: (ms: number) => Promise<void>): Promise<void> {
  const signal = hub.shutdown.signal;
  let every = POLL_EVERY_MS;
  while (!signal.aborted) {
    await sleep(every);
    if (signal.aborted) return;
    // GitHub is read through the train's reader; until the train sets it, waits stay open.
    const train = taskHooks(hub).train;
    if (!train) continue;
    // Spread out while GitHub's budget is low, until it resets.
    every = train.github.spread(POLL_EVERY_MS);
    const seen = hub.area("ci_check_observations", () => new Map<string, Observation>());
    // Polls can be farther apart than the settling interval. Keep observations until the wait ends.
    if (seen.size) {
      const waiting = new Set(ciWaits(hub.db.conn).map(w => w.url));
      for (const url of seen.keys()) if (!waiting.has(url)) seen.delete(url);
    }
    const reviews = taskHooks(hub).reviews;
    const n = await pollCiWaits(tasks, hub.db.conn, hub.clock.now(), hubReads(hub, train, train.merges), (pr) => reviews?.openBlocking(pr) ?? "");
    if (n > 0) console.info(`${n} tasks woken by the CI they waited on`);
  }
}
