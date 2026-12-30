// A task follows its thread (the hub's hub/tasks/index.ts `onThreadEvent`, `earlierRun`, `end`, `died`, `recover`
// and `stopEnded`, and the slot board's follower in hub/slots/index.ts): a run that completes ends the task, one
// that waits leaves it idle and wakes its lead, one that died is queued to recover, escalated or failed, and the
// task's slot follows the thread.
//
// What that is on the hub, and what it is here:
// - Two loops in the hub's process, each reading the event log past a cursor it keeps in memory, from the log's
//   head at every start. Here the cursor is a row (`task_follow`) and the loop a job (`FOLLOW`): whoever appends a
//   thread's event adds the job in that transaction (./executor/index.ts), so the event and what acts on it commit
//   together on the instance that holds the machine, and any instance runs it. Whoever holds the row's lock has the
//   follower's turn: an event is acted on once, and the cursor moves in the transaction that acted.
// - The hub's one lock around each event. Here a run of the job locks all it changes before it acts: its turn, the
//   rows of the tasks its events are of (oldest first), the team's board. A start takes them in that order too
//   (./tasks.ts), so the two never wait on each other.
// - A launch's answer and the thread's write to the task under that lock, so no event of the thread comes between.
//   Here the launch is off any transaction: the start takes the follower's turn before it writes the thread, and
//   acts itself on what the thread said before (`replay`).
// - The stop of an ended task's claude, in the background of the hub's process. Here it is a job (`STOP`) added by
//   the transaction that ends the task, so it is asked for only if the end is in; the machine is asked off the
//   job's transaction, through whichever instance holds it.
// - `stopping`, the tasks whose claude is still being stopped, which a continue waits for. Here a stop that is out
//   holds a lease its task's start waits for, and one whose task goes on again by the time it runs is not sent
//   (`stopJob`).
//
// - Its lock, held by a cancel across the stop on the task's machine, so the stopped run's end finds the task
//   cancelled. Here a cancel that is out is a note on the task's row (./cancel.ts), and the follower that meets the
//   run's end first writes the cancel.
//
// - `continuing`, the run a task was continued in, and `resumed`, what a resumed task's dead run was doing, for its
//   lead's line once the resumed run starts. Here both are columns of the task's row (`continued_run` with
//   `continued_ms`, and `resumed`), written by the start that continues the task (./tasks.ts, ./resume.ts) and read
//   and cleared here, on whichever instance. The start of the run a continue was sent as may reach the follower
//   before the start wrote the task running, or after its instance died: the follower writes it then. The hub
//   forgets `continuing` at any event that names a run; here a queued task's is kept for that early start, so it is
//   forgotten where it can no longer be met: when the task ends, and when its resume was refused (./tasks.ts).
// - A compacted task's note goes out under the hub's lock while the task stays running. Here the task is queued for
//   that moment, with its slot given back, and the queue's next try sends the note.
//
// Not kept: the last tool call of a dead run, which the hub reads from the thread's view: a death's signature here
// is its cause and its error alone. A task that was messaged has its run written by whoever sent the message. Not here either: a writer's branch as its node has them (the task's own branch
// stands), and what was sent to a task that a run outside fleetd continued. A writer's PR is looked up by ./pr.ts,
// whose job the end adds.
// - The whole text of a long last reply, which the hub reads off the session before its lock, waiting a second, or
//   after the end (`fill`). Here the end, a transaction that can't wait on a machine, is made from the thread row's
//   tail, and the end's read of what the task left (./kept.ts) reads the reply whole first, then makes its result,
//   its whole (`full_result`) and its lead's line, while that hasn't gone yet, again from it.
//
// Kept longer than on the hub: the words held for a task (`pending_message`). The hub's every write of a task
// without them drops them, so a queued task that fails, or that a run outside fleetd continues, loses what was held
// for it. Here they stay on its row until a run carries them or the task is cancelled, and go first when it is
// continued.
import { isReviewer } from "../train/plan.ts";
import type { HubEvent, Task, TaskRecovery, TaskResult, ThreadRef } from "fleetd/contracts";
import { parts as partsOf } from "fleetd/hub/chat/parts";
import { pendingQuestionText } from "fleetd/hub/executor/thread_view";
import { decideAnnounceOnly, isAnnounceOnly } from "fleetd/hub/tasks/announce";
import { claimsWaiting, decideUnarmedWait, isUnarmedWait } from "fleetd/hub/tasks/waiting";
import * as recovery from "fleetd/hub/tasks/recovery";
import { END_EVENTS, RUN_EVENTS } from "fleetd/hub/tasks/sweep";
import { fullResultText, oneLine, resultText, TAIL_MAX, tailOf, taskParkedLines, taskRecoveredLines, taskWaitingLines } from "fleetd/hub/tasks/render";
import { parkedOf } from "fleetd/hub/usage/classify";
import type { Resumed } from "fleetd/hub/usage/state";
import { ASSISTANT_TAIL, assistantTail } from "fleetd/box/session_state";
import type { Clock } from "fleetd/shared/clock";
import { CAP_BACKGROUND_UNTIL } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { SessionCall } from "fleetd/shared/sessions";
import { jsSuffix } from "fleetd/shared/text";
import { show } from "../artifacts/attachments.ts";
import { acquireLease, addJob, type JobHandler, next as counter, numberOf, perInstance, releaseLease, type Service, type Tx, walked } from "../area.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { ACCOUNT_STOPPED, capacityLostFor, refused, stopOfEvent, waitsWords } from "../vault/account_stop.ts";
import { prompts } from "../leads/prompts.ts";
import { BOX_AGAIN_LINE, BOX_FAILED_LINE, BOX_GAVE_UP, markBoxFailed } from "../machines/box_failed.ts";
import { takesBack } from "../machines/own_runners.ts";
import { machine, machineLink } from "../link/rows.ts";
import { failure } from "../log.ts";
import { endTold, previousReports } from "./quiet_end.ts";
import { closeEndedCommands } from "../chat/requests.ts";
import { heldEnd, unfitStart, wakesItself, wholeReply } from "../plugs/tasks.ts";
import * as breaker from "./breaker.ts";
import { askedAt, asking, hasCiWait, runEnded } from "./calls/question.ts";
import { requested } from "./cancel.ts";
import { recoverCapacity } from "./capacity.ts";
import { ExecutorError, executors, STOP_TIMEOUT_MS } from "./executor/index.ts";
import * as store from "./executor/store.ts";
import { lookUpPr } from "./pr.ts";
import { unsentSteers } from "./queue/queue.ts";
import type { MonitorWake, Told } from "./resume.ts";
import { decide as decideSignedOut, isSignedOut as signedOutEnd } from "./signed_out.ts";
import { climbProfile } from "./ladder.ts";
import { answerLater } from "./helpers.ts";
import { openHelpers, reviewContinues } from "./message_wake.ts";
import { change, countsOn } from "./slots.ts";
import { steers } from "./steers.ts";
import { noteRun } from "../projects/connection_follow.ts";
import { servedBy } from "../projects/connections.ts";
import { closedOrder, emit, FOLLOW, type Follower, goOn, handOver, hold, locked, message, queue, resumed, retryDue, STOP, stopLease, type Whole, write } from "./tasks.ts";

export { STOP };

/** How old an event may be and still be followed by a team's first run. */
export const FRESH_MS = 10 * 60_000;
/** Events a run of the job takes; more are left to the next run. */
const BATCH = 200;
/** How long the run a task was continued in is waited for before another run's end counts as the task's again. */
const CONTINUED_RUN_WAIT_MS = 2 * 60_000;

type Row = { seq: string; data: Omit<HubEvent, "seq"> };
type Data = Record<string, unknown> | undefined;

const sameThread = (a: ThreadRef | undefined, b: ThreadRef) => a !== undefined && a.machineId === b.machineId && a.threadId === b.threadId;
const followed = (tx: Tx) => tx`type = any (string_to_array(${[...RUN_EVENTS, "usage.resumed"].join(",")}, ','))`;
function usageTasks(event: Row["data"]) {
  if (event.type !== "usage.resumed") return [];
  return ((event.data as { threads?: Resumed[] })?.threads ?? []).flatMap(item => {
    const task = item.queued && item.taskId ? numberOf("T", item.taskId) : undefined;
    return task === undefined ? [] : [{ task, threadId: item.threadId }];
  });
}

/** Takes the follower's turn until the transaction ends; the last event it has acted on. */
async function turn(tx: Tx, clock: Clock): Promise<number> {
  const held = () => tx<{ cursor: string }[]>`select cursor from task_follow for update`;
  let [row] = await held();
  if (!row) {
    // A team's follower starts past its old history (an imported team's, or one's from before this release); the
    // events of the last FRESH_MS are followed, so the one that asked for this run is too.
    await tx`insert into task_follow (cursor)
      values (coalesce((select max(seq) from events where created_ms < ${clock.now() - FRESH_MS}), 0)) on conflict do nothing`;
    [row] = await held();
  }
  return Number(row?.cursor ?? 0);
}

/**
 * The events in the log's order, each acted on; one's failure is logged and passed over, as the hub's follower does.
 * A run of the job that began at `since` stops once it has had its time (`walked`): how many it acted on, one at least.
 */
async function act(tx: Tx, clock: Clock, events: readonly Row[], service?: Service, since?: number): Promise<number> {
  let acted = 0;
  for (const { seq, data } of events) {
    if (acted > 0 && since !== undefined && walked(since)) break;
    acted++;
    await tx`savepoint task_event`;
    try {
      const event = { ...data, seq: Number(seq) } as HubEvent;
      await onEvent(tx, clock, event, service);
      // Once per run's end: only the job walks the log (a start replays its own thread's events).
      if (since !== undefined) await noteRun(tx, clock, event);
      await tx`release savepoint task_event`;
    } catch (error) {
      await tx`rollback to savepoint task_event`;
      if (data.type === "usage.resumed") throw error;
      console.error(`tasks: ${data.type} (${seq}) not followed: ${failure(error)}`);
    }
  }
  return acted;
}

/** `FOLLOW`: the thread events past the cursor, each acted on, and the cursor past them. */
export const followJob: JobHandler = async ({ tx, clock, service }) => {
  const since = performance.now();
  const cursor = await turn(tx, clock);
  const events = await tx<Row[]>`select seq, data from events where seq > ${cursor} and ${followed(tx)} order by seq limit ${BATCH}`;
  if (events.length === 0) return;
  // All it changes, locked in the one order every change of a task takes them, before anything is written.
  const threads = [...new Set(events.flatMap(({ data }) => data.threadId !== undefined ? [data.threadId] : usageTasks(data).map(item => item.threadId)))];
  await tx`select n from tasks where thread_id in (select jsonb_array_elements_text(${threads}::jsonb)) order by n for update`;
  await counter(tx, "slots");
  // What it hasn't come to in its time is the next run's, after this one commits and what waited on it went.
  const acted = await act(tx, clock, events, service, since);
  await tx`update task_follow set cursor = ${(events[acted - 1] as Row).seq}`;
  if (acted < events.length || events.length === BATCH) await addJob(tx, FOLLOW, {});
};

/** The follower as a start needs it (./tasks.ts). */
export const follower = (clock: Clock, service?: Service): Follower => ({
  turn: (tx) => turn(tx, clock),
  async replay(tx, thread, cursor) {
    const events = await tx<Row[]>`select seq, data from events
      where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and seq <= ${cursor} and ${followed(tx)} order by seq`;
    await act(tx, clock, events, service);
  },
  async stands(tx, task) {
    const thread = task.threadRef;
    if (!thread) return { cutOffAt: 0, over: false, running: false, stuck: false };
    const [row] = await tx<{ seq: string }[]>`select coalesce(max(seq), 0) as seq from events
      where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and type in ('thread.failed', 'thread.interrupted', 'thread.usage_limited')`;
    const cutOffAt = Number(row?.seq ?? 0);
    const now = await store.thread(tx, thread);
    const running = now?.thread.status === "running";
    const run = now?.tracked?.activeRunId;
    return { cutOffAt, over: await stopped(tx, task, cutOffAt), running, stuck: running && run !== undefined && (await runAlreadyDied(tx, thread, run, 0)) };
  },
  async fail(tx, task, why, escalated) {
    const thread = task.threadRef;
    if (!thread) return task;
    // No resume goes out, so a later continue by the lead is neither labelled one nor counted as one.
    const { queuedReason: _q, ...rest } = task;
    const left: Task = { ...rest };
    if (left.recovery) {
      const { nextAt: _n, resumedAt: _r, ...kept } = left.recovery;
      left.recovery = kept as TaskRecovery;
    }
    await addJob(tx, STOP, { thread, task: task.taskId, keeps: task.taskId });
    return await end(tx, clock, left, thread, "failed", why, left.recovery?.lastCause, escalated);
  },
  async apply(tx, event) {
    await turn(tx, clock);
    await onEvent(tx, clock, event, service);
  },
});

/** The run the thread is on, once it has started (the hub's executor/sessions.ts `startedRun`). */
function startedRun(t: store.Tracked | undefined): string | undefined {
  if (!t) return undefined;
  if (t.activeRunId !== undefined) return t.activeRunStarting ? undefined : t.activeRunId;
  return t.runId ?? undefined;
}

async function onEvent(tx: Tx, clock: Clock, event: HubEvent, service?: Service): Promise<void> {
  if (event.type === "thread.completed") await providerAnswered(tx, clock, event);
  for (const item of usageTasks(event)) {
    const task = await locked(tx, item.task);
    if (!task?.parked || !task.threadRef || task.threadRef.machineId !== event.machineId || task.threadRef.threadId !== item.threadId) continue;
    if ((task.state !== "idle" && task.state !== "queued") || await closedOrder(tx, task)) continue;
    const text = (await prompts(tx).forThread(task.threadRef.machineId, item.threadId)).render("usage.continue", {});
    await message(tx, clock, task.projectRef, task.taskId, text);
  }
  if (event.machineId === undefined || event.threadId === undefined) return;
  const thread: ThreadRef = { machineId: event.machineId, threadId: event.threadId };
  const [found] = await tx<{ n: string }[]>`select n from tasks where thread_id = ${thread.threadId} order by n desc limit 1`;
  const task = found && (await locked(tx, Number(found.n)));
  // A thread of no task is nobody's slot; one the task was restarted fresh from says nothing of it any more.
  if (!task || !sameThread(task.threadRef, thread)) return;
  if (await onTaskEvent(tx, clock, task, thread, event, service) === "earlier") return;
  // The slot follows the thread, whatever the task made of the event.
  const freed = await change(tx, clock, (board) => {
    const was = board.observe(countsOn(task, thread.machineId), thread.threadId, event.type === "thread.started", {
      holder: task.taskId, projectRef: task.projectRef, priority: task.kind === "review" ? "review" : "work",
    });
    return [was, was];
  });
  if (freed) await retryDue(tx);
}

/**
 * A turn got through its provider (any thread's, a lead's too): the agents parked on that provider being overloaded go
 * on within `OVERLOADED_ANSWERED_MS`, each at its own moment, rather than at the end of their backoff (the hub's
 * `Tasks.providerAnswered`).
 */
async function providerAnswered(tx: Tx, clock: Clock, event: HubEvent): Promise<void> {
  const model = (event.data as Data)?.model;
  if (typeof model !== "string") return;
  const name = await servedBy(tx, model);
  const provider = recovery.providerOf(model, () => name);
  const now = clock.now();
  const rows = await tx<{ n: string }[]>`select n from tasks
    where state = 'queued' and data #>> '{recovery,signature}' = ${recovery.OVERLOADED_SIGNATURE + provider} order by n`;
  for (const row of rows) {
    const task = await locked(tx, Number(row.n));
    const rec = task?.recovery;
    if (!task || task.state !== "queued" || recovery.parkedOn(rec) !== provider || !recovery.endsOnAnswer(rec!)) continue;
    const at = Date.parse(rec!.nextAt!);
    const soon = now + Math.trunc(Math.random() * recovery.OVERLOADED_ANSWERED_MS);
    if (!(at > soon)) continue;
    const next: TaskRecovery = { ...rec!, nextAt: new Date(soon).toISOString() };
    console.info(`tasks: parked ${task.taskId} goes on sooner, as ${provider} answered`);
    await write(tx, { ...task, recovery: next, queuedReason: recovery.queuedReason(next) });
    await retryDue(tx, Math.max(0, Math.ceil((soon - now) / 1000)));
  }
}

/** The run fleetd resumed the task in started: its lead reads of it in its next wake, once. */
async function recovered(tx: Tx, clock: Clock, task: Task, told: Told | null | undefined, tracked: store.Tracked | undefined): Promise<void> {
  if (!told) return;
  await tx`update tasks set resumed = null where n = ${numberOf("T", task.taskId) ?? null}`;
  // A continue that was no recovery says nothing of one; nor is a retry on an overloaded provider news to its lead.
  if (!task.recovery || told.doing === undefined) return;
  if (task.recovery.signature?.startsWith(recovery.OVERLOADED_SIGNATURE)) return;
  // Its worktree, when the resume had to build it again.
  const now = tracked?.recreatedFrom;
  const rebuilt = now && !(told.before && told.before[0] === now[0] && (told.before[1] ?? undefined) === now[1]) ? now[0] : undefined;
  await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "recovery", text: taskRecoveredLines(task, task.recovery, told.doing, rebuilt) });
}

async function onTaskEvent(tx: Tx, clock: Clock, task: Task, thread: ThreadRef, event: HubEvent, service?: Service): Promise<void | "earlier"> {
  const tracked = await store.tracked(tx, thread);
  const started = startedRun(tracked);
  const n = numberOf("T", task.taskId) ?? null;
  const [held] = await tx<{ run: string | null; ms: string | null; resumed: Told | null; pending: boolean; notices: MonitorWake[]; announceContinues: number; waitContinues: number }[]>`
    select continued_run as run, continued_ms as ms, resumed, pending_message is not null as pending, monitor_wakes as notices,
      announce_continues as "announceContinues", wait_continues as "waitContinues" from tasks where n = ${n}`;
  const run = (event.data as Data)?.runId;
  // The task was continued and that run hasn't shown up yet: another's end is not the task's. Any run that starts
  // now is the continued one or a later one, and one that never shows up is given up on after a while.
  let awaited = false;
  if (held?.run != null && typeof run === "string") {
    if (held.run !== run && event.type !== "thread.started" && clock.now() - Number(held.ms) < CONTINUED_RUN_WAIT_MS) awaited = true;
    else await tx`update tasks set continued_run = null, continued_ms = null where n = ${n}`;
  }
  // An earlier run's end is not this run's: the task goes on.
  const earlier = awaited || (END_EVENTS.includes(event.type) && typeof run === "string" && started !== undefined && started !== run);
  if (earlier) return "earlier";
  const notice = held?.notices.find(item => item.runId === run);
  if (task.state === "queued" && held?.run != null && held.run === run) {
    const running = await resumed(tx, clock, task, notice);
    await recovered(tx, clock, running, held.resumed, tracked);
    if (event.type === "thread.started") return;
    return onTaskEvent(tx, clock, running, thread, event, service);
  }
  const live = task.state === "running" || task.state === "idle";
  // A run of a task that waits queued ended: the question it asked holds the task back no longer, and the queue is
  // tried (the hub lets go of `asking` wherever it ends a run; here a queued task's row is not written by the end).
  if (task.state === "queued" && END_EVENTS.includes(event.type) && (await runEnded(tx, task.taskId))) await retryDue(tx);
  // A cancel of it is out, and this is its stop's doing or came just before: the task is cancelled, not ended.
  if (live && END_EVENTS.includes(event.type) && (await requested(tx, clock, task))) return;
  if (task.state === "running" && (event.type === "thread.completed" || event.type === "thread.waiting") && !(await closedOrder(tx, task))) {
    const unsent = await unsentSteers(tx, thread);
    for (const row of unsent) {
      if (row.steer_id) await steers.rehold(tx, row.steer_id);
      await hold(tx, task.taskId, row.message);
    }
    if ((unsent.length || held?.pending || held?.notices.length) && task.recovery?.mode !== "compact") {
      if (event.type === "thread.completed") await runEnded(tx, task.taskId);
      // A Monitor can fire between the node's completion and this follower. Record the same
      // turn end as if the notice had arrived one transaction later, before starting its run.
      if (event.type === "thread.completed" && held?.notices.length && !task.helperOf) {
        const cause = (event.data as Data)?.endCause;
        task = await end(tx, clock, task, thread, "done", undefined, typeof cause === "string" ? cause : "completed", undefined, true);
      } else {
        await change(tx, clock, board => [board.release(task.taskId), false]);
      }
      await goOn(tx, clock, task);
      return;
    }
  }
  // Its account refused it for a reason only a person can end: the account's row says so, whatever becomes of the agent.
  const stop = live && !signedOutEnd(event.data as Data) ? await stopOfEvent(tx, event) : undefined;
  const refusal = stop && (await refused(tx, clock, stop.account, stop.stop, event));
  if (live && task.kind === "write" && !task.screens && capacityLostFor(event) && !(await stopped(tx, task, await runStartedAt(tx, thread, event)))) {
    if (await recoverCapacity(tx, clock, task, thread, event, tracked?.summary, service)) return;
  }
  // Nothing of its own went wrong: it waits, its work kept, and goes on once the account answers (`startWaits`).
  if (stop && refusal && !(await stopped(tx, task, await runStartedAt(tx, thread, event)))) {
    const why = `the account it runs on was refused: ${stop.stop.line}`;
    return heldStop(tx, clock, task, why, `${stop.stop.line}.`, waitsWords(stop.stop), ACCOUNT_STOPPED);
  }
  switch (event.type) {
    case "thread.started": {
      if (notice && held) {
        await tx`update tasks set monitor_wakes = monitor_wakes - ${held.notices.indexOf(notice)}::int where n = ${n}`;
        if (task.state === "queued" && !held.pending && held.notices.length === 1) await resumed(tx, clock, task);
        return;
      }
      if (live && task.state === "running") {
        await recovered(tx, clock, task, held?.resumed, tracked);
        return;
      }
      const recovering = task.state === "queued" && task.recovery?.nextAt !== undefined;
      // A parked task that words queued behind the usage pause (`message`'s `goOn`), whose thread the usage gate's
      // continue ran: it runs, not queued, and the words held for it go to this run (`resumed`). Not while a start
      // of it is with its machine: that start writes its outcome.
      if (
        task.state === "queued" &&
        task.parked !== undefined &&
        !recovering &&
        task.threadRef?.machineId === thread.machineId &&
        task.threadRef.threadId === thread.threadId &&
        (await tx`select 1 from leases where name = ${`start:${task.taskId}`} and expires_at >= now()`).length === 0
      ) {
        await resumed(tx, clock, task);
        return;
      }
      // A stale `thread.started` for a turn that already died (for instance, a queued steer withdrawn during a
      // watchdog interrupt reverting `latestRun` to the still-dying run) must not cancel the scheduled recovery.
      if (recovering && typeof run === "string" && (await runAlreadyDied(tx, thread, run, event.seq))) return "earlier";
      // Continued outside fleetd's own message: the usage gate's continue, or a person writing to the thread.
      const untrackedStart = task.state === "queued" && tracked?.summary.status !== "running" && !held?.run && (held?.pending || !!held?.notices.length);
      if (!recovering && !untrackedStart && !(task.state === "done" || task.state === "failed" || task.state === "idle")) return;
      // A Monitor of an ended task of a closed order fired (on a node that was offline at the close, or racing its
      // stop): it would run on the token its claude started with, its order's having gone. Closed, and left ended.
      if ((task.state === "done" || task.state === "failed") && (await closedOrder(tx, task))) {
        await addJob(tx, STOP, { thread, task: task.taskId, gone: true });
        return;
      }
      const { endedAt: _e, parked: _p, ...rest } = task;
      const next: Task = { ...rest, state: "running" };
      if (recovering || untrackedStart) delete next.queuedReason;
      // A person continued it, not fleetd: the digest no longer says it was resumed automatically.
      if ((recovering || task.parked === undefined) && next.recovery) {
        const { nextAt: _n, resumedAt: _r, ...kept } = next.recovery;
        next.recovery = kept as TaskRecovery;
      }
      await write(tx, next);
      // Nor is its lead told of a resume that this run was not.
      if (held?.resumed) await tx`update tasks set resumed = null where n = ${n}`;
      return;
    }
    case "thread.waiting": {
      // The board frees the slot itself and takes it again if the run resumes.
      if (task.state !== "running") return;
      await write(tx, { ...task, state: "idle" });
      // Nobody else answers a task's question, so its lead is woken with it.
      const latest = tracked?.summary.latestMessageTail.trim();
      const question =
        (tracked?.pending ? pendingQuestionText(tracked.pending) : undefined) ??
        (latest ? tailOf(latest, 1500) : undefined) ??
        `(the node did not say what it waits for; read it with thread_tail on ${thread.machineId}/${thread.threadId})`;
      await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "task_waiting", workstreamId: task.workstreamId, text: taskWaitingLines(task.taskId, task.title, question) });
      return;
    }
    case "thread.completed": {
      if (!live) return;
      // Its `/compact` completed: the note to continue goes now, as the recovery it is.
      if (task.recovery && task.recovery.mode === "compact" && task.recovery.nextAt === undefined) {
        const rec: TaskRecovery = { ...task.recovery, mode: "resume", lastCauseText: "its context was full; fleetd compacted it", nextAt: new Date(clock.now()).toISOString() };
        await change(tx, clock, (board) => [board.release(task.taskId), false]);
        await queue(tx, clock, { ...task, attempt: task.attempt + 1, recovery: rec }, "recover", recovery.queuedReason(rec));
        await retryDue(tx);
        return;
      }
      const cause = (event.data as Data)?.endCause;
      const endCause = typeof cause === "string" ? cause : "completed";
      let doneNote: string | undefined;
      if (await isAnnounceOnlyTurn(tx, clock, task, thread, tracked, event)) {
        const decision = decideAnnounceOnly(Number(held?.announceContinues ?? 0));
        if (decision.action === "continue") {
          await tx`update tasks set announce_continues = ${decision.count} where n = ${n}`;
          await change(tx, clock, (board) => [board.release(task.taskId), false]);
          await hold(tx, task.taskId, decision.message);
          await goOn(tx, clock, task);
          await breaker.closeOn(tx, clock, thread.machineId, task);
          console.info(`announce-only turn continued (${task.taskId}, ${decision.count})`);
          return;
        }
        doneNote = decision.note;
      } else if (await isUnarmedWaitTurn(tx, clock, task, thread, tracked)) {
        // It says it waits on a job that nothing armed will wake it for: it is told so at once, never left still.
        const decision = decideUnarmedWait(Number(held?.waitContinues ?? 0));
        if (decision.action === "continue") {
          await tx`update tasks set wait_continues = ${decision.count} where n = ${n}`;
          await change(tx, clock, (board) => [board.release(task.taskId), false]);
          await hold(tx, task.taskId, decision.message);
          await goOn(tx, clock, task);
          await breaker.closeOn(tx, clock, thread.machineId, task);
          console.info(`unarmed wait continued (${task.taskId}, ${decision.count})`);
          return;
        }
        doneNote = decision.note;
      }
      const ended = await end(tx, clock, task, thread, "done", doneNote, endCause, undefined);
      // Its agent closes now unless its node sees it may still go on by itself: one in a box (a VM, a hosted sandbox)
      // otherwise holds the box until the idle reap (the hub's `stopIdle`). It holds nothing back: a run that goes on
      // meanwhile is the node's to keep. A run that died has its stop already.
      const linkedWriter = ended.kind === "write" && thread.machineId !== RUNNER_ID;
      if (ended.kind !== "review" && !(linkedWriter && await needsCheckout(tx, task.taskId))) {
        await addJob(tx, STOP, { thread, idle: true, keeps: task.taskId, task: linkedWriter ? task.taskId : undefined });
      }
      // An agent there got its work done: the machine is fine again, and what its breaker held goes at the retry `end` asked for.
      await breaker.closeOn(tx, clock, thread.machineId, task);
      return;
    }
    case "thread.usage_limited": {
      if (stop) {
        if (live) await died(tx, clock, task, thread, event, started);
        return;
      }
      // Parked, not failed: the usage gate continues it at the reset.
      const parked = live ? parkedOf(event) : undefined;
      if (parked) await write(tx, { ...task, state: "idle", parked });
      return;
    }
    case "thread.failed":
    case "thread.interrupted":
      if (live) await died(tx, clock, task, thread, event, started);
      return;
  }
}

/**
 * Whether a completed turn counts as announce-only (fleetd's `isAnnounceOnly` rule): a writer turn with zero tool
 * calls, an open order, no unanswered `ask_lead` question, no armed `wait_ci`/Monitor wait, and no PR or recorded
 * branch changes. Read from Postgres inside the follower's transaction (never a network RPC to the node).
 */
async function isAnnounceOnlyTurn(
  tx: Tx,
  clock: Clock,
  task: Task,
  thread: ThreadRef,
  tracked: (store.Tracked & { summary: { watchingUntil?: string } }) | undefined,
  event: HubEvent,
): Promise<boolean> {
  const raw = (event.data as Data)?.toolCalls;
  const toolCalls = typeof raw === "number" ? raw : undefined;
  if (task.kind !== "write" || toolCalls !== 0) return false;
  const watchingUntil = (tracked?.summary ?? (await store.thread(tx, thread))?.thread)?.watchingUntil;
  const hasMonitor = watchingUntil !== undefined && watchingUntil > new Date(clock.now()).toISOString();
  const hasPrOrBranchChange =
    (task.result?.prUrl ?? task.pr) !== undefined ||
    (task.result?.files?.length ?? 0) > 0 ||
    (task.result?.commits?.length ?? 0) > 0 ||
    (await tx`select 1 from changes where data #>> '{taskId}' = ${task.taskId} limit 1`).length > 0;
  return isAnnounceOnly({
    kind: task.kind,
    toolCalls,
    closedOrder: (await closedOrder(tx, task)) !== undefined,
    hasQuestion: (await asking(tx, task.taskId)) || (await askedAt(tx, task.taskId)) !== undefined,
    hasArmedWait: hasMonitor || (await hasCiWait(tx, task.taskId)) || (await openHelpers(tx, task.taskId)).length > 0,
    hasPrOrBranchChange,
  });
}

/**
 * Whether the turn's last words say the agent waits on a job while nothing armed would wake it (fleetd's
 * hub/tasks/waiting.ts rule): no Monitor, no `wait_ci`, no question, an open order, and no command of its own still
 * running in the background. Read from Postgres inside the follower's transaction, its words first.
 */
async function isUnarmedWaitTurn(tx: Tx, clock: Clock, task: Task, thread: ThreadRef, tracked: Awaited<ReturnType<typeof store.tracked>>): Promise<boolean> {
  // The gate, not the turn's last words, decides what follows a train review.
  if (task.kind === "review" && (await isReviewer(tx, task.taskId))) return false;
  const summary = tracked?.summary ?? (await store.thread(tx, thread))?.thread;
  const text = summary?.latestMessageTail ?? "";
  if (!claimsWaiting(text)) return false;
  const watchingUntil = summary?.watchingUntil;
  const hasMonitor = watchingUntil !== undefined && watchingUntil > new Date(clock.now()).toISOString();
  return isUnarmedWait({
    text,
    closedOrder: (await closedOrder(tx, task)) !== undefined,
    hasQuestion: (await asking(tx, task.taskId)) || (await askedAt(tx, task.taskId)) !== undefined,
    hasArmedWait: hasMonitor || (await hasCiWait(tx, task.taskId)) || (await openHelpers(tx, task.taskId)).length > 0,
    backgroundRunning: await backgroundRunning(tx, clock.now(), thread, summary),
  });
}

/**
 * Whether a command the agent runs in the background may still wake it: still running, or exited with the agent not yet
 * told. fleetd's computers keep each one of a session of theirs (`wakesItself`), as the node does. A session on a person's own machine has its node name them in its
 * summary (`backgroundUntil`, the latest of their deadlines) once that node lists CAP_BACKGROUND_UNTIL; an older
 * node's silence says nothing, so it is unknown there (undefined), which the rule counts as running: no agent is told
 * it waits on nothing wrongly.
 */
export async function backgroundRunning(tx: Tx, nowMs: number, thread: ThreadRef, said?: { backgroundUntil?: string }): Promise<boolean | undefined> {
  if (thread.machineId === RUNNER_ID) return wakesItself(tx, nowMs, thread.threadId);
  if (!(await machineLink(tx, thread.machineId))?.capabilities.includes(CAP_BACKGROUND_UNTIL)) return undefined;
  const until = (said ?? (await store.thread(tx, thread))?.thread)?.backgroundUntil;
  return until !== undefined && until > new Date(nowMs).toISOString();
}

/**
 * Ends the task with what its thread said last. `why` stands in for the thread's own error (the watchdog's stall,
 * which the thread row does not hold yet); `escalated`: why a dead run was not resumed, which its lead decides on.
 */
async function end(tx: Tx, clock: Clock, task: Task, thread: ThreadRef, status: "done" | "failed", why: string | undefined, endCause: string | undefined, escalated: string | undefined, monitor = false): Promise<Task> {
  const stored = await store.thread(tx, thread);
  const prior = await previousReports(tx, task);
  const last = prior.at(-1);
  // A failure before the first word leaves the session's previous assistant message in place.
  // Its waiting turn already owns that report, even if the machine read has since filled it.
  const latest = stored?.thread.latestMessageTail ?? "";
  const summaryText = status === "failed" && last?.waits && latest === assistantTail(last.text) ? "" : latest;
  // A session on fleetd's computers has each of its messages stored whole already (`wholeReply`): read it in this transaction so
  // result.tail, full_result and the lead's wake have the whole text immediately, independent of the computer staying up.
  const hostedWhole =
    thread.machineId === RUNNER_ID && cutReply(summaryText)
      ? await wholeReply(tx, thread.threadId, endsOf(summaryText))
      : undefined;
  const text = hostedWhole !== undefined && hostedWhole.trim().length > summaryText.trim().length ? hostedWhole : summaryText;
  const needsWhole = hostedWhole === undefined && cutReply(summaryText);
  const error = why ?? (stored && status === "failed" && stored.thread.lastError ? `[${stored.thread.lastError.class}] ${stored.thread.lastError.message}` : "");
  const escalation = escalated !== undefined ? `Not resumed automatically: ${escalated}. Decide: continue it with instructions (message_agent), split the work, or cancel it.` : "";
  const tail = [text.trim(), error, escalation].filter((s) => s !== "").join("\n\n");
  const writer = task.kind === "write";
  // A keep job addresses a turn by result.at, even when two turns finish in one clock tick.
  const at = new Date(Math.max(clock.now(), task.result ? Date.parse(task.result.at) + 1 : 0)).toISOString();
  const said = resultText(tail, TAIL_MAX);
  const full = needsWhole && text.trim().startsWith("…") ? undefined : fullResultText(tail);
  // Its report's blocks as a lead message's (a file it put in the chat with chat_file shows as its card on its page):
  // each checked, a file's name, type and size filled in, and the file kept as the project's.
  const parts = await show(tx, task.projectRef, partsOf(said));
  const result: TaskResult = {
    status,
    tail: said,
    ...(parts?.some((p) => p.block !== undefined) ? { parts } : {}),
    ...(task.branch !== undefined ? { branch: task.branch } : {}),
    // A reader or a review has the PR it was given, never one its report links. A writer's is looked up after.
    ...(!writer && task.pr !== undefined ? { prUrl: task.pr } : {}),
    ...(endCause !== undefined ? { endCause } : {}),
    at,
  };
  const next: Task = { ...task, state: status, result, endedAt: at };
  await write(tx, next);
  // The PR lookup is marked pending in the same write; and no run is awaited for it any more.
  await tx`update tasks set pr_lookup = ${writer ? 1 : 0}, full_result = ${full ?? null}, continued_run = null, continued_ms = null, announce_continues = 0, wait_continues = 0
    where n = ${numberOf("T", task.taskId) ?? null}`;
  if (writer) await lookUpPr(tx, task.taskId, at);
  await change(tx, clock, (board) => {
    const was = board.release(task.taskId);
    return [was, was];
  });
  await breaker.release(tx, task.taskId);
  // A final result or a failure wakes its lead; a turn it ended while it still waits is a quiet line (./quiet_end.ts).
  // A helper's goes to its writer instead (./helpers.ts).
  if (task.helperOf !== undefined) await answerLater(tx, next, needsWhole);
  else await endTold(tx, clock, next, result, escalated !== undefined, task.result?.prUrl ?? task.pr, { full, prior, monitor });
  // Last, as on the hub: whoever waits on it finds the slot and the wake already written.
  // A non-hosted node's summary keeps only the reply's last 2000 units, "…" first: the reply is read whole off its
  // session next (./kept.ts), and the result, its whole and its lead's line not gone yet made again from it (`fill`).
  const whole: Whole | undefined = needsWhole ? { thread, runId: stored?.tracked?.runId ?? undefined, result, after: [error, escalation], escalated: escalated !== undefined, ends: endsOf(summaryText) } : undefined;
  await emit(tx, clock, next, status === "done" ? "task.completed" : "task.failed", `${task.taskId} ${status === "done" ? "completed" : "failed"}: ${task.title}`, escalated !== undefined ? { escalated } : {}, whole);
  if (!monitor && task.kind === "review" && (status !== "done" || !(await reviewContinues(tx, clock, next)))) {
    await addJob(tx, STOP, { thread, removes: task.taskId, keeps: task.taskId });
  }
  // A slot may have freed.
  await retryDue(tx);
  return next;
}

/** How much of a cut summary's end its reply read whole must end with. */
export const ENDS = 200;

/** The last ENDS units of a cut summary's text, without a leading cut ellipsis. */
export function endsOf(text: string): string {
  const t = text.trim();
  const body = t.startsWith("…") ? t.slice(1) : t;
  return jsSuffix(body, ENDS);
}

/**
 * Whether a summary's reply may have been cut: its node's tail ("…" first), a head and a tail around "…", or one at the
 * cut's length, as a summary written before fleetd's computers marked their cut has it.
 */
export const cutReply = (text: string) => text.trim().startsWith("…") || text.includes("\n…\n") || text.length >= ASSISTANT_TAIL;

/** Whether the task's work is over: cancelled, its order closed, or its PR merged after event `mergedAfter`. */
async function stopped(tx: Tx, task: Task, mergedAfter: number): Promise<boolean> {
  if (task.state === "cancelled") return true;
  const [order] = await tx<{ state: string }[]>`select state from workstreams where n = ${numberOf("W", task.workstreamId) ?? null}`;
  if (order?.state !== "open") return true;
  const [merged] = await tx`select 1 from events where type = 'pr.merged' and seq > ${mergedAfter} and data #>> '{data,taskId}' = ${task.taskId} limit 1`;
  return merged !== undefined;
}

/** Whether `run` already ended on `thread` before `beforeSeq`. */
async function runAlreadyDied(tx: Tx, thread: ThreadRef, run: string, beforeSeq: number): Promise<boolean> {
  const [row] =
    beforeSeq > 0
      ? await tx`select 1 from events
          where machine_id = ${thread.machineId}
            and thread_id = ${thread.threadId}
            and type in ('thread.failed', 'thread.interrupted', 'thread.usage_limited')
            and data #>> '{data,runId}' = ${run}
            and seq < ${beforeSeq}
          limit 1`
      : await tx`select 1 from events
          where machine_id = ${thread.machineId}
            and thread_id = ${thread.threadId}
            and type in ('thread.failed', 'thread.interrupted', 'thread.usage_limited')
            and data #>> '{data,runId}' = ${run}
          limit 1`;
  return row !== undefined;
}

/** The event that started the run a death `event` ended; 0 when none is in the log. */
async function runStartedAt(tx: Tx, thread: ThreadRef, event: HubEvent): Promise<number> {
  const run = (event.data as Data)?.runId;
  if (typeof run !== "string") return 0;
  const [row] = await tx<{ seq: string }[]>`select coalesce(max(seq), 0) as seq from events
    where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and type = 'thread.started' and data #>> '{data,runId}' = ${run}`;
  return Number(row?.seq ?? 0);
}

/** A run of a live task ended without completing: queued to recover, escalated or failed plainly (`recovery.decide`). */
async function died(tx: Tx, clock: Clock, task: Task, thread: ThreadRef, event: HubEvent, started: string | undefined): Promise<void> {
  const data = event.data as Data;
  // Only the run the thread is on dies mid-run: one that names no run ends the task plainly.
  const runId = typeof data?.runId === "string" ? data.runId : undefined;
  const ran = runId !== undefined && (started === undefined || started === runId);
  const name = typeof data?.model === "string" ? await servedBy(tx, data.model) : undefined;
  const death = recovery.death(event.type, data, thread.machineId, undefined, name === undefined ? undefined : () => name);
  // A node going away says nothing of the work: a merge it ran on past ends nothing.
  const mergedAfter = death.kind === "NodeLost" ? event.seq : await runStartedAt(tx, thread, event);
  const asked = !ran || (await stopped(tx, task, mergedAfter));
  const lostDesktop = task.screens && (death.kind === "NodeLost" || (death.kind === "Exited" && (data?.error as Data)?.class === "sandbox"));
  if (lostDesktop && !asked) {
    const [reported] = await tx`select 1 from review_verdicts where task_id = ${task.taskId} limit 1`;
    if (reported) {
      await end(tx, clock, task, thread, "done", undefined, death.reported, undefined);
      return;
    }
  }
  // Its box on fleetd's computers ended for a hold on its team's work there (`heldEnd`): nothing of its own, so it waits
  // and goes on, its work saved, once the hold is settled, using none of its recoveries; its lead reads why.
  if (!asked && thread.machineId === RUNNER_ID) {
    const held = await heldEnd(tx, task);
    if (held !== undefined) return heldStop(tx, clock, task, held.why, held.line, held.wait);
    // Or it spilled there, and its box couldn't start what its profile runs on: placed again, on its bot's computer.
    const said = (data?.error as { message?: unknown } | undefined)?.message;
    const spilled = task.placement !== "hosted" && task.projectRef.machineId !== RUNNER_ID;
    if (spilled && typeof said === "string") {
      const unfit = await unfitStart(tx, task, said);
      if (unfit !== undefined) return replaced(tx, clock, task, thread, unfit);
    }
    // Or its box there didn't start in a few tries: placed again, kept on its bot's computer
    // while that takes it back (Your machines first, running agents); else as before, on fleetd's computers.
    if (spilled && typeof said === "string" && BOX_GAVE_UP.test(said)) {
      await markBoxFailed(tx, task, clock.now());
      const back = await takesBack(tx, task.projectRef.machineId);
      return replaced(tx, clock, task, thread, back ? BOX_FAILED_LINE : () => BOX_AGAIN_LINE);
    }
  }
  // Its person's sign-in was removed and the workspace's key isn't theirs to go on on: it waits for one, then restarts
  // fresh, never failing for it nor using its recoveries (./signed_out.ts; fleetd's own `decide` takes the class
  // as fatal).
  const signedOut = !asked && signedOutEnd(data);
  const action = signedOut ? decideSignedOut(death.text, task.recovery, clock.now()) : recovery.decide(death, task.recovery, asked, clock.now(), Math.random(), recovery.RECOVERY_MAX);
  // The watchdog's stall, which the thread row does not hold yet.
  const message = (data?.error as { message?: unknown } | undefined)?.message;
  const stalled = death.kind === "Stalled" && typeof message === "string" ? `[stalled] ${message}` : undefined;
  // A task its run's end ends is over on the node too.
  if (action.kind !== "resume") await addJob(tx, STOP, { thread, task: task.taskId, keeps: task.taskId });
  // A routine job whose run failed on the ladder's first step goes on once, fresh, on the next (./ladder.ts).
  const up =
    action.kind !== "resume" && !asked && !signedOut && death.kind !== "NotDead" && death.kind !== "Cut" && death.kind !== "Flagged" && task.routine === true && task.kind !== "review"
      ? await climbProfile(tx, clock, task.projectRef, task.profile)
      : undefined;
  if (up !== undefined) {
    console.info(`tasks: routine ${task.taskId} failed on the ladder's first step: restarts on ${up}`);
    const climbed = recovery.climbed(death, task.recovery, clock.now(), up);
    const freed = await change(tx, clock, (board) => {
      const was = board.release(task.taskId);
      return [was, was];
    });
    if (freed) await retryDue(tx);
    await queue(tx, clock, { ...task, profile: up, attempt: task.attempt + 1, recovery: climbed }, "recover", recovery.queuedReason(climbed));
    await retryDue(tx);
    if (ran) await breaker.countDeath(tx, clock, task, death.kind);
    return;
  }
  switch (action.kind) {
    case "finish":
      // A run stopped for a steer is never a failure: one whose work is over ends done.
      if (death.kind === "Cut") await end(tx, clock, task, thread, "done", undefined, death.reported, undefined);
      else await end(tx, clock, task, thread, "failed", stalled, death.reported, undefined);
      break;
    case "escalate":
      await end(tx, clock, task, thread, "failed", stalled, death.reported, action.why);
      break;
    case "resume": {
      if (lostDesktop) {
        action.recovery.mode = "fresh";
        await addJob(tx, STOP, { thread, previous: true });
      }
      // Queued to go on at `recovery.nextAt`, as `recovery.mode` says. Its lead is woken at its first failure, so the
      // person hears it from the lead while it waits instead of seeing an agent go quiet;
      // later ones, a node going away and a steer's cut go along quietly, as on the hub.
      if (signedOut) {
        if (action.recovery.streak === 1) await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "recovery_paused", text: signedOutLine(task, death.text) });
      } else if (firstFailure(task, death.kind)) await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "recovery_paused", text: failedLine(task, action.recovery) });
      // Parked on an overloaded provider for long: its lead hears so once, and needn't act (each park and retry before
      // that is no news to it).
      if ("tell" in action && action.tell) {
        const since = Date.parse(action.recovery.parkedSince ?? "");
        const minutes = Math.trunc((clock.now() - (Number.isNaN(since) ? clock.now() : since)) / 60_000);
        const provider = recovery.parkedOn(action.recovery) ?? "its provider";
        await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "recovery", text: taskParkedLines(task, action.recovery.lastCauseText, provider, minutes) });
      }
      const freed = await change(tx, clock, (board) => {
        const was = board.release(task.taskId);
        return [was, was];
      });
      if (freed) await retryDue(tx);
      // Cut for a steer's run that never began: the steers claude never took in go again with the resume.
      const by = death.kind === "Cut" ? data?.supersededBy : undefined;
      if (typeof by === "string") for (const text of await steers.holdUnrun(tx, task.taskId, by)) await hold(tx, task.taskId, text);
      await queue(tx, clock, { ...task, attempt: task.attempt + 1, recovery: action.recovery }, "recover", recovery.queuedReason(action.recovery));
      // The queue is tried when its delay is over; one its node cut off goes on once that is back (./tasks.ts).
      await retryDue(tx, Math.max(0, Math.ceil((Date.parse(action.recovery.nextAt ?? "") - clock.now()) / 1000) || 0));
      break;
    }
  }
  // Last, after the board: its machine's breaker counts the death, and holds the task if it opened or was open. A
  // sign-in removed says nothing of the machine.
  if (ran && !signedOut) await breaker.countDeath(tx, clock, task, death.kind);
}

/** The lead's line of an agent its person's removed sign-in stopped: why, and that it goes on by itself once it can. */
export const signedOutLine = (task: Task, text: string): string =>
  `- ${task.taskId} stopped: ${oneLine(text.trim(), 200)} It waits, its work kept, and restarts by itself once a sign-in or the workspace's key is there for it. Tell the person if they wait on it.`;

/**
 * An agent that spilled onto fleetd's computers whose box couldn't start what its profile runs on there (Antigravity
 * not signed in, its model's endpoint an address only the team's network reaches), or didn't start at all in a few
 * tries (src/machines/box_failed.ts): nothing of it ran, so it is placed again from the start, never on the same kind
 * of box. Its thread there goes; queued with no thread, its next start is a fresh launch the board places by its bot's
 * computer, which its profile or its mark now holds it to, waiting there with `line`'s words for that computer. None
 * of its recoveries is used: its work never began.
 */
async function replaced(tx: Tx, clock: Clock, task: Task, thread: ThreadRef, line: (machine: string) => string): Promise<void> {
  await addJob(tx, STOP, { thread, task: task.taskId });
  await change(tx, clock, (board) => {
    const was = board.release(task.taskId);
    return [undefined, was];
  });
  const name = (await machine(tx, task.projectRef.machineId))?.name ?? task.projectRef.machineId;
  await startsOver(tx, clock, task, thread, line(name));
}

/** The task queued to launch again from the start, saying `line`: nothing of it ran in `thread`. */
export async function startsOver(tx: Tx, clock: Clock, task: Task, thread: ThreadRef, line: string): Promise<void> {
  const { threadRef: _t, queuedReason: _q, ...rest } = task;
  await queue(tx, clock, { ...rest, previousThreads: [...(task.previousThreads ?? []), thread], attempt: task.attempt + 1 }, "slot", line);
  await retryDue(tx);
}

/**
 * Bot `r`'s agents whose thread is on its computer, which went offline long enough that its lead moved to fleetd's
 * computers (src/leads/failover.ts): each running one, and each queued to go on there, starts again from the start
 * (`replaced`), its branch as pushed, placed by the board, which runs none on that computer while it is offline
 * (src/machines/own_runners.ts `cantRunAgents`). Its thread there is asked to stop, and is the move's to stop once the
 * computer is back. Takes the follower's turn, then each task's row, as every change of a task does. The threads it
 * moved off; run again, none. An agent pinned to the bot's own computer keeps its thread until that computer returns.
 */
export async function movedOff(
  tx: Tx,
  clock: Clock,
  r: { machineId: string; projectId: string },
  line: (machine: string) => string,
  fromMachine = r.machineId,
): Promise<ThreadRef[]> {
  await turn(tx, clock);
  const rows = await tx<{ n: string }[]>`select n from tasks
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and state in ('running', 'queued') and data -> 'threadRef' ->> 'machineId' = ${fromMachine}
      and data ->> 'placement' is distinct from 'own'
    order by n`;
  const moved: ThreadRef[] = [];
  for (const row of rows) {
    const task = await locked(tx, Number(row.n));
    const thread = task?.threadRef;
    if (!task || !["running", "queued"].includes(task.state) || thread?.machineId !== fromMachine) continue;
    await replaced(tx, clock, task, thread, line);
    moved.push(thread);
  }
  return moved;
}

/** An agent's run that failed for its first time: not its node going away, a steer's cut, a full context or its
 * provider overloaded (which uses no recoveries, so every one would look like the first). */
export const firstFailure = (task: Task, kind: recovery.Kind): boolean =>
  (task.recovery?.count ?? 0) === 0 && kind !== "NodeLost" && kind !== "Cut" && kind !== "ContextFull" && kind !== "NotDead" && kind !== "Overloaded";

/** The lead's line for an agent's first failed run, in plain words: why, and that fleetd resumes it by itself when. */
export function failedLine(task: Task, r: TaskRecovery): string {
  const at = r.nextAt?.slice(11, 16);
  return `- ${task.taskId} stopped: ${r.lastCauseText}. fleetd resumes it by itself${at?.length === 5 ? ` at ${at} UTC` : ""}, its work kept (${recovery.used(r)}). Tell the person if they wait on it.`;
}

/**
 * A task its account's refusal stopped (`signature` ACCOUNT_STOPPED, src/vault/account_stop.ts), or a hold on its
 * team's work on fleetd's computers (`heldEnd`), waits in the queue saying so, to resume in its own thread once that is
 * settled (src/leads/signed_in.ts, or whoever lifts the hold, tries the queue again then). `why` is for
 * its agent, `line` in the chat's words, `wait` as its queue says it. Its recoveries stay as they were: the hold says
 * nothing of the task. Its lead reads it with its next wake, which the hold doesn't start.
 */
async function heldStop(tx: Tx, clock: Clock, task: Task, why: string, line: string, wait = line, signature = task.recovery?.signature): Promise<void> {
  const freed = await change(tx, clock, (board) => {
    const was = board.release(task.taskId);
    return [was, was];
  });
  if (freed) await retryDue(tx);
  const prior = task.recovery;
  const rec: TaskRecovery = {
    count: prior?.count ?? 0,
    max: prior?.max ?? recovery.RECOVERY_MAX,
    nodeLost: prior?.nodeLost ?? 0,
    lastCause: "requested",
    lastCauseText: why,
    streak: prior?.streak ?? 0,
    ...(signature !== undefined ? { signature } : {}),
    ...(prior?.resumedAt !== undefined ? { resumedAt: prior.resumedAt } : {}),
    nextAt: new Date(clock.now()).toISOString(),
    mode: "resume",
  };
  await queue(tx, clock, { ...task, attempt: task.attempt + 1, recovery: rec }, "recover", wait);
  await retryDue(tx);
  await wakeLead(tx, clock, task.projectRef, { kind: "line", line: "recovery", text: heldStopLine(task, line) });
}

/** The lead's line of an agent a hold or its account's refusal stopped: which, why in the chat's words, and that it goes on by itself. */
export const heldStopLine = (task: Task, line: string): string =>
  `${task.taskId} "${task.title}" was stopped: ${line} Its work is saved, and it goes on by itself once that is settled.`;

/** The stops this instance has out, off any job's transaction. */
const stopping = perInstance(() => new Set<Promise<void>>());

/** How long a stop that is out holds its task's continue back: the stop's own limit, and a little for its end to be written. */
const STOP_HOLD_SECONDS = STOP_TIMEOUT_MS / 1000 + 20;
const ENDED = ["done", "failed", "cancelled"];

async function needsCheckout(tx: Tx, taskId: string) {
  return (await tx`select 1 from requests where state in ('open', 'approved')
    and data #>> '{taskGated,taskId}' = ${taskId} limit 1`).length > 0;
}

export async function lockEnded(tx: Tx, task: string, releasesCheckout = true): Promise<boolean> {
  const found = await locked(tx, numberOf("T", task) ?? 0);
  if (!found || !ENDED.includes(found.state)) return false;
  if (releasesCheckout && found.kind === "write" && found.threadRef?.machineId !== RUNNER_ID && await needsCheckout(tx, task)) return false;
  return true;
}

/**
 * Asks the task's machine for something that must not meet the task going on again (a stop of its claude, which
 * would end the run a continue started, or its worktree's removal): the hub's `stopping`. Under the task's row, a
 * task that goes on by now is not asked for (undefined); else `ask` runs with a lease held that the task's start
 * waits for (./tasks.ts `stopLease`), given back with the queue tried again once the machine answered. An instance
 * that dies meanwhile leaves a lease that runs out. `holder`: the job that asks.
 */
export async function whileEnded<T>(service: Service, team: string, task: string, holder: string, ask: () => Promise<T>, releasesCheckout = true, recheck?: (tx: Tx) => Promise<boolean>): Promise<T | undefined> {
  const { db } = service;
  const lease = stopLease(task, holder);
  const ended = await db.transaction(team, async (tx) => {
    if (!(await lockEnded(tx, task, releasesCheckout))) return false;
    if (recheck && !(await recheck(tx))) return false;
    return acquireLease(tx, lease, holder, STOP_HOLD_SECONDS);
  });
  if (!ended) return undefined;
  try {
    return await ask();
  } finally {
    await db.transaction(team, async (tx) => {
      await releaseLease(tx, lease, holder);
      await retryDue(tx);
    });
  }
}

/**
 * A session's stop as this service asks it. `ifIdle` (with `idle`): stop it only when nothing is under way in it, as a
 * node's `#stopIdle` does for any `idle` stop; fleetd's computers read `idle` alone as a stop that goes whatever the
 * session does, putting its box to sleep after. A node passes over the field it doesn't know.
 */
export type StopCall = Extract<SessionCall, { op: "stop" }> & { ifIdle?: boolean };

export async function recordRemoval(service: Service, team: string, taskId: string, thread?: ThreadRef): Promise<boolean> {
  return service.db.transaction(team, async tx => {
    const [removed] = await tx`update tasks set worktree = 'removed' where n = ${numberOf("T", taskId) ?? null}
      and (state in ('done', 'failed', 'cancelled') or (state = 'queued' and thread_id = ${thread?.threadId ?? null}
        and data #>> '{threadRef,machineId}' = ${thread?.machineId ?? null})) returning data ->> 'kind' as kind`;
    if (removed?.kind === "write") await closeEndedCommands(tx, service.clock, service, taskId);
    return !!removed;
  });
}

/**
 * Has the machine stop the thread's claude and, with `remove`, remove its worktree. `idle`: `"ifIdle"`, only an agent
 * that may not go on by itself (the hub's `stopIdle`), and only once nothing is under way in it (`StopCall`);
 * `"sleep"`, whatever it does, its box asleep after (the hosted check's end). A machine with no such session has nothing
 * of it left to remove (the hub's `removeWorktree`), nor, with `gone`, to close: false.
 */
export async function stopThread(service: Service, team: string, thread: ThreadRef, remove: boolean | "previous", idle: false | "ifIdle" | "sleep" = false, gone = false): Promise<boolean> {
  try {
    const call: StopCall = idle
      ? { op: "stop", sessionId: thread.threadId, idle: true, ...(idle === "ifIdle" ? { ifIdle: true } : {}) }
      : { op: "stop", sessionId: thread.threadId, removeWorktree: !!remove, ...(remove === "previous" ? { superseded: true } : {}) };
    await executors(service).call(team, thread.machineId, "stop", call, STOP_TIMEOUT_MS);
    return true;
  } catch (error) {
    if (!(remove || gone) || !(error instanceof ExecutorError) || error.kind !== "thread_not_found") throw error;
    return false;
  }
}

/**
 * `STOP`: the machine is asked off the job's transaction, so no connection waits on a machine. `removes`: the task
 * whose worktree goes too (a cancelled reader's or review's, a merged writer's), which its row then says, so no
 * sweep looks for it.
 * `keeps`: the ended task whose read of what it left (`tasks.keep`) goes first, so its machine or box is still up for
 * it: a read not done yet takes the stop over and adds it at its end (./tasks.ts `handOver`).
 * `task`: the task whose run's end asked for the stop. Its continue must not meet the stop on the machine
 * (`whileEnded`): a stop whose task goes on again by now is not sent. `gone`: a closed order's ended agent, whose
 * thread its machine may no longer have.
 */
export const stopJob: JobHandler = async ({ tx, team, service }, job) => {
  const { keeps, ...data } = job.data as { thread: ThreadRef; task?: string; removes?: string; previous?: boolean; idle?: boolean; gone?: boolean; keeps?: string };
  const { thread, removes, task = removes, idle = false, gone = false } = data;
  // What its task left is still to be read off its machine (./kept.ts): the read adds this stop once it is in.
  if (keeps !== undefined && (await handOver(tx, keeps, data))) return;
  const out = stopping(service);
  const ask = async () => {
    await stopThread(service, team, thread, data.previous ? "previous" : removes !== undefined, idle ? "ifIdle" : false, gone);
    if (removes !== undefined) await recordRemoval(service, team, removes);
  };
  // One that goes on in its thread again is not asked for: its claude is not the ended run's to stop any more.
  const stop = (task !== undefined ? whileEnded(service, team, task, job.jobId, ask, idle || removes !== undefined) : ask())
    .then(
      () => {},
      (error: unknown) =>
        console.warn(`${removes !== undefined ? `worktree not removed (${removes})` : `ended task: its process not stopped (${thread.machineId}/${thread.threadId})`}: ${failure(error)}`),
    )
    .finally(() => out.delete(stop));
  out.add(stop);
};

/** Every stop this instance has out has ended (tests). */
export async function stopsSettled(service: Service): Promise<void> {
  for (let out = stopping(service); out.size > 0; ) await Promise.all([...out]);
}
