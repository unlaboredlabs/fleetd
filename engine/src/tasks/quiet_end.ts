// A task's end wakes its lead only with news (the hub's tasks/index.ts `wakeResult` and `sweepQuietEnds`):
// a failure, a final result or a reply to its lead's or a person's words (./calls/question.ts
// `answered`) wakes it; a turn a done task ends while it still waits (its wait_ci, a Monitor of its own) is a quiet line
// in the lead's next wake, unless that turn opened a PR (./pr.ts `settle`). A
// quiet turn end whose task then stops waiting with no turn after (its Monitor went without firing) is final after
// all, and wakes the lead once two sweeps in a row find it so.
//
// What the hub keeps in memory, and where it is here:
// - Its `quietEnds` map. Here the task's row (`quiet_end_at`, `quiet_pr`, `quiet_idle`), which outlives an instance.
// - Its sweep on the PR lookups' retry loop. Here a job per team (QUIET_ENDS), added by a quiet end and again by each
//   sweep only while the team has quiet ends left: a team with none has no job, so idle workspaces cost nothing.
import { isReviewer } from "../train/plan.ts";
import type { ProjectRef, Task, TaskResult } from "fleetd/contracts";
import { body } from "fleetd/hub/leads/events";
import { endWakesLead, FULL_RESULT_CAP, fullResultText, newPr, resultText, TAIL_MAX, taskResultLines } from "fleetd/hub/tasks/render";
import type { Clock } from "fleetd/shared/clock";
import { type JobHandler, numberOf, type Tx } from "../area.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { owe } from "../leads/owed.ts";
import { waitsOn } from "./message_wake.ts";
import { closedOrder } from "./tasks.ts";

export const QUIET_ENDS = "tasks.quiet_ends";
/** How often a team's quiet ends are swept (the hub's PR_LOOKUP_RETRY_MS, which drives its sweep). */
export const QUIET_SWEEP_SECONDS = 300;
const FULL_CAP_KB = FULL_RESULT_CAP / 1024;
const CAPPED_FULL_RESULT = new RegExp(`\\n\\n\\[cut at ${FULL_CAP_KB} KB of \\d+ KB\\]$`);

/** Whether `fullResult` was cut at `FULL_RESULT_CAP` by `fullResultText`. */
export const isCappedFullResult = (full: string) => CAPPED_FULL_RESULT.test(full);

/** Whether `result.tail` was cut (by `resultText` or by the node's summary tail). */
export const isCutTail = (tail: string) => tail.startsWith("…") || tail.includes("\n…\n");

/**
 * The lead's lines for a finished task, keeping the cut hint honest: never promises `has it whole, in fullResult.`
 * when `fullResult` is not stored or was cut at `FULL_RESULT_CAP`.
 */
function resultLines(task: Task, result: TaskResult, escalated: boolean, waits: string | undefined, fullResult: string | undefined): string {
  const lines = taskResultLines(task.taskId, task.title, result, escalated, waits);
  const promised = `\n  > (Cut: \`agents\` with taskId ${task.taskId} has it whole, in fullResult.)`;
  if (!lines.endsWith(promised)) return lines;
  const base = lines.slice(0, -promised.length);
  if (fullResult === undefined) {
    return `${base}\n  > (Cut: only the end came through; fullResult is not stored.)`;
  }
  if (isCappedFullResult(fullResult)) {
    return `${base}\n  > (Cut: \`agents\` with taskId ${task.taskId} has the first ${FULL_CAP_KB} KB in fullResult; its end and Refs are above.)`;
  }
  return lines;
}

/** A better copy of the same turn (fill or the quiet sweep) replaces its pending line. */
const foldOf = (taskId: string) => `task:${taskId}`;
const priorFold = (taskId: string, at: string) => `turn:${taskId}:${at}`;

/** Independent of the sweep and the lead's queue. The current turn lives in result and full_result. */
export type TurnReports = { waits?: string; prior: { at: string; text: string; waits?: string; cut?: boolean }[] };

/** Keep earlier turns of a waiting task, and any final result the lead has yet to read. A delayed
 * machine read can still address that turn's line after the next one takes its place. */
export async function previousReports(tx: Tx, task: Task): Promise<TurnReports["prior"]> {
  if (!task.result || task.helperOf) return [];
  const r = task.projectRef;
  const [previous] = await tx<{ full: string | null; reports: TurnReports | null }[]>`
    with pending as (
      update lead_triggers set trigger = jsonb_set(trigger, '{fold}', to_jsonb(${priorFold(task.taskId, task.result.at)}::text))
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and trigger ->> 'fold' = ${foldOf(task.taskId)}
      returning 1
    )
    select full_result as full, turn_reports as reports from tasks where n = ${numberOf("T", task.taskId) ?? null}
      and (turn_reports ->> 'waits' is not null or quiet_end_at is not null or exists (select 1 from pending))`;
  if (!previous) return [];
  const prior = previous.reports?.prior ?? [];
  const text = previous.full ?? task.result.tail;
  if (text && prior.reduce((n, p) => n + p.text.length + 2, 0) < FULL_RESULT_CAP) {
    prior.push({ at: task.result.at, text, waits: previous.reports?.waits, cut: !previous.full && isCutTail(text) });
  }
  return prior;
}

/** Only the latest turn goes in result.tail and its wake. The per-task read keeps both turns. */
export function wholeResult(reports: TurnReports | null, full: string | undefined, result?: TaskResult): string | undefined {
  const prior = reports?.prior.filter(p => !p.cut);
  if (!prior?.length) return full;
  const text = [...prior.map(p => p.text), full ?? result?.tail].filter(Boolean).join("\n\n");
  return fullResultText(text) ?? text;
}

const resultIdentity = (task: Task, result: TaskResult) => task.kind === "read" && result.status === "done"
  ? { researchResult: `${task.workstreamId}:${task.taskId}:${result.at}` } : {};

/** Has the team's quiet ends swept in QUIET_SWEEP_SECONDS, unless a sweep nobody has taken yet is due by then. */
async function sweepDue(tx: Tx): Promise<void> {
  await tx`
    insert into jobs (kind, data, due_at) select ${QUIET_ENDS}, '{}'::jsonb, now() + make_interval(secs => ${QUIET_SWEEP_SECONDS})
    where not exists (select 1 from jobs where kind = ${QUIET_ENDS} and leased_until is null and due_at <= now() + make_interval(secs => ${QUIET_SWEEP_SECONDS}))`;
}

/** What done task `task`, ending with `result`, still waits on (its wait_ci, a Monitor of its own); undefined for a
 * failure, an end that was not resumed, or one that waits on nothing. */
const stillWaits = async (tx: Tx, clock: Clock, task: Task, result: TaskResult, escalated: boolean) => {
  const n = numberOf("T", task.taskId);
  return n === undefined || result.status !== "done" || escalated ? undefined : await waitsOn(tx, clock, n, task.taskId);
};

/**
 * Tells task `task`'s lead of its end, `result` (written to its row already), in `end`'s transaction: a failure or a
 * final result wakes it; a turn it ended while it still waits is a quiet line. `prBefore`: the PR its lead knew of
 * before this turn, which a PR its lookup finds now is new against.
 */
export async function endTold(
  tx: Tx, clock: Clock, task: Task, result: TaskResult, escalated: boolean, prBefore: string | undefined,
  { full, prior = [], monitor }: { full?: string; prior?: TurnReports["prior"]; monitor?: boolean } = {},
): Promise<void> {
  const n = numberOf("T", task.taskId) ?? null;
  // A reply to its lead's or a person's words wakes the lead whatever it still waits on; the mark goes with this end.
  const reply = (await tx`update tasks set reply_due = false where n = ${n} and reply_due returning n`).length > 0;
  // The train delivers its own findings and missing-verdict decisions. A routine review end is not a lead turn.
  // Reviews the lead asked for separately, and explicit replies, still go to it.
  if (!reply && task.kind === "review" && (await isReviewer(tx, task.taskId))) return;
  const waits = monitor ? "a Monitor" : await stillWaits(tx, clock, task, result, escalated);
  const reports = waits || prior.length ? { waits, prior } : null;
  const fullResult = full && wholeResult(reports, full, result);
  const fold = foldOf(task.taskId);
  if (waits === undefined || reply || endWakesLead(result, escalated, waits)) {
    await tx`update tasks set turn_reports = ${reports}::jsonb, quiet_end_at = null, quiet_pr = null, quiet_idle = false where n = ${n}`;
    // A reply still says what the task waits on (as on the hub): it isn't finished while that may wake it.
    await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "task_result", workstreamId: task.workstreamId, text: resultLines(task, result, escalated, waits, fullResult), fold, ...resultIdentity(task, result) });
    await owe(tx, clock, task, result.at);
    return;
  }
  await tx`update tasks set turn_reports = ${reports}::jsonb, quiet_end_at = ${result.at}, quiet_pr = ${prBefore ?? null}, quiet_idle = false where n = ${n}`;
  await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "quiet", workstreamId: task.workstreamId, text: resultLines(task, result, escalated, waits, fullResult), fold });
  await sweepDue(tx);
}

/** The project's tasks whose end still waits for its lead's next wake to say it. */
export async function endsUntold(tx: Tx, r: ProjectRef): Promise<Set<string>> {
  const rows = await tx<{ id: string }[]>`select substr(trigger ->> 'fold', ${foldOf("").length + 1}) as id from lead_triggers
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and not quiet
      and trigger ->> 'line' = 'task_result' and starts_with(trigger ->> 'fold', ${foldOf("")})`;
  return new Set(rows.map((row) => row.id));
}

/** Replace the queued line, or send only the missing opening if a wake already took the tail. */
export async function retold(
  tx: Tx, clock: Clock, task: Task, result: TaskResult, escalated: boolean, waits: string | undefined,
  fullResult: string | undefined, missingOpening?: string,
): Promise<void> {
  const r = task.projectRef;
  const current = task.result?.at === result.at;
  const fold = current ? foldOf(task.taskId) : priorFold(task.taskId, result.at);
  const text = resultLines(task, result, escalated, waits, fullResult);
  const updated = await tx`update lead_triggers set trigger = jsonb_set(trigger, '{text}', to_jsonb(${text}::text))
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and trigger ->> 'fold' = ${fold} returning 1`;
  if (updated.length || !waits || missingOpening === undefined || !fullResult) return;
  const opening = resultText(missingOpening, TAIL_MAX);
  const available = isCappedFullResult(fullResult) ? `the first ${FULL_CAP_KB} KB` : "the whole report";
  await wakeLead(tx, clock, r, {
    kind: "line", line: "task_result", workstreamId: task.workstreamId,
    text: [`- ${task.taskId} report updated. \`agents\` with taskId ${task.taskId} now has ${available} in fullResult.`, ...(opening ? body(opening) : [])].join("\n"),
  });
}

/**
 * A PR the lookup found for task `n`'s end at `at` (its row locked): whether it is new after a quiet turn end, so its
 * line wakes the lead. Once it is, it is the PR the lead knows.
 */
export async function prOpened(tx: Tx, n: number, at: string, pr: string): Promise<boolean> {
  const [row] = await tx<{ at: string | null; pr: string | null }[]>`select quiet_end_at as at, quiet_pr as pr from tasks where n = ${n}`;
  if (row?.at !== at || !newPr(row.pr ?? undefined, pr)) return false;
  await tx`update tasks set quiet_pr = ${pr} where n = ${n}`;
  return true;
}

/**
 * `tasks.quiet_ends`: each quiet turn end of the team whose task stopped waiting with no turn after, on two sweeps in
 * a row so a wake on its way isn't taken for one: its result is final now, and wakes its lead. One whose task went on,
 * was cancelled or whose order closed is dropped. It comes again while any are left.
 */
export const quietEndsJob: JobHandler = async ({ tx, clock }) => {
  const rows = await tx<{ n: string; data: Task; full_result: string | null; at: string; idle: boolean }[]>`
    select n, data, full_result, quiet_end_at as at, quiet_idle as idle from tasks where quiet_end_at is not null order by n for update`;
  let left = 0;
  for (const { n, data: task, full_result, at, idle } of rows) {
    const clear = () => tx`update tasks set quiet_end_at = null, quiet_pr = null, quiet_idle = false where n = ${n}`;
    if (!task.result || task.state !== "done" || task.endedAt !== at || (await closedOrder(tx, task))) {
      await clear();
      continue;
    }
    if ((await waitsOn(tx, clock, Number(n), task.taskId)) !== undefined) {
      if (idle) await tx`update tasks set quiet_idle = false where n = ${n}`;
      left++;
    } else if (!idle) {
      await tx`update tasks set quiet_idle = true where n = ${n}`;
      left++;
    } else {
      await clear();
      await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "task_result", workstreamId: task.workstreamId, text: resultLines(task, task.result, false, undefined, full_result ?? undefined), fold: foldOf(task.taskId), ...resultIdentity(task, task.result) });
      await owe(tx, clock, task, task.result.at);
    }
  }
  if (left > 0) await sweepDue(tx);
};
