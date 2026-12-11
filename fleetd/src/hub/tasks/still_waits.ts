// An ended task whose agent still waits on a job of its own: done, with a wait_ci still open or a Monitor it armed that
// may still fire (its thread's `watchingUntil`). Either wakes it by itself, so for the person it is still at work.
//
// The agents list, an order's lanes and the live board show its lane idle with what it waits on, not done, as the
// cloud does for its own (src/tasks/still_up.ts there): the apps word it plainly (app/desktop's screens/live/waits.ts).
// Idle, never `waiting`: that status is the apps' "needs you", and nothing is asked of the person.
import type { Database } from "bun:sqlite";
import type { Task } from "../../shared/contracts.ts";
import type { StillWaits } from "../orders/cards.ts";
import { openCiWaits } from "./ci_wait.ts";
import { numberOf, TaskRecords } from "./records.ts";

/** Every done task that still waits, by task id, with what it waits on and the task: one read of each table. */
export function stillWaiting(db: Database, now: string): Map<string, { task: Task; waits: StillWaits }> {
  const out = new Map<string, { task: Task; waits: StillWaits }>();
  const tasks = TaskRecords.waitingDone(db, now);
  if (tasks.length === 0) return out;
  const ci = openCiWaits(db);
  for (const task of tasks) {
    const monitor = TaskRecords.monitorWait(db, numberOf(task.taskId), now);
    out.set(task.taskId, { task, waits: { ci: ci.get(task.taskId) ?? [], ...(monitor ? { watching: monitor.watching } : {}) } });
  }
  return out;
}
