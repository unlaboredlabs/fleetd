// An agent's message to a finished agent (the hub's due wake, hub/tasks `wakeForMessage`): a done task of an open
// order is woken by it, whether or not it still waits (a wait_ci wait, a Monitor that may still fire), with every
// message sent to it by then, WAKE_BATCH_MS after the first and no sooner than WAKE_GAP_MS after its last such wake, so
// two agents can't wake each other faster than that. A wait of its own is left as it is: the ci_waits row and the
// Monitor stay armed and wake it again when they end. A review that waits on nothing has filed its verdict, and isn't
// woken; nor is one that failed or was cancelled, or one of a closed order.
//
// What the hub keeps in memory, and where it is here:
// - Its timer per task. Here the task's row (`wake_due_ms`, `woke_ms`)
//   and a job per team (MESSAGE_WAKES) due at the soonest, which any instance may take: the wake's transaction locks
//   the task's row and clears its due time, so two instances never wake it twice.
// - Its re-arming at start for the tasks with held messages: the rows outlive an instance, so there is none.
import type { Clock } from "fleetd/shared/clock";
import { numberOf, outsideJob, type Service, type Tx } from "../area.ts";
import { failure } from "../log.ts";
import { CANCEL_MS } from "./cancel.ts";
import { openCiWaits } from "./ci_wait.ts";
import { thread } from "./executor/store.ts";
import { starts } from "./launch.ts";
import type { Task } from "fleetd/contracts";
import { closedOrder, goOn, locked } from "./tasks.ts";

export const MESSAGE_WAKES = "tasks.message_wakes";
/** How long a wake waits for more messages to ride it (the hub's wakeBatchMs). */
export const WAKE_BATCH_MS = 15_000;
/** The least time between two wakes of one task by messages (the hub's wakeGapMs). */
export const WAKE_GAP_MS = 120_000;

/** Has the team's due wakes swept in `inSeconds`, unless a sweep nobody has taken yet is due by then. */
async function sweepDue(tx: Tx, inSeconds: number): Promise<void> {
  await tx`
    insert into jobs (kind, data, due_at) select ${MESSAGE_WAKES}, '{}'::jsonb, now() + make_interval(secs => ${inSeconds})
    where not exists (select 1 from jobs where kind = ${MESSAGE_WAKES} and leased_until is null and due_at <= now() + make_interval(secs => ${inSeconds}))`;
}

/** What the done task waits on, in the words the sender reads: its wait_ci waits first, else a Monitor's. */
/** Writer `taskId`'s helpers still at work, whose answers each wake it (./helpers.ts), oldest first. */
export async function openHelpers(tx: Tx, taskId: string): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    select data ->> 'taskId' as id from tasks where state in ('queued', 'running', 'idle') and data ->> 'helperOf' = ${taskId} order by n`;
  return rows.map((x) => x.id);
}

export async function waitsOn(tx: Tx, clock: Clock, n: number, taskId: string): Promise<string | undefined> {
  const ci = (await openCiWaits(tx, [taskId])).get(taskId);
  if (ci?.length) return `wait_ci on ${ci.join(", ")}`;
  const helpers = await openHelpers(tx, taskId);
  if (helpers.length > 0) return `${helpers.length === 1 ? "a helper" : "helpers"} (${helpers.join(", ")})`;
  const [m] = await tx<{ watching: unknown }[]>`
    select th.data -> 'watching' as watching from tasks t join threads th on th.machine_id = t.data -> 'threadRef' ->> 'machineId' and th.thread_id = t.thread_id
    where t.n = ${n} and (t.monitor_wakes <> '[]' or th.data ->> 'watchingUntil' > ${new Date(clock.now()).toISOString()})`;
  if (!m) return undefined;
  const named = Array.isArray(m.watching) ? m.watching.filter((w): w is string => typeof w === "string") : [];
  return named.length ? `a Monitor (${named.join(", ")})` : "a Monitor";
}

export async function reviewContinues(tx: Tx, clock: Clock, task: Pick<Task, "taskId" | "threadRef">): Promise<boolean> {
  const n = numberOf("T", task.taskId);
  if (n !== undefined && await waitsOn(tx, clock, n, task.taskId)) return true;
  const summary = task.threadRef && (await thread(tx, task.threadRef))?.thread;
  return !summary?.stale && (summary?.status === "running" || summary?.status === "waiting");
}

/**
 * A message is held for ended task `task`: what it still waits on, if anything, and in how long it is woken, with the
 * wake due by then (one already due, else WAKE_BATCH_MS from now and WAKE_GAP_MS past its last). Undefined when it
 * isn't woken (it failed, is a review that waits on nothing, or its order closed), and a wake left from an earlier end
 * goes.
 */
export async function wakeForMessage(tx: Tx, clock: Clock, task: Task): Promise<{ on?: string; inMs: number } | undefined> {
  const n = numberOf("T", task.taskId);
  if (n === undefined) return undefined;
  const now = clock.now();
  const on = task.state === "done" ? await waitsOn(tx, clock, n, task.taskId) : undefined;
  const [row] = await tx<{ due: string | null; woke: string | null }[]>`select wake_due_ms as due, woke_ms as woke from tasks where n = ${n} for update`;
  if (!row) return undefined;
  if (task.state !== "done" || (on === undefined && task.kind === "review") || (await closedOrder(tx, task))) {
    if (row.due !== null) await tx`update tasks set wake_due_ms = null where n = ${n}`;
    return undefined;
  }
  let due = row.due === null ? undefined : Number(row.due);
  if (due === undefined) {
    due = Math.max(now + WAKE_BATCH_MS, row.woke === null ? 0 : Number(row.woke) + WAKE_GAP_MS);
    await tx`update tasks set wake_due_ms = ${due} where n = ${n}`;
    await sweepDue(tx, Math.ceil((due - now) / 1000));
  }
  return { ...(on !== undefined ? { on } : {}), inMs: Math.max(0, due - now) };
}

/** Whether a wake of the task is due. */
export async function wakeDue(tx: Tx, taskId: string): Promise<boolean> {
  return (await tx`select 1 from tasks where n = ${numberOf("T", taskId) ?? null} and wake_due_ms is not null`).length > 0;
}

/**
 * The due wake of task `n`, its row locked: taken (its due time cleared) and, while the task is still done with
 * messages held for it and its order open, the task goes on with its held message alone. Whether to start it once the
 * transaction is in.
 */
async function wake(tx: Tx, clock: Clock, n: number): Promise<boolean> {
  const now = clock.now();
  const task = await locked(tx, n);
  const [row] = await tx<{ pending: string | null; stopping: string | null }[]>`
    update tasks set wake_due_ms = null where n = ${n} and wake_due_ms <= ${now}
    returning pending_message as pending, cancelling ->> 'ms' as stopping`;
  if (!task || !row) return false;
  if (task.state !== "done" || row.pending === null || (await closedOrder(tx, task))) return false;
  if (row.stopping !== null && now - Number(row.stopping) <= CANCEL_MS) {
    await tx`update tasks set wake_due_ms = ${now + WAKE_BATCH_MS} where n = ${n}`;
    return false;
  }
  if ((await tx`select 1 from steers where task_id = ${task.taskId} and held = 1 and stage = 'queued' limit 1`).length === 0) return false;
  await tx`update tasks set woke_ms = ${now} where n = ${n}`;
  await goOn(tx, clock, task);
  return true;
}

/**
 * `tasks.message_wakes`: wakes each of the team's tasks whose wake is due, each in a transaction of its own, and
 * starts those that go on; then comes again at the soonest left.
 */
export const messageWakesJob = outsideJob(
  async ({ service, team }) => {
    const now = service.clock.now();
    const due = await service.db.transaction(team, (tx) => tx<{ n: string; task_id: string }[]>`
      select n, 'T' || n as task_id from tasks where wake_due_ms is not null and wake_due_ms <= ${now} order by wake_due_ms, n`);
    for (const { n, task_id: taskId } of due) {
      if (!(await service.db.transaction(team, (tx) => wake(tx, service.clock, Number(n))))) continue;
      await started(service, team, taskId);
    }
    await service.db.transaction(team, async (tx) => {
      const [next] = await tx<{ at: string | null }[]>`select min(wake_due_ms) as at from tasks where wake_due_ms is not null`;
      if (next?.at != null) await sweepDue(tx, Math.max(0, Math.ceil((Number(next.at) - service.clock.now()) / 1000)));
    });
  },
  { key: () => MESSAGE_WAKES },
);

async function started(service: Service, team: string, taskId: string): Promise<void> {
  try {
    await starts(service).start(team, taskId);
  } catch (error) {
    console.warn(`message wake: ${taskId} not started now, the queue's next try starts it: ${failure(error)}`);
  }
}
