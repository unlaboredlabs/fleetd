// What a start reads of a machine's breaker, and a release (./breaker.ts says what the breaker is): apart, so that
// the start (./tasks.ts) reads it without importing what the breaker's opening tells the leads with.
import type { Task, TaskId } from "fleetd/contracts";
import { Breakers, QUIET_MS } from "fleetd/hub/tasks/breaker";
import { clockTime } from "fleetd/hub/tasks/sweep";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../area.ts";

export type Row = { open_since_ms: string | null; last_death_ms: string | null; opened_by: TaskId[] };

/**
 * The machine a task's runs go on: its thread's, which may be another than its bot's (fleetd's computers, or another of
 * the team's own); its bot's while it has none.
 */
export const machineOf = (task: Task): string => task.threadRef?.machineId ?? task.projectRef.machineId;

/** The machine's breaker as the package's rule holds it: open as its row says, or closed with its deaths counted. */
export function load(machine: string, row: Row | undefined, deaths: readonly { task_id: string; at_ms: string }[] = []): Breakers {
  const b = new Breakers();
  if (row?.open_since_ms != null) {
    b.restore(machine, { taskIds: row.opened_by, untilMs: Number(row.last_death_ms) + QUIET_MS }, Number(row.open_since_ms));
  } else {
    for (const d of deaths) b.death(machine, d.task_id, Number(d.at_ms));
  }
  return b;
}

/**
 * Why a recovering task about to go on waits instead: its machine's breaker is open and holds it. Undefined: it goes
 * on. A breaker whose quiet spell is over holds nothing, though its job may not have closed it yet. Reads only.
 */
export async function heldBack(tx: Tx, clock: Clock, task: Task): Promise<string | undefined> {
  const machine = machineOf(task);
  const [row] = await tx<Row[]>`
    select b.open_since_ms, b.last_death_ms, b.opened_by from task_breaker_holds h join task_breakers b on b.machine_id = h.machine_id
    where h.task_id = ${task.taskId} and h.machine_id = ${machine} and b.open_since_ms is not null`;
  if (!row) return undefined;
  const b = load(machine, row);
  if (b.quiet(clock.now()).includes(machine) || !b.hold(machine, task.taskId)) return undefined;
  const paused = b.paused(machine);
  if (!paused) return undefined;
  // A pause a moved workspace's log brought may not say who opened it.
  const n = paused.openedBy.length;
  return `recovering: automatic recovery is paused on ${machine} after ${n === 0 ? "" : `${n} `}agents died there; resumes after ${clockTime(paused.untilMs)}`;
}

/** The task goes on anyway, or is over: its lead continued it, or it ended. No breaker holds it any more. */
export async function release(tx: Tx, taskId: TaskId): Promise<void> {
  await tx`delete from task_breaker_holds where task_id = ${taskId}`;
}
