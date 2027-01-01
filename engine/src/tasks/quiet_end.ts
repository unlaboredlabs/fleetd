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
import { endWakesLead, FULL_RESULT_CAP, fullResultText, newPr, resultText, TAIL_MAX, taskResultLines, taskTurnLines } from "fleetd/hub/tasks/render";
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

/** While a linked machine's closing reply is missing, fullResult holds the earlier report. */
export const CUT_CLOSING = "\n\n[Cut: only the end of the last reply came through. See result.tail.]";

const CUT_EARLIER = "(Cut: only the end of the earlier report came through.)";

/** Build both views of the same result at turn end and again when the machine supplies its whole reply. */
export function resultTexts(earlier: string | undefined, previousTail: string | undefined, reply: string, partial = false) {
  // Another turn started before the closing reply was read. Keep its available text without repeating the first report.
  if (earlier?.endsWith(CUT_CLOSING) && previousTail) {
    const first = earlier.slice(0, -CUT_CLOSING.length);
    const end = previousTail.startsWith(first) ? previousTail.slice(first.length).trimStart() : previousTail.split("\n…\n").at(-1);
    const available = `${first}\n\n${CUT_EARLIER}\n\n${end}`;
    earlier = isCappedFullResult(first) ? first : fullResultText(available) ?? available;
  }
  if (earlier?.startsWith("…")) earlier = `${CUT_EARLIER}\n\n${earlier}`;
  // A capped fullResult has the beginning only. Keep the conclusion and let resultText reuse the final Refs line.
  const capped = earlier && isCappedFullResult(earlier);
  const joined = capped && previousTail
    ? previousTail.replace(/(\n\nRefs: [^\n]*)?$/, refs => `\n\n${reply}${refs}`)
    : [earlier, reply].filter(Boolean).join("\n\n");
  const tail = resultText(joined, TAIL_MAX);
  // Don't cap the earlier report together with a temporary summary. The whole reply can still fit in part.
  if (partial) return { tail, full: earlier ? earlier + CUT_CLOSING : undefined };
  return { tail, full: capped ? earlier : fullResultText(joined) ?? (earlier ? joined : undefined) };
}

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
  if (fullResult.endsWith(CUT_CLOSING)) return `${base}\n  > (Cut: only the end of the last reply came through. See fullResult for the earlier report.)`;
  if (isCappedFullResult(fullResult)) {
    return `${base}\n  > (Cut: \`agents\` with taskId ${task.taskId} has the first ${FULL_CAP_KB} KB in fullResult; its end and Refs are above.)`;
  }
  if (fullResult.includes(CUT_EARLIER)) return `${base}\n  > ${CUT_EARLIER} See fullResult for the available text.`;
  return lines;
}

/** The lines of a task's end, folded per task: a newer one stands in for one its lead hasn't read yet. */
const foldOf = (taskId: string) => `task:${taskId}`;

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
export async function endTold(tx: Tx, clock: Clock, task: Task, result: TaskResult, escalated: boolean, prBefore: string | undefined, fullResult?: string): Promise<void> {
  const n = numberOf("T", task.taskId) ?? null;
  // A reply to its lead's or a person's words wakes the lead whatever it still waits on; the mark goes with this end.
  const reply = (await tx`update tasks set reply_due = false where n = ${n} and reply_due returning n`).length > 0;
  // The train delivers its own findings and missing-verdict decisions. A routine review end is not a lead turn.
  // Reviews the lead asked for separately, and explicit replies, still go to it.
  if (!reply && task.kind === "review" && (await isReviewer(tx, task.taskId))) return;
  const waits = await stillWaits(tx, clock, task, result, escalated);
  const fold = foldOf(task.taskId);
  await tx`update tasks set quiet_end_at = ${waits ? result.at : null}, quiet_pr = ${waits ? prBefore ?? null : null}, quiet_idle = false where n = ${n}`;
  if (waits) await sweepDue(tx);
  if (waits === undefined || reply || endWakesLead(result, escalated, waits)) {
    // A reply still says what the task waits on (as on the hub): it isn't finished while that may wake it.
    await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "task_result", workstreamId: task.workstreamId, text: resultLines(task, result, escalated, waits, fullResult), fold, ...resultIdentity(task, result) });
    await owe(tx, clock, task, result.at);
    return;
  }
  await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "quiet", workstreamId: task.workstreamId, text: taskTurnLines(task.taskId, task.title, result, waits), fold });
}

/** The project's tasks whose end still waits for its lead's next wake to say it. */
export async function endsUntold(tx: Tx, r: ProjectRef): Promise<Set<string>> {
  const rows = await tx<{ id: string }[]>`select substr(trigger ->> 'fold', ${foldOf("").length + 1}) as id from lead_triggers
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and not quiet
      and trigger ->> 'line' = 'task_result' and starts_with(trigger ->> 'fold', ${foldOf("")})`;
  return new Set(rows.map((row) => row.id));
}

/**
 * Task `task`'s result made again (`result`, its reply read whole, ./kept.ts): the line of its end still held for its
 * lead's wake says it in its place, unless that wake went already. A quiet line of a turn stays: the sweep that makes
 * it final reads the result again. `escalated`: the line said the task was not resumed.
 */
export async function retold(tx: Tx, clock: Clock, task: Task, result: TaskResult, escalated: boolean, fullResult?: string): Promise<void> {
  const r = task.projectRef;
  // A reply's line keeps saying what the task still waits on.
  const text = resultLines(task, result, escalated, await stillWaits(tx, clock, task, result, escalated), fullResult);
  await tx`update lead_triggers set trigger = jsonb_set(trigger, '{text}', to_jsonb(${text}::text))
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and trigger ->> 'fold' = ${foldOf(task.taskId)} and trigger ->> 'line' = 'task_result'`;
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
 * a row so a wake on its way isn't taken for one: its result is final now, and wakes its lead. A task that went on
 * keeps its marker until the next end reads it. Cancelled or closed ones are dropped.
 */
export const quietEndsJob: JobHandler = async ({ tx, clock }) => {
  const rows = await tx<{ n: string; data: Task; full_result: string | null; at: string; idle: boolean }[]>`
    select n, data, full_result, quiet_end_at as at, quiet_idle as idle from tasks where quiet_end_at is not null and state in ('done', 'failed', 'cancelled') order by n for update`;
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
