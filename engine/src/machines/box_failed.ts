// An agent of a bot on the team's own computer that was placed on one of fleetd's computers, which then didn't start:
// it goes back to its bot's computer after a few tries, rather than trying on while that computer has room.
//
// The start gives up at its SPILL_TRIES-th try when that one failed for a real error (a wait is none), and the run
// fails with `boxGaveUp`'s words. The run's end (src/tasks/follow.ts `died`) marks the task (`markBoxFailed`) and
// queues it again with no thread, as a fresh start; placement keeps it on its bot's computer from then on, waiting
// there for a free slot and saying why. Only while that computer takes it back (./own_runners.ts `takesBack`: the
// team's own machines come first, and this one runs agents now): otherwise the start goes on trying, and a task marked
// earlier may go to fleetd's computers again. So does an agent of a bot that lives on fleetd's computers, which has
// nowhere else.
import type { Task } from "fleetd/contracts";
import type { Tx } from "../area.ts";
import { numberOf } from "../auth.ts";

/** The tries in a row such a start makes on fleetd's computers before the agent goes back to its bot's computer. */
export const SPILL_TRIES = 4;

/** The words such a start ends with when its computer didn't start in `tries` tries; `why`: what the last one failed with. */
export const boxGaveUp = (tries: number, why: string) => `Its computer on fleetd's computers didn't start in ${tries} tries, so it goes back to its bot's computer: ${why}`;

/** `boxGaveUp`'s words, as a run's end reads them. */
export const BOX_GAVE_UP = /^Its computer on fleetd's computers didn't start in \d+ tries, so it goes back to its bot's computer/;

/** The line a task kept on its bot's computer `machine` for it waits with. */
export const BOX_FAILED_LINE = (machine: string) => `its computer on fleetd's computers didn't start, so it waits until ${machine} has room for another agent`;

/** The line it waits with while its bot's computer doesn't take it back (./own_runners.ts `takesBack`): it goes on there. */
export const BOX_AGAIN_LINE = "its computer on fleetd's computers didn't start, so it starts there again";

/** Marks the task as one whose computer on fleetd's side didn't start: it stays on its bot's computer from now on. */
export async function markBoxFailed(tx: Tx, task: Pick<Task, "taskId">, ms: number): Promise<void> {
  const n = numberOf("T", task.taskId);
  if (n !== undefined) await tx`update tasks set box_failed_ms = ${ms} where n = ${n}`;
}

/** Whether the task's computer on fleetd's side didn't start (`markBoxFailed`). */
export async function boxFailed(tx: Tx, task: Pick<Task, "taskId">): Promise<boolean> {
  const n = numberOf("T", task.taskId);
  if (n === undefined) return false;
  const [row] = await tx<{ ms: string | null }[]>`select box_failed_ms as ms from tasks where n = ${n}`;
  return row?.ms !== null && row?.ms !== undefined;
}
