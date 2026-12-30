// A task's start (the hub's hub/tasks: `reserve`, `go`, `recordStart`, `queue`, `failToStart`,
// `refused`, `retryQueue`, `settle`, `message` and `takeBack`), and the two tools that read tasks. A start is a
// launch, or a message that continues the task's thread: for one whose run died and that is queued to recover, and
// for one that has a thread and words held for it.
//
// What guards a start on the hub, and what does here:
// - Its one in-process lock around every change of a task. Here a change is a transaction that first locks the
//   task's row: two instances changing one task do it one after the other, the second on what the first wrote.
// - `starting`, the set of tasks whose start is with their machine, off the lock, so nothing starts one twice
//   meanwhile. Here that is the lease `start:<task>` (src/jobs.ts), taken in the transaction that takes the slot
//   and given back in the one that writes the outcome. While its launch is out the instance keeps the lease, so a
//   slow machine's start is nobody else's; an instance that died keeps nothing: the lease runs out and the next
//   retry starts the task.
// - The slot board in memory. Here it is rows (src/tasks/slots.ts), changed in the same transaction as the task.
// - The listener that retries the queue when a slot frees. Here whoever frees a slot retries the team's queue once
//   its transaction is in; a start is safe to try from any instance, any number of times.
// - The queue it runs again when it starts, and when a machine is back. Here that is a job (`RETRY`, ./retry.ts):
//   whatever leaves a task queued asks for one, and it asks for the next while a task still waits. So a task whose
//   instance died between its two transactions is started again by another, once its lease has run out.
// - Events appended after the write. Here each is a row of the same transaction (src/events.ts).
// - Its follower can't be between a launch's answer and the thread's write to the task: both are under the lock.
//   Here the launch is out with no transaction held, so its thread's first events may pass the follower while the
//   task has no thread. The transaction that writes the thread takes the follower's turn first (`Follower`,
//   ./follow.ts) and acts on those events itself.
// - `continuing`, the run a task was continued in, so another run's end isn't taken for the task's until that one
//   shows up. Here it is the task row's `continued_run`, written with the slot before the message goes out: the
//   follower reads it (./follow.ts), and takes that run's start for the resume when it comes before this instance
//   wrote the outcome, or when this instance died before it could.
// - The timer that runs the queue when a recovery's delay is over. Here a retry is due at `recovery.nextAt`.
// - Its lock from a message's read of an ended task to that task's start (`message`, `startNow`), so the task is
//   started once with the words. Here the message writes the task queued with the words held for it, in one
//   transaction, and its start is a try like any other: an instance that died in between leaves a queued task the
//   queue starts. And its lock around `takeBack`, so words are taken back or sent, never both: here the start's
//   lease and what its note wrote down say which words are out (./resume.ts).
// - `lockTask`, by which a cancel waits out a start that is with its machine and then stops what it started. Here
//   the cancel writes the task cancelled at once (./cancel.ts), and the start that finds it so has its thread
//   stopped.
// - `handoffs`, a fresh restart's handoff, read off the lock while the task waits queued. Here it is a column of the
//   task's row, read by a job (./handoff.ts): the start that finds it launches with it, whichever instance.
// - `stopping`, the tasks a run's end ended whose claude the node still stops: a continue waits queued until the
//   stop is done, so the stop never ends the run the continue started. Here each stop that is out holds a lease
//   (`stopLease`) the start looks for under the task's row, and a stop whose task goes on by then is not sent
//   (./follow.ts `stopJob`).
// - Its usage service's pauses, in memory: a login at its usage limit takes no new turn. Here they are the team's
//   usage row (./usage/usage.ts), which every instance's limits are folded into: the start reads it for the task's
//   login before the slot, and the pause's lifting (`usage.resumed`) has the queue tried.
//
// The hub's own files come with its SQLite and its node link, so the package doesn't export them: the path's
// order, its states and its words are written again here, over the hub's Board and its base line (both imported).
// The machines are `Machines` below: the linked ones are ./launch.ts, and a test passes its own. What a started
// task's thread does to it is ./follow.ts, and a restart in a fresh thread reads its handoff in ./handoff.ts. A
// task that asked its lead (`asking`, the row's column: ./calls/question.ts) is not continued or restarted until a
// message answers it or the run that asked has ended.
import { randomUUID } from "node:crypto";
import type { HubEvent, ModelChip, ProjectRef, Task, TaskGetInput, TaskGetOutput, TaskRecovery, TaskResult, TasksListInput, TasksListOutput, ThreadRef, WorktreeBase } from "fleetd/contracts";
import { TERMINAL_STATES } from "fleetd/hub/train/states";
import { launchIds } from "fleetd/hub/executor/launch_call";
import { type Board, type Grant, LOCAL } from "fleetd/hub/slots/board";
import { isoMs } from "fleetd/hub/store/time";
import { line as baseLine } from "fleetd/hub/tasks/base";
import { requestId, startFailure, withPending } from "fleetd/hub/tasks/launch";
import * as recovery from "fleetd/hub/tasks/recovery";
import type { MonitorWait } from "fleetd/hub/tasks/render";
import { shortName } from "fleetd/shared/ai_models";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { computerSize, isProvider, machineOffline, ownMachineWait, RUNNER_ID } from "fleetd/shared/sandbox";
import { RESUME_REFUSED } from "fleetd/shared/sessions";
import { jsPrefix } from "fleetd/shared/text";
import { acquireLease, addJob, allows, allowsEverywhere, append, type Caller, type Db, next, numberOf, releaseLease, requireRole, type Tx } from "../area.ts";
import { lanePage, type LaneRow } from "./lane_page.ts";
import type { Paused } from "../link/rows.ts";
import { homeOnly } from "../machines/own.ts";
import { sizeRefused, slotWait } from "../plugs/tasks.ts";
import type { CapacitySwitch } from "../projects/capacity.ts";
import type { Leave } from "../projects/erase.ts";
import { LEAVE_JOB, worktreeGoes } from "../projects/store.ts";
import { failure } from "../log.ts";
import * as breaker from "./breaker_holds.ts";
import { asking } from "./calls/question.ts";
import { answerLater } from "./helper_answer.ts";
import type { MonitorWake, Told } from "./resume.ts";
import { SIGNED_OUT } from "./signed_out.ts";
import { thread } from "./executor/store.ts";
import { change, countsOn, HOSTED } from "./slots.ts";
import { type HeldSteer, steers } from "./steers.ts";

/** How long after its instance last kept a start's lease another instance may start the task again. */
export const START_SECONDS = 120;
/** How often an instance keeps the lease of a start whose launch is out. */
const KEEP_MS = (START_SECONDS / 3) * 1000;
/** When a launch that ended without an answer is stopped once more: one its computer still made then is a session by now. */
const LOST_AGAIN_SECONDS = 600;
const TAIL_MAX = 2000;

/** How often a team's queue is tried again while a task of it waits. */
export const RETRY_SECONDS = 60;
export const QUEUED_WAKES = "tasks.queued_wakes";
/** The job that tries a team's queue again. */
export const RETRY = "tasks.retry";
/** The job that looks, while starts are with their machines, whether the instance of one died (./retry.ts `startsJob`). */
export const STARTS_LOOK = "tasks.starts";
const STARTS_SECONDS = 5;
/** The job that acts on a team's thread events (./follow.ts): whoever appends one adds it in the same transaction. */
export const FOLLOW = "tasks.follow";
/** The job that stops a thread's claude on its machine (./follow.ts): for a task that ended, and for a start of a cancelled one. */
export const STOP = "tasks.stop";
/**
 * The lease a stop of an ended task's claude holds while it is with its machine (./follow.ts `stopJob`), one for each
 * stop that is out: the task goes on in its thread once none is held.
 */
export const stopLease = (taskId: string, jobId: string) => `stop:${taskId}:${jobId}`;
export const storageHolder = (id: string) => `storage:${id}`;

/** `machineId`: where the thread runs when that isn't the project's machine (its repo's checkout). */
export type Launched = { threadId: string; machineId?: string; branch?: string; base?: WorktreeBase; initial?: Told };

/**
 * A fresh restart's handoff: what its agent reads after its brief, and for its lead's line what the earlier thread
 * did last and what its worktree was last rebuilt from.
 */
export type Handoff = { text: string; input?: string; doing: string; before?: Told["before"] };

/** Thrown by `launch` when the machine went away meanwhile: the task waits for it, where any other error fails it. */
export class Offline extends Error {}

/** Thrown by `launch` or a resume when what the task runs with isn't there yet: it waits, its message the reason. */
export class Waits extends Error {}

async function linkedLaunch(tx: Tx, task: Task, machine: string): Promise<"started" | "reserved" | undefined> {
  const { sessionId } = launchIds(machine, requestId(task, [String(task.attempt)]));
  const [prior] = await tx<{ started: boolean; reserved: boolean }[]>`
    select exists(select 1 from threads where machine_id = ${machine} and thread_id = ${sessionId}) as started,
           exists(select 1 from thread_accounts where machine_id = ${machine} and thread_id = ${sessionId}) as reserved`;
  return prior?.started ? "started" : prior?.reserved ? "reserved" : undefined;
}

/** The team's machines as a start needs them. */
export type Machines = {
  /** The machine the task runs on, when that isn't its project's: its repo checkout's. */
  runsOn?(tx: Tx, task: Task): Promise<string>;
  /** Why a new task whose bot has no computer of its own starts nowhere yet, and what starts it. */
  nowhere?(tx: Tx, task: Task): Promise<string | undefined>;
  /** Whether the machine's link is up, read in the start's own transaction. */
  connected(tx: Tx, machineId: string): Promise<boolean>;
  /** Whether the machine, offline, has its agents run on fleetd's computers meanwhile: its lead moved there
   * (src/machines/own_runners.ts `spillsOffline`). Such a one's new agents go to the board, not wait for it. */
  spillsOffline?(tx: Tx, machineId: string): Promise<boolean>;
  /** Why the machine takes no new agents now, in its link's words (the disk guard); undefined when it does. */
  paused?(tx: Tx, machineId: string): Promise<Paused | undefined>;
  /** Why the login the task runs on there takes no new turn now, in the usage gate's words; undefined when it does. */
  usagePaused?(tx: Tx, task: Task, machineId: string): Promise<string | undefined>;
  /** Why a task its person's removed sign-in stopped still can't start there (./signed_out.ts `waitsFor`); undefined
   * once a sign-in or the workspace's key is there for it. */
  signedOut?(tx: Tx, task: Task, machineId: string): Promise<string | undefined>;
  /** Asks the thread's machine to give up a removal of its worktree under way: its task goes on in it. */
  stopRemoval?(team: string, thread: ThreadRef): Promise<void>;
  /** Whether the task runs there on a Claude account, not the machine's own login: a hosted sandbox may take it. */
  hostable?(tx: Tx, task: Task, machineId: string): Promise<boolean>;
  /** For a task whose thread runs only on fleetd's computers (src/plugs/tasks.ts `goesThere`): how its slot is
   * taken, in the board's change, instead of a plain acquire. */
  onProvided?(tx: Tx, task: Task, thread: ThreadRef | undefined): Promise<((board: Board, acquire: () => Grant) => Grant) | undefined>;
  /** The slot board's word on why the task waits there, as the team reads it (src/plugs/tasks.ts `waitWords`). */
  reword?(tx: Tx, task: Task, machineId: string, reason: string): Promise<string>;
  /**
   * Starts the task's thread on its machine, however long that takes: the start's lease is kept meanwhile.
   * `handoff`: a fresh restart, which takes over the task's thread and its worktree, and whose agent gets the handoff
   * after its brief. `on`: the machine it was checked for and has its slot on.
   */
  launch(team: string, task: Task, handoff: string | undefined, steer: HeldSteer | undefined, holder: string, on: string): Promise<Launched>;
  /**
   * The handoff of a task whose recovery restarts it in a fresh thread, for its attempt; undefined while it is read
   * off the earlier thread's node, after which the queue is tried. Without it such a task stays queued.
   */
  handoff?(tx: Tx, task: Task): Promise<Handoff | undefined>;
  /** Since when the machine's link is up, and when its node said it had reported every run it cut off, as of event `head`. */
  since?(tx: Tx, machineId: string): Promise<{ sinceMs: number; caughtUp?: { atMs: number; head: number } } | undefined>;
  /** How a task goes on in its thread: one whose run died, or one with words held for it. Without it such a task stays queued. */
  resume?: {
    /** The run the message starts: the same for one attempt, whoever sends it. */
    run(task: Task, monitor?: MonitorWake): string;
    /** Sends it, however long that takes; throws as `launch` does. */
    send(team: string, task: Task, monitor?: MonitorWake): Promise<void>;
  };
};

/** No machine is linked: every task waits for its machine. */
export const NO_MACHINES: Machines = {
  connected: async () => false,
  launch: async (_team, task) => {
    throw new Offline(`machine ${task.projectRef.machineId} is offline`);
  },
};

/** The follower of the team's thread events (./follow.ts), as a start needs it. */
export type Follower = {
  /** Takes the follower's turn until the transaction ends; the last event it has acted on. */
  turn(tx: Tx): Promise<number>;
  /** Acts on the events of `thread` up to `cursor`: the ones that passed the follower while no task had the thread. */
  replay(tx: Tx, thread: ThreadRef, cursor: number): Promise<void>;
  /**
   * How a recovering task's thread stands: the death that cut it off last (0: none in the log), whether its work is
   * over since (its PR merged), whether a run of it is under way, and whether that is the dead run itself, which was
   * told to stop and hasn't (`stuck`).
   */
  stands(tx: Tx, task: Task): Promise<{ cutOffAt: number; over: boolean; running: boolean; stuck: boolean }>;
  /**
   * Ends a recovering task failed, unresumed, with what its thread said last; the task as that leaves it. `why`
   * stands in for the thread's own error; `escalated`: why it was not resumed, which its lead decides on.
   */
  fail(tx: Tx, task: Task, why: string | undefined, escalated: string | undefined): Promise<Task>;
  /**
   * Acts on one thread event that is not in the log (an end the sweep made up for a run whose own never came), as
   * the follow job acts on the log's: the follower's turn, the task's row, the board.
   */
  apply(tx: Tx, event: HubEvent): Promise<void>;
};

export type NewTask = Pick<Task, "projectRef" | "workstreamId" | "title" | "kind" | "prompt"> & Partial<Pick<Task, "profile" | "placement" | "size" | "fresh" | "routine" | "helperOf" | "repoId" | "qa" | "pr" | "paths">> & { notDuplicateOf?: string[]; chip?: ModelChip; chips?: ModelChip[] };

export type Tasks = {
  /** Numbers the task (`T<n>`) and stores it queued; `start` is what runs it. */
  create(team: string, task: NewTask): Promise<Task>;
  /** Starts a queued task, or leaves it queued with the reason; the task as that leaves it. Undefined: no such task. */
  start(team: string, taskId: string): Promise<Task | undefined>;
  /** The task holds no slot any more (it ended): the queue's first takes it. */
  release(team: string, taskId: string): Promise<void>;
  /** Tries every queued task of an open order, oldest first. */
  retry(team: string): Promise<void>;
};

const ENDED = ["done", "failed", "cancelled"];

export async function partialResearch(tx: Tx, clock: Clock, task: Task, at: string): Promise<void> {
  if (task.kind !== "read") return;
  const { owe } = await import("../leads/owed.ts");
  await owe(tx, clock, task, at, "partial");
}

/** What stands between two messages held for a task, as the hub joins them. */
const HELD_BETWEEN = "\n\n";

export type LaunchMessages = { pending: string | null; resumed: Told | null };

export async function launchMessages(tx: Tx, task: Task, machineId: string, held: LaunchMessages, handoff?: Handoff) {
  const previous = held.resumed?.attempt === task.attempt ? held.resumed : undefined;
  const carried = previous ? previous.carried : (held.pending ?? undefined);
  let steer: HeldSteer | undefined;
  if (carried !== undefined && (!previous || previous.steer)) {
    const { sessionId, runId } = launchIds(machineId, requestId(task, [String(task.attempt)]));
    steer = await steers.takeHeld(tx, task.taskId, { machineId, threadId: sessionId }, { runId }, previous?.steer);
  }
  const told: Told = { attempt: task.attempt, carried, steer: steer?.id, doing: handoff?.doing, before: handoff?.before };
  await tx`update tasks set resumed = ${told}::jsonb where n = ${numberOf("T", task.taskId) ?? null}`;
  return { told, steer };
}

export async function locked(tx: Tx, n: number): Promise<Task | undefined> {
  const [row] = await tx<{ data: Task }[]>`select data from tasks where n = ${n} for update`;
  return row?.data;
}

/**
 * The task's row as the hub writes it. A message held for the task is not its to clear: what carries it does, and
 * only what it carried (`resumed`). The threads it was restarted fresh from stay its own (`task_threads`), and a
 * handoff read for a restart goes with the task's end.
 */
export async function write(tx: Tx, task: Task): Promise<void> {
  const ended = ENDED.includes(task.state);
  const n = numberOf("T", task.taskId) ?? null;
  for (const r of task.previousThreads ?? []) {
    await tx`insert into task_threads (machine_id, thread_id, n) values (${r.machineId}, ${r.threadId}, ${n}) on conflict do nothing`;
  }
  await tx`update tasks set state = ${task.state}, thread_id = ${task.threadRef?.threadId ?? null}, ended_at = ${task.endedAt ?? null}, data = ${task}::jsonb,
      worktree = case when ${ended} or (${task.state === "queued"} and worktree = 'removed' and thread_id = ${task.threadRef?.threadId ?? null}) then worktree end,
      worktree_tries = case when ${ended} then worktree_tries else 0 end,
      handoff = case when ${ended} then null else handoff end
    where n = ${n}`;
  // An agent that spilled onto fleetd's computers took its bot's variables there: the pass after it ends takes them
  // back once its bot has no other work there (src/vault/deliver.ts `guests`): its `vault.deliver` job, by name, as that
  // module reaches this one's at load.
  if (ended && task.threadRef?.machineId === RUNNER_ID && task.projectRef.machineId !== RUNNER_ID) await addJob(tx, "vault.deliver", { machineId: RUNNER_ID });
}

/** Appends the task's lifecycle event; an end's has what it left read next (`keep`), its reply whole too with `whole`. */
export async function emit(
  tx: Tx,
  clock: Clock,
  task: Task,
  type: "task.queued" | "task.started" | "task.running" | "task.completed" | "task.failed" | "task.cancelled" | "task.kept",
  summary: string,
  extra: Record<string, unknown> = {},
  whole?: Whole,
): Promise<void> {
  await append(tx, clock, {
    at: new Date(clock.now()).toISOString(),
    type,
    machineId: task.projectRef.machineId,
    projectId: task.projectRef.projectId,
    ...(task.threadRef ? { threadId: task.threadRef.threadId } : {}),
    summary,
    data: { taskId: task.taskId, workstreamId: task.workstreamId, createdAt: task.createdAt, ...(task.branch !== undefined ? { branch: task.branch } : {}), ...extra },
  });
  // Its bot is stopped with an agent whose account is, and no longer once that waits for nothing.
  const { tellAgents } = await import("../leads/signed_in.ts");
  await tellAgents(tx, clock, task);
  // Its end's event: what it leaves readable is read off its machine next (./kept.ts).
  if (type === "task.completed" || type === "task.failed" || type === "task.cancelled") await keep(tx, task, whole);
}

/** `tasks.keep` (./kept.ts): what an ended task leaves readable, read off its machine. */
export const KEEP = "tasks.keep";
/**
 * An end whose result was made from its node's summary of the reply, which keeps only its last 2000 units: the reply
 * is read whole off its session after (./kept.ts), and its result made again from it. `thread` and `result`: the turn to
 * fill, even if a Monitor has started the next one. `after`: what followed the
 * reply in the result (its error, why it was not resumed); `escalated`: its lead's line said it was not resumed;
 * `ends`: the summary's last units, which the reply read whole ends with, so no other message of the session is taken.
 */
export type Whole = { thread?: ThreadRef; runId?: string; result?: TaskResult; after: string[]; escalated: boolean; ends: string };
/**
 * `tasks.keep`'s data: the task, and the end it keeps (its `endedAt`); the stops handed to it, and once it is done.
 * `whole`: its reply is read whole first.
 */
export type Keep = { task: string; at: string; whole?: Whole; then?: Record<string, unknown>[]; done?: true };

/**
 * Has what the ended task leaves read at once, in the end's transaction. Its end's stop goes after the read
 * (`handOver`), so its machine, or its box on fleetd's computers, is still up for it.
 */
async function keep(tx: Tx, task: Task, whole: Whole | undefined): Promise<void> {
  if (!task.threadRef || task.endedAt === undefined || !ENDED.includes(task.state)) return;
  await addJob(tx, KEEP, { task: task.taskId, at: task.endedAt, ...(whole ? { whole } : {}) } satisfies Keep);
}

/**
 * The stop job's, for an ended task's stop (`stop`, a `tasks.stop`'s data): true when a read of what task `taskId`
 * left is still to finish, which then takes the stop over and adds it at its end (`keptThen`). Under the read's job
 * row, so one is never both handed over and taken.
 */
export async function handOver(tx: Tx, taskId: string, stop: Record<string, unknown>): Promise<boolean> {
  const handed = await tx`update jobs set data = data || jsonb_build_object('then', coalesce(data -> 'then', '[]'::jsonb) || jsonb_build_array(${stop}::jsonb))
    where kind = ${KEEP} and data ->> 'task' = ${taskId} and not (data ? 'done') returning 1`;
  return handed.length > 0;
}

/** The read's, at its end, in its last transaction: marks it done and adds the stops handed to it. */
export async function keptThen(tx: Tx, jobId: string): Promise<void> {
  const [row] = await tx<{ then: Record<string, unknown>[] | null }[]>`
    update jobs set data = data || '{"done": true}'::jsonb where job_id = ${jobId} returning data -> 'then' as then`;
  for (const stop of row?.then ?? []) await addJob(tx, STOP, stop);
}

/**
 * A running task's run began for real (the executor's `runStarted`: its claude took it, its computer up): `task.running`,
 * which no activity list shows, makes the apps read its card again. A task's lane isn't on the live feed here (the hub
 * pushes it there), and its thread already said `running` from its launch, while its computer still started: without
 * it the card stays "starting" until the task ends. `now`: what its lane says instead, for one whose computer waits in
 * line or has just arrived.
 */
export async function runBegan(tx: Tx, clock: Clock, machineId: string, threadId: string, now = "is at work"): Promise<void> {
  const [row] = await tx<{ data: Task }[]>`select data from tasks where thread_id = ${threadId} and state = 'running' and data -> 'threadRef' ->> 'machineId' = ${machineId}`;
  if (!row) return;
  await emit(tx, clock, row.data, "task.running", `${row.data.taskId} ${now}: ${row.data.title}`);
}

/** Has the team's queue tried again in `inSeconds`, unless a job nobody has taken yet is due by then. */
export async function retryDue(tx: Tx, inSeconds = 0): Promise<void> {
  await tx`
    insert into jobs (kind, data, due_at) select ${RETRY}, '{}'::jsonb, now() + make_interval(secs => ${inSeconds})
    where not exists (select 1 from jobs where kind = ${RETRY} and leased_until is null and due_at <= now() + make_interval(secs => ${inSeconds}))`;
}

/** Has the team's starts under way looked at in a while, unless a job nobody has taken yet will. */
export async function startsDue(tx: Tx): Promise<void> {
  await tx`
    insert into jobs (kind, data, due_at) select ${STARTS_LOOK}, '{}'::jsonb, now() + make_interval(secs => ${STARTS_SECONDS})
    where not exists (select 1 from jobs where kind = ${STARTS_LOOK} and leased_until is null)`;
}

/**
 * Whether a machine reported a start of one of the team's agents that the follower hasn't read and that holds no
 * place yet. The cursor is read as max() inside the select, not with coalesce() around it: around it the events'
 * index isn't used for it, and every start the team ever had is read (../status/usage/fold.ts `stepReads`).
 */
export async function startUnread(tx: Tx): Promise<boolean> {
  const rows = await tx`select 1 from events e join tasks t on t.thread_id = e.thread_id
    where e.seq > (select coalesce(max(cursor), 0) from task_follow) and e.type = 'thread.started'
      and t.data #>> '{threadRef,machineId}' = e.machine_id
      and not exists (select 1 from slot_claims where holder = t.data ->> 'taskId' and state = 'held') limit 1`;
  return rows.length > 0;
}

/** Why a task whose time to resume came waits on: the run it recovers from never ended. */
const STILL_RUNS = "its last run was told to stop and hasn't; it resumes once that has ended";

/**
 * A task the watchdog stopped for its silence can't resume though its time came: its lead, told that time, hears why,
 * once a death (each is an attempt of its own). A breaker's hold (`recover`) told the leads as it opened.
 */
async function tellRefused(tx: Tx, clock: Clock, task: Task, kind: string, reason: string): Promise<{ toldAttempt?: number }> {
  const r = task.recovery;
  if (kind === "recover" || r?.nextAt === undefined || r.lastCause !== "stalled" || recovery.waiting(r, clock.now())) return {};
  const [told] = await tx`select 1 from events where type = 'task.queued' and machine_id = ${task.projectRef.machineId} and project_id = ${task.projectRef.projectId}
    and data #>> '{data,taskId}' = ${task.taskId} and data #>> '{data,toldAttempt}' = ${String(task.attempt)} limit 1`;
  if (told) return {};
  const { wakeLead } = await import("../leads/lead_wakes.ts");
  await wakeLead(tx, clock, task.projectRef, {
    kind: "line",
    line: "recovery_paused",
    text: `- ${task.taskId} can't resume yet: ${reason.replace(/\.$/, "")}. fleetd tries again by itself and resumes it once it can. If it can't wait, cancel it and start another. Tell the person if they wait on it.`,
  });
  return { toldAttempt: task.attempt };
}

/** `kind` says what it waits for (`offline`, `usage`, `slot`, `recover`). Waiting on for the same reason writes nothing. */
export async function queue(tx: Tx, clock: Clock, task: Task, kind: string, reason: string): Promise<Task> {
  await retryDue(tx, RETRY_SECONDS);
  // An agent that waits for a slot on fleetd's computers says first what holds it there (`slotWait`), in plain words;
  // one whose bot is on the team's own computer never that they are full.
  if (kind === "slot") {
    const there = task.projectRef.machineId === RUNNER_ID || task.placement === "hosted";
    if (there || task.threadRef?.machineId === RUNNER_ID) reason = (await slotWait(tx, clock.now(), task, there ? reason : undefined)) ?? reason;
  }
  const queuedReason = jsPrefix(reason, 200);
  if (task.state === "queued" && task.queuedReason === queuedReason) return task;
  const next: Task = { ...task, state: "queued", queuedReason };
  await write(tx, next);
  await emit(tx, clock, next, "task.queued", `${task.taskId} queued: ${reason}`, { queuedReason: reason, queuedKind: kind, ...(await tellRefused(tx, clock, next, kind, reason)) });
  return next;
}

/**
 * The message that continues a task is with its thread (the hub's `recordStart` of one): it runs again, its slot
 * the thread's. Written by the start that sent it, or by the follower when the run's start reaches it first.
 */
export async function resumed(tx: Tx, clock: Clock, task: Task, monitor?: MonitorWake): Promise<Task> {
  const thread = task.threadRef;
  if (!thread) return task;
  const at = new Date(clock.now()).toISOString();
  const { queuedReason: _q, endedAt: _e, parked: _p, ...rest } = task;
  const next: Task = { ...rest, state: "running", startedAt: task.startedAt ?? at };
  // A recovery's resume, or the plain continue of a task with words held for it.
  const recovering = task.recovery?.nextAt !== undefined;
  if (recovering && task.recovery) {
    const { nextAt: _n, ...kept } = task.recovery;
    next.recovery = { ...kept, resumedAt: at };
  }
  await write(tx, next);
  // From here the slot follows the thread, known where the task's claim is (its bot's machine, ./slots.ts).
  await change(tx, clock, (board) => {
    board.bind(task.taskId, countsOn(task, thread.machineId), thread.threadId);
    return [undefined, false];
  });
  if (monitor) {
    await tx`update tasks set monitor_wakes = monitor_wakes - 0 where n = ${numberOf("T", task.taskId) ?? null} and monitor_wakes #>> '{0,runId}' = ${monitor.runId}`;
  } else {
    await carriedOut(tx, task);
    if (!(recovering && task.recovery?.mode === "compact")) await sendLeft(tx, clock, task, thread);
  }
  let summary = `${task.taskId} continued (attempt ${task.attempt}): ${task.title}`;
  if (recovering && next.recovery) {
    const how = next.recovery.mode === "compact" ? "compacting its full context to resume" : "resumed automatically";
    summary = `${task.taskId} ${how} (attempt ${task.attempt}, ${recovery.used(next.recovery)}): ${task.title}`;
  }
  await emit(tx, clock, next, "task.started", summary);
  return next;
}

/**
 * What the attempt's message carried of the words held for the task is no longer held (./resume.ts); what was held
 * since it was written still is, and so is everything while the task compacts: the note that follows carries that.
 */
async function carriedOut(tx: Tx, task: Task): Promise<void> {
  await tx`
    update tasks set resumed = resumed - 'carried',
      monitor_wakes = case when resumed ->> 'carried' is null or monitor_wakes = '[]' then monitor_wakes else (
        select jsonb_agg(notice || jsonb_build_object('ahead', greatest(0, (notice ->> 'ahead')::int - length(resumed ->> 'carried') - ${HELD_BETWEEN.length})) order by ord)
        from jsonb_array_elements(monitor_wakes) with ordinality as notices(notice, ord)
      ) end,
      pending_message = case
      when pending_message = resumed ->> 'carried' then null
      when starts_with(pending_message, (resumed ->> 'carried') || ${HELD_BETWEEN}) then substr(pending_message, length(resumed ->> 'carried') + ${HELD_BETWEEN.length + 1})
      else pending_message end
    where n = ${numberOf("T", task.taskId) ?? null} and resumed ->> 'attempt' = ${String(task.attempt)}`;
}

/**
 * What is still held once the task's run started is what reached it while that start was out: it goes to the
 * running thread now, through the write queue, after the start's message and as the run of the steers held with it
 * (the hub's `message` to a task that runs, which waits for the start to be recorded). In the transaction that
 * records the start, under one request id per attempt: written once, and delivered once by the node.
 */
async function sendLeft(tx: Tx, clock: Clock, task: Task, thread: ThreadRef): Promise<void> {
  const n = numberOf("T", task.taskId) ?? null;
  const [row] = await tx<{ pending: string | null }[]>`select pending_message as pending from tasks where n = ${n} and monitor_wakes = '[]'`;
  if (!row?.pending) return;
  const id = requestId(task, [String(task.attempt), "held"]);
  // Loaded here: the queue's own imports come back to this module.
  const { send, WriteError } = await import("./queue/index.ts");
  const steer = await steers.takeHeld(tx, task.taskId, thread, id);
  if (!steer && task.state === "queued") return;
  try {
    await send({ tx, clock }, thread, row.pending, id, undefined, steer ? { mode: "boundary", steer: steer.id, riders: steer.riders } : {});
  } catch (error) {
    // Its machine can't take a write now: the words stay held for its next run.
    if (!(error instanceof WriteError)) throw error;
    if (steer) await steers.rehold(tx, steer.id);
    return;
  }
  await tx`update tasks set pending_message = null where n = ${n}`;
}

/** Holds `text` for the task's next run, after what is held for it already. Takes the task's row. */
export async function hold(tx: Tx, taskId: string, text: string, monitorRunId?: string): Promise<void> {
  if (monitorRunId) {
    await tx`update tasks set monitor_wakes = monitor_wakes || (${{ runId: monitorRunId, text }}::jsonb ||
      case when pending_message is null then '{}'::jsonb else jsonb_build_object('ahead', length(pending_message),
        'through', (select 'S' || coalesce(max(n), 0) from steers where task_id = ${taskId} and held = 1)) end)
      where n = ${numberOf("T", taskId) ?? null}`;
    return;
  }
  await tx`update tasks set pending_message = coalesce(pending_message || ${HELD_BETWEEN}, '') || ${text}
    where n = ${numberOf("T", taskId) ?? null}`;
}

/**
 * Removes `text` from what is held for the task (a withdrawn steer); false once the run that carries it went out:
 * while a start of the task is with its machine, and for the words its attempt's message was written with.
 */
export async function takeBack(tx: Tx, taskId: string, text: string): Promise<boolean> {
  const n = numberOf("T", taskId) ?? null;
  const [row] = await tx<{ pending: string | null; attempt: number; carried: string | null; told: number | null; notices: MonitorWake[] }[]>`
    select pending_message as pending, (data ->> 'attempt')::int as attempt, resumed ->> 'carried' as carried, (resumed ->> 'attempt')::int as told, monitor_wakes as notices
    from tasks where n = ${n} for update`;
  if (!row || row.pending === null) return false;
  if ((await tx`select 1 from leases where name = ${`start:${taskId}`} and expires_at >= now()`).length > 0) return false;
  // What this attempt's message carried stays: it is out, or goes out again as it was written.
  const out = row.carried !== null && row.told === row.attempt && (row.pending === row.carried || row.pending.startsWith(row.carried + HELD_BETWEEN)) ? row.carried : undefined;
  const parts = out === undefined ? row.pending.split(HELD_BETWEEN) : row.pending === out ? [] : row.pending.slice(out.length + HELD_BETWEEN.length).split(HELD_BETWEEN);
  const ours = text.split(HELD_BETWEEN);
  let at = -1;
  for (let i = 0; at < 0 && i + ours.length <= parts.length; i++) if (ours.every((part, j) => parts[i + j] === part)) at = i;
  if (at < 0) return false;
  const rest = [...(out === undefined ? [] : [out]), ...parts.slice(0, at), ...parts.slice(at + ours.length)];
  if (row.notices.length) {
    const prefix = [...(out === undefined ? [] : [out]), ...parts.slice(0, at)].join(HELD_BETWEEN);
    const before = Array.from(prefix).length;
    const removed = Array.from(text).length + HELD_BETWEEN.length;
    for (const notice of row.notices) if (notice.ahead && notice.ahead > before) notice.ahead = Math.max(0, notice.ahead - removed);
  }
  await tx`update tasks set pending_message = ${rest.length > 0 ? rest.join(HELD_BETWEEN) : null}, monitor_wakes = ${row.notices}::jsonb where n = ${n}`;
  return true;
}

/**
 * What became of words for a task: `running`, nothing is held and they go to its thread (the write queue's);
 * `held`, its next run carries them and the queue is tried; `starts`, the task ended and is queued to go on with
 * them: whoever called starts it once the transaction is in (`start`), and the queue's next try does if that never
 * happens (for a task of an open order).
 */
export type Messaged = { task: Task; how: "running" | "held" | "starts" };

export async function wakeTask(tx: Tx, clock: Clock, task: Task, text: string, source?: "train", monitorRunId?: string): Promise<boolean> {
  const sent = await message(tx, clock, task.projectRef, task.taskId, text, source, monitorRunId);
  if (sent.how === "running") await hold(tx, task.taskId, text, monitorRunId);
  return sent.how === "starts";
}

export async function wakeMonitor(tx: Tx, clock: Clock, target: ThreadRef, text: string, runId: string): Promise<boolean> {
  const [row] = await tx<{ data: Task }[]>`select data from tasks where thread_id = ${target.threadId}
    and data -> 'threadRef' ->> 'machineId' = ${target.machineId} order by n desc limit 1 for update`;
  if (!row) return (await tx`select 1 from task_threads where machine_id = ${target.machineId} and thread_id = ${target.threadId}`).length !== 0;
  const task = row.data;
  if (task.state === "cancelled" || await closedOrder(tx, task)) return true;
  await wakeTask(tx, clock, task, text, undefined, runId);
  return true;
}

/**
 * A lead's or a person's words for a task of project `r` (the hub's `message`), in the caller's transaction: held
 * for its first or next run. Refused for a task that was cancelled, or that ended in an order closed since.
 */
export async function message(tx: Tx, clock: Clock, r: ProjectRef, taskId: string, text: string, source?: "train" | "steer", monitorRunId?: string): Promise<Messaged> {
  const n = numberOf("T", taskId);
  const task = n === undefined ? undefined : await locked(tx, n);
  if (!task || task.projectRef.machineId !== r.machineId || task.projectRef.projectId !== r.projectId) throw new ToolError("not_found", `No task ${taskId} in this bot.`, "Call `agents`.");
  // Holding words is not an answer. Only a matching receipt ends an outstanding question.
  switch (task.state) {
    case "cancelled":
      throw new ToolError("invalid", `${taskId} was cancelled.`, "Spawn a new task for the remaining work.");
    case "running":
      return { task, how: "running" };
    case "queued": {
      if (!task.threadRef && source !== "steer" && !(source === "train" && task.kind === "write")) {
        throw new ToolError("invalid", `${taskId} has not started yet (${task.queuedReason ?? "queued"}).`, "Wait for it to start, or stop it with `stop_agent` and spawn it again with the new prompt.");
      }
      await hold(tx, taskId, text, monitorRunId);
      // Over its machine's breaker too.
      await breaker.release(tx, taskId);
      // A recovering task resumes now (once a node just back has settled), with the note and this.
      let next = task;
      if (recovery.waiting(task.recovery, clock.now()) && task.recovery) {
        next = { ...task, recovery: { ...task.recovery, nextAt: new Date(clock.now()).toISOString() } };
        await write(tx, next);
      }
      await retryDue(tx);
      return { task: next, how: "held" };
    }
    default: {
      const closed = await closedOrder(tx, task);
      if (closed) throw new ToolError("invalid", ...closed);
      // What other agents sent while it was ended goes first, in the order it came.
      await hold(tx, taskId, text, monitorRunId);
      return { task: await goOn(tx, clock, task), how: "starts" };
    }
  }
}

/**
 * An ended task, its row locked, goes on with the message held for it: queued for its next attempt, to be started
 * once the caller's transaction is in, or by the queue's next try.
 */
export async function goOn(tx: Tx, clock: Clock, task: Task): Promise<Task> {
  // A death like the last one is resumed again, within the same cap.
  const next: Task = { ...task, state: "queued", attempt: task.attempt + 1 };
  if (next.recovery) {
    const { signature: _s, resumedAt: _r, ...kept } = next.recovery;
    next.recovery = kept as TaskRecovery;
  }
  await write(tx, next);
  // When it was queued again: an urgent incident counts its wait from here (orders/incident.ts), not from its end.
  await tx`update tasks set queued_ms = ${clock.now()} where n = ${numberOf("T", task.taskId) ?? null}`;
  await retryDue(tx);
  return next;
}

/** Numbers the task (`T<n>`) and stores it queued, in the caller's transaction (the hub's `TaskRecords.create`). */
export async function add(tx: Tx, clock: Clock, { chip, chips, size, fresh, ...task }: NewTask, spawnKey?: string): Promise<Task> {
  const n = await next(tx, "tasks");
  const numbered: Task = { ...task, taskId: `T${n}`, state: "queued", attempt: 1, createdAt: new Date(clock.now()).toISOString() };
  await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, data, model_chip, model_chips, requested_size, requested_fresh, spawn_key)
    values (${n}, ${task.projectRef.machineId}, ${task.projectRef.projectId}, ${task.workstreamId}, 'queued', ${numbered}::jsonb,
      ${chip ? JSON.stringify(chip) : null}, ${chips?.length ? JSON.stringify(chips) : null}, ${size ?? null}, ${fresh ?? null}, ${spawnKey ?? null})`;
  // Whoever made it starts it; if that instance is gone before it does, the job does.
  await retryDue(tx, RETRY_SECONDS);
  return numbered;
}

/** When the project's newest agent was made (its createdAt), by the project's index. */
export async function lastTaskAt(tx: Tx, r: ProjectRef): Promise<string | undefined> {
  const [row] = await tx<{ at: string | null }[]>`select data ->> 'createdAt' as at from tasks where machine_id = ${r.machineId} and project_id = ${r.projectId} order by n desc limit 1`;
  return row?.at ?? undefined;
}

export function tasks(
  db: Db,
  clock: Clock,
  machines: Machines = NO_MACHINES,
  options: { keepMs?: number; follower?: Follower; instanceId?: string; onStarted?: (tx: Tx, task: Task, atMs: number) => Promise<void> } = {},
): Tasks {
  const nowIso = () => new Date(clock.now()).toISOString();
  const { resume } = machines;
  const { follower } = options;

  async function create(team: string, task: NewTask): Promise<Task> {
    return await db.transaction(team, async (tx) => {
      return await add(tx, clock, task);
    });
  }

  /** One try at a start. `freed`: it gave a slot back, so others that wait may start now. */
  async function attempt(team: string, taskId: string): Promise<{ task: Task | undefined; freed: boolean }> {
    const n = numberOf("T", taskId);
    if (n === undefined) return { task: undefined, freed: false };
    const lease = `start:${taskId}`;
    // Named after its instance: a start whose instance died is taken over at once (../jobs.ts `acquireLease`).
    const holder = options.instanceId === undefined ? randomUUID() : `${options.instanceId}:${randomUUID()}`;
    const reserved = await db.transaction(team, async (tx) => {
      const found = await locked(tx, n);
      if (!found || found.state !== "queued") return { task: found, go: false, machine: "" };
      let task = found;
      // One whose run died goes on in its own thread at `recovery.nextAt`, and one with a thread and words held for
      // it by a message with them: never by a launch, but for one whose recovery says its thread can't go on. That
      // one is launched in a fresh thread, which takes the thread's worktree over.
      const recovering = task.recovery?.nextAt !== undefined;
      const [row] = await tx<{ held: boolean; monitor: MonitorWake | null; worktree: string | null; capacity_switch: CapacitySwitch | null; removing: boolean; requested_size: Task["size"] | null; requested_fresh: boolean | null }[]>`
        select pending_message is not null as held, monitor_wakes -> 0 as monitor, worktree, capacity_switch, requested_size, requested_fresh, exists(select 1 from mac_removals where task_id = ${taskId}) as removing
        from tasks where n = ${n}`;
      if (row?.removing) return { task: await queue(tx, clock, task, "stopping", "waiting for Mac folder cleanup"), go: false, machine: "" };
      const monitor = !recovering && row?.monitor && !(row.held && row.monitor.ahead) ? row.monitor : undefined;
      const thread = recovering || row?.held || monitor ? task.threadRef : undefined;
      const fresh = recovering && thread !== undefined && task.recovery?.mode === "fresh";
      const needsHandoff = fresh && !task.screens;
      if ((recovering || thread) && !(thread && resume && follower && (!needsHandoff || machines.handoff))) return { task, go: false, machine: "" };
      const own = task.placement === "own";
      const machine = thread?.machineId ?? (await machines.runsOn?.(tx, task)) ?? task.projectRef.machineId;
      // Another instance's start of it is with its machine.
      if (!(await acquireLease(tx, lease, holder, START_SECONDS))) return { task, go: false, machine };
      const capacity = row?.capacity_switch;
      if (fresh && capacity && capacity.thread !== thread.threadId && (await import("../projects/capacity.ts")).reset(capacity, clock)) {
        task = { ...task, profile: capacity.original };
        await write(tx, task);
        await tx`update tasks set capacity_switch = null where n = ${n}`;
      }
      const leaves = async (left: Task) => {
        await releaseLease(tx, lease, holder);
        return { task: left, go: false, machine };
      };
      const waits = async (kind: string, reason: string) => await leaves(await queue(tx, clock, task, kind, reason));
      // Checked before the slot. An offline machine takes nothing, and a paused login no new turn: the machine's
      // coming back and `usage.resumed` each have the queue tried.
      const cannot = async (): Promise<[kind: string, reason: string] | undefined> => {
        const nowhere = own ? ownMachineWait(task, machine) : machine === RUNNER_ID && !thread ? await machines.nowhere?.(tx, task) : undefined;
        if (nowhere !== undefined) {
          // Queued where the lead was, it may have been given a slot since where the lead is now, which it can't use.
          const [claim] = await tx`select 1 from slot_claims where holder = ${taskId}`;
          const freed = claim && (await change(tx, clock, (board) => {
            const was = board.release(taskId);
            return [was, was];
          }));
          if (freed) await retryDue(tx);
          return ["offline", nowhere];
        }
        if (!(await machines.connected(tx, machine)) && (own || !(await machines.spillsOffline?.(tx, machine)))) return ["offline", machineOffline(task, machine)];
        const paused = await machines.usagePaused?.(tx, task, machine);
        return paused === undefined ? undefined : ["usage", paused];
      };
      let rec = task.recovery;
      if (thread && follower && recovering && rec) {
        const stands = await follower.stands(tx, task);
        // One its node's going away cut off goes on once the node is back and has reported every run it cut off;
        // from a node too old to say, a while after it is back (the hub's `settle`). Its time moves to then.
        const back = await machines.since?.(tx, machine);
        const caughtUp = back?.caughtUp && recovery.cutByNode(rec) && stands.cutOffAt <= back.caughtUp.head ? back.caughtUp.atMs : undefined;
        const at = back ? recovery.settled(rec, back.sinceMs, caughtUp, taskId) : undefined;
        if (at !== undefined) {
          rec = { ...rec, nextAt: at };
          task = { ...task, recovery: rec };
          await write(tx, task);
        }
        // It waits out its delay: the queue is tried again when that is over.
        if (recovery.waiting(rec, clock.now())) {
          await retryDue(tx, Math.ceil((Date.parse(rec.nextAt ?? "") - clock.now()) / 1000));
          return await leaves(task);
        }
        // Its machine's breaker holds it: it waits for that to close, or for its lead to continue it (./breaker.ts).
        const held = await breaker.heldBack(tx, clock, task);
        if (held !== undefined) return await waits("recover", held);
        // Its work ended while it waited: it isn't resumed, and ends with its run's plain result.
        if (stands.over) return await leaves(await follower.fail(tx, task, undefined, undefined));
        // Its person's sign-in was removed under it: it waits for a sign-in or the workspace's key there, never fails.
        const signin = rec.signature === SIGNED_OUT ? await machines.signedOut?.(tx, task, machine) : undefined;
        if (signin !== undefined) return await waits("signin", signin);
        const no = await cannot();
        if (no) return await waits(...no);
        // The run it recovers from was told to stop and goes on.
        if (stands.stuck) return await waits("stopping", STILL_RUNS);
        // A run outside fleetd continued it meanwhile: the follower writes that.
        if (stands.running) return await leaves(task);
      } else {
        const no = await cannot();
        if (no) return await waits(...no);
        // Its thread runs: the message another instance sent it, whose start the follower writes, or a person's.
        if (thread && follower && (await follower.stands(tx, task)).running) return await leaves(task);
      }
      // The claude its last run's end ended is still being stopped: it goes on in its thread once that is done.
      const stops = thread ? await tx`select 1 from leases where name like ${stopLease(taskId, fresh ? storageHolder("%") : "%")} and expires_at >= now() limit 1` : [];
      if (stops.length > 0) {
        return { ...(await waits("stopping", "its last run's claude is still stopping")), stops: thread };
      }
      // An agent that asked its lead is still pushing its work: it goes on once a message has answered it or that
      // run has ended, each of which tries the queue (`message`, the follower's `runEnded`).
      if (thread && (await asking(tx, taskId))) return await leaves(task);
      if (await startUnread(tx)) {
        await addJob(tx, FOLLOW, {});
        await retryDue(tx);
        return await leaves(task);
      }
      const rebuild = thread !== undefined && machine !== RUNNER_ID && row?.worktree === "removed";
      const paused = thread && !rebuild ? undefined : await machines.paused?.(tx, machine);
      if (paused && (rebuild || !paused.guard || paused.brake || machine === RUNNER_ID)) return await waits("guard", paused.text);
      const prior = paused ? await linkedLaunch(tx, task, machine) : undefined;
      if (paused && prior === "reserved") return await waits("guard", paused.text);
      // A fresh restart's handoff is read off its node with no transaction held: it waits queued until that is in.
      const handoff = needsHandoff ? await machines.handoff?.(tx, task) : undefined;
      if (needsHandoff && !handoff) return await leaves(task);
      const hostable = !own && !rebuild && (await machines.hostable?.(tx, task, machine)) === true;
      if (paused && !hostable && !prior) return await waits("guard", paused.text);
      // A thread that lives on fleetd's computers for a bot on the team's own computer goes on there only, and a new
      // agent starts there only while its bot's folder is there.
      const only = own ? undefined : await machines.onProvided?.(tx, task, thread);
      const requested = task.placement === "hosted" && !thread;
      const guard = only ? { holder: taskId, text: "its work is on fleetd's computers" } : requested ? { holder: taskId, text: "the lead requested fleetd's computers" } : paused && { holder: taskId, text: paused.text };
      const priority = task.kind === "review" ? "review" : "work";
      const continuing = thread && !fresh && !rebuild && (only || thread.machineId === countsOn(task, thread.machineId))
        ? { holder: taskId, projectRef: task.projectRef, priority, thread, hostable } as const : undefined;
      const size = row?.requested_size ?? task.size ?? "2/4";
      let hosted = false;
      const grant = await change<Grant>(tx, clock, (board, _settling, spill) => {
        if (board.ownMachinesOnly(task.projectRef)) {
          if (requested || task.projectRef.machineId === RUNNER_ID || (thread && thread.machineId !== task.projectRef.machineId)) {
            return [{ granted: false, reason: homeOnly(task.projectRef) }, board.release(taskId)];
          }
          if (isProvider(board.placeOf(taskId) ?? "")) board.release(taskId);
        }
        if (paused && prior === "started") return [board.placeOf(taskId) === LOCAL ? { granted: true } : { granted: false, reason: paused.text }, false];
        if (paused && !spill) return [{ granted: false, reason: paused.text }, false];
        if (paused && board.placeOf(taskId) === LOCAL) board.release(taskId);
        const runMachine = only && (fresh || !thread) && board.machineCap(task.projectRef.machineId) > 0 ? RUNNER_ID
          : task.projectRef.machineId === RUNNER_ID && machine !== RUNNER_ID ? machine : undefined; // its bot's computer was removed (`worksIn`)
        const linked = spill && continuing && continuing.thread.machineId !== RUNNER_ID;
        const computer = own ? { provider: LOCAL } : spill ? { size: computerSize(size), ...(only ? { provider: HOSTED } : {}) } : undefined;
        const acquire = () => {
          board.recheckOffer(taskId);
          return board.acquire(taskId, task.projectRef, priority, hostable && !linked, runMachine, continuing?.thread.threadId, computer);
        };
        const result = only ? only(board, acquire) : acquire();
        hosted = spill && isProvider(board.placeOf(taskId) ?? "");
        if (requested && (!result.granted || !hosted)) {
          const reason = result.granted ? "Waiting for a slot on fleetd's computers." : result.reason;
          return [{ granted: false, reason }, board.release(taskId)];
        }
        if (paused && (!result.granted || !hosted)) return [{ granted: false, reason: paused.text }, board.release(taskId)];
        return [result, false];
      }, continuing, guard, taskId);
      if (paused && !grant.granted) return await waits("guard", grant.reason);
      if (!grant.granted) return await waits("slot", machines.reword ? await machines.reword(tx, task, machine, grant.reason) : grant.reason);
      if (hosted) {
        const why = await sizeRefused(tx, clock.now(), computerSize(size));
        if (why) {
          await change(tx, clock, (board) => [undefined, board.release(taskId)]);
          return await waits("slot", why);
        }
      }
      const freshComputer = hosted && row?.requested_fresh ? true : undefined;
      if (task.size !== (hosted ? size : undefined) || task.fresh !== freshComputer) {
        if (hosted) task.size = size;
        else delete task.size;
        if (freshComputer) task.fresh = true;
        else delete task.fresh;
        await write(tx, task);
      }
      await startsDue(tx);
      // The run its message starts, before the message is out: whichever run ends meanwhile is not the task's.
      if (thread && resume && !fresh) await tx`update tasks set continued_run = ${resume.run(task, monitor)}, continued_ms = ${clock.now()} where n = ${n}`;
      const runs = hosted ? RUNNER_ID : machine;
      if (!handoff) return { task, go: true, machine, runs, fresh, resumes: thread !== undefined && !fresh, monitor };
      // What is held for it goes after the handoff: the words an earlier launch of this attempt went with, as the
      // node starts the thread once (./resume.ts does the same for a note). What the earlier run did is kept with
      // them for its lead's line, once the fresh thread's run starts (./follow.ts).
      const [held] = await tx<LaunchMessages[]>`select pending_message as pending, resumed from tasks where n = ${n}`;
      const machineId = (await machines.runsOn?.(tx, task)) ?? machine;
      const { told, steer } = await launchMessages(tx, task, machineId, held!, handoff);
      return { task, go: true, machine, runs, fresh, resumes: false, handoff: withPending(handoff.text, told.carried), steer,
        switched: capacity && capacity.thread === thread?.threadId ? { line: capacity.line, instructions: withPending(handoff.input, told.carried) } : undefined };
    });
    // The stop it waits for may be its worktree's removal: that ends early, and what is left stays for it.
    if ("stops" in reserved && reserved.stops && reserved.stops.machineId !== RUNNER_ID) {
      void machines.stopRemoval?.(team, reserved.stops).catch((error) => console.warn(`worktree removal not stopped (${taskId}): ${failure(error)}`));
    }
    if (!reserved.task || !reserved.go) return { task: reserved.task, freed: false };
    const reservedTask = reserved.task;

    // Off any transaction: the machine takes its time, and nothing of the team waits on it. The lease is kept as
    // long as that is, while it is still this start's.
    let kept: Promise<unknown> = Promise.resolve();
    const keep = setInterval(() => {
      kept = db.transaction(team, (tx) => tx`update leases set expires_at = now() + make_interval(secs => ${START_SECONDS}) where name = ${lease} and holder = ${holder}`).catch(() => {});
    }, options.keepMs ?? KEEP_MS);
    const started = await (reserved.resumes && resume ? resume.send(team, reservedTask, reserved.monitor).then(() => undefined) : machines.launch(team, reservedTask, reserved.handoff, reserved.steer, holder, reserved.machine)).catch((error: unknown) =>
      error instanceof Error ? error : new Error(String(error)),
    );
    clearInterval(keep);
    await kept;

    return await db.transaction(team, async (tx) => {
      // The follower's turn first, as it takes them: its turn, a task's row, the board.
      const followed = await follower?.turn(tx);
      const task = await locked(tx, n);
      // The lease ran out and another instance took the start over: the outcome is that one's to write.
      const mine = await tx`delete from leases where name = ${lease} and holder = ${holder} returning 1`;
      if (!task || mine.length === 0 || task.state !== "queued" || task.attempt !== reservedTask.attempt) {
        // It was cancelled while this start was with its machine (./cancel.ts): what that started is stopped.
        const thread = started instanceof Error ? undefined : started ? { machineId: started.machineId ?? reserved.machine, threadId: started.threadId } : (task ?? reservedTask).threadRef;
        if (task?.state === "cancelled" && thread) await addJob(tx, STOP, { thread, ...(task.kind !== "write" ? { removes: taskId } : {}) });
        // Its bot was deleted meanwhile, its row gone with it (../projects/erase.ts). One whose answer was lost may run
        // all the same, under the id it was asked for, or be a session only once its worktree is made: asked again later.
        if (!task) {
          const { runs = reserved.machine } = reserved;
          const { machineId, threadId } = thread ?? (reserved.resumes ? reservedTask.threadRef : undefined) ??
            { machineId: runs, threadId: launchIds(runs, requestId(reservedTask, [String(reservedTask.attempt)])).sessionId };
          const goes = await tx`delete from leases where name = ${worktreeGoes(taskId)} returning 1`;
          const leave: Leave = { machineId, threads: [threadId], ...(goes.length > 0 ? { removeWorktrees: true } : {}) };
          for (const wait of started instanceof Error ? [0, LOST_AGAIN_SECONDS] : [0]) await addJob(tx, LEAVE_JOB, leave, wait);
        }
        return { task, freed: false };
      }
      if (started instanceof Error) {
        const freed = await change(tx, clock, (board) => {
          const was = board.release(taskId);
          return [was, was];
        });
        if (!task.threadRef || reserved.resumes || reserved.steer) {
          // The steers its message was tagged with are held again: the run never went out.
          const [told] = await tx<{ steer: string | null }[]>`select resumed ->> 'steer' as steer from tasks where n = ${n} and resumed ->> 'attempt' = ${String(task.attempt)}`;
          if (told?.steer != null) await steers.rehold(tx, told.steer);
        }
        if (started instanceof Offline) return { task: await queue(tx, clock, task, "offline", machineOffline(task, reserved.machine)), freed };
        if (started instanceof Waits) return { task: await queue(tx, clock, task, "slot", started.message), freed };
        if (reserved.resumes && follower) {
          // Its thread can't go on (claude's conversation is gone, or its config dir changed): a new one takes over,
          // once (the hub's `refused`).
          const action = started.message.includes(RESUME_REFUSED)
            ? recovery.decide(recovery.refused(started.message), task.recovery, (await follower.stands(tx, task)).over, clock.now(), Math.random(), recovery.RECOVERY_MAX)
            : undefined;
          if (action?.kind === "resume") {
            // The run that was refused never starts: the next attempt's is another.
            await tx`update tasks set continued_run = null, continued_ms = null where n = ${n}`;
            await retryDue(tx);
            return { task: await queue(tx, clock, { ...task, attempt: task.attempt + 1, recovery: action.recovery }, "recover", recovery.queuedReason(action.recovery)), freed };
          }
          // It was running before: it ends as its run left it, and its lead hears why it did not go on.
          const why = `fleetd could not continue the task: ${started.message}`;
          return { task: await follower.fail(tx, task, why, action?.kind === "escalate" ? action.why : undefined), freed };
        }
        const at = nowIso();
        const result: TaskResult = {
          status: "failed",
          tail: jsPrefix(startFailure(started.message), TAIL_MAX),
          ...(task.branch !== undefined ? { branch: task.branch } : {}),
          endCause: "failed",
          at,
        };
        const { queuedReason: _q, ...rest } = task;
        const failed: Task = { ...rest, state: "failed", result, endedAt: at };
        await write(tx, failed);
        if (!failed.threadRef) {
          await tx`update tasks set pending_message = null, resumed = null where n = ${n}`;
          await steers.dropHeld(tx, clock, failed);
        }
        await emit(tx, clock, failed, "task.failed", `${taskId} failed to start: ${started.message}`);
        await partialResearch(tx, clock, failed, at);
        // A helper queued at its spawn and refused now: its writer waits on it, so it hears why (./helpers.ts).
        if (failed.helperOf !== undefined) await answerLater(tx, failed, false);
        else {
          const { endTold } = await import("./quiet_end.ts");
          await endTold(tx, clock, failed, result, false, task.result?.prUrl ?? task.pr);
        }
        return { task: failed, freed };
      }
      if (!started) return { task: await resumed(tx, clock, task, reserved.monitor), freed: false };
      const at = nowIso();
      // A fresh restart (the hub's `recordStart` of one): the thread it took over is one of the task's earlier ones.
      const fresh = reserved.fresh;
      const { queuedReason: _q, endedAt: _e, parked: _p, base: had, ...rest } = task;
      const running: Task = {
        ...rest,
        ...(fresh && task.threadRef ? { previousThreads: [...(task.previousThreads ?? []), task.threadRef] } : {}),
        threadRef: { machineId: started.machineId ?? reserved.machine, threadId: started.threadId },
        ...(started.branch !== undefined ? { branch: started.branch } : {}),
        // One that took over the worktree keeps the base it has: the node reports none for a takeover.
        ...(started.base ? { base: started.base } : fresh && had ? { base: had } : {}),
        state: "running",
        startedAt: task.startedAt ?? at,
      };
      if (fresh && running.recovery) {
        const { nextAt: _n, ...kept } = running.recovery;
        running.recovery = { ...kept, resumedAt: at };
      }
      await write(tx, running);
      // From here the slot follows the thread: where the row just written says it is, also when the lead moved meanwhile.
      await change(tx, clock, (board) => {
        board.bind(taskId, countsOn(reservedTask, started.machineId ?? reserved.machine), started.threadId);
        return [undefined, false];
      });
      if (running.threadRef) {
        if (reserved.switched) {
          const { recordActivity } = await import("../chat/activity.ts");
          const { line, instructions } = reserved.switched;
          if (instructions) await tx`update tasks set capacity_switch = capacity_switch || ${{ instructions }}::jsonb where n = ${n}`;
          await recordActivity(tx, clock, task.projectRef, { kind: "agent", label: line, text: `${task.title}: ${line}` });
        }
        const steerId = reserved.steer?.id ?? started.initial?.steer;
        if (steerId) await steers.launched(tx, clock, steerId);
        if (fresh || started.initial?.carried !== undefined) await carriedOut(tx, task);
        await sendLeft(tx, clock, running, running.threadRef);
        if (fresh) await tx`update tasks set handoff = null where n = ${n}`;
      }
      const based = started.base ? `; ${baseLine(started.base, at)}` : "";
      const summary =
        fresh && running.recovery
          ? `${taskId} restarted in a fresh thread (attempt ${task.attempt}, ${recovery.used(running.recovery)}): ${task.title}`
          : `${taskId} started (${task.profile ?? "high"}): ${task.title}${based}`;
      await emit(tx, clock, running, "task.started", summary, started.base ? { base: started.base } : {});
      await options.onStarted?.(tx, running, clock.now());
      if (followed === undefined || !running.threadRef) return { task: running, freed: false };
      // What its thread said before this write passed the follower by: a run that already ended ends the task now.
      await follower?.replay(tx, running.threadRef, followed);
      return { task: (await locked(tx, n)) ?? running, freed: false };
    });
  }

  /** `skip`: tasks that just gave their slot back, not to be tried again in the same round. */
  async function retryQueue(team: string, skip: Set<string>): Promise<void> {
    for (;;) {
      // One whose order closed or stopped meanwhile takes no slot.
      const queued = await db.one(team, (tx) => tx<{ n: string }[]>`
        select t.n from tasks t where t.state = 'queued'
          and not exists (select 1 from workstreams w where 'W' || w.n = t.workstream_id and w.state <> 'open')
        order by coalesce(t.queued_ms, extract(epoch from (t.data ->> 'createdAt')::timestamptz) * 1000), t.n`);
      let again = false;
      for (const row of queued) {
        const taskId = `T${row.n}`;
        if (skip.has(taskId)) continue;
        if ((await attempt(team, taskId)).freed) {
          skip.add(taskId);
          again = true;
        }
      }
      if (!again) return;
    }
  }

  return {
    create,
    async start(team, taskId) {
      const { task, freed } = await attempt(team, taskId);
      if (freed) await retryQueue(team, new Set([taskId]));
      return task;
    },
    async release(team, taskId) {
      const freed = await db.transaction(team, (tx) =>
        change(tx, clock, (board) => {
          const was = board.release(taskId);
          return [was, was];
        }),
      );
      if (freed) await retryQueue(team, new Set());
    },
    retry: (team) => retryQueue(team, new Set()),
  };
}

export async function tasksList(tx: Tx, caller: Caller, input: TasksListInput): Promise<TasksListOutput> {
  const r = input.projectRef;
  if (r) requireRole(caller, "read", r.machineId);
  const limit = input.limit ?? 50;
  // When the caller reads every machine (or a project is named), fetch only `limit + 1` rows instead of 1,000.
  const fetchLimit = r || allowsEverywhere(caller, "read") ? limit + 1 : 1000;
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (r) {
    args.push(r.machineId, r.projectId);
    clauses.push(`machine_id = $${args.length - 1} and project_id = $${args.length}`);
  }
  if (input.state !== undefined) {
    args.push(input.state);
    clauses.push(`state = $${args.length}`);
  }
  const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
  const rows = await tx.unsafe<{ data: Task }[]>(`select data from tasks ${where} order by n desc limit ${fetchLimit}`, args);
  const listed = rows.map((row) => row.data).filter((t) => allows(caller, "read", t.projectRef.machineId));
  const truncated = listed.length > limit;
  return {
    tasks: truncated ? listed.slice(0, limit) : listed,
    ...(truncated ? { truncated: true } : {}),
    next: truncated ? "Narrow the list with projectRef or state." : "Call task_get for one task's result, or thread_tail on its threadRef for its transcript.",
  };
}

/**
 * Each order's tasks the key may read, newest first and at most `limit` an order, in one statement by the orders' own
 * index (`tasks_by_workstream`), keyed by order: a board reads its orders' rows together, never every task of a
 * project, nor once per order.
 */
export async function ordersTasks(tx: Tx, caller: Caller, orders: readonly { projectRef: ProjectRef; workstreamId: string }[], limit: number): Promise<Map<string, Task[]>> {
  for (const o of orders) requireRole(caller, "read", o.projectRef.machineId);
  const out = new Map<string, Task[]>(orders.map((o) => [o.workstreamId, []]));
  if (orders.length === 0) return out;
  const keys = orders.map((o) => ({ w: o.workstreamId, m: o.projectRef.machineId, p: o.projectRef.projectId }));
  const page = lanePage(tx, orders.length === 1 ? "order" : "board");
  const rows = await tx<(LaneRow & { workstream_id: string })[]>`
    select t.workstream_id, ${page.columns} from jsonb_to_recordset(${keys}::jsonb) as o(w text, m text, p text)
    cross join lateral (
      select n, ${page.version}, workstream_id, state, data from tasks where workstream_id = o.w and machine_id = o.m and project_id = o.p order by n desc limit ${limit}
    ) t`;
  for (const row of rows) out.get(row.workstream_id)?.push(page.task(row));
  return out;
}

/** The project's live tasks (queued, running or idle; the hub's LIVE_TASKS), of order `workstreamId` when given, oldest first. */
export async function liveTasks(tx: Tx, r: ProjectRef, workstreamId?: string): Promise<string[]> {
  const rows = await tx<{ n: string }[]>`
    select n from tasks where machine_id = ${r.machineId} and project_id = ${r.projectId} and state in ('queued', 'running', 'idle')
      and (${workstreamId ?? null}::text is null or workstream_id = ${workstreamId ?? null})
    order by n`;
  return rows.map((row) => `T${row.n}`);
}

/**
 * Why an ended task can't run again (the hub's `closedOrder`): its order is closed, and its variables (its GitHub
 * token among them) went with it, so it would run on the token its claude started with, which GitHub has ended by
 * then. The line and its fix; undefined while its order is open.
 */
export async function closedOrder(tx: Tx, task: Task): Promise<[string, string] | undefined> {
  const [w] = await tx<{ state: string }[]>`select state from workstreams where n = ${numberOf("W", task.workstreamId) ?? null}`;
  if (!w || w.state === "open") return undefined;
  return [
    `${task.taskId} can't go on: its order ${task.workstreamId} is ${w.state}, and its variables (its GitHub token among them) went with it.`,
    "Spawn a new task in an open order for the work that's left.",
  ];
}

/**
 * The order closed (the hub's `endFor`, in the closing transaction): its ended tasks go on no more. Their wait_ci
 * waits are dropped, and their agents' claude is closed (`STOP`), a Monitor of theirs with it. The ids of those whose
 * waits were dropped, oldest first.
 */
export async function endFor(tx: Tx, r: ProjectRef, workstreamId: string): Promise<string[]> {
  const ended = await tx<{ data: Task; worktree: string | null }[]>`
    select data, worktree from tasks where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = ${workstreamId}
      and state in ('done', 'failed') order by n`;
  const waited: string[] = [];
  for (const { data: task, worktree } of ended) {
    if ((await tx`delete from ci_waits where task_id = ${task.taskId} returning 1`).length > 0) waited.push(task.taskId);
    // One whose worktree went has no claude left to close.
    if (task.threadRef && worktree !== "removed") await addJob(tx, STOP, { thread: task.threadRef, task: task.taskId, gone: true });
  }
  return waited;
}

/**
 * The tasks the lead's digest lists (the hub's records `forDigest`), newest first: the project's queued, running and
 * idle tasks, those that ended since `since`, done ones still waiting on CI, and done ones a Monitor of their own may
 * still wake (their thread's `watchingUntil` is ahead of `now`). Each part is found by an index, never by reading the
 * project's every task: a busy bot may have very many done. A watching
 * thread is named `watchingUntil is not null` as well, the predicate of its partial index: the only index row security
 * lets a read of `data ->> 'watchingUntil'` use.
 */
export async function forDigest(tx: Tx, r: ProjectRef, since: string | undefined, limit: number, now: string): Promise<Task[]> {
  const { machineId: m, projectId: p } = r;
  const rows = await tx<{ data: Task }[]>`
    with waits as materialized (select substr(task_id, 2)::bigint as n from ci_waits where task_id ~ '^T[0-9]{1,18}$'),
    picked as (
      select n from tasks where machine_id = ${m} and project_id = ${p} and state in ('queued', 'running', 'idle')
      union select n from tasks where machine_id = ${m} and project_id = ${p} and ended_at > ${since ?? null}
      union (select n from tasks where ${since ?? null}::text is null and machine_id = ${m} and project_id = ${p} order by n desc limit ${limit})
      union select t.n from tasks t join waits w on t.n = w.n where t.machine_id = ${m} and t.project_id = ${p} and t.state = 'done'
      union select t.n from threads th join tasks t on t.thread_id = th.thread_id
        where th.data->>'watchingUntil' is not null and th.data->>'watchingUntil' > ${now}
          and t.machine_id = ${m} and t.project_id = ${p} and t.state = 'done' and t.data->'threadRef'->>'machineId' = th.machine_id)
    select data from tasks where n in (select n from picked) order by n desc limit ${limit}`;
  return rows.map((row) => row.data);
}

/**
 * What runs, queues or waits for each of `workstreamIds` in the project, and when its tasks last ended and its PRs
 * last moved (the hub's leads/stalled.ts `busy` and `lastMoved`): busy is a queued, running or idle task, a done one
 * still waiting on CI or on a Monitor of its own (as `forDigest` keeps them), or a PR still on the train.
 */
export async function orderMotion(
  tx: Tx,
  r: ProjectRef,
  workstreamIds: string[],
  now: string,
): Promise<{ workstreamId: string; busy: boolean; taskEnded: string | null; changeMoved: string | null }[]> {
  if (workstreamIds.length === 0) return [];
  const ended = TERMINAL_STATES.join(",");
  const ids = workstreamIds.join(",");
  // The orders' own tasks and Changes, each table read once by its order's index (`tasks_by_workstream`,
  // `changes_by_order`): a subquery an order would read the bot's every task or Change whenever the planner guesses wrong.
  return await tx<{ workstreamId: string; busy: boolean; taskEnded: string | null; changeMoved: string | null }[]>`
    select w.id as "workstreamId", coalesce(t.busy, false) or coalesce(c.busy, false) as busy, t.ended as "taskEnded", c.moved as "changeMoved"
    from unnest(string_to_array(${ids}, ',')) as w(id)
    left join (
      select workstream_id, max(ended_at) as ended,
        bool_or(state in ('queued', 'running', 'idle')
          or (state = 'done' and 'T' || n in (select task_id from ci_waits))
          or (state = 'done' and exists (select 1 from threads th
                where th.machine_id = tasks.data->'threadRef'->>'machineId' and th.thread_id = tasks.thread_id and th.data->>'watchingUntil' > ${now}))) as busy
      from tasks where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = any (string_to_array(${ids}, ','))
      group by workstream_id) t on t.workstream_id = w.id
    left join (
      select workstream_id, max(data->>'updatedAt') as moved, bool_or(state <> all (string_to_array(${ended}, ','))) as busy
      from changes where machine_id = ${r.machineId} and project_id = ${r.projectId} and workstream_id = any (string_to_array(${ids}, ','))
      group by workstream_id) c on c.workstream_id = w.id`;
}

/**
 * The project's done tasks a Monitor of their own may still wake (the hub's records `monitorWaits`), by task id: what
 * it watches (none from an older node) and until when. From the watching threads (`forDigest`), not the done tasks.
 */
export async function monitorWaits(tx: Tx, r: ProjectRef, now: string): Promise<Map<string, MonitorWait>> {
  const rows = await tx<{ task_id: string; until: string; watching: unknown }[]>`
    select 'T' || t.n as task_id, th.data->>'watchingUntil' as until, th.data->'watching' as watching
      from threads th join tasks t on t.thread_id = th.thread_id and t.data->'threadRef'->>'machineId' = th.machine_id
      where th.data->>'watchingUntil' is not null and th.data->>'watchingUntil' > ${now}
        and t.machine_id = ${r.machineId} and t.project_id = ${r.projectId} and t.state = 'done'`;
  return new Map(
    rows.map((row) => [row.task_id, { watching: Array.isArray(row.watching) ? row.watching.filter((w): w is string => typeof w === "string") : [], until: row.until }]),
  );
}

export async function taskGet(tx: Tx, caller: Caller, input: TaskGetInput): Promise<TaskGetOutput> {
  const n = numberOf("T", input.taskId);
  const [row] = n === undefined ? [] : await tx<{ data: Task }[]>`select data from tasks where n = ${n}`;
  const task = row?.data;
  if (!task || !allows(caller, "read", task.projectRef.machineId)) throw new ToolError("not_found", `No task ${input.taskId}.`, "Call tasks_list to see tasks.");
  const next = task.threadRef
    ? `Read its transcript with thread_tail (machineId ${task.threadRef.machineId}, threadId ${task.threadRef.threadId}).`
    : `${task.taskId} has not started${task.queuedReason !== undefined ? `: ${task.queuedReason}` : ""}.`;
  return { task: { ...task, ...(await ranOn(tx, task.threadRef)) }, next };
}

/**
 * The model and effort a task's thread last ran on, as its machine's stream said: its latest run's, never its profile's
 * or the default's, which may have changed since. A thread no stream told of says neither.
 */
async function ranOn(tx: Tx, ref: ThreadRef | undefined): Promise<Pick<Task, "model" | "modelName" | "effort">> {
  const seen = ref ? (await thread(tx, ref))?.thread : undefined;
  const model = typeof seen?.model === "string" && seen.model.trim() !== "" ? seen.model : undefined;
  const effort = typeof seen?.effort === "string" && seen.effort.trim() !== "" ? seen.effort : undefined;
  return { ...(model !== undefined ? { model, modelName: shortName(model) } : {}), ...(effort !== undefined ? { effort } : {}) };
}

/**
 * When task `taskId` finished, done or failed (epoch ms); undefined while it works, once it's woken again, cancelled, or
 * for an id that is no task's: a live screen of a finished task closes the turn's wait after (browser/tools.ts asRead).
 */
export async function taskDoneAt(tx: Tx, taskId: string): Promise<number | undefined> {
  const n = numberOf("T", taskId);
  if (n === undefined) return undefined;
  const [row] = await tx<{ ended_at: string | null }[]>`select ended_at from tasks where n = ${n} and state in ('done', 'failed')`;
  const ended = row?.ended_at ? Date.parse(row.ended_at) : Number.NaN;
  return Number.isNaN(ended) ? undefined : ended;
}

/** Of `taskIds`, those done (not failed or cancelled), however long ago: a screen a person holds stays (browser/store.ts `heldUntil`). */
export async function tasksDone(tx: Tx, taskIds: readonly string[]): Promise<Set<string>> {
  const ns = taskIds.map((id) => numberOf("T", id)).filter((n) => n !== undefined);
  if (ns.length === 0) return new Set();
  const rows = await tx<{ n: string }[]>`select n from tasks where n = any (string_to_array(${ns.join(",")}, ',')::bigint[]) and state = 'done'`;
  return new Set(rows.map((row) => `T${row.n}`));
}

/**
 * Of `taskIds`, those that have ended as of `beforeMs`: cancelled, or done or failed by then and not continued since
 * (the hub's `taskEnded`, hub/machine_roles/places.ts, whose caller takes its turn's wait off the time first). An id
 * that is no task's is in none.
 */
export async function tasksEnded(tx: Tx, taskIds: readonly string[], beforeMs: number): Promise<Set<string>> {
  const ns = taskIds.map((id) => numberOf("T", id)).filter((n) => n !== undefined);
  if (ns.length === 0) return new Set();
  const rows = await tx<{ n: string }[]>`
    select n from tasks where n = any (string_to_array(${ns.join(",")}, ',')::bigint[])
      and (state = 'cancelled' or (state in ('done', 'failed') and coalesce(ended_at, '') <= ${isoMs(beforeMs)}))`;
  return new Set(rows.map((row) => `T${row.n}`));
}
