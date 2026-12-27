// A helper's end, sent to its writer by a job (./helpers.ts `helperAnswerJob`). Apart from ./helpers.ts so the start
// that fails a queued helper (./tasks.ts) adds it without importing the spawn.
import type { Task } from "fleetd/contracts";
import { addJob, type Tx } from "../area.ts";

/** `tasks.helper_answer`: a helper's end, sent to its writer. */
export const HELPER_ANSWER = "tasks.helper_answer";
/** How long the answer of an end whose reply was cut waits for its read whole (./kept.ts reads it within 5 s). */
const WHOLE_WAIT_SECONDS = 8;

/** A helper's end at `task.endedAt`, sent to its writer by a job; `cut`: its reply is still to be read whole. */
export async function answerLater(tx: Tx, task: Task, cut: boolean): Promise<void> {
  if (task.helperOf === undefined || task.endedAt === undefined) return;
  await addJob(tx, HELPER_ANSWER, { task: task.taskId, at: task.endedAt }, cut ? WHOLE_WAIT_SECONDS : 0);
}
