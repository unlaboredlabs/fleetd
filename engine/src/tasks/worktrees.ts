// A task's worktree once the task is over. A review's goes when it ends and a cancelled reader's when it is cancelled
// (./follow.ts, ./cancel.ts); a writer's when its PR merges (`MERGED`, below); what stays behind goes with the nightly
// sweep (`WORKTREES`).
//
// A merged writer's worktree (the hub's hub/tasks/index.ts `merged`) goes unless its agent is still at work or
// something of its own will continue it there. What that is on the hub, and what it is here:
// - A case of its tasks' follower, which reads `pr.merged` from the event log in its one process. Here the train adds
//   the job `MERGED` in the transaction that writes the merge (src/train/merge.ts), so it runs once the merge is in,
//   on any instance, and once.
// - `asked`, the tasks whose question no message has answered, and the open CI waits, read under its one lock. Here
//   the task's row (`asked_ms`) and its `ci_waits` rows, read with the row taken, and what its thread's row says of its
//   Monitors.
// - The removal in the background of the hub's process. Here the job `STOP` (./follow.ts): it asks the machine off
//   any transaction, through whichever instance holds it, only while the task is still ended, and writes the row
//   `removed`. One the machine didn't take stays as it is, for the nightly sweep.
//
// The nightly sweep (the hub's hub/tasks/worktrees.ts; its rules are the hub's own, hub/tasks/worktree_rules,
// imported): around 04:00 the machines are asked to remove the worktree of each task that no longer waits and ended over
// `policy.worktree_days` (3) days ago, through the node's safe removal. One holding work that exists only there is
// kept and the person is told once; one the node couldn't remove is tried again the next night, up to MAX_TRIES
// times, then given up on with one line to the person. Each sweep first cancels the tasks still queued under an
// order that closed, which the queue never starts. What that is on the hub, and what it is here:
// - A loop of the hub's process that sleeps until 04:00 in `policy.tz`, else in its machine's zone, and sweeps once
//   soon after each start of the hub. Here the job `WORKTREES`, a chain per team (./sweep/every.ts) while the team
//   has a machine, its next run due at the next 04:00 in `policy.tz`, else in UTC: the service has no zone that is a
//   team's. No sweep follows a start: a due job is run by whichever instance is up, so a restart skips no night.
// - One pass over every ended task, in the hub's memory. Here pages, each a run of the job: it holds no transaction
//   while a machine answers and works each task in short transactions of its own, so one that fails is logged and
//   passed over.
// - Each removal checks the same waits as a storage report, under the task lock. A wait or a failed read leaves
//   the task for a later sweep without counting a failed removal.
// - Only the hub's one process asks a machine for a removal. Here a task that ended may go on again through another
//   instance meanwhile, so a removal is asked as a stop is (./follow.ts `whileEnded`): only while the task is still
//   ended, holding the lease its start waits for.
// - One line per project listing all a sweep kept there. Here one per page: a task is written `flagged` in the
//   transaction that adds the line naming it, so the person is told of it once, whichever instance runs the page.
import type { KeptWorktree, ProjectRef, Task, ThreadRef } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { portError } from "fleetd/hub/tasks/launch";
import {
  closedOrderReason,
  DAY_MS,
  givenUpLine,
  holdsWork,
  keptSummary,
  keptWorktree,
  MAX_TRIES,
  nextRunMs,
  POLICY_TZ_KEY,
  validZone,
  WORKTREE_DAYS,
  WORKTREE_DAYS_KEY,
} from "fleetd/hub/tasks/worktree_rules";
import type { Clock } from "fleetd/shared/clock";
import { addJob, failure, type Job, type JobHandler, numberOf, outsideJob, type Service, type Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { askedAt } from "./calls/question.ts";
import { cancel } from "./cancel.ts";
import { backgroundRunning, recordRemoval, stopThread, whileEnded } from "./follow.ts";
import { waitsOn } from "./message_wake.ts";
import { globalValues } from "./reads/notify.ts";
import { releasable } from "./storage.ts";
import * as every from "./sweep/every.ts";
import { locked, STOP } from "./tasks.ts";

/** A writer's PR merged: `{ taskId }`, added by the train with the merge. */
export const MERGED = "tasks.merged";

/**
 * `MERGED`: the writer's worktree, and the scratch directory that goes with it, are where it goes on, so one that
 * waits on its lead's answer, on CI of its own (often this very merge's `wait_ci`), on a helper, or on a Monitor or a
 * command in the background (a check for its next PR) keeps them: the stop would end what it waits on, and nothing
 * would wake it. Such a task's worktree goes at its next PR's merge, else with the nightly sweep.
 */
export const mergedJob: JobHandler = async ({ tx, clock }, job) => {
  const { taskId } = job.data as { taskId?: unknown };
  const n = typeof taskId === "string" ? numberOf("T", taskId) : undefined;
  const task = n === undefined ? undefined : await locked(tx, n);
  if (n === undefined || !task?.threadRef || task.kind !== "write" || (task.state !== "done" && task.state !== "failed")) return;
  if ((await askedAt(tx, task.taskId)) !== undefined || (await waitsOn(tx, clock, n, task.taskId)) !== undefined) return;
  if (await backgroundRunning(tx, clock.now(), task.threadRef)) return;
  await addJob(tx, STOP, { thread: task.threadRef, removes: task.taskId });
};

// ── The nightly sweep ───────────────────────────────────────────────────────────────────────────────────────────────

/** The nightly sweep's run: `part` absent, the chain's start, which only sets the night's first run. */
export const WORKTREES = "tasks.worktrees";
/**
 * Tasks a run looks at; a full page adds the next run at once. A machine that doesn't answer holds a run for a
 * stop's limit a task, and a page's kept worktrees fit one chat line (WORKTREES_KEPT_MAX).
 */
const PAGE = 25;

type Run = { readonly team: string; readonly clock: Clock; readonly service: Service };
type Ended = { task: Task; flagged: boolean; n: string; version: string };
/** What its machine made of an ended task's worktree. */
type Seen = "removed" | { kept: KeptWorktree } | { failed: string };

const nOf = (task: Task) => numberOf("T", task.taskId) ?? 0;
const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

function into<T>(groups: [ProjectRef, T[]][], r: ProjectRef, item: T): void {
  const g = groups.find(([p]) => sameProject(p, r));
  if (g) g[1].push(item);
  else groups.push([r, [item]]);
}

/** Seconds until the next sweep: 04:00 in the team's `policy.tz`, else in UTC, and a minute away at least. */
export async function untilNext(tx: Tx, clock: Clock): Promise<number> {
  const name = (await globalValues(tx, [POLICY_TZ_KEY])).get(POLICY_TZ_KEY);
  const now = clock.now();
  return Math.ceil(Math.max(nextRunMs(now, name !== undefined && validZone(name) ? name : "UTC") - now, 60_000) / 1000);
}

/** A page of the tasks still queued under an order that is no longer open, after task number `after`. */
async function closedPage(tx: Tx, after: string | undefined): Promise<Task[]> {
  const rows = await tx<{ data: Task }[]>`
    select t.data from tasks t
    where t.state = 'queued' and t.n > ${Number(after ?? 0)}
      and exists (select 1 from workstreams w where 'W' || w.n = t.workstream_id and w.state <> 'open')
    order by t.n limit ${PAGE}`;
  return rows.map((row) => row.data);
}

/** Cancels each: a queued task takes no machine to cancel, and one that started meanwhile is stopped as any other. */
async function closed({ team, service }: Run, page: readonly Task[]): Promise<void> {
  for (const task of page) {
    try {
      await cancel(service, team, { projectRef: task.projectRef, by: "hub" }, task.taskId, closedOrderReason(task.workstreamId));
      console.info(`a task queued under a closed order was cancelled (${task.taskId}, ${task.workstreamId})`);
    } catch (error) {
      console.warn(`a task queued under a closed order was not cancelled (${task.taskId}): ${failure(error)}`);
    }
  }
}

/**
 * A page of the tasks that ended over `policy.worktree_days` days ago whose worktree no sweep has settled (removed or
 * given up), after task number `after`; `flagged`: kept for its work before, and the person told.
 */
async function endedPage(tx: Tx, clock: Clock, after: string | undefined): Promise<Ended[]> {
  const set = Number.parseInt((await globalValues(tx, [WORKTREE_DAYS_KEY])).get(WORKTREE_DAYS_KEY) ?? "", 10);
  const before = clock.now() - (Number.isInteger(set) && set > 0 ? set : WORKTREE_DAYS) * DAY_MS;
  // More days than there have been: nothing is that old.
  if (before < 0) return [];
  return tx<Ended[]>`
    select data as task, worktree is not null as flagged, n, xmin::text as version from tasks
    where state in ('done', 'failed', 'cancelled') and thread_id is not null and (worktree is null or worktree = 'flagged')
      and ended_at < ${isoMs(before)} and n > ${Number(after ?? 0)}
    order by n limit ${PAGE}`;
}

/** Has the task's machine remove its worktree, unless the task goes on again by now (undefined); a removal is written at once. */
function remove({ team, service, clock }: Run, job: Job, ended: Ended, thread: ThreadRef): Promise<Seen | undefined> {
  const { task } = ended;
  return whileEnded(service, team, task.taskId, job.jobId, async (): Promise<Seen> => {
    try {
      await stopThread(service, team, thread, true);
    } catch (error) {
      const e = portError(error);
      return !e.offline && holdsWork(e.message) ? { kept: keptWorktree(task, thread.machineId, e.message) } : { failed: e.message };
    }
    if (!await recordRemoval(service, team, task.taskId)) console.warn(`worktree sweep: outcome not recorded (${task.taskId})`);
    return "removed";
  }, true, tx => releasable(tx, ended, isoMs(clock.now())));
}

/** Counts a failed try at the task's worktree; true once it is given up on. */
async function failed({ team, service }: Run, task: Task, why: string): Promise<boolean> {
  const [row] = await service.db.transaction(team, (tx) => tx<{ tries: string }[]>`update tasks set worktree_tries = worktree_tries + 1 where n = ${nOf(task)} returning worktree_tries as tries`);
  if (!row) throw new Error("its row is gone");
  const tries = Number(row.tries);
  console.warn(`worktree sweep: not removed, ${tries < MAX_TRIES ? "tried again next time" : "given up"} (${task.taskId}, ${tries} tries): ${why}`);
  return tries >= MAX_TRIES;
}

/**
 * Writes the project's tasks of a page `seen` and adds the person's line for those it wrote, in one transaction that
 * takes the project's chat first: a task another write settled meanwhile is not in the line.
 */
async function tell<T>(tx: Tx, clock: Clock, r: ProjectRef, seen: "flagged" | "given_up", items: readonly [number, T][], line: (told: T[]) => { text: string; worktreesKept?: { items: KeptWorktree[] } }): Promise<void> {
  const ns = items.map(([n]) => n).join(",");
  const rows = await tx<{ n: string }[]>`
    update tasks set worktree = ${seen}
    where n = any (string_to_array(${ns}, ',')::bigint[]) and (worktree is null or worktree = 'flagged') and worktree is distinct from ${seen}
      and state in ('done', 'failed', 'cancelled')
    returning n`;
  const wrote = new Set(rows.map((row) => Number(row.n)));
  const told = items.filter(([n]) => wrote.has(n)).map(([, item]) => item);
  if (told.length > 0) {
    const built = line(told);
    const label = built.worktreesKept
      ? `Kept ${built.worktreesKept.items.length} working ${built.worktreesKept.items.length === 1 ? "copy" : "copies"}`
      : "Stopped trying to clean up working copies";
    await recordActivity(tx, clock, r, { kind: "worktree", label, detail: built.text, text: built.text, ...(built.worktreesKept ? { worktreesKept: built.worktreesKept } : {}) });
  }
}

/** One page of ended tasks: each one's worktree asked of its machine, then the person's lines, one per project. */
async function worktrees(run: Run, job: Job, page: readonly Ended[]): Promise<void> {
  const { team, clock, service } = run;
  const kept: [ProjectRef, [number, KeptWorktree][]][] = [];
  const givenUp: [ProjectRef, [number, string][]][] = [];
  for (const ended of page) {
    const { task, flagged } = ended;
    const thread = task.threadRef;
    if (!thread) continue;
    try {
      const seen = await remove(run, job, ended, thread);
      if (seen === undefined || seen === "removed") continue;
      if ("kept" in seen) {
        if (!flagged) into(kept, task.projectRef, [nOf(task), seen.kept]);
      } else if (await failed(run, task, seen.failed)) into(givenUp, task.projectRef, [nOf(task), `${task.taskId} on ${thread.machineId}`]);
    } catch (error) {
      console.warn(`worktree sweep: ${task.taskId} not looked at: ${failure(error)}`);
    }
  }
  const lines = [
    ...kept.map(([r, items]) => [r, (tx: Tx) => tell(tx, clock, r, "flagged", items, (told) => ({ text: keptSummary(told.length), worktreesKept: { items: told } }))] as const),
    ...givenUp.map(([r, items]) => [r, (tx: Tx) => tell(tx, clock, r, "given_up", items, (told) => ({ text: givenUpLine(told) }))] as const),
  ];
  for (const [r, line] of lines) {
    try {
      await service.db.transaction(team, line);
    } catch (error) {
      console.warn(`worktree sweep: the person was not told (${r.machineId}/${r.projectId}): ${failure(error)}`);
    }
  }
}

/** `WORKTREES`: a page of tasks queued under closed orders, then of ended tasks, then the chain's next run. */
export const worktreesJob = outsideJob(
  async (run, job: Job) => {
    const { team, clock, service } = run;
    const step = job.data as every.Step;
    const page = await service.db.transaction(team, async (tx) => {
      if (!(await every.holds(tx, WORKTREES, job))) return undefined;
      if (step.part === "closed") return { closed: await closedPage(tx, step.after) };
      return step.part === "worktrees" ? { ended: await endedPage(tx, clock, step.after) } : {};
    });
    if (!page) return;
    let next: every.Step | undefined;
    if (page.closed) {
      await closed(run, page.closed);
      const last = page.closed.at(-1);
      next = page.closed.length === PAGE && last ? { part: "closed", after: String(nOf(last)) } : { part: "worktrees" };
    } else if (page.ended) {
      await worktrees(run, job, page.ended);
      const last = page.ended.at(-1);
      next = page.ended.length === PAGE && last ? { part: "worktrees", after: String(nOf(last.task)) } : undefined;
    }
    await service.db.transaction(team, async (tx) => {
      if (next) await every.next(tx, WORKTREES, job, 0, next);
      else if (await every.hasMachine(tx)) await every.next(tx, WORKTREES, job, await untilNext(tx, clock), { part: "closed" });
      else await every.end(tx, WORKTREES, job);
    });
  },
  { key: () => WORKTREES },
);

export const WORKTREES_LOOP: every.Loop = { kind: WORKTREES, needed: every.hasMachine };
