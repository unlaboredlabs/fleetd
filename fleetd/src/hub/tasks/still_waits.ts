// An ended task whose agent still waits: done, with a wait_ci still open, a Monitor it armed that may still fire (its
// thread's `watchingUntil`), or an `ask_lead` question no message has answered yet. Each wakes it by itself (the answer
// continues it), so for the person it is still at work.
//
// The agents list, an order's lanes and the live board show its lane idle with what it waits on, not done, as the
// cloud does for its own (src/tasks/still_up.ts there): the apps word it plainly (app/desktop's screens/live/waits.ts).
// Idle, never `waiting`: that status is the apps' "needs you", and nothing is asked of the person.
import type { Database } from "bun:sqlite";
import type { Task } from "../../shared/contracts.ts";
import type { StillWaits } from "../orders/cards.ts";
import { ciProgress, openCiWaits } from "./ci_wait.ts";
import { numberOf, TaskRecords } from "./records.ts";

/** Every done task that still waits, by task id, with what it waits on and the task: one read of each table. */
export function stillWaiting(db: Database, now: string): Map<string, { task: Task; waits: StillWaits }> {
  const out = new Map<string, { task: Task; waits: StillWaits }>();
  const tasks = TaskRecords.waitingDone(db, now);
  const asking = TaskRecords.askingDone(db);
  if (tasks.length === 0 && asking.length === 0) return out;
  const ci = openCiWaits(db);
  const progress = ciProgress(db);
  const asked = new Set(asking.map((t) => t.taskId));
  for (const task of [...tasks, ...asking]) {
    if (out.has(task.taskId)) continue;
    const monitor = TaskRecords.monitorWait(db, numberOf(task.taskId), now);
    out.set(task.taskId, {
      task,
      waits: {
        // Each wait's checks' progress beside its own URL: "<url> (7 of 12 checks done)".
        ci: (ci.get(task.taskId) ?? []).map((label) => {
          const got = progress.get(task.taskId)?.get(label);
          return got === undefined ? label : `${label} (${got})`;
        }),
        ...(monitor ? { watching: monitor.watching } : {}),
        ...(asked.has(task.taskId) ? { asked: true as const } : {}),
      },
    });
  }
  return out;
}
