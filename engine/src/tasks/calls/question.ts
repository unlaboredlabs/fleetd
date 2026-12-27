// A task's `ask_lead` question as its row keeps it (`asking`, `asked_ms`; ./ask.ts says what they were on the hub):
// what reads it and what answers it, in the caller's transaction; and whether a CI wait of its own (../ci_wait.ts)
// will wake it. Its own file, importing no area, so a task's message (../tasks.ts) and the steers can call it without
// a cycle.
import { numberOf, type Tx } from "../../area.ts";

/** Whether the task's run asked its lead and waits on the answer (the hub's `asking`): a continue waits meanwhile. */
export async function asking(tx: Tx, taskId: string): Promise<boolean> {
  const [row] = await tx<{ asking: boolean }[]>`select asking from tasks where n = ${numberOf("T", taskId) ?? null}`;
  return row?.asking === true;
}

/** When the task asked the question no message has answered yet (the hub's `askedAt`), if one hasn't been. */
export async function askedAt(tx: Tx, taskId: string): Promise<number | undefined> {
  const [row] = await tx<{ asked_ms: string | null }[]>`select asked_ms from tasks where n = ${numberOf("T", taskId) ?? null}`;
  return row?.asked_ms == null ? undefined : Number(row.asked_ms);
}

/** A plain reply answers asks before it was sent; a named one answers that ask and strictly older ones. */
export async function answered(tx: Tx, taskId: string, answerTo: string | null, queuedMs: number): Promise<void> {
  const n = numberOf("T", taskId) ?? null;
  // Serialize with askLead and other answers before computing which questions remain.
  await tx`update tasks set reply_due = true where n = ${n}`;
  const removed = answerTo === null
    ? await tx`delete from task_questions where task_id = ${taskId} and asked_ms < ${queuedMs} returning 1`
    : await tx`delete from task_questions q using task_questions named
        where named.task_id = ${taskId} and named.question_id = ${answerTo} and q.task_id = named.task_id
          and (q.question_id = named.question_id or q.asked_ms < named.asked_ms) returning 1`;
  if (!removed.length) return;
  await tx`update tasks set asked_ms = pending.latest, asking = asking and pending.latest is not null
    from (select max(asked_ms) as latest from task_questions where task_id = ${taskId}) pending where n = ${n}`;
}

/**
 * A run of the task ended while the task waits queued: a question that run asked holds its going on back no longer
 * (the hub lets go of `asking` wherever a run's end ends or recovers its task). True when it held one.
 */
export async function runEnded(tx: Tx, taskId: string): Promise<boolean> {
  return (await tx`update tasks set asking = false where n = ${numberOf("T", taskId) ?? null} and asking returning 1`).length > 0;
}

/** Whether the task waits on CI of its own (`wait_ci`), which wakes it as each wait ends (the steers' `hasCiWait`). */
export async function hasCiWait(tx: Tx, taskId: string): Promise<boolean> {
  return (await tx`select 1 from ci_waits where task_id = ${taskId} limit 1`).length > 0;
}
