// A task's cancel (the hub's hub/tasks/index.ts `cancel`, `releaseAll` and `removeWorktree`): its agent is stopped
// on its machine, then the task is written cancelled and its slot freed. A cancel its machine could not carry out
// leaves the task as it was, still holding its slot, and says so.
//
// What guards it on the hub, and what does here:
// - The hub's one lock, held from the read of the task, across the stop on its machine, to the write: the stopped
//   run's own end waits behind it and finds the task cancelled. Here no transaction waits on a machine. The cancel
//   first writes on the task's row that it is out, who asked and why (`cancelling`), asks the machine with nothing
//   held, then writes the task cancelled. The follower (./follow.ts) that meets the end of a live task's run while
//   that note is fresh writes the cancel itself (`requested`): the task is cancelled once, by whichever of the two
//   comes first, and still when the instance that asked died after its stop. A stop that failed takes its note
//   back; one left by an instance that died before its stop counts for nothing once it is older than a stop takes.
// - `lockTask`, which waits out a start of the task that is with its machine, so the cancel stops what that started.
//   Here a queued task is written cancelled at once, and its start, when it writes its outcome, finds it so and has
//   the thread it started stopped (./tasks.ts).
// - The worktree of a cancelled reader or review, removed in the background of the hub's process. Here that is the
//   `STOP` job, added by the transaction that writes the cancel.
// - `releaseAll`'s memory: `continuing` and `resumed` are the row's columns, cleared with the write, and the slot is
//   the board's row; `asking` is the row's too, ended by its trigger; a handoff read for a restart goes with the
//   write of the task's end (./tasks.ts), and its machine's breaker lets go of it (./breaker_holds.ts).
//
// It opens its own transactions and waits on a machine between them: whoever calls holds none on the task.
import { randomUUID } from "node:crypto";
import type { ProjectRef, Task, TaskResult } from "fleetd/contracts";
import { TAIL_MAX, tailOf } from "fleetd/hub/tasks/render";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { addJob, numberOf, type Service, type Tx } from "../area.ts";
import { failure } from "../log.ts";
import * as breaker from "./breaker_holds.ts";
import { ExecutorError, executors, STOP_TIMEOUT_MS } from "./executor/index.ts";
import { answerLater } from "./helpers.ts";
import { change } from "./slots.ts";
import { steers } from "./steers.ts";
import { quieted, stillUp, stopWords } from "./still_up.ts";
import { emit, locked, partialResearch, retryDue, STOP, write } from "./tasks.ts";

/** How long a cancel's note on a task's row counts: as long as its stop may take, and the way there and back. */
export const CANCEL_MS = STOP_TIMEOUT_MS + 30_000;

/** Who cancels: a task of another project is none of theirs. `by` is named when no reason is given. */
export type Canceller = { projectRef: ProjectRef; by: string };

type Note = { id: string; by: string; reason?: string; ms: number; fromDone?: boolean; pending?: string[] };

const ENDED = ["done", "failed", "cancelled"];
const stoppedForGood = (taskId: string) => `${taskId} is stopped for good. Messages and waits can't wake it again.`;

type Stopped = { task: Task; next?: string };
function answer(task: Task, ...parts: (string | undefined)[]): Stopped {
  const next = parts.filter(Boolean).join(" ");
  return next ? { task, next } : { task };
}

/** Writes the task cancelled, in a transaction that holds its row. */
async function finish(tx: Tx, clock: Clock, task: Task, { by, reason, fromDone, pending }: Note): Promise<Stopped> {
  const finished = fromDone ? task.result : undefined;
  const at = finished?.at ?? new Date(clock.now()).toISOString();
  const result: TaskResult = {
    ...finished,
    status: "cancelled",
    tail: tailOf(reason ?? finished?.tail ?? `Cancelled by ${by}.`, TAIL_MAX),
    ...(task.branch !== undefined ? { branch: task.branch } : {}),
    endCause: "requested",
    at,
  };
  const { queuedReason: _q, ...rest } = task;
  const next: Task = { ...rest, state: "cancelled", result, endedAt: at };
  await write(tx, next);
  // No run is awaited for it any more, and nothing held for it goes out: no message continues a cancelled task.
  await tx`update tasks set cancelling = null, continued_run = null, continued_ms = null, resumed = null, pending_message = null, monitor_wakes = '[]', wake_due_ms = null where n = ${numberOf("T", task.taskId) ?? null}`;
  const messages = await steers.cancelled(tx, clock, task, pending ?? []);
  await change(tx, clock, (board) => {
    const was = board.release(task.taskId);
    return [was, was];
  });
  // No machine breaker holds it any more.
  await breaker.release(tx, task.taskId);
  await emit(tx, clock, next, "task.cancelled", `${task.taskId} cancelled: ${task.title}`);
  const resultLine = answer(next, fromDone ? stoppedForGood(task.taskId) : undefined, messages);
  if (task.state === "done") return resultLine;
  await partialResearch(tx, clock, next, at);
  // A helper's writer waits for its answer: it is told there is none.
  await answerLater(tx, next, false);
  // A reader's or a review's worktree goes with it; a writer's stays for whoever takes its branch over.
  if (task.kind !== "write" && task.threadRef) await addJob(tx, STOP, { thread: task.threadRef, removes: task.taskId, keeps: task.taskId });
  // A writer cancelled while it waited to go on in its thread: nothing stopped its last run when it was queued, as it was
  // to resume (./follow.ts), and one that stalled may still go on, its computer up for it.
  else if (task.state === "queued" && task.threadRef) await addJob(tx, STOP, { thread: task.threadRef, task: task.taskId, keeps: task.taskId });
  await retryDue(tx);
  return resultLine;
}

/**
 * The follower's: a run of live task `task` ended. True when a cancel of the task is out, which this then writes;
 * the cancel's own stop is the one its agent got.
 */
export async function requested(tx: Tx, clock: Clock, task: Task): Promise<boolean> {
  const [row] = await tx<{ note: Note | null }[]>`select cancelling as note from tasks where n = ${numberOf("T", task.taskId) ?? null}`;
  const note = row?.note;
  if (!note || clock.now() - note.ms > CANCEL_MS) return false;
  await finish(tx, clock, task, note);
  return true;
}

export async function cancel(service: Service, team: string, caller: Canceller, taskId: string, reason?: string): Promise<Task> {
  return (await stop(service, team, caller, taskId, reason)).task;
}

export async function stop(service: Service, team: string, caller: Canceller, taskId: string, reason?: string): Promise<Stopped> {
  const { db, clock } = service;
  const n = numberOf("T", taskId);
  const r = caller.projectRef;
  const note: Note = { id: randomUUID(), by: caller.by, ...(reason !== undefined ? { reason } : {}), ms: clock.now() };
  const asked = await db.transaction(team, async (tx) => {
    const task = n === undefined ? undefined : await locked(tx, n);
    if (!task || task.projectRef.machineId !== r.machineId || task.projectRef.projectId !== r.projectId) throw new ToolError("not_found", `No task ${taskId} in this bot.`, "Call `agents`.");
    if (task.state === "cancelled") return { task };
    // Set at every read of the task: a try that lost a deadlock may have read it done, and this one runs again.
    note.fromDone = task.state === "done";
    // A receipt can beat the stop reply. Remember which messages the caller was still waiting for.
    note.pending = (await tx<{ n: string }[]>`select n from steers where task_id = ${taskId} and stage = 'queued' order by n for update`).map(r => r.n);
    if (task.state === "done" || task.state === "failed") {
      const up = (await stillUp(tx, [task], task.state === "done" ? "anyDeadline" : clock.now())).get(task.taskId);
      // Its wait_ci waits go now; one that only waited on them has no agent left to stop.
      if (up?.ci) await tx`delete from ci_waits where task_id = ${task.taskId}`;
      if (task.state === "done" && !up?.watching && !up?.box) {
        return await finish(tx, clock, task, note);
      }
      if (!up || !task.threadRef) throw new ToolError("invalid", `${taskId} already ended (${task.state}); there is nothing to cancel.`);
      // Its note too: a Monitor that fires meanwhile continues the task, and the run our stop ends is then a cancel.
      await tx`update tasks set cancelling = ${note}::jsonb where n = ${n ?? null}`;
      return { task, stop: task.threadRef, up };
    }
    // Its slot goes only once its agent's claude has exited.
    if ((task.state === "running" || task.state === "idle") && task.threadRef) {
      await tx`update tasks set cancelling = ${note}::jsonb where n = ${n ?? null}`;
      return { task, stop: task.threadRef };
    }
    return await finish(tx, clock, task, note);
  });
  if (!("stop" in asked) || n === undefined) return asked;
  const thread = asked.stop;

  const stopped = await executors(service)
    .call(team, thread.machineId, "stop", { op: "stop", sessionId: thread.threadId, removeWorktree: false }, STOP_TIMEOUT_MS)
    .then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
  const up = "up" in asked ? asked.up : undefined;
  const written = await db.transaction(team, async (tx) => {
    const task = (await locked(tx, n)) ?? asked.task;
    if (up && (task.state === "done" || task.state === "failed")) {
      if (!stopped) {
        await quieted(tx, thread);
        if (task.state === "done") return await finish(tx, clock, task, note);
      }
      await tx`update tasks set cancelling = null where n = ${n} and cancelling ->> 'id' = ${note.id}`;
      return stopped ? undefined : answer(task, stopWords(task, up));
    }
    // The follower met the run's end first and wrote it; or the task ended some other way meanwhile.
    if (task.state === "cancelled") {
      const messages = await steers.cancelled(tx, clock, task, note.pending ?? []);
      return answer(task, note.fromDone ? stoppedForGood(taskId) : undefined, messages);
    }
    if (ENDED.includes(task.state)) return { task };
    if (!stopped) return await finish(tx, clock, task, note);
    await tx`update tasks set cancelling = null where n = ${n} and cancelling ->> 'id' = ${note.id}`;
    return undefined;
  });
  if (written || !stopped) return written ?? { task: asked.task };
  console.warn(`task cancel: stop failed (${taskId}): ${failure(stopped)}`);
  const why = stopped instanceof ExecutorError && stopped.kind === "not_connected" ? `machine ${thread.machineId} has no live node link` : stopped.message;
  if (up) throw new ToolError("failed", stopWords(asked.task, up, why), "Call stop_agent again shortly.");
  throw new ToolError("failed", `${taskId} could not be stopped (${why}); it keeps running and keeps its slot.`, "Call stop_agent again shortly.");
}
