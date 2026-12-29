// A task goes on in its thread (the hub's hub/tasks/index.ts `sendStart` for a task that continues, with
// `lastDoing` and `recoverNote`): the message its recovery asks for when its run died, else the words held for it
// alone, sent to its machine with no transaction held, from whichever instance has the start (./tasks.ts).
//
// What guards it on the hub, and what does here:
// - Its one lock and `starting`, so one caller sends the message. Here the start's lease lets one instance send at a
//   time, and the node does the rest: the message's request id is the task's and its attempt's, the run's id derives
//   from it (./executor/sessions.ts), and a node asked for a run it has takes it once. An instance that sends what
//   another died sending, or whose lease ran out under a slow machine, names the same run.
// - `resumed`, what the dead run was doing and what its worktree was last rebuilt from, read before the resume adds
//   to them. Here it is written to the task's row before the message goes, so the instance that follows the run's
//   start has it (./follow.ts).
// - Its lock again, held from the read of what is held for the task until the start is recorded, so the record
//   clears what the note carried and nothing else. Here nothing is held across the send: the note's transaction
//   writes down what it carried, the same for every send of one attempt, and the start's record takes exactly that
//   off the row (./tasks.ts `resumed`). What was held meanwhile (words that reach a task while its resume is out,
//   or after a send its machine never took: the retry carries the first's words) goes to the running thread through
//   the write queue in that same record, as the hub's message does once the start is recorded (`sendLeft`). While
//   it compacts, all of it waits for the note that follows.
// - `takeHeld` under that lock too, and `rehold` when the send failed: the steers held for the task become the
//   run's, and its message goes as a steer's. Here the note's transaction takes them (./steers.ts), the same ones
//   for every send of one attempt, and writes down which; the start's record holds them again when the send
//   failed (./tasks.ts).
import type { Task, ThreadRef } from "fleetd/contracts";
import { requestId, StartError, withPending } from "fleetd/hub/tasks/launch";
import * as recovery from "fleetd/hub/tasks/recovery";
import { oneLine } from "fleetd/hub/tasks/render";
import { numberOf, type Service } from "../area.ts";
import { servedModels } from "../projects/models.ts";
import { assignment, exactNode, runsOn } from "../train/plan.ts";
import { prompts } from "../leads/prompts.ts";
import { requireOrderAccount } from "../leads/requester.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { executors } from "./executor/index.ts";
import { send, sendRunId } from "./executor/sessions.ts";
import * as store from "./executor/store.ts";
import { steers } from "./steers.ts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { machine } from "../link/rows.ts";
import { homeOnly, outsideHome } from "../machines/own.ts";
import { toHosted } from "../mcp_servers/hosted.ts";
import { sealRefused } from "../plugs/tasks.ts";
import { Waits } from "./tasks.ts";
import { continueId } from "./usage/port.ts";
import { within as settledWithin } from "./work/bind.ts";

/** A full context compacts first; the note, and anything sent meanwhile, follow once that run completed. */
const COMPACT = "/compact";

/** How long the read of what the dead run did last may take (the hub's HANDOFF_STEP_TIMEOUT_MS): a node that doesn't answer delays its resume no longer. */
const LAST_ACTION_MS = 20_000;

/**
 * What the message that continues a task said, kept on the task's row until its run starts: for a recovery, what
 * the dead run was doing and what its worktree was last rebuilt from, for its lead's line; and the attempt it is of
 * with what was held for the task and went with it (`carried`), which the run's start takes off what is held
 * (./tasks.ts `resumed`), and the steer it went as, held again if it never went out.
 */
export type Told = { doing?: string; before?: [string, (string | null)?]; attempt?: number; carried?: string; steer?: string };
export type MonitorWake = { runId: string; text: string; ahead?: number; through?: string };

const request = (task: Task) => task.parked && task.threadRef ? continueId(task.threadRef, task.parked.since) : requestId(task, [String(task.attempt)]);

/** `step`, or undefined once it failed or took `ms`: a node that doesn't answer delays its task no longer. */
export const within = <T>(ms: number, step: Promise<T>): Promise<T | undefined> => settledWithin(step.catch(() => undefined), ms);

/** What the thread did last, as its node says; undefined when it has none, or its node didn't say in time. */
export const lastAction = (service: Service, team: string, thread: ThreadRef): Promise<string | undefined> =>
  within(
    LAST_ACTION_MS,
    executors(service)
      .views.actions(team, thread, 1, false)
      .then((actions) => actions[0]?.summary),
  );

/** The run a task's continue is: the same for one attempt of it, whoever sends it. */
export function resumeRun(task: Task, monitor?: MonitorWake): string {
  if (monitor) return monitor.runId;
  return task.threadRef ? sendRunId(task.threadRef, request(task)) : "";
}

/**
 * Continues the task's thread: as its recovery says when it has one due (`/compact`, or the note of why its run
 * ended and what it did last, then what is held for it), else with what is held for it.
 */
export async function resumeTask(service: Service, team: string, task: Task, monitor?: MonitorWake): Promise<void> {
  const thread = task.threadRef;
  if (!thread) throw new StartError(false, "it has no thread to go on in");
  await service.db.transaction(team, async (tx) => {
    if (await outsideHome(tx, task.projectRef, thread.machineId)) throw new Waits(homeOnly(task.projectRef));
    const order = await workstreamGet(tx, task.workstreamId);
    if (order) await requireOrderAccount(tx, order);
  });
  if (task.kind === "review" && !task.screens) {
    const choices = await servedModels(service, team, { checked: true });
    await service.db.transaction(team, async (tx) => {
      const slot = await assignment(tx, task, thread.machineId, choices);
      if (!slot) return;
      const current = await runsOn(tx, thread);
      if (!await exactNode(tx, thread.machineId)) throw new Waits(`Update ${thread.machineId} to resume the assigned review.`);
      if (!current || current.model !== slot.model || current.effort !== slot.effort) {
        throw new StartError(false, "The review session can no longer confirm the assigned model and effort.");
      }
    });
  }
  // A spilled agent's turn: what only its bot's computer holds goes to fleetd's computers first, as at its launch.
  if (thread.machineId === RUNNER_ID && task.projectRef.machineId !== RUNNER_ID) {
    await toHosted(service, team).catch((e) => console.warn(`tasks: the bot's own keys not brought to fleetd's computers (${task.taskId}): ${(e as Error).message}`));
    await refusedWaits(service, team, task);
  }
  // A spilled agent's turn: what only its bot's computer holds goes to fleetd's computers first, as at its launch.
  if (thread.machineId === RUNNER_ID && task.projectRef.machineId !== RUNNER_ID) {
    await toHosted(service, team).catch((e) => console.warn(`tasks: the bot's own keys not brought to fleetd's computers (${task.taskId}): ${(e as Error).message}`));
    await refusedWaits(service, team, task);
  }
  if (monitor) {
    await send(service, team, thread, monitor.text, request(task), { monitorRunId: monitor.runId });
    return;
  }
  const rec = task.recovery?.nextAt !== undefined ? task.recovery : undefined;
  if (rec?.mode === "compact") {
    await send(service, team, thread, COMPACT, request(task));
    return;
  }
  // The thread's last action, else its headline: what the dead run was doing. Unreadable or late, the headline stands.
  const last = rec ? await lastAction(service, team, thread) : undefined;
  const { message, steer } = await service.db.transaction(team, async (tx) => {
    const n = numberOf("T", task.taskId) ?? null;
    const [row] = await tx<{ pending: string | null; resumed: Told | null; through: string | null }[]>`
      select left(pending_message, coalesce((monitor_wakes #>> '{0,ahead}')::int, length(pending_message))) as pending,
        monitor_wakes #>> '{0,through}' as through, resumed from tasks where n = ${n} for update`;
    // What an earlier send of this attempt carried is what this one carries: the node takes the run once, with the
    // first's words, and what was held since is not in them.
    const previous = row?.resumed?.attempt === task.attempt ? row.resumed : undefined;
    const carried = previous ? previous.carried : (row?.pending ?? undefined);
    // Bind only the steers the original snapshot carried. Later words get their own run in sendLeft.
    const steer = previous && !previous.steer ? undefined : await steers.takeHeld(tx, task.taskId, thread, request(task), previous?.steer ?? row?.through ?? undefined);
    const told: Told = { attempt: task.attempt, ...(carried !== undefined ? { carried } : {}), ...(steer ? { steer: steer.id } : {}) };
    let note: string | undefined;
    if (rec) {
      const stored = await store.thread(tx, thread);
      const doing = last ?? (stored?.thread.headline.trim() || undefined);
      told.doing = doing === undefined ? "nothing it said" : oneLine(doing, 200);
      if (stored?.tracked?.recreatedFrom) told.before = stored.tracked.recreatedFrom;
      note = (await prompts(tx).forThread(thread.machineId, thread.threadId)).render("task.recover", { cause: rec.lastCauseText, doing: told.doing, used: recovery.used(rec) });
    }
    await tx`update tasks set resumed = ${told}::jsonb where n = ${n}`;
    // What the recovery says goes first, then anything sent into the gap.
    return { message: withPending(note, carried), steer };
  });
  // Taken back since its start was reserved: nothing is left to say.
  if (message === "") throw new StartError(false, "nothing is held for it any more");
  await send(service, team, thread, message, request(task), steer ? { mode: "boundary", steer: steer.id, riders: steer.riders } : {});
}

/**
 * A spilled agent never goes on without what only its bot's computer seals again for fleetd's computers: while that
 * computer, online, refused it (../vault/carried.ts), the task waits, saying what, as placement then keeps it
 * (`onProvided`, ./launch.ts).
 */
export async function refusedWaits(service: Service, team: string, task: Task): Promise<void> {
  const said = await service.db.transaction(team, (tx) => sealRefused(tx, task));
  if (said !== undefined) throw new Waits(said);
}
