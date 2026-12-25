// The tasks area (sweep.rs, cap.rs): a lead's agents, from spawn to their end.
// Every state change goes through one lock, so a release, a completion and a lead call never interleave. A start lets
// it go while the node launches or continues its task (`go`), and its task is `starting` until that is recorded.
//
// The seam: `tasks(hub)` is `hub.area("tasks")`; the train spawns its reviewers through `spawn`, `message` and
// `cancel`, with a caller `{ projectRef, by }`.
import { gitTools } from "../../shared/git_agent.ts";
import type {
  Effort,
  HubEvent,
  HubEventType,
  KnownAiSpeed,
  KnownHubEventType,
  MachineId,
  ModelStop,
  ModelChip,
  ProjectRef,
  ProjectRepo,
  RepoId,
  Task,
  TaskId,
  TaskRecovery,
  TaskFile,
  TaskResult,
  TaskResultStatus,
  TaskScreens,
  TaskState,
  ThreadRef,
  Workstream,
  WorkstreamId,
  WorkScope,
} from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { shortName, speedOf } from "../../shared/ai_models.ts";
import { bindReviewers, orderChips, requireChip } from "../leads/chips.ts";
import { RESUME_REFUSED, signedOutRefusal, type WorktreeBase } from "../../shared/sessions.ts";
import { jsPrefix } from "../../shared/text.ts";
import type { Hub } from "../api/hub.ts";
import { benchBranch, offlineBench } from "../train/bench.ts";
import { approvals } from "../approvals/index.ts";
import { chat } from "../chat/index.ts";
import { profiles } from "../projects/profiles.ts";
import { projectSettings } from "../projects/settings.ts";
import { alternative, switchLine, usable } from "../usage/alternative.ts";
import { capacityLost } from "../usage/classify.ts";
import { usageContinueId } from "../usage/service.ts";
import type { Resumed } from "../usage/state.ts";
import { usage } from "../usage/wire.ts";
import { launchIds } from "../executor/launch_call.ts";
import { sendRunId } from "../executor/sessions.ts";
import { Memory, youForTask } from "../memory/index.ts";
import { archived, cheapHelpersOn } from "../project_lead/store.ts";
import { prompts } from "../prompts/store.ts";
import * as repos from "../repos/store.ts";
import { type Grant, priorityOf, type SlotRequest, slots } from "../slots/index.ts";
import { recentFor, unreadLines } from "../steer/dm.ts";
import { cancelHeld, guardHandoff } from "../steer/index.ts";
import { events, THREAD_END_TYPES_SQL } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { OUTPUT_TAIL_MAX } from "../work/landing_rules.ts";
import { awareness, splitWork } from "../work/awareness.ts";
import { planSplit, splitFallback } from "../work/split.ts";
import * as baseOf from "./base.ts";
import { Breakers, type Opened, type Paused, QUIET_MS, WINDOW_MS } from "./breaker.ts";
import * as duplicates from "./duplicates.ts";
import { Lock, Notify } from "./lock.ts";
import { type BranchPrError, holdsPr, ORIGIN_TIMEOUT_SEC, PR_ACTIONS, PR_LOOKUP_GIVE_UP_MS, PR_LOOKUP_TIMEOUT_MS, privateTaskPr, shortRemote, taskPrUrl } from "./pr.ts";
import { decideAnnounceOnly, isAnnounceOnly, MAX_ANNOUNCE_CONTINUES } from "./announce.ts";
import { decideUnarmedWait, isUnarmedWait, MAX_UNARMED_WAIT_CONTINUES } from "./waiting.ts";
import { openCiWaits } from "./ci_wait.ts";
import {
  hubTaskPorts,
  type HeldSteer,
  type Observed,
  portError,
  type Rebuilt,
  type TaskPorts,
} from "./ports.ts";
import { commitsArgv, commitsOf, filesArgv, filesOf, pathBatches } from "./kept_rules.ts";
import { appendTurn, numberOf, pendingTurns, type StoredTask, type TaskFilter, TaskRecords, withTurns } from "./records.ts";
import { withParts } from "./report.ts";
import { starterPresent } from "../leads/order_account.ts";
import { agentBrief, proofSteps } from "../leads/steps.ts";
import { stepsPart } from "../reviews/screens_rules.ts";
import { KeptSteps } from "./steps_kept.ts";
import { doing, recoverFields, recoverNote } from "./recover_note.ts";
import { servedBy } from "../connections/index.ts";
import * as recovery from "./recovery.ts";
import {
  branchFor,
  fullResultText,
  briefText,
  GITHUB_BACK,
  GITHUB_DOWN,
  oneLine,
  renderTaskPrompt,
  resultText,
  runsOn as runsOnLine,
  TAIL_MAX,
  tailOf,
  taskDigestLines,
  taskMessageNotSentLines,
  taskPrLines,
  endWakesLead,
  newPr,
  taskPrSkippedLines,
  taskRecoveredLines,
  taskResultLines,
  taskTurnLines,
  taskUnreachableLines,
  taskParkedLines,
  taskWaitingLines,
} from "./render.ts";
import { type Reviewer, reviewerError, roster } from "../reviews/plan.ts";
import { offered } from "../projects/picks.ts";
import { orderRefusal } from "../model_accounts/index.ts";
import { clockTime, list, ORPHAN_MS, pausedLines, RUN_EVENTS, renderSummary, storedEvent, syntheticEnd, type Unowned } from "./sweep.ts";
import { requestId, StartError, startFailure, withPending } from "./launch.ts";
import { BY as CI_WAIT } from "./ci_rules.ts";
import { helperAnswer } from "./cheap_rules.ts";

/** Who asks: the project's lead, as the lead-call handler attributes it. */
export type TaskCaller = { projectRef: ProjectRef; by: string; chips?: ModelChip[] };

/** `TaskSpawnCall` without its `op`. */
export type SpawnInput = {
  split?: string;
  workstreamId: WorkstreamId;
  title: string;
  kind: Task["kind"];
  placement?: Task["placement"];
  size?: Task["size"];
  fresh?: boolean;
  prompt: string;
  /** A lead's pick of model and level (under the bot's Auto); absent, the bot's Agents pick. */
  model?: string;
  reasoning?: Effort;
  speed?: KnownAiSpeed;
  chipBound?: boolean;
  /** From a lead started before Settings › AI: a profile's name, taken when the workspace still has it. */
  profile?: string;
  /** The review gate's exact reviewer profile; never from a lead's call. */
  reviewProfile?: string;
  reviewers?: Reviewer[];
  /** Internal: bind the gate's slot in the transaction that creates its task, before launch. */
  onReviewCreated?: (taskId: string) => void;
  /** A routine job (tasks/ladder.ts): it starts on Sonnet while its bot's cheap-helpers switch is on. */
  routine?: boolean;
  /** A helper's writer (tasks/helpers.ts); never from a lead's call. */
  helperOf?: TaskId;
  qa?: boolean;
  /** The review gate's check on screens (reviews/screens.ts); never from a lead's call. */
  screens?: TaskScreens;
  pr?: string;
  paths?: string[];
  repo?: string;
  notDuplicateOf?: string[];
  notDuplicateWhy?: string;
};

/** A spawn's task, with what its duplicate check says and the writers' changed paths it gathered. */
export type Spawned = { task: Task; note?: string; observed: Observed } | { task: Task; reused: true };

const SPAWN_RETRY_MS = 5 * 60_000;
const TURN_END = "waiting for the current turn to finish";

const THREAD_EVENTS: HubEventType[] = [
  ...RUN_EVENTS,
  // M4 usage: a lifted pause lets queued tasks start.
  "usage.resumed",
  // The disk guard: the same, for a machine with room again.
  "machine.guard",
  // A merged writer's worktree goes.
  "pr.merged",
  // PR lookups the machine's absence held up run again.
  "machine.online",
];

/** What a task whose context is full is sent first: claude's own compaction of its conversation. */
const COMPACT = "/compact";
/** How much of the earlier thread's last words a fresh thread's handoff carries. */
const HANDOFF_TAIL = 1500;
/** How many of the task's latest messages (to it, from it, its notes) a fresh thread's handoff carries. */
const HANDOFF_MESSAGES = 6;
/** The most each node read for a handoff may take. */
const HANDOFF_STEP_TIMEOUT_MS = 20_000;
/** How long a writer's end waits for its files and commits (readWork): a node that doesn't answer leaves them out. */
const KEEP_READ_MS = 15_000;
/** The characters of numstat lines one command is given, under the node's OUTPUT_TAIL_MAX of output. */
const KEPT_ROOM = 1_800;
/** How long the event follower waits on ending threads' whole replies before applying their ends without them. */
const WHOLE_READ_GRACE_MS = 1_000;
/** How long a helper's answer waits for its reply read whole before it goes with what its end had. */
const HELPER_WHOLE_MS = 10_000;
/** The thread events that may end a task, whose whole reply the follower reads before taking the lock. */
const ENDING_EVENTS: ReadonlySet<HubEventType> = new Set(["thread.completed", "thread.failed", "thread.interrupted"]);
/** How long a run a task was continued in may take to show up before the ends of other runs count again. */
const CONTINUED_RUN_WAIT_MS = 2 * 60 * 1000;
const ALSO_WRITING_MAX = 10;
/** How long a spawn waits to read an unrecorded project's repo and base before it goes on without the check. */
const BIND_WAIT_MS = 3_000;
/** How long a spawn waits for a node to say what its writers changed. */
const OBSERVE_TIMEOUT_MS = 3_000;
const ALSO_WRITING_PATHS = 5;
const LIVE_TASKS: TaskState[] = ["queued", "running", "idle"];
const SCAN_LIMIT = 10_000;
/** How often pending PR lookups run again; each step's wait and the give-up are pr.ts's. */
export const PR_LOOKUP_RETRY_MS = 5 * 60_000;

const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const projectKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;
const threadKey = (r: ThreadRef) => `${r.machineId}/${r.threadId}`;
const sameThread = (a: ThreadRef | undefined, b: ThreadRef) => a !== undefined && a.machineId === b.machineId && a.threadId === b.threadId;


const leadError = (code: ConstructorParameters<typeof ToolError>[0], message: string, fix?: string) => new ToolError(code, message, fix);

/** Store failures refuse the call plainly and are logged. */
function storeError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  console.error("tasks: store failed:", error);
  return leadError("failed", "The workspace failed to answer that request.", "Retry; if it keeps failing, check the workspace's log.");
}

/** The node's answer to a start, as `go` records it. */
type Launched = { thread: ThreadRef; branch?: string; base?: WorktreeBase };

/** A start `reserve` took the slot for, which `go` sends to the node off the lock. */
type Start = {
  stored: StoredTask;
  /** A fresh restart's handoff. */
  handoff?: string;
  recovering: boolean;
  fresh: boolean;
  compact: boolean;
  /** It goes on in its thread, with the pending message or the recovery's note. */
  continuing: boolean;
};

/** What `reserve` decided: the task as it stays now, or a start for `go`. */
type Reserved = { now: Task } | { go: Start };

type Sent = { started: Launched | StartError; doing: string; rebuiltBefore?: Rebuilt };

/** A writer's settled PR lookup: its PR, or why the host refused it. */
type Lookup = { pr?: string; skipped?: string };

/** Where a writer's spawn checks for duplicates. */
type SpawnScope = { kind: "bound"; scope: WorkScope } | { kind: "no_repo" } | { kind: "binding" };

const queuedReasonText = (reason: string) => jsPrefix(reason, 200);

/** Resolves with `p`, or undefined once `ms` passed. */
function within<T>(ms: number, p: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const spawnInBackground = (what: string, p: Promise<unknown>) => {
  p.catch((error) => console.warn(`tasks: ${what} failed:`, error));
};

export class Tasks {
  private readonly lock = new Lock();
  /** Tasks whose start is with the node, off the lock: nothing else changes them until it is recorded. */
  private readonly starting = new Set<TaskId>();
  /** Told each time a start is recorded. */
  private readonly started = new Notify();
  /** Thread events held back for starts in flight, in the order they came. */
  private held: HubEvent[] = [];
  /** Machines a queued task waits on; one waiter each. */
  private readonly awaiting = new Set<MachineId>();
  /** The current turn's pause guard. A continuation can release it without answering the durable ask. */
  private readonly asking = new Set<TaskId>();
  /** How long other agents' messages to an ended agent that still waits gather before one wake carries them all, and
   * the least time between two such wakes of one agent: a chatty peer can't spin it. */
  wakeBatchMs = 15_000;
  wakeGapMs = 120_000;
  /** Ended agents a message wake is due for. */
  private readonly wakesDue = new Map<TaskId, ReturnType<typeof setTimeout>>();
  /** When each agent's last message wake went. */
  private readonly lastWake = new Map<TaskId, number>();
  /** Tasks continued in their thread whose new run the hub hasn't seen yet: that run's id and when it was sent. */
  private readonly continuing = new Map<TaskId, [string, number]>();
  /** Consecutive announce-only (zero-tool-call) turns continued automatically per task. */
  private readonly announceContinues = new Map<TaskId, number>();
  /** Consecutive turns per task continued because they ended saying the agent waits, with nothing armed to wake it. */
  private readonly waitContinues = new Map<TaskId, number>();
  /** Tasks a run's end ended whose claude the node is still stopping. */
  private readonly stopping = new Set<TaskId>();
  private readonly removing = new Set<TaskId>();
  private readonly storageQueue = new Map<MachineId, Set<string>>();
  private readonly macRemovals = new Map<MachineId, () => void>();
  /** Projects whose repo and base a spawn is reading from their root. */
  private readonly binding = new Set<string>();
  /** Running tasks whose lead was told their machine is away: the machine and the start of that spell. */
  private readonly unreachableTold = new Map<TaskId, [MachineId, string]>();
  /**
   * Per thread (`threadKey`), the read of its latest reply whole the follower started when it saw the thread's end, and
   * its text once read: `end` takes it, never reading a session itself while it holds the lock.
   */
  private readonly wholeReads = new Map<string, { read: Promise<string | undefined>; text?: string }>();
  /** Tasks fleetd resumed whose new run hasn't started yet: what the dead run was doing, and its last rebuild. */
  private readonly resumed = new Map<TaskId, [string, Rebuilt | undefined]>();
  /** The dead run id each queued recovery is recovering from, so a stale `thread.started` for that same run never cancels recovery. */
  private readonly recoveringRun = new Map<TaskId, string>();
  /** Fresh restarts' handoffs by task, for the attempt they were gathered for: undefined while it runs. */
  private readonly handoffs = new Map<TaskId, [number, string | undefined]>();
  /** Per machine: whether its agents keep dying, so their resumes wait. */
  private readonly breakers = new Breakers();
  /** Sessions the sweep found that no task or lead owns: when it first did, whether it reported them. */
  private readonly unowned = new Map<string, [ThreadRef, number, boolean]>();
  /** Tasks whose PR lookup runs now. */
  private readonly lookingUp = new Set<TaskId>();
  /**
   * Turn ends its lead was told of only in a quiet line, by task: when it ended, the PR known before that turn, and
   * whether a sweep already found it waiting on nothing. A new PR, or its wait ending with no turn after, wakes the lead.
   */
  private readonly quietEnds = new Map<TaskId, { endedAt: string; pr: string | undefined; idle: boolean }>();
  /** Tasks its lead or a person wrote to (`answered`): the turn that ends next is their answer, and wakes the lead. */
  private readonly reportsBack = new Set<TaskId>();
  private readonly cursor: number;
  /** The last thread event applied, by the follower or by a retry catching up. */
  private applied: number;

  constructor(
    readonly hub: Hub,
    readonly ports: TaskPorts = hubTaskPorts(hub),
  ) {
    // Read here, not in `run`, so nothing appended before `run` first waits is missed.
    this.cursor = events(hub).head();
    this.applied = this.cursor;
    const removals = this.db.query<{ machine_id: MachineId; task_id: TaskId }, []>("SELECT machine_id, task_id FROM mac_removals");
    for (const row of removals.all()) this.holdRemoval(row.task_id, row.machine_id);
  }

  private get db() {
    return this.hub.db.conn;
  }

  private now(): number {
    return this.hub.clock.now();
  }

  nowIso(): string {
    return isoMs(this.now());
  }

  /**
   * Registers the slot release listener (which also runs once now, picking up tasks queued before a restart), then
   * follows thread events and runs the pending PR lookups again every PR_LOOKUP_RETRY_MS, until the hub stops.
   */
  async run(): Promise<void> {
    const signal = this.hub.shutdown.signal;
    try {
      const off = slots(this.hub).onRelease(() => this.retryLater());
      signal.addEventListener("abort", off, { once: true });
    } catch (error) {
      console.error("tasks: slot listener not registered:", error);
    }
    // Recoveries a restart cut short still go at their time, unless their machine's breaker holds them.
    this.restoreBreakers();
    for (const stored of this.tryDb(() => TaskRecords.queued(this.db)) ?? []) this.resumeAt(stored.task.recovery);
    // Messages a restart cut the wake of still wake their agent: one that still waits, or one a message was told it woke.
    const held = `SELECT s.task_id AS id, MAX(EXISTS (SELECT 1 FROM agent_message_to t WHERE t.steer_n = s.n AND t.outcome = 'woke')) AS woke
                  FROM steers s WHERE s.held = 1 AND s.stage = 'queued' AND s.task_id IS NOT NULL GROUP BY s.task_id`;
    for (const row of this.tryDb(() => this.db.query<{ id: string; woke: number }, []>(held).all()) ?? []) {
      if (row.woke === 1 || this.waitingOn(row.id) !== undefined) this.wakeForMessage(row.id);
    }
    // Ended tasks that still wait ended their last turn quietly: their lead hears when that wait goes with no turn after.
    for (const task of this.tryDb(() => TaskRecords.waitingDone(this.db, this.nowIso())) ?? []) {
      if (task.endedAt !== undefined) this.quietEnds.set(task.taskId, { endedAt: task.endedAt, pr: task.result?.prUrl, idle: false });
    }
    await this.lock.with(async () => {
      const parked = "SELECT 'T' || n AS id FROM tasks WHERE state = 'idle' AND json_extract(data, '$.parked') IS NOT NULL";
      for (const { id } of this.tryDb(() => this.db.query<{ id: string }, []>(parked).all()) ?? []) {
        const task = this.get(id);
        const limit = task?.threadRef && events(this.hub).latestOf("thread.usage_limited", task.threadRef);
        if (limit && limit.at === task?.parked?.since && this.resumedLimit(limit.seq) === "queued") this.resumeUsage(id, limit.seq);
      }
    });
    const retry = async () => {
      while (!signal.aborted) {
        this.resumePrLookups(undefined);
        this.sweepQuietEnds();
        await sleep(PR_LOOKUP_RETRY_MS, signal);
      }
    };
    await Promise.race([this.follow(this.cursor, signal), retry()]);
  }

  private tryDb<T>(f: () => T): T | undefined {
    try {
      return f();
    } catch (error) {
      console.warn("tasks: store read failed:", error);
      return undefined;
    }
  }

  private put(stored: StoredTask): void {
    TaskRecords.put(this.db, stored);
  }

  private emit(task: Task, type: KnownHubEventType, summary: string, extra: Record<string, unknown> = {}): void {
    const data: Record<string, unknown> = { taskId: task.taskId, workstreamId: task.workstreamId, createdAt: task.createdAt };
    if (task.branch !== undefined) data.branch = task.branch;
    Object.assign(data, extra);
    events(this.hub).append({
      at: this.nowIso(),
      type,
      machineId: task.projectRef.machineId,
      projectId: task.projectRef.projectId,
      ...(task.threadRef ? { threadId: task.threadRef.threadId } : {}),
      summary,
      data,
    });
  }

  private releaseAll(task: Task, stillRunning = false): void {
    this.asking.delete(task.taskId);
    this.handoffs.delete(task.taskId);
    this.continuing.delete(task.taskId);
    this.resumed.delete(task.taskId);
    this.recoveringRun.delete(task.taskId);
    this.announceContinues.delete(task.taskId);
    this.waitContinues.delete(task.taskId);
    this.unreachableTold.delete(task.taskId);
    if (!stillRunning) slots(this.hub).release(task.taskId);
    this.breakers.release(task.taskId);
  }

  /**
   * Helper `task`'s end, `result`, sent to its writer as a message from it: once `filling` (its reply read whole, when
   * its end had only the last part) is in, for at most HELPER_WHOLE_MS, so the pointers its answer starts with go too.
   */
  private answerWriter(task: Task, result: TaskResult, filling?: Promise<void>): void {
    const tell = this.ports.tellWriter;
    const writer = task.helperOf;
    if (tell === undefined || writer === undefined) return;
    const send = async () => {
      if (filling !== undefined) await within(HELPER_WHOLE_MS, filling.catch(() => undefined));
      const now = this.tryDb(() => TaskRecords.get(this.db, task.taskId)?.task);
      const said = now !== undefined && now.endedAt === task.endedAt && now.result !== undefined ? now.result : result;
      await tell(task, writer, helperAnswer(task, said, this.tryDb(() => this.fullResult(task.taskId))));
    };
    spawnInBackground(`${task.taskId}'s answer to ${writer}`, send());
  }

  /**
   * `escalated`: its run died and was not resumed. Its lead is woken with a failure, a final result or the answer to its
   * or a person's message; any other turn a done task ends while it still waits (its wait_ci, a Monitor) rides the
   * lead's next wake. `prBefore`: the PR its
   * lead knew of before this turn, which a PR found for it now is new against.
   */
  private wakeResult(task: Task, result: TaskResult, escalated: boolean, prBefore?: string, filling?: Promise<void>): void {
    // The gate owns these completions, including missing verdicts. A manual review still reports to its caller.
    if (task.kind === "review" && this.db.query("SELECT 1 FROM review_tasks WHERE task_id = ?").get(task.taskId)) return;
    // A helper answers its writer, not the lead (tasks/helpers.ts).
    if (task.helperOf !== undefined && this.ports.tellWriter !== undefined) {
      this.answerWriter(task, result, filling);
      return;
    }
    const waits = this.waitingOn(task.taskId);
    const fold = `task:${task.taskId}`;
    const asked = this.reportsBack.delete(task.taskId);
    if (waits === undefined || asked || endWakesLead(result, escalated, waits)) {
      this.quietEnds.delete(task.taskId);
      // A reply to the lead's message still says what the task waits on: it isn't finished while that may wake it.
      this.ports.wake(task.projectRef, "task_result", taskResultLines(task.taskId, task.title, result, escalated, waits), fold, task.workstreamId);
      return;
    }
    this.quietEnds.set(task.taskId, { endedAt: result.at, pr: prBefore, idle: false });
    this.ports.wake(task.projectRef, "quiet", taskTurnLines(task.taskId, task.title, result, waits), fold, task.workstreamId);
  }

  /**
   * Quiet turn ends whose task stopped waiting with no turn after (its Monitor or wait_ci went without waking it), on
   * two sweeps in a row so a wake on its way isn't taken for one: their result is final now, and wakes the lead.
   */
  sweepQuietEnds(): void {
    for (const [taskId, q] of [...this.quietEnds]) {
      const task = this.tryDb(() => TaskRecords.get(this.db, taskId))?.task;
      if (!task?.result || task.state !== "done" || task.endedAt !== q.endedAt || this.closedOrder(task)) {
        this.quietEnds.delete(taskId);
        continue;
      }
      if (this.waitingOn(taskId) !== undefined) q.idle = false;
      else if (!q.idle) q.idle = true;
      else {
        this.quietEnds.delete(taskId);
        this.ports.wake(task.projectRef, "task_result", taskResultLines(taskId, task.title, task.result, false), `task:${taskId}`, task.workstreamId);
      }
    }
  }

  private workstream(id: WorkstreamId): Workstream | undefined {
    return this.ports.workstream(id);
  }

  /** `kind` says what it waits for (`offline`, `usage`, `slot`) for the time inspector's queue spans. */
  /** `changed`: the caller changed `stored.task` (a recovery's attempt and streak), kept even when its reason is the same. */
  private queue(stored: StoredTask, kind: string, reason: string, changed = false): Task {
    const task = stored.task;
    const same = task.state === "queued" && task.queuedReason === queuedReasonText(reason);
    if (same && !changed) return { ...task };
    const next: Task = { ...task, state: "queued", queuedReason: queuedReasonText(reason) };
    this.put({ ...stored, task: next });
    if (!same) this.emit(next, "task.queued", `${task.taskId} queued: ${reason}`, { queuedReason: reason, queuedKind: kind });
    return next;
  }

  /**
   * The task's new thread, its branch, and where the branch started. `handoff`: a fresh restart, which takes over the
   * task's thread and its worktree, and whose agent gets the handoff after its brief.
   */
  private async launch(task: Task, handoff: string | undefined, steer?: HeldSteer): Promise<Launched> {
    const r = task.projectRef;
    // Its worktree, branch and setup are its repo's: the work runs in the repo's checkout (on the bot's active machine).
    const repo = this.repoOf(task);
    const checkout = this.checkoutOf(task);
    const gone = (p: ProjectRef) => new StartError(false, `No bot ${p.projectId} on machine ${p.machineId}.`);
    const project = store(this.hub).projectGet(r);
    if (!project) throw gone(r);
    let workspaceRoot = project.workspaceRoot;
    if (!sameProject(checkout, r)) {
      const ckRoot = store(this.hub).checkoutGet(r, checkout.machineId, repo && !sameProject(repo.checkout, r) ? repo.name : "")?.workspaceRoot;
      const p = ckRoot === undefined ? store(this.hub).projectGet(checkout) : undefined;
      if (ckRoot === undefined && !p) throw gone(checkout);
      workspaceRoot = ckRoot ?? p!.workspaceRoot;
    }
    // Its rules are its checkout's.
    const policy = await this.ports.policy(checkout);
    // Its hidden steps never reach an agent (leads/steps.ts).
    const stored = this.workstream(task.workstreamId)?.brief;
    const brief = stored ? agentBrief(stored) : undefined;
    const write = task.kind === "write";
    // Every task gets a worktree of its own from the default branch, a writer's on its branch and a reader's
    // detached. A reader still runs in the checkout on a node too old for a detached workspace.
    const detached = this.ports.detachedWorktrees(checkout.machineId);
    const baseBranch = write || detached ? await this.ports.defaultBranch(checkout.machineId, workspaceRoot) : undefined;
    // In another repo it needs a worktree of its own.
    if (repo && baseBranch === undefined) {
      throw new StartError(
        false,
        write || detached ? `repo ${repo.name} has no commits yet` : `update ${checkout.machineId} to run agents in other repos`,
      );
    }
    if (write && baseBranch === undefined) throw new StartError(false, `no branch with a commit at ${workspaceRoot}`);
    // A helper runs commands: only in a worktree of its own, never in the bot's checkout, which is the human's.
    if (task.helperOf !== undefined && baseBranch === undefined) {
      throw new StartError(false, `a helper needs a worktree of its own: update ${checkout.machineId}, or ${workspaceRoot} has no commits yet`);
    }
    const branch = write ? offlineBench(this.hub) ? benchBranch(task.taskId) : branchFor(policy.branchPrefix, task.taskId, task.title) : undefined;
    const elsewhere = write ? this.elsewhereFor(task) : [];
    const set = prompts(this.hub.db).current(r);
    const canAskLead = task.helperOf === undefined && task.screens === undefined;
    const memory = Memory.of(this.hub).injected(r, false, youForTask(this.hub.db, task.workstreamId), canAskLead);
    // A check on screens reads its order's steps, hidden ones too, and nothing else of it: no brief.
    const git = gitTools(this.reposOf(r), task);
    const noCi = write && baseBranch !== undefined
      ? offlineBench(this.hub) !== undefined ||
        (this.ports.repoWithoutCi !== undefined &&
          (await within(BIND_WAIT_MS, this.ports.repoWithoutCi(r, task.repoId, baseBranch, branch).catch(() => false))) === true)
      : false;
    const rendered = task.screens
      ? { first: `${task.prompt}\n\n${stepsPart(proofSteps(this.hub, task.workstreamId))}`, system: memory.text }
      : renderTaskPrompt(set, {
          task,
          projectTitle: project.title,
          ...(git ? { git } : {}),
          ...(brief ? { brief, doneWhen: this.ports.doneWhenText(brief) } : {}),
          decisions: brief ? this.ports.decisionsCited(r, briefText(brief)) : [],
          ...(branch !== undefined ? { branch } : {}),
          ...(baseBranch !== undefined ? { baseBranch } : {}),
          elsewhere,
          splitWork: write && splitWork(this.db, r),
          memory: memory.text,
          leanWriters: write ? projectSettings(this.hub).env(r).find(v => v.name === "SPEED_LEAN_WRITERS" && v.kind === "plain")?.value ?? process.env.FLEETD_LEAN_WRITERS : undefined,
          ...(write && task.helperOf === undefined && cheapHelpersOn(this.db, r) ? { helpers: true } : {}),
          ...(noCi ? { noCi: true } : {}),
        });
    if (offlineBench(this.hub)) {
      const bench = "\n## Offline Bench\nUse the pinned local checkout. No GitHub, remote Git, web or external tools. These transport rules replace all instructions to fetch, push, open PRs, use CI or post externally. Keep all required local checks. A writer ends each ready turn with one clean local commit on the assigned tip; protected control publishes it and repairs to the same PR. No stacking or rewriting history.";
      rendered.system += bench;
      if (memory.personal) memory.personal.trailing += bench.length;
    }
    let prompt = rendered.first;
    if (handoff !== undefined) prompt = `${prompt}\n\n${handoff}`;
    const from = handoff !== undefined && task.threadRef?.machineId === checkout.machineId ? task.threadRef?.threadId : undefined;
    const chip = TaskRecords.modelChip(this.db, task.taskId);
    const { threadId, base } = await this.ports.launch(checkout.machineId, {
      task: { taskId: task.taskId, attempt: task.attempt, ...(task.helperOf ? { parentTaskId: task.helperOf } : {}) },
      ...(chip ? { chip } : {}),
      projectId: checkout.projectId,
      projectRef: r,
      ...(steer ? { steer } : {}),
      ...(task.repoId !== undefined ? { repoId: task.repoId } : {}),
      ...(git ? { gitTools: git } : {}),
      prompt,
      ...(rendered.system !== "" ? { systemPrompt: rendered.system } : {}),
      profile: task.profile ?? "high",
      ...(task.kind === "review" && !task.screens ? { reviewTask: task.taskId } : {}),
      title: jsPrefix(`${task.taskId}: ${task.title}`, 80),
      // The node's launch is idempotent on the request id, so a retried launch returns the same thread.
      clientRequestId: requestId(task, [String(task.attempt)]),
      kind: task.kind,
      ...(baseBranch !== undefined
        ? {
            worktree: {
              baseRef: baseBranch,
              ...(branch !== undefined ? { branch } : {}),
              ...(task.pr !== undefined ? { pr: task.pr } : {}),
              ...(from !== undefined ? { from } : {}),
            },
          }
        : {}),
      orderId: task.workstreamId,
      ...(task.screens !== undefined ? { screens: task.screens } : {}),
      ...(task.helperOf !== undefined ? { helper: true } : {}),
      ...(this.placeOf(task) !== undefined ? { place: this.placeOf(task) } : {}),
      ...(this.sizeOf(task) !== undefined ? { size: this.sizeOf(task) } : {}),
      ...(task.fresh ? { fresh: true } : {}),
    });
    // Every later message to this thread renders from the texts it starts with. The thread runs either way.
    try {
      prompts(this.hub.db).pin(set, "task", r, threadId, this.nowIso(), [rendered.system, prompt].filter((t) => t !== "").join("\n\n"), rendered.system, memory);
    } catch (error) {
      console.warn(`task prompts not pinned (${task.taskId}):`, error);
    }
    return { thread: { machineId: checkout.machineId, threadId }, ...(branch !== undefined ? { branch } : {}), ...(base ? { base } : {}) };
  }

  private failToStart(stored: StoredTask, message: string): Task {
    const task = stored.task;
    const at = this.nowIso();
    const reason = startFailure(message);
    const result: TaskResult = {
      status: "failed",
      tail: jsPrefix(reason, TAIL_MAX),
      ...(task.branch !== undefined ? { branch: task.branch } : {}),
      endCause: "failed",
      at,
    };
    const { queuedReason: _q, parked: _p, ...rest } = task;
    const next: Task = { ...rest, state: "failed", result, endedAt: at };
    TaskRecords.putResult(this.db, { task: next }, fullResultText(reason));
    this.releaseAll(task);
    this.reportsBack.delete(task.taskId);
    this.quietEnds.delete(task.taskId);
    if (task.helperOf) this.answerWriter(next, result);
    this.ports.wake(task.projectRef, "task_result", taskResultLines(task.taskId, task.title, result, false), `task:${task.taskId}`, task.workstreamId);
    this.emit(next, "task.failed", `${task.taskId}: ${reason}`);
    return next;
  }

  private retryWhenLive(machineId: MachineId): void {
    if (this.awaiting.has(machineId)) return;
    this.awaiting.add(machineId);
    spawnInBackground(
      "a queue retry once a machine is back",
      (async () => {
        await this.ports.awaitLive(machineId, this.hub.shutdown.signal);
        this.awaiting.delete(machineId);
        if (this.hub.shutdown.signal.aborted) return;
        await this.lock.with(async () => {
          // A node back from a stop reports the runs it cut off: apply those first, while their tasks still wait.
          await this.catchUp();
          await this.retryQueue();
        });
      })(),
    );
  }

  /** Runs the queue again soon, off the caller: a machine's node caught up. */
  retrySoon(): void {
    this.retryLater();
  }

  private retryLater(): void {
    spawnInBackground(
      "a queue retry",
      this.lock.with(async () => {
        // The slot board follows thread events on its own: apply those first, so `task.completed` precedes the
        // next start.
        await this.catchUp();
        await this.retryQueue();
      }),
    );
  }

  /** Applies every thread event appended since the last one applied. Call with the lock held. */
  private async catchUp(): Promise<void> {
    for (;;) {
      let page: Awaited<ReturnType<ReturnType<typeof events>["wait"]>>;
      try {
        page = await events(this.hub).wait({ cursor: this.applied, types: THREAD_EVENTS, timeoutSec: 0 });
      } catch {
        return;
      }
      for (const event of page.events) await this.apply(event);
      this.applied = Math.max(this.applied, page.cursor);
      if (!page.more) return;
    }
  }

  /** One thread event, once: the follower and `catchUp` both pass every event here. Call with the lock held. */
  private async apply(event: HubEvent): Promise<void> {
    if (event.seq <= this.applied) return;
    if (this.heldBack(event)) this.held.push(event);
    else {
      try {
        await this.onThreadEvent(event);
      } catch (error) {
        console.warn(`task event not handled (seq ${event.seq}):`, error);
      }
    }
    this.applied = event.seq;
  }

  /** Whether a thread event waits for a start in flight: of a starting task's thread, or of a thread no task has yet. */
  private heldBack(event: HubEvent): boolean {
    if (
      this.starting.size === 0 ||
      event.type === "usage.resumed" ||
      event.type === "machine.guard" ||
      event.type === "pr.merged" ||
      event.type === "machine.online"
    ) {
      return false;
    }
    if (event.machineId === undefined || event.threadId === undefined) return false;
    try {
      const stored = TaskRecords.byThread(this.db, { machineId: event.machineId, threadId: event.threadId });
      return stored ? this.starting.has(stored.task.taskId) : true;
    } catch {
      return false;
    }
  }

  /** Applies the events held back that no start in flight holds any more. Call with the lock held. */
  private async replay(): Promise<void> {
    const held = this.held;
    this.held = [];
    for (const event of held) {
      if (this.heldBack(event)) this.held.push(event);
      else {
        try {
          await this.onThreadEvent(event);
        } catch (error) {
          console.warn(`task event not handled (seq ${event.seq}):`, error);
        }
      }
    }
  }

  /** The lock, once `taskId`'s start in flight, if any, is recorded. */
  private lockTask(taskId: TaskId, catchUp = false): Promise<() => void> {
    return this.lockWhen((starting) => !starting.has(taskId), catchUp);
  }

  /** The lock, with no start in flight. */
  lockSettled(): Promise<() => void> {
    return this.lockWhen((starting) => starting.size === 0);
  }

  private async lockWhen(ready: (starting: Set<TaskId>) => boolean, catchUp = false): Promise<() => void> {
    for (;;) {
      const release = await this.lock.acquire();
      if (catchUp) await this.catchUp();
      // Taken under the lock, so the next record, which tells under it, isn't missed.
      const started = this.started.notified();
      if (ready(this.starting)) return release;
      release();
      await started;
    }
  }

  /** A slot, then the launch or the pending message; queues with the first reason it cannot go. Call with the lock. */
  private tryStart(stored: StoredTask): Task {
    try {
      const reserved = this.reserve(stored);
      if ("now" in reserved) return reserved.now;
      spawnInBackground(`${stored.task.taskId}'s start`, this.go(reserved.go));
      return stored.task;
    } catch (error) {
      console.warn(`task start failed (${stored.task.taskId}):`, error);
      return stored.task;
    }
  }

  /** `tryStart` for a lead's call, which waits for the start: `release` lets the lock go while the node works. */
  private async startNow(release: () => void, stored: StoredTask, partner?: Task): Promise<Task> {
    let reserved: Reserved;
    try {
      reserved = this.reserve(stored);
      if (partner) this.tryStart({ task: partner });
    } catch (error) {
      release();
      console.warn(`task start failed (${stored.task.taskId}):`, error);
      return stored.task;
    }
    release();
    if ("now" in reserved) return reserved.now;
    try {
      return await this.go(reserved.go);
    } catch (error) {
      console.warn(`task start failed (${stored.task.taskId}):`, error);
      return stored.task;
    }
  }

  /** Waits until no start is in flight (tests). */
  async startsRecorded(): Promise<void> {
    (await this.lockSettled())();
  }

  /** A connected but older node cannot take an assigned review, or run the task's model's runtime. The persisted task
   * stays queued without a slot until the executor retries the queue on reconnect (tasks/loops.ts). */
  private waitForNodeUpdate(stored: StoredTask, machine: MachineId): Task | undefined {
    const why = this.nodeUpdate(stored, machine);
    if (why === undefined) return;
    // A claim queued or granted earlier would otherwise hold the slot until the update.
    slots(this.hub).release(stored.task.taskId);
    return this.queue(stored, "update", why);
  }

  /** Why the task waits for its node's update, if it does. */
  private nodeUpdate(stored: StoredTask, machine: MachineId): string | undefined {
    return this.reviewUpdate(stored.task, machine) ?? this.runtimeUpdate(stored, machine);
  }

  /** An assigned reviewer on a node that can't guarantee its model and effort. */
  private reviewUpdate(task: Task, machine: MachineId): string | undefined {
    if (task.kind !== "review" || task.screens || this.ports.exactReview?.(machine) !== false) return;
    if (!this.db.query("SELECT 1 FROM review_tasks WHERE task_id = ? AND role = 'reviewer'").get(task.taskId)) return;
    return `Waiting for a node update on ${machine} to run the assigned reviewer. Run fleetd update there; review resumes automatically.`;
  }

  /** Any task whose model needs a runtime the node's release lacks (Codex): the launch or send would be refused, every
   * time, until the node updates, so it waits for that, holding no slot, rather than fail or try again. */
  private runtimeUpdate(stored: StoredTask, machine: MachineId): string | undefined {
    const task = stored.task;
    // Its thread's model only where the start goes on in that thread (as `reserve` decides); a fresh one launches its profile.
    const recovering = task.recovery?.nextAt !== undefined;
    const fresh = recovering && task.recovery?.mode === "fresh";
    const continuing = !fresh && (stored.pendingMessage !== undefined || recovering);
    const thread = continuing && task.threadRef?.machineId === machine ? task.threadRef : undefined;
    const runtime = this.ports.missingRuntime?.(machine, task.profile ?? "high", thread);
    if (runtime === undefined) return;
    return `Waiting for a fleetd update on ${machine}: its node's release can't run ${runtime}, which this task's model needs. Run fleetd update there; the task starts by itself once it reconnects updated.`;
  }

  private usageFor(task: Task, machine: MachineId) {
    const account = this.ports.claudeAccountKey(task.projectRef, task.workstreamId, machine, task.profile);
    const probe = task.parked && task.threadRef?.machineId === machine && usage(this.hub).isProbe(task.threadRef, account);
    const usagePaused = probe ? this.hub.peek<{ hold(): string | undefined }>("hub_move")?.hold() : this.ports.usageGate(machine, account);
    return { account, usagePaused, probe };
  }

  queuedForUsage(task: Task): boolean {
    return task.state === "queued" && this.hub.peek<{ hold(): string | undefined }>("hub_move")?.hold() === undefined &&
      this.usageFor(task, this.runsOn(task)).usagePaused !== undefined;
  }

  /** The refusal only a person can end that holds the task (usage/stop.ts), and the login it is of, by key. */
  stoppedOn(task: Task): { found: { stop: ModelStop; since: string }; account?: string } | undefined {
    const { account, usagePaused, probe } = this.usageFor(task, this.runsOn(task));
    if (!probe && task.parked?.stop === undefined && (task.state !== "queued" || usagePaused === undefined)) return undefined;
    const found = usage(this.hub).stopOn(this.runsOn(task), account);
    return found && { found, ...(account !== undefined ? { account } : {}) };
  }

  private capacityStart(stored: StoredTask, machine: string): StoredTask {
    const task = stored.task;
    if (task.kind !== "write" || !task.profile || TaskRecords.modelChip(this.db, task.taskId)) return stored;
    const preferred = task.preferredProfile && profiles(this.hub).byName(task.preferredProfile);
    const current = profiles(this.hub).byName(task.profile);
    if (!current) return stored;
    const { account, usagePaused, probe } = this.usageFor(task, machine);
    if (probe) return stored;
    const restore = preferred && !preferred.refused && usable(this.hub, task.projectRef, machine, preferred.model, task);
    if (!restore && !usage(this.hub).outOfCapacity(machine, account, current.model, !usagePaused)) return stored;
    const next = restore ? preferred : alternative(this.hub, task.projectRef, machine, current, task);
    if (!next) return stored;
    const changed = { ...task, profile: next.name };
    if (restore) delete changed.preferredProfile;
    else changed.preferredProfile ??= task.profile;
    if (task.threadRef) {
      const why = restore ? `${task.title} switched back to ${shortName(next.model)} at ${next.effort} effort.` : switchLine(current.model, next, task.title);
      changed.recovery = recovery.switched(task.recovery, this.now(), why);
      this.handoffs.delete(task.taskId);
      const queued = this.queue({ ...stored, task: changed }, "recover", why, true);
      usage(this.hub).retire(task.threadRef);
      return { ...stored, task: queued };
    }
    return { ...stored, task: changed };
  }

  /** A start's first part, under the lock: every check, then the slot. */
  private reserve(stored: StoredTask): Reserved {
    // Its start in flight goes on; another adds nothing to it.
    if (this.starting.has(stored.task.taskId)) return { now: stored.task };
    if (stored.task.queuedReason === TURN_END && this.hasSlot(stored.task.taskId)) return { now: stored.task };
    if (this.removing.has(stored.task.taskId)) {
      const thread = stored.task.threadRef;
      if (thread) spawnInBackground("stopping a woken agent's worktree removal", this.ports.stopRemoval?.(thread).catch((error) => console.warn(`worktree removal not stopped (${stored.task.taskId}):`, portError(error).message)) ?? Promise.resolve());
      return { now: this.queue(stored, "stopping", "its worktree removal is still in progress") };
    }
    const starter = this.workstream(stored.task.workstreamId)?.startedBy;
    if (starter && !starterPresent(this.hub, starter.personId)) {
      return { now: this.queue(stored, "signin", "This order's starter is no longer on this workspace.") };
    }
    const machine = this.runsOn(stored.task);
    // Checked before the slot: taking and releasing one would run the queue again at once.
    if (!this.ports.isConnected(machine)) {
      this.retryWhenLive(machine);
      return { now: this.queue(stored, "offline", `machine ${machine} is offline`) };
    }
    stored = this.capacityStart(stored, machine);
    const task = stored.task;
    const r = task.projectRef;
    const waiting = this.waitForNodeUpdate(stored, machine);
    if (waiting) return { now: waiting };
    // M4 usage: a paused login takes no new turns; usage.resumed runs the queue again.
    const { account, usagePaused } = this.usageFor(task, machine);
    if (usagePaused !== undefined) return { now: this.queue(stored, "usage", usagePaused) };
    // A recovery due now goes on as its mode says: in its thread, `/compact` first, or in a fresh thread.
    // If the task moved to a different machine, it must restart fresh there with a handoff naming what it lost.
    const recovering = task.threadRef !== undefined && task.recovery?.nextAt !== undefined;
    const movedMachine = task.threadRef !== undefined && task.threadRef.machineId !== machine;
    const mode = recovering ? (task.recovery?.mode ?? "resume") : undefined;
    const fresh = mode === "fresh" || movedMachine;
    const compact = mode === "compact" && !movedMachine;
    const continuing = task.threadRef !== undefined && !fresh && (stored.pendingMessage !== undefined || recovering);
    // The claude its last run's end ended is still being stopped: it goes on in its thread once that is done.
    if (continuing && this.stopping.has(task.taskId)) {
      return { now: this.queue(stored, "stopping", "its last run's claude is still stopping") };
    }
    // The disk guard holds new agents only; one with a thread continues in the worktree it has.
    if (!continuing && !fresh) {
      const paused = this.ports.paused(machine);
      if (paused !== undefined) return { now: this.queue(stored, "guard", paused) };
    }
    // A person's sign-in removed under it: it waits queued, saying what it needs, until a sign-in or the workspace's key
    // is on its machine (a save in Settings › AI, and its spread to each machine, run the queue again:
    // leads/signed_in.ts), never fails for it.
    // A task refused before it ever had a thread waits the same: it has no thread to restart, so it isn't `fresh`.
    if (task.recovery?.nextAt !== undefined && task.recovery.signature === "SignedOut" && (fresh || task.threadRef === undefined)) {
      const refused = this.ports.claudeRefusal(r, task.workstreamId, task.profile, machine);
      if (refused !== undefined) return { now: this.queue(stored, "signin", `waits for a sign-in: ${refused.join(" ")}`) };
    }
    // A fresh restart's handoff reads the node off the lock: it waits queued until that is in.
    let handoff: string | undefined;
    if (fresh && !task.screens) {
      handoff = this.handoffReady(task);
      if (handoff === undefined) {
        return { now: task.state === "queued" ? task : this.queue(stored, "recovering", `preparing handoff for ${machine}`) };
      }
    }
    // On a Claude account (never an off-Claude `google:`/`openai:` key or the machine's own login): a hosted box may take it.
    const request: SlotRequest = {
      holder: task.taskId,
      projectRef: r,
      ...(machine !== r.machineId ? { machineId: machine } : {}),
      priority: priorityOf(task.kind),
      ...(continuing && task.threadRef && !TaskRecords.worktreeRemoved(this.db, task.taskId) ? { continuingThread: task.threadRef.threadId } : {}),
      hostable: account !== undefined && !account.includes(":"),
    };
    // A machine at its agent limit queues the task until a slot frees.
    let next: StoredTask = { ...stored, task: { ...task } };
    const board = slots(this.hub);
    const grant: Grant = board.acquire(request);
    if (!grant.granted) return { now: this.queue(next, "slot", grant.reason) };
    // A claim taken again for a thread that goes on follows it now, so the send carries where the board placed it.
    if (continuing && task.threadRef) board.bind(task.taskId, task.threadRef);
    // A paused agent's thread is still pushing its work: it continues once that turn ended.
    if ((continuing || fresh) && this.asking.has(task.taskId)) return { now: next.task };
    if ((continuing || fresh) && !movedMachine && task.threadRef && store(this.hub).threadGet(task.threadRef)?.thread.status === "running") {
      return { now: next.task };
    }
    this.starting.add(task.taskId);
    next = { ...next };
    return { go: { stored: next, ...(handoff !== undefined ? { handoff } : {}), recovering, fresh, compact, continuing } };
  }

  /** Where the slot board placed the task's slot: its machine's own, or a hosted provider's box. */
  private placeOf(task: Task): string | undefined {
    try {
      return slots(this.hub).placeOf(task.taskId);
    } catch {
      return undefined;
    }
  }

  private sizeOf(task: Task): { cpu: number; memGb: number } | undefined {
    try {
      return slots(this.hub).sizeOf(task.taskId);
    } catch {
      return undefined;
    }
  }

  /** The machine a spawn of `input` in bot `r` would run on, as its launch picks it (`runsOn`). */
  async spawnMachine(r: ProjectRef, input: SpawnInput): Promise<MachineId> {
    const repo = await this.spawnRepo(r, input).catch(() => undefined);
    return this.runsOn({ projectRef: r, ...(repo ? { repoId: repo.repoId } : {}) } as Task);
  }

  /** The machine the task runs on: its repo checkout's. */
  private runsOn(task: Task): MachineId {
    try {
      return this.checkoutOf(task).machineId;
    } catch {
      return task.projectRef.machineId;
    }
  }

  /** A reserved start's node call, off the lock, then its record under the lock; held events apply after it. */
  private async go(start: Start): Promise<Task> {
    const taskId = start.stored.task.taskId;
    let release: (() => void) | undefined;
    try {
      const sent = await this.sendStart(start);
      release = await this.lock.acquire();
      let task: Task;
      try {
        task = await this.recordStart(start, sent);
      } catch (error) {
        console.warn(`task start failed (${taskId}):`, error);
        task = start.stored.task;
      }
      this.starting.delete(taskId);
      this.started.notifyWaiters();
      await this.replay();
      release();
      release = undefined;
      // If a fresh restart / machine move replaced an earlier thread and its old machine reconnected mid-handoff/launch
      // (after sendStart tried to stop it, before recordStart recorded previousThreads), stop it now.
      const prevThread = start.fresh ? start.stored.task.threadRef : undefined;
      if (
        prevThread &&
        task.threadRef &&
        (task.threadRef.machineId !== prevThread.machineId || task.threadRef.threadId !== prevThread.threadId) &&
        this.ports.isConnected(prevThread.machineId)
      ) {
        await this.stopSupersededThread(prevThread);
      }
      return task;
    } finally {
      // However its start ends, it is no longer starting, and whoever waits on it is told.
      if (this.starting.delete(taskId)) this.started.notifyWaiters();
      release?.();
    }
  }

  /** What a reserved start has the node do, off the lock: launch the task, or continue its thread with the message. */
  private async sendStart(start: Start): Promise<Sent> {
    const { stored } = start;
    const task = stored.task;
    // What the dead run did last and what its worktree was last rebuilt from: read before the resume adds to them.
    let did = "";
    let rebuiltBefore: Rebuilt | undefined;
    if (task.threadRef && start.recovering) {
      did = await this.lastDoing(task.threadRef);
      rebuiltBefore = this.ports.recreatedFrom(task.threadRef);
    }
    // What the recovery says goes first, then anything sent into the gap.
    const pending = (text: string | undefined) => withPending(text, stored.pendingMessage);
    let started: Launched | StartError;
    let steer: HeldSteer | undefined;
    let endHandoff: (() => void) | undefined;
    try {
      // Before launching a fresh/moved replacement thread, stop the previous thread immediately if its machine is connected
      // so two live threads never run or push on the same branch.
      if (start.fresh && task.threadRef && this.ports.isConnected(task.threadRef.machineId)) {
        await this.stopSupersededThread(task.threadRef);
      }
      const id = start.continuing && !start.compact && stored.monitorRunId ? `fleetd-monitor:${stored.monitorRunId}`
        : task.parked && task.threadRef && start.continuing ? usageContinueId(task.threadRef, task.parked.since) : requestId(task, [String(task.attempt)]);
      if (start.handoff !== undefined || (!task.threadRef && stored.pendingMessage)) {
        if (stored.pendingMessage !== undefined && !stored.monitorRunId) {
          const { machineId } = this.checkoutOf(task);
          const { sessionId, runId } = launchIds(machineId, id);
          steer = this.ports.takeHeld(task.taskId, { machineId, threadId: sessionId }, { runId }, stored.pendingMessage);
          if (steer) endHandoff = guardHandoff(this.hub, runId);
        }
        started = await this.launch(task, pending(start.handoff), steer);
      } else if (start.continuing) {
        const thread = task.threadRef as ThreadRef;
        if (task.kind === "review" && !task.screens) this.ports.checkReviewResume?.(task, thread);
        // A full context compacts first; the note and anything sent meanwhile follow once that run completed.
        const message = start.compact
          ? COMPACT
          : pending(start.recovering && task.recovery ? recoverNote(this.hub, thread, recoverFields(task.recovery, did)) : undefined);
        if (!start.compact && !stored.monitorRunId) steer = this.ports.takeHeld(task.taskId, thread, id, message);
        if (steer) await this.ports.sendSteer(thread, message, id, steer, task.attempt);
        else await this.ports.send(thread, message, id, task.attempt);
        // The node runs a send under the run id its request id gives.
        this.continuing.set(task.taskId, [sendRunId(thread, id), this.now()]);
        started = { thread };
      } else started = await this.launch(task, undefined);
      if (stored.launched && stored.following?.length) {
        const [late, ...rest] = stored.following;
        steer = undefined;
        late!.launched = true;
        await this.deliver(task, started.thread, late!.text, `${id}:after-launch`);
        stored.following = rest;
      }
    } catch (error) {
      started = StartError.of(error);
      if (steer) {
        // A start that waits for its node's update (recordStart) keeps the message for then, as the task does.
        const kept = started.offline || (start.continuing && started.message.includes(RESUME_REFUSED)) || signedOutRefusal(started.message) ||
          this.nodeUpdate(stored, this.runsOn(task)) !== undefined;
        this.ports.rehold(steer.id, kept ? undefined : started.message);
      }
    } finally {
      if (endHandoff) this.tryDb(endHandoff);
    }
    return { started, doing: did, ...(rebuiltBefore ? { rebuiltBefore } : {}) };
  }

  /** A start's last part, under the lock: the task as the node's answer leaves it. */
  private async recordStart(start: Start, sent: Sent): Promise<Task> {
    const { stored, recovering, fresh, compact, continuing } = start;
    const task = stored.task;
    const r = task.projectRef;
    const machine = this.runsOn(task);
    const started = sent.started;
    if (started instanceof StartError) {
      if (started.offline) {
        slots(this.hub).release(task.taskId);
        this.retryWhenLive(machine);
        const replay = started.handed && !task.threadRef;
        const queued = replay ? { ...stored, launched: true as const, pendingMessage: stored.pendingMessage ?? "" } : stored;
        return this.queue(queued, "offline", `machine ${machine} is offline`, replay);
      }
      // The node might have been replaced by an older one during launch preparation.
      const waiting = this.waitForNodeUpdate(stored, machine);
      if (waiting) return waiting;
      // Its thread can't go on (claude's conversation is gone, or its config dir changed): a new one takes over.
      if (continuing && started.message.includes(RESUME_REFUSED)) return this.refused(stored, started.message);
      // Its person's sign-in was removed and the workspace's key isn't its to go on on, or the workspace's key isn't on
      // its machine: it waits for one, never fails.
      if (signedOutRefusal(started.message)) return this.signedOut(stored, started.message);
      return this.failToStart(stored, started.message);
    }
    const { thread: threadRef, branch, base } = started;
    const at = this.nowIso();
    const { queuedReason: _q, endedAt: _e, parked: _p, ...rest } = task;
    const next: Task = { ...rest };
    if (fresh && task.threadRef) {
      next.previousThreads = [...(task.previousThreads ?? []), task.threadRef];
      this.handoffs.delete(task.taskId);
    }
    next.threadRef = threadRef;
    if (branch !== undefined) next.branch = branch;
    // Raised once per project while git can't fetch its remote: not again while the last base failed the same way.
    const kind = base ? baseOf.alert(base) : undefined;
    const latest = kind !== undefined ? TaskRecords.latestBase(this.db, r) : undefined;
    const fetchFailed = kind !== undefined && (latest ? baseOf.alert(latest) : undefined) !== kind ? base : undefined;
    // A fresh restart that took over the worktree keeps the base it has: the node reports none for a takeover.
    if (!continuing && (!fresh || base !== undefined)) {
      if (base) next.base = base;
      else delete next.base;
    }
    next.state = "running";
    // Recovered: also a task refused before it had a thread, which isn't `recovering`, whose `nextAt` would otherwise
    // make its next message start it over in a fresh thread.
    if (next.recovery?.nextAt !== undefined) {
      const { nextAt: _n, ...kept } = next.recovery;
      next.recovery = { ...kept, resumedAt: at };
    }
    next.startedAt = task.startedAt ?? at;
    // From here the board holds the slot while the thread runs and frees it whenever it stops.
    slots(this.hub).bind(task.taskId, threadRef);
    const keepInput = compact || (fresh && task.kind === "write" && task.recovery?.signature === "Capacity");
    const following = !compact && stored.following?.length ? withTurns({ ...next, attempt: next.attempt + 1 }, stored.following) : undefined;
    if (!following) this.put(keepInput ? { ...stored, task: next } : { task: next });
    const now = this.nowIso();
    let summary: string;
    if (recovering && next.recovery) {
      const how =
        (next.recovery.mode ?? "resume") === "resume"
          ? "resumed automatically"
          : next.recovery.mode === "compact"
            ? "compacting its full context to resume"
            : "restarted in a fresh thread";
      summary = `${task.taskId} ${how} (attempt ${task.attempt}, ${recovery.used(next.recovery)}): ${task.title}`;
    } else if (continuing) summary = `${task.taskId} continued (attempt ${task.attempt}): ${task.title}`;
    else {
      const based = base ? `; ${baseOf.line(base, now)}` : "";
      summary = `${task.taskId} started (${task.profile ?? "high"}): ${task.title}${based}`;
    }
    this.emit(next, "task.started", summary, base ? { base } : {});
    if (fresh && task.recovery?.signature === "Capacity") {
      chat(this.hub).activity(r, { kind: "agent", label: task.recovery.lastCauseText });
    } else if (!task.threadRef && task.preferredProfile && task.profile) {
      const original = profiles(this.hub).byName(task.preferredProfile);
      const actual = profiles(this.hub).byName(task.profile);
      if (original && actual) chat(this.hub).activity(r, { kind: "agent", label: switchLine(original.model, actual, task.title) });
    }
    if (fetchFailed) this.fetchFailed(next, fetchFailed, now);
    // A compaction's lead line goes with the note that follows it.
    this.recoveringRun.delete(task.taskId);
    if (recovering && !compact) this.resumed.set(task.taskId, [sent.doing, sent.rebuiltBefore]);
    return following ? this.queue(following, "stopping", TURN_END) : next;
  }

  /** `project.fetch_failed`: the attention item for a start whose base git couldn't fetch, with the fix. */
  private fetchFailed(task: Task, base: WorktreeBase, now: string): void {
    const r = task.projectRef;
    const project = store(this.hub).projectGet(r)?.title ?? r.projectId;
    const [message, fix] = baseOf.fetchFailedText(project, base, now);
    events(this.hub).append({
      at: now,
      type: "project.fetch_failed",
      machineId: r.machineId,
      projectId: r.projectId,
      ...(task.threadRef ? { threadId: task.threadRef.threadId } : {}),
      summary: message,
      data: { projectRef: r, taskId: task.taskId, base, message, ...(fix !== undefined ? { fix } : {}) },
      attention: "loud",
    });
  }

  /** The thread's last step, else its headline: what a dead run was doing. */
  private async lastDoing(thread: ThreadRef): Promise<string> {
    return doing(this.hub, thread, (await this.lastStep(thread))?.[0]);
  }

  private async lastStep(thread: ThreadRef): Promise<[text: string, at?: string] | undefined> {
    const step = (await this.bounded(this.ports.actionTexts(thread, 1)))?.[0];
    return step && [step[0], step[2]];
  }

  /** FIFO over every project's queue; each task is tried once. Call with the lock held. */
  private async retryQueue(): Promise<void> {
    let queued: StoredTask[];
    try {
      queued = TaskRecords.queued(this.db);
    } catch (error) {
      console.warn("tasks: queue not read:", error);
      return;
    }
    const now = this.now();
    this.closeQuietBreakers(now);
    for (let stored of queued) {
      // Its start is with the node already.
      if (this.starting.has(stored.task.taskId)) continue;
      try {
        stored = this.settle(stored);
      } catch (error) {
        console.warn(`tasks: recovery not settled (${stored.task.taskId}):`, error);
      }
      // A recovering task waits out its delay; one its machine's breaker holds waits for that to close.
      if (recovery.waiting(stored.task.recovery, now) || this.held_(stored.task)) continue;
      // One whose order closed or stopped meanwhile takes no slot: the close cancels it.
      const w = this.workstream(stored.task.workstreamId);
      if (w && w.state !== "open") continue;
      // Its work may have ended while it waited: then it isn't resumed, and ends with its run's plain result.
      const recovering = stored.task.recovery?.nextAt !== undefined;
      let over = false;
      if (recovering) {
        try {
          over = this.stopped(stored.task, this.cutOffAt(stored.task));
        } catch {
          over = false;
        }
      }
      if (over) {
        console.info(`recovering task not resumed: its work is over (${stored.task.taskId})`);
        const cause = stored.task.recovery?.lastCause;
        // No resume goes out, so a later continue by the lead is neither labelled one nor counted as one.
        if (stored.task.recovery) {
          const { nextAt: _n, resumedAt: _r, ...kept } = stored.task.recovery;
          stored = { ...stored, task: { ...stored.task, recovery: kept as TaskRecovery } };
        }
        try {
          await this.end(stored, "failed", undefined, cause, undefined);
        } catch (error) {
          console.warn(`tasks: recovering task not ended (${stored.task.taskId}):`, error);
        }
        continue;
      }
      this.tryStart(stored);
    }
  }

  /**
   * A task its node's going away cut off resumes once the node is back and has said it reported every run it cut off;
   * from a node too old to say, 30-40 s after it is back. It moves its time to then, and the timer with it.
   */
  private settle(stored: StoredTask): StoredTask {
    const task = stored.task;
    const rec = task.recovery;
    if (!rec) return stored;
    const machineId = this.runsOn(task);
    const back = this.ports.liveSince(machineId);
    // Offline: its start queues it until the node is back, and this runs again then.
    if (back === undefined) return stored;
    const c = this.ports.caughtUp(machineId);
    const caughtUp = c && recovery.cutByNode(rec) && this.cutOffAt(task) <= c.head ? c.atMs : undefined;
    const at = recovery.settled(rec, back, caughtUp, task.taskId);
    if (at === undefined) return stored;
    const next: StoredTask = { ...stored, task: { ...task, recovery: { ...rec, nextAt: at } } };
    this.resumeAt(next.task.recovery);
    this.put(next);
    return next;
  }

  /** The checkout's `origin` remote, shortened: `null` when it has none, undefined when the node couldn't say. */
  private async origin(r: ProjectRef): Promise<string | null | undefined> {
    let project: ReturnType<ReturnType<typeof store>["projectGet"]>;
    try {
      project = store(this.hub).projectGet(r);
    } catch {
      return undefined;
    }
    if (!project) return null;
    const out = await this.ports.runCommand(r.machineId, project.workspaceRoot, ["git", "remote", "get-url", "origin"], ORIGIN_TIMEOUT_SEC);
    if (!out) return undefined;
    const url = out.outputTail.trim();
    return out.exitCode === 0 && url !== "" ? shortRemote(url) : null;
  }

  /** `end`, then the queue: a slot may have freed. */
  private async finish(stored: StoredTask, status: TaskResultStatus, why: string | undefined, endCause: string | undefined, escalated: string | undefined) {
    await this.end(stored, status, why, endCause, escalated);
    await this.retryQueue();
  }

  /**
   * `why` stands in for the thread's own error: the watchdog's stall, which the thread row does not hold yet.
   * `escalated`: why a dead run was not resumed, which its lead decides on.
   */
  private async end(stored: StoredTask, status: TaskResultStatus, why: string | undefined, endCause: string | undefined, escalated: string | undefined): Promise<void> {
    const task = stored.task;
    const threadRef = task.threadRef as ThreadRef;
    const thread = store(this.hub).threadGet(threadRef);
    const summary = thread?.thread.latestMessageTail ?? "";
    // The summary may hold only a cut of the reply (the node's own keeps just its last 2000 units), so the reply is read
    // whole from the session: by the follower before it took the lock, or, when that read isn't in yet, after (`fill`).
    const whole = this.wholeReads.get(threadKey(threadRef));
    this.wholeReads.delete(threadKey(threadRef));
    const text = whole?.text !== undefined && whole.text.trim().length > summary.trim().length ? whole.text : summary;
    const lastError = thread && status === "failed" ? thread.thread.lastError : undefined;
    const error = why ?? (lastError ? `[${lastError.class}] ${lastError.message}` : "");
    const write = task.kind === "write";
    const changes = write ? await this.ports.changes(threadRef) : undefined;
    const branch = changes?.branch ?? task.branch;
    // A reader or a review has the PR it was given, never one its report links (D130). A writer's is looked up after.
    const prUrl = task.kind !== "write" ? task.pr : undefined;
    const at = this.nowIso();
    const escalation =
      escalated !== undefined
        ? `Not resumed automatically: ${escalated}. Decide: continue it with instructions (message_agent), split the work, or cancel it.`
        : "";
    const tail = [text.trim(), error, escalation].filter((s) => s !== "").join("\n\n");
    const fullResult = fullResultText(tail);
    const result = withParts(this.db, task.projectRef, {
      status,
      tail: resultText(tail, TAIL_MAX),
      ...(branch !== undefined ? { branch } : {}),
      ...(prUrl !== undefined ? { prUrl } : {}),
      ...(endCause !== undefined ? { endCause } : {}),
      at,
    });
    let next: Task = { ...task, state: status === "done" ? "done" : "failed", result, endedAt: at };
    if (branch !== undefined) next.branch = branch;
    if (changes?.worktreePath !== undefined) next.worktreePath = changes.worktreePath;
    // Its files and commits are in the result before the end is said: a page that reads it then has them.
    if (write) next = { ...next, result: { ...result, ...(await this.readWork(next, threadRef, changes?.paths)) } };
    // The PR lookup is marked pending in the same write, so no crash between them loses it.
    TaskRecords.putEnded(this.db, { task: next }, write, fullResult);
    const current = store(this.hub).threadGet(threadRef)?.thread;
    this.releaseAll(task, current?.status === "running" && !current.stale && this.hasSlot(task.taskId));
    const filling = whole?.text === undefined && this.ports.latestText ? this.fill(next, text, whole?.read ?? this.ports.latestText(threadRef), [error, escalation]) : undefined;
    this.wakeResult(next, result, escalated !== undefined, task.result?.prUrl ?? task.pr, filling);
    if (filling !== undefined) spawnInBackground(`${task.taskId}'s whole result`, filling);
    spawnInBackground(`what ${task.taskId} did`, this.keep(next));
    // Last, so whoever waits on it sees the slot and the wake already settled.
    const [type, verb]: [KnownHubEventType, string] = status === "done" ? ["task.completed", "completed"] : ["task.failed", "failed"];
    this.emit(next, type, `${task.taskId} ${verb}: ${task.title}`, escalated !== undefined ? { escalated } : {});
    // A review's worktree holds no work, so it goes now. A reader's stays for the lead's next message; a writer's waits
    // for its PR to merge.
    if (task.kind === "review") this.removeWorktree(next);
    else this.stopIdle(next);
    if (write) this.resolvePr(next.taskId);
  }

  /**
   * An ended task's result made from `text` because its whole reply wasn't read yet: once `read` has it, and the task
   * hasn't ended again since, its tail and whole result are made from the reply whole. `after` is what followed the text.
   */
  private async fill(ended: Task, text: string, read: Promise<string | undefined>, after: string[]): Promise<void> {
    const whole = await read;
    if (whole === undefined || whole.trim().length <= text.trim().length) return;
    await this.lock.with(async () => {
      const stored = TaskRecords.get(this.db, ended.taskId);
      const result = stored?.task.result;
      if (!stored || !result || stored.task.endedAt !== ended.endedAt) return;
      const tail = [whole.trim(), ...after].filter((s) => s !== "").join("\n\n");
      const made = withParts(this.db, stored.task.projectRef, { ...result, tail: resultText(tail, TAIL_MAX) });
      TaskRecords.putResult(this.db, { ...stored, task: { ...stored.task, result: made } }, fullResultText(tail));
    });
  }

  /**
   * What the workspace keeps of `ended`, read off the lock: its thread's newest steps (agent_work reads them once its
   * node, box or worktree is gone), and a writer's changed files and own commits on its result, unless it ended again
   * since. Each read is bounded; one the node can't answer leaves its part out.
   */
  private async keep(ended: Task): Promise<void> {
    const thread = ended.threadRef;
    if (!thread) return;
    const steps = this.ports.workSteps ? await this.bounded(this.ports.workSteps(thread)) : undefined;
    if (steps !== undefined && steps.length > 0) this.tryDb(() => KeptSteps.save(this.db, thread, ended.taskId, steps, this.now()));
  }

  /**
   * A writer's changed files and own commits as it ends, read from its worktree: every one of `paths` (the node's
   * `changes`), a batch per command, as its output keeps only its last OUTPUT_TAIL_MAX. Within KEEP_READ_MS in all,
   * as the end waits for it; a part the node can't give in time is left out.
   */
  private async readWork(ended: Task, thread: ThreadRef, paths: string[] | undefined): Promise<Pick<TaskResult, "files" | "commits">> {
    const path = ended.worktreePath;
    if (path === undefined) return {};
    const git = async (argv: string[]) => {
      const out = await this.ports.runCommand(thread.machineId, path, argv, 30);
      return out?.exitCode === 0 ? out.outputTail : undefined;
    };
    const read = async (): Promise<Pick<TaskResult, "files" | "commits">> => {
      const base = ended.base;
      const files: TaskFile[] = [];
      if (base !== undefined) {
        for (const batch of pathBatches(paths ?? [], KEPT_ROOM)) {
          const numstat = (await git(filesArgv(base, batch))) ?? (await git(filesArgv({ sha: base.sha }, batch)));
          if (numstat !== undefined) files.push(...filesOf(numstat, OUTPUT_TAIL_MAX));
        }
      }
      const log = ended.branch === undefined ? undefined : await git(commitsArgv(ended.branch));
      const commits = log === undefined ? [] : commitsOf(log, OUTPUT_TAIL_MAX);
      return { ...(files.length > 0 ? { files } : {}), ...(commits.length > 0 ? { commits } : {}) };
    };
    return (await within(KEEP_READ_MS, read())) ?? {};
  }

  /**
   * Starts reading the latest reply whole of each task thread `events` may end, and waits up to WHOLE_READ_GRACE_MS for
   * them, without the lock: a node slow to answer delays its own end's wake text, never another task's end.
   */
  private async readWholeReplies(events: HubEvent[]): Promise<void> {
    const latestText = this.ports.latestText;
    if (!latestText) return;
    const reads: Promise<unknown>[] = [];
    for (const event of events) {
      if (!ENDING_EVENTS.has(event.type) || event.machineId === undefined || event.threadId === undefined) continue;
      const thread: ThreadRef = { machineId: event.machineId, threadId: event.threadId };
      const key = threadKey(thread);
      if (this.wholeReads.has(key) || !TaskRecords.byThread(this.db, thread)) continue;
      const entry: { read: Promise<string | undefined>; text?: string } = { read: latestText(thread) };
      entry.read = entry.read.then((text) => {
        if (text !== undefined) entry.text = text;
        return text;
      });
      this.wholeReads.set(key, entry);
      reads.push(entry.read);
    }
    if (reads.length > 0) await within(WHOLE_READ_GRACE_MS, Promise.all(reads));
  }

  /** A run of a live task ended without completing: resumed, escalated or failed plainly (`recovery.decide`). */
  private async died(stored: StoredTask, thread: ThreadRef, event: HubEvent): Promise<void> {
    const task = stored.task;
    const data = event.data as Record<string, unknown> | undefined;
    // Only the run the thread is on dies mid-run: one that names no run ends the task plainly.
    const runId = typeof data?.runId === "string" ? data.runId : undefined;
    const startedRun = this.ports.startedRun(thread);
    const ran = runId !== undefined && (startedRun === undefined || startedRun === runId);
    const [last, steppedAt = ""] = (await this.lastStep(thread)) ?? [];
    const death = recovery.death(event.type, data, thread.machineId, last, (model) => servedBy(this.hub, model));
    const opened = ran ? this.countDeath(task, death.kind) : undefined;
    // A node going away says nothing of the work: a merge it ran on past ends nothing.
    const mergedAfter = death.kind === "NodeLost" ? event.seq : this.runStartedAt(thread, event);
    const stopped = !ran || this.stopped(task, mergedAfter);
    const action = recovery.decide(death, task.recovery, stopped, this.now(), Math.random(), recovery.RECOVERY_MAX, steppedAt);
    // The watchdog's stall, which the thread row does not hold yet.
    const message = (data?.error as { message?: unknown } | undefined)?.message;
    const stalled = death.kind === "Stalled" && typeof message === "string" ? `[stalled] ${message}` : undefined;
    if (action.kind !== "resume") this.stopEnded(task, thread);
    // A routine job whose run failed on the ladder's first step goes on once, fresh, on the next (tasks/ladder.ts).
    const up = action.kind !== "resume" && !stopped && death.kind !== "NotDead" && death.kind !== "Cut" && death.kind !== "Flagged" && task.routine === true
      ? this.ports.climbProfile?.(task.projectRef, task.profile)
      : undefined;
    if (up !== undefined) {
      console.info(`tasks: routine ${task.taskId} failed on the ladder's first step: restarts on ${up}`);
      this.recover({ ...stored, task: { ...task, profile: up } }, recovery.climbed(death, task.recovery, this.now(), up), runId);
      this.holdIfPaused(task.taskId, thread.machineId);
      if (opened) this.recoveryPaused(thread.machineId, opened);
      return;
    }
    switch (action.kind) {
      case "finish":
        // A run stopped for a steer is never a failure: one whose work is over ends done.
        if (death.kind === "Cut") await this.finish(stored, "done", undefined, death.reported, undefined);
        else await this.finish(stored, "failed", stalled, death.reported, undefined);
        break;
      case "escalate":
        console.info(`dead task not resumed (${task.taskId}): ${action.why}`);
        await this.finish(stored, "failed", stalled, death.reported, action.why);
        break;
      case "resume": {
        if (task.screens && death.kind === "NodeLost") {
          if (this.db.query("SELECT 1 FROM review_verdicts WHERE task_id = ?").get(task.taskId)) {
            this.stopEnded(task, thread);
            return this.finish(stored, "done", undefined, death.reported, undefined);
          }
          action.recovery.mode = "fresh";
        }
        const withSteers = this.withUnrunSteers(stored, event, death.kind);
        // Older runners roll back a turn refused before its first tool. Replay that run's user message, not the original
        // brief: this may be a follow-up to completed work. Keep anything that arrived meanwhile after it.
        const input = death.kind === "Flagged" && !death.keptTurn && runId && this.ports.runInput
          ? await this.bounded(this.ports.runInput(thread, runId))
          : undefined;
        if (input) {
          this.recover({ task, pendingMessage: withPending(input, withSteers.pendingMessage) }, { ...action.recovery, mode: "resume" }, runId);
        } else this.recover(withSteers, action.recovery, runId);
        this.holdIfPaused(task.taskId, thread.machineId);
        // Parked for long on a provider that doesn't answer: its lead hears so once, and needn't act.
        if (action.tell) {
          const minutes = Math.trunc((this.now() - (parseMs(action.recovery.parkedSince ?? "") ?? this.now())) / 60_000);
          this.ports.wake(task.projectRef, "recovery", taskParkedLines(task, action.recovery.lastCauseText, recovery.parkedOn(action.recovery) ?? "its provider", minutes), undefined, task.workstreamId);
        }
        break;
      }
    }
    if (opened) this.recoveryPaused(thread.machineId, opened);
  }

  /** A task its run's end ends is over on the node too: the stop runs off the lock, and until it is done it is `stopping`. */
  private stopEnded(task: Task, thread: ThreadRef): void {
    this.stopping.add(task.taskId);
    spawnInBackground(
      "an ended task's stop",
      (async () => {
        try {
          await this.ports.stop(thread);
        } catch (error) {
          console.warn(`ended task: its process not stopped (${task.taskId}):`, error);
        }
        this.stopping.delete(task.taskId);
        this.retryLater();
      })(),
    );
  }

  /** A run cut for a steer whose own run never began: that steer's message goes with the resumed run. */
  private withUnrunSteers(stored: StoredTask, event: HubEvent, kind: recovery.Kind): StoredTask {
    const by = (event.data as Record<string, unknown> | undefined)?.supersededBy;
    const unrun = kind === "Cut" && typeof by === "string" ? this.ports.holdUnrun(stored.task.taskId, by) : [];
    const pending = [...(stored.pendingMessage !== undefined ? [stored.pendingMessage] : []), ...unrun];
    return { task: stored.task, ...(pending.length > 0 ? { pendingMessage: pending.join("\n\n") } : {}) };
  }

  /** Queues a dead task to go on at `recovery.nextAt`, as `recovery.mode` says. The lead isn't woken. */
  private recover(stored: StoredTask, rec: TaskRecovery, deadRun?: string): Task {
    const task = stored.task;
    const reason = recovery.queuedReason(rec);
    console.info(`dead task recovers (${task.taskId}): ${reason}`);
    if (deadRun !== undefined) this.recoveringRun.set(task.taskId, deadRun);
    else this.recoveringRun.delete(task.taskId);
    // A question it asked before it died no longer holds it back: it goes on, and the answer reaches it then.
    this.asking.delete(task.taskId);
    this.resumeAt(rec);
    const next: Task = { ...task, attempt: task.attempt + 1, recovery: rec };
    slots(this.hub).release(task.taskId);
    // Its attempt and streak are kept even when a start refused within the same second leaves the same reason.
    return this.queue({ ...stored, task: next }, "recover", reason, true);
  }

  /** The node would not resume the task's thread (`message`, its words): a fresh thread takes over, once. */
  private refused(stored: StoredTask, message: string): Task {
    const task = stored.task;
    const action = recovery.decide(
      recovery.refused(message),
      task.recovery,
      this.stopped(task, this.cutOffAt(task)),
      this.now(),
      Math.random(),
      recovery.RECOVERY_MAX,
    );
    if (action.kind === "resume") return this.recover(stored, action.recovery);
    if (action.kind === "escalate") {
      return this.failToStart(
        stored,
        `${message}. Not restarted automatically: ${action.why}. Decide: continue it with instructions (message_agent), split the work, or cancel it.`,
      );
    }
    return this.failToStart(stored, message);
  }

  /** A start the node refused as signed out: queued to wait for a sign-in or the key (`reserve`). */
  private signedOut(stored: StoredTask, message: string): Task {
    const task = stored.task;
    const action = recovery.decide(recovery.signedOut(message), task.recovery, this.stopped(task, this.cutOffAt(task)), this.now(), Math.random(), recovery.RECOVERY_MAX);
    if (action.kind === "resume") return this.recover(stored, action.recovery);
    return this.failToStart(stored, action.kind === "escalate" ? `${message} Not restarted automatically: ${action.why}.` : message);
  }

  /** The handoff gathered for the task's fresh restart at this attempt; else starts gathering it, off the lock. */
  private handoffReady(task: Task): string | undefined {
    const attempt = task.attempt;
    const known = this.handoffs.get(task.taskId);
    if (known && known[0] === attempt) return known[1];
    this.handoffs.set(task.taskId, [attempt, undefined]);
    if (!task.threadRef) return undefined;
    const [thread, rec] = [task.threadRef, task.recovery];
    spawnInBackground(
      "a fresh restart's handoff",
      (async () => {
        const handoff = await this.handoff(task, thread, rec);
        // Unless the task ended, or moved on to another attempt, meanwhile.
        if (this.handoffs.get(task.taskId)?.[0] === attempt) {
          this.handoffs.set(task.taskId, [attempt, handoff]);
          this.retryLater();
        }
      })(),
    );
    return undefined;
  }

  /** `step`, or undefined once it took HANDOFF_STEP_TIMEOUT_MS: a node that doesn't answer delays a fresh restart. */
  private bounded<T>(step: Promise<T | undefined>): Promise<T | undefined> {
    return within(HANDOFF_STEP_TIMEOUT_MS, step);
  }

  /** `task.handoff` from the earlier thread: its last words, its branch's commits, what is uncommitted and its PR. */
  private async handoff(task: Task, thread: ThreadRef, rec: TaskRecovery | undefined): Promise<string> {
    const targetMachine = this.runsOn(task);
    const movedMachine = thread.machineId !== targetMachine;
    const oldOnline = !movedMachine || this.ports.isConnected(thread.machineId);
    const latest = this.tryDb(() => store(this.hub).threadGet(thread))?.thread.latestMessageTail.trim();
    const tail = latest ? tailOf(latest, HANDOFF_TAIL) : "(none)";
    const changes = task.kind === "write" && oldOnline ? await this.bounded(this.ports.changes(thread)) : undefined;
    const path = changes?.worktreePath ?? task.worktreePath;
    const branch = changes?.branch ?? task.branch;
    const git = async (argv: string[]) => {
      if (path === undefined || !oldOnline) return undefined;
      const out = await this.bounded(this.ports.runCommand(thread.machineId, path, argv, 30));
      if (!out || out.exitCode !== 0) return undefined;
      const text = out.outputTail.trim();
      return text === "" ? "none" : text;
    };
    const unknown = "(fleetd could not read them)";
    let commits = "none";
    let uncommitted = "none";
    let workspace = "It changed no files.";
    let moveCommitState: recovery.MoveCommitState = "unknown";
    if (path !== undefined && branch !== undefined) {
      // The branch's own commits: not on any remote's copy of another branch, so pushed ones count too.
      commits = (await git(["git", "log", "--oneline", "-n", "20", "HEAD", "--not", `--exclude=*/${branch}`, "--remotes"])) ?? unknown;
      uncommitted = (await git(["git", "status", "--short"])) ?? unknown;
      workspace = movedMachine
        ? `You are continuing on a new machine (${targetMachine}) on branch ${branch}.`
        : `You work in its worktree ${path}, on its branch ${branch}.`;
      if (movedMachine && oldOnline) {
        const unpushed = await git(["git", "rev-list", "--count", "HEAD", "--not", "--remotes"]);
        if (unpushed === "0") moveCommitState = "pushed";
        else if (unpushed !== undefined) moveCommitState = "unpushed_lost";
      }
    } else if (movedMachine && branch !== undefined) {
      workspace = `You are continuing on a new machine (${targetMachine}) on branch ${branch}.`;
    }
    // The branch's PR as a finished task's result links it (D67), never the last URL in the thread's words.
    const pr = (task.kind === "write" ? (await this.bounded(this.lookUpPr(task)))?.pr : undefined) ?? "none";
    const why =
      rec === undefined
        ? `its machine changed from ${thread.machineId} to ${targetMachine}`
        : rec.lastCause === "context_full"
          ? "its context filled up again after `/compact`"
          : rec.lastCauseText;
    const handoff = prompts(this.hub.db).forThread(thread.machineId, thread.threadId).render("task.handoff", { why, workspace, tail, commits, uncommitted, pr });
    // Its messages, not its transcript: a fresh thread never replays what a provider blocked.
    const messages = this.tryDb(() => recentFor(this.hub.db, task.taskId, HANDOFF_MESSAGES)) ?? [];
    const rendered = messages.length > 0 ? `${handoff}\n\nIts latest messages (oldest first, UTC):\n${messages.join("\n")}` : handoff;
    return movedMachine
      ? `${rendered}\n\n${recovery.machineMoveNotice(thread.machineId, targetMachine, branch, moveCommitState)}`
      : rendered;
  }

  /**
   * A turn got through its provider (any thread's, a lead's too): the agents parked on that provider not answering
   * go on within `OVERLOADED_ANSWERED_MS`, each at its own moment, rather than at the end of their backoff.
   */
  private providerAnswered(event: HubEvent): void {
    const model = (event.data as { model?: unknown } | undefined)?.model;
    if (typeof model !== "string") return;
    const provider = recovery.providerOf(model, (m) => servedBy(this.hub, m));
    const now = this.now();
    for (const stored of this.tryDb(() => TaskRecords.queued(this.db)) ?? []) {
      const rec = stored.task.recovery;
      if (recovery.parkedOn(rec) !== provider || !recovery.endsOnAnswer(rec!)) continue;
      const at = parseMs(rec!.nextAt!);
      const soon = now + Math.trunc(Math.random() * recovery.OVERLOADED_ANSWERED_MS);
      if (at === undefined || at <= soon) continue;
      const next: TaskRecovery = { ...rec!, nextAt: isoMs(soon) };
      console.info(`parked task goes on sooner, as ${provider} answered (${stored.task.taskId})`);
      this.put({ ...stored, task: { ...stored.task, recovery: next, queuedReason: recovery.queuedReason(next) } });
      this.resumeAt(next);
    }
  }

  /** Runs the queue once a recovery's delay is over. */
  private resumeAt(rec: TaskRecovery | undefined): void {
    const at = rec?.nextAt !== undefined ? parseMs(rec.nextAt) : undefined;
    if (at !== undefined) this.retryAt(at);
  }

  /** Runs the queue at `atMs`. */
  private retryAt(atMs: number): void {
    const signal = this.hub.shutdown.signal;
    spawnInBackground(
      "a timed queue retry",
      (async () => {
        await sleep(Math.max(atMs - this.now(), 0), signal);
        if (!signal.aborted) this.retryLater();
      })(),
    );
  }

  /** Sends a message held for the task into the run a person started in its thread; its lead is told when it can't. */
  private async deliver(task: Task, thread: ThreadRef, text: string, retryId?: string): Promise<void> {
    const id = retryId ?? requestId(task, ["msg", crypto.randomUUID()]);
    const steer: HeldSteer | undefined = this.ports.takeHeld(task.taskId, thread, id, text);
    try {
      if (steer) await this.ports.sendSteer(thread, text, id, steer);
      else await this.ports.send(thread, text, id);
    } catch (error) {
      const e = portError(error);
      if (retryId && e.offline) {
        if (steer) this.ports.rehold(steer.id);
        throw e;
      }
      if (steer) this.ports.rehold(steer.id, e.message);
      const why = e.offline ? `${thread.machineId} is offline` : e.message;
      console.warn(`held message not delivered (${task.taskId}): ${why}`);
      this.ports.wake(task.projectRef, "task_result", taskMessageNotSentLines(task, why, text), undefined, task.workstreamId);
    }
  }

  /** Whether the task's work is over: cancelled, its workstream closed, or its PR merged after event `mergedAfter`. */
  private stopped(task: Task, mergedAfter: number): boolean {
    const w = this.workstream(task.workstreamId);
    if (task.state === "cancelled" || !w || w.state !== "open") return true;
    const row = this.db
      .query<{ merged: number }, [string, number]>(
        `SELECT EXISTS (SELECT 1 FROM events WHERE type = 'pr.merged' AND seq > ?2
           AND json_extract(data, '$.data.taskId') = ?1) AS merged`,
      )
      .get(task.taskId, mergedAfter);
    return Boolean(row?.merged);
  }

  /** The event that started the run a death `event` ended; 0 when the hub saw none start. */
  private runStartedAt(thread: ThreadRef, event: HubEvent): number {
    const run = (event.data as Record<string, unknown> | undefined)?.runId;
    if (typeof run !== "string") return 0;
    const row = this.db
      .query<{ seq: number }, [string, string, string]>(
        `SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE type = 'thread.started' AND machine_id = ?1
           AND json_extract(data, '$.threadId') = ?2 AND json_extract(data, '$.data.runId') = ?3`,
      )
      .get(thread.machineId, thread.threadId, run);
    return row?.seq ?? 0;
  }

  private resumedLimit(seq: number): "queued" | "sent" | undefined {
    const row = this.db.query<{ queued: number | null }, [number]>(`SELECT json_extract(sent.value, '$.queued') AS queued FROM events, json_each(events.data, '$.data.threads') AS sent
      WHERE events.type = 'usage.resumed' AND events.seq > ?1 AND json_extract(sent.value, '$.limitSeq') = ?1 LIMIT 1`).get(seq);
    return row ? row.queued ? "queued" : "sent" : undefined;
  }

  private resumeUsage(taskId: string, limitSeq: number): void {
    const stored = TaskRecords.get(this.db, taskId);
    if (!stored) return;
    const { task } = stored;
    const thread = task.threadRef;
    if (!thread || !task.parked || task.state !== "idle" || this.closedOrder(task)) return;
    if (events(this.hub).latestOf("thread.usage_limited", thread)?.seq !== limitSeq) return;
    const pendingMessage = prompts(this.hub.db).forThread(thread.machineId, thread.threadId).render("usage.continue", {});
    this.queueWake({ task: { ...task, attempt: task.attempt + 1 }, pendingMessage: withPending(pendingMessage, stored.pendingMessage) });
  }

  private queueWake(stored: StoredTask): Task {
    const wake: StoredTask = { ...stored, task: { ...stored.task, state: "queued" } };
    this.put(wake);
    return this.tryStart(wake);
  }

  /** The death that cut the task's thread off last; 0 when none did. */
  private cutOffAt(task: Task): number {
    const thread = task.threadRef;
    if (!thread) return 0;
    const row = this.db
      .query<{ seq: number }, [string, string]>(
        `SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE type IN ('thread.failed', 'thread.interrupted', 'thread.usage_limited')
           AND machine_id = ?1 AND json_extract(data, '$.threadId') = ?2`,
      )
      .get(thread.machineId, thread.threadId);
    return row?.seq ?? 0;
  }

  /** Runs again the pending PR lookups (of the machine's tasks, or all). */
  private resumePrLookups(machineId: MachineId | undefined): void {
    let pending: Task[];
    try {
      pending = TaskRecords.prLookups(this.db);
    } catch (error) {
      console.warn("tasks: pending PR lookups not read:", error);
      return;
    }
    for (const t of pending) if (machineId === undefined || t.projectRef.machineId === machineId) this.resolvePr(t.taskId);
  }

  /**
   * D67: a finished writer's PR is the host's PR for its branch; unread, a URL in its report on the project's own
   * remote. Resolved off the lock, then set with a short re-lock on the result the task ended with.
   */
  private resolvePr(taskId: TaskId): void {
    if (this.lookingUp.has(taskId)) return;
    this.lookingUp.add(taskId);
    spawnInBackground(
      "a PR lookup",
      (async () => {
        try {
          if (await this.resolvePrOnce(taskId)) this.ports.prFound(taskId);
        } finally {
          this.lookingUp.delete(taskId);
        }
      })(),
    );
  }

  private async resolvePrOnce(taskId: TaskId): Promise<boolean> {
    const task = this.tryDb(() => TaskRecords.get(this.db, taskId))?.task;
    if (!task) return false;
    const at = task.result?.at;
    let answer = await this.lookUpPr(task);
    if (!answer) {
      const ended = task.endedAt !== undefined ? parseMs(task.endedAt) : undefined;
      if (ended !== undefined && this.now() - ended >= PR_LOOKUP_GIVE_UP_MS) answer = {};
    }
    if (!answer) return false;
    const release = await this.lockTask(taskId);
    try {
      return this.settlePr(taskId, at, answer);
    } catch (error) {
      console.warn("tasks: PR not set:", error);
      return false;
    } finally {
      release();
    }
  }

  /** A writer's PR, or undefined when the node or the host couldn't say yet. */
  private async lookUpPr(task: Task): Promise<Lookup | undefined> {
    const bench = offlineBench(this.hub);
    if (bench?.privateGit) {
      const pr = privateTaskPr(bench, task);
      return pr ? { pr } : {};
    }
    const texts: string[] = [];
    if (task.threadRef) {
      const actions = (await within(PR_LOOKUP_TIMEOUT_MS, this.ports.actionTexts(task.threadRef, PR_ACTIONS))) ?? [];
      for (const [summary, outputTail] of [...actions].reverse()) {
        texts.push(summary);
        if (outputTail !== undefined) texts.push(outputTail);
      }
    }
    if (task.result) texts.push(task.result.tail);
    // A repo removed since has no remote to read: no PR is looked up.
    let remote: string | null | undefined;
    try {
      remote = await within(PR_LOOKUP_TIMEOUT_MS, this.origin(this.checkoutOf(task)));
    } catch {
      remote = null;
    }
    if (remote === undefined) return undefined;
    if (remote === null) return {};
    const unread = new Error("the host was not read");
    if (task.branch === undefined) {
      const pr = taskPrUrl(unread, remote, texts);
      return pr !== undefined ? { pr } : {};
    }
    let host: string | undefined | Error;
    let retry = false;
    let skipped: string | undefined;
    // The branch's own answer, once read: it stands if the writer's other branches aren't read in time.
    let confirmed: { pr: string | undefined } | undefined;
    try {
      const found =
        (await within(PR_LOOKUP_TIMEOUT_MS, this.ports.branchPr(remote, task.branch, task.taskId, (pr) => (confirmed = { pr })).then((pr) => ({ pr })))) ??
        confirmed;
      if (found === undefined) throw { kind: "unread", why: "the host did not answer" } satisfies BranchPrError;
      host = found.pr;
    } catch (error) {
      const e = error as BranchPrError;
      host = unread;
      if (e.kind === "refused") skipped = e.why;
      else if (e.kind !== "no_reader") retry = true;
    }
    const pr = taskPrUrl(host, remote, texts);
    // An unread host with nothing on the remote in the report: try again.
    if (pr === undefined && retry) return undefined;
    return { ...(pr !== undefined ? { pr } : {}), ...(pr === undefined && skipped !== undefined ? { skipped } : {}) };
  }

  /** Clears the pending mark and sets the PR on the result the task ended with (`at`); whether it was set. */
  private settlePr(taskId: TaskId, at: string | undefined, lookup: Lookup): boolean {
    const stored = TaskRecords.get(this.db, taskId);
    // Continued and ended again since: that end's own lookup settles it.
    if (!stored?.task.result || stored.task.result.at !== at) return false;
    if (!TaskRecords.prLookupPending(this.db, taskId)) return false;
    TaskRecords.setPrLookup(this.db, taskId, false);
    if (lookup.pr === undefined) {
      if (lookup.skipped !== undefined) this.ports.wake(stored.task.projectRef, "quiet", taskPrSkippedLines(taskId, lookup.skipped), undefined, stored.task.workstreamId);
      return false;
    }
    stored.task.result.prUrl = lookup.pr;
    this.put(stored);
    // A turn whose end was a quiet line wakes its lead once it turns out to have opened a PR; a final result already did.
    const quiet = this.quietEnds.get(taskId);
    const opened = quiet !== undefined && quiet.endedAt === at && newPr(quiet.pr, lookup.pr);
    if (opened) quiet.pr = lookup.pr;
    this.ports.wake(stored.task.projectRef, opened ? "task_result" : "quiet", taskPrLines(taskId, lookup.pr), undefined, stored.task.workstreamId);
    return true;
  }

  private async onThreadEvent(event: HubEvent): Promise<void> {
    switch (event.type) {
      case "usage.resumed":
        for (const item of (event.data as { threads?: Resumed[] } | undefined)?.threads ?? []) {
          if (item.queued && item.taskId && item.limitSeq) this.resumeUsage(item.taskId, item.limitSeq);
        }
        await this.retryQueue();
        return;
      case "machine.guard":
        await this.retryQueue();
        return;
      case "pr.merged":
        this.merged(event);
        return;
      case "machine.online":
        this.resumePrLookups(event.machineId);
        return;
    }
    if (event.machineId === undefined || event.threadId === undefined) return;
    if (event.type === "thread.completed") this.providerAnswered(event);
    const threadRef: ThreadRef = { machineId: event.machineId, threadId: event.threadId };
    const stored = TaskRecords.byThread(this.db, threadRef);
    if (!stored) return;
    const task = stored.task;
    // A thread the task was restarted fresh from: whatever it reports, the task has moved on.
    // Stop it if it is still running so a task never has two live threads acting or pushing.
    if (!sameThread(task.threadRef, threadRef)) {
      console.info(`task event for an earlier thread ignored (${task.taskId}, seq ${event.seq})`);
      if (event.type === "thread.started") {
        spawnInBackground(
          "stopping a moved task's earlier thread",
          this.ports.stop(threadRef).catch((error) => {
            const e = portError(error);
            if (!e.gone) console.warn(`moved task's earlier thread not stopped (${task.taskId}, ${threadRef.threadId}):`, e.message);
          }),
        );
      }
      return;
    }
    // An earlier run's end is not this run's: the task goes on.
    const live = (task.state === "running" || task.state === "idle") && !this.earlierRun(task, event);
    const machineId = event.machineId;
    const launchInput = live && task.state === "running" && task.recovery?.signature === "Capacity" ? stored.pendingMessage : undefined;
    if (launchInput !== undefined) delete stored.pendingMessage;
    let resumed: "sent" | "queued" | undefined;
    if (live && task.kind === "write" && task.profile && capacityLost(event) && !this.stopped(task, this.runStartedAt(threadRef, event))) {
      await usage(this.hub).drain();
      if (event.type === "thread.usage_limited" && event.seq > 0) resumed = this.resumedLimit(event.seq);
      if (resumed === "sent") return;
      const current = !resumed && profiles(this.hub).byName(task.profile);
      const next = current && !TaskRecords.modelChip(this.db, task.taskId) && alternative(this.hub, task.projectRef, machineId, current, task);
      if (current && next) {
        const run = (event.data as { runId?: string } | undefined)?.runId;
        const input = !run || run === launchIds(machineId, requestId(task, [String(task.attempt)])).runId
          ? launchInput : this.ports.runInput && await this.bounded(this.ports.runInput(threadRef, run));
        const changed = { ...task, preferredProfile: task.preferredProfile ?? task.profile, profile: next.name };
        delete changed.parked;
        const pending = input ? { pendingMessage: withPending(input, stored.pendingMessage) } : {};
        const reason = switchLine(current.model, next, task.title);
        this.recover({ ...stored, task: changed, ...pending }, recovery.switched(task.recovery, this.now(), reason), run);
        usage(this.hub).retire(threadRef);
        return;
      }
    }
    if (event.type === "thread.started" && live && task.state === "running") {
      // The run fleetd resumed it in: its lead reads of it in its next wake.
      const resumed = this.resumed.get(task.taskId);
      if (!resumed) return;
      this.resumed.delete(task.taskId);
      if (!task.recovery) return;
      // A retry on a provider that didn't answer is no news to its lead.
      if (task.recovery.signature?.startsWith(recovery.OVERLOADED_SIGNATURE)) return;
      const [doing, before] = resumed;
      const now = this.ports.recreatedFrom(threadRef);
      const rebuilt = now && !(before && before[0] === now[0] && before[1] === now[1]) ? now[0] : undefined;
      this.ports.wake(task.projectRef, "recovery", taskRecoveredLines(task, task.recovery, doing, rebuilt), undefined, task.workstreamId);
      return;
    }
    switch (event.type) {
      case "thread.started": {
        slots(this.hub).catchUp();
        // Continued outside `task message`: the usage layer's continue, or a human writing to the thread.
        const recovering = task.state === "queued" && task.recovery?.nextAt !== undefined;
        const startedId = typeof (event.data as Record<string, unknown> | undefined)?.runId === "string"
          ? ((event.data as Record<string, unknown>).runId as string)
          : undefined;
        if (recovering && startedId !== undefined && this.recoveringRun.get(task.taskId) === startedId) {
          console.info(`stale thread.started for dead run ignored while recovering (${task.taskId}, run ${startedId})`);
          return;
        }
        // A parked task that words queued behind the usage pause (`message`), whose thread the usage gate's continue
        // ran: it runs now, and the words held for it go to this run. Not while a start of it is with its node: that
        // start records its outcome.
        const parkedQueued = task.state === "queued" && task.parked !== undefined && !recovering && !this.starting.has(task.taskId);
        if (!recovering && !parkedQueued && !(task.state === "done" || task.state === "failed" || task.state === "idle")) return;
        this.recoveringRun.delete(task.taskId);
        // Its order closed: a Monitor of its own (one the close's stop missed, its node offline then) or a person writing
        // to its thread would run it on the token its claude started with, which GitHub has ended. Stopped, it stays ended.
        if (!recovering && this.closedOrder(task)) {
          console.info(`a closed order's ended agent started a turn; stopping it (${task.taskId})`);
          spawnInBackground(
            "stopping a closed order's woken agent",
            this.ports.stop(threadRef).catch((error) => {
              const e = portError(error);
              if (!e.gone) console.warn(`closed order's woken agent not stopped (${task.taskId}):`, e.message);
            }),
          );
          return;
        }
        const { endedAt: _e, parked: _p, ...rest } = task;
        const next: Task = { ...rest, state: "running" };
        if (recovering) {
          console.info(`recovering task continued in its thread; its note is not sent (${task.taskId})`);
          delete next.queuedReason;
        }
        if (parkedQueued) {
          console.info(`parked task queued behind the usage pause continued in its thread (${task.taskId})`);
          delete next.queuedReason;
        }
        // Or what was kept for it while it was ended (other agents' messages, the train's send-back held for this very
        // wait): a Monitor of its own woke it, and this run carries it, held steer behind it or not.
        const held = stored.pendingMessage;
        // A person continued it, not fleetd: the digest no longer says it was resumed automatically.
        if ((recovering || task.parked === undefined) && next.recovery) {
          const { nextAt: _n, resumedAt: _r, ...kept } = next.recovery;
          next.recovery = kept as TaskRecovery;
        }
        this.put({ task: next });
        // Said, so the apps' agents lists read it again: a task a Monitor of its own woke is running, not done.
        this.emit(next, "task.started", `${task.taskId} continued in its own thread (attempt ${task.attempt}): ${task.title}`);
        // What was sent to it while it waited goes to the run that continued it, never dropped.
        if (held !== undefined) await this.deliver(next, threadRef, held);
        return;
      }
      case "thread.waiting": {
        // The board frees the slot itself and takes it again if the run resumes.
        if (task.state !== "running") return;
        this.put({ task: { ...task, state: "idle" } });
        // Nobody else answers a task's question, so its lead is woken with it.
        const asked = await this.ports.pendingQuestion(threadRef);
        const latest = store(this.hub).threadGet(threadRef)?.thread.latestMessageTail.trim();
        const question =
          asked ??
          (latest ? tailOf(latest, 1500) : undefined) ??
          `(the node did not say what it waits for; read it with thread_tail on ${threadRef.machineId}/${threadRef.threadId})`;
        this.ports.wake(task.projectRef, "task_waiting", taskWaitingLines(task.taskId, task.title, question), undefined, task.workstreamId);
        return;
      }
      case "thread.completed":
        if (!live) return;
        // Its `/compact` completed: the note to continue goes now, as the recovery it is.
        if (task.recovery && task.recovery.mode === "compact" && task.recovery.nextAt === undefined) {
          const next: Task = {
            ...task,
            attempt: task.attempt + 1,
            recovery: { ...task.recovery, mode: "resume", lastCauseText: "its context was full; fleetd compacted it", nextAt: this.nowIso() },
          };
          console.info(`compacted task resumes (${task.taskId})`);
          this.tryStart({ ...stored, task: next });
          return;
        }
        // An agent there got its work done: the machine is fine again.
        this.closeBreaker(machineId, task);
        if (await this.isAnnounceOnlyTurn(task, threadRef, event)) {
          const decision = decideAnnounceOnly(this.announceContinues.get(task.taskId) ?? 0);
          if (decision.action === "continue") {
            this.announceContinues.set(task.taskId, decision.count);
            console.info(`announce-only turn continued (${task.taskId}, ${decision.count}/${MAX_ANNOUNCE_CONTINUES})`);
            this.tryStart({ task: { ...task, attempt: task.attempt + 1 }, pendingMessage: decision.message });
            return;
          }
          this.announceContinues.delete(task.taskId);
          await this.finish(stored, "done", decision.note, endCauseOf(event) ?? "completed", undefined);
          return;
        }
        this.announceContinues.delete(task.taskId);
        // It says it waits on a job that nothing armed will wake it for: it is told so at once, never left still.
        // An assigned reviewer owes a structured verdict, never an inferred continuation from prose.
        if (task.kind !== "review" && await this.isUnarmedWaitTurn(task, threadRef)) {
          const decision = decideUnarmedWait(this.waitContinues.get(task.taskId) ?? 0);
          if (decision.action === "continue") {
            this.waitContinues.set(task.taskId, decision.count);
            console.info(`unarmed wait continued (${task.taskId}, ${decision.count}/${MAX_UNARMED_WAIT_CONTINUES})`);
            this.tryStart({ task: { ...task, attempt: task.attempt + 1 }, pendingMessage: decision.message });
            return;
          }
          this.waitContinues.delete(task.taskId);
          await this.finish(stored, "done", decision.note, endCauseOf(event) ?? "completed", undefined);
          return;
        }
        this.waitContinues.delete(task.taskId);
        await this.finish(stored, "done", undefined, endCauseOf(event) ?? "completed", undefined);
        return;
      case "thread.usage_limited": {
        // M4 usage: parked, not failed. The usage layer sends "continue" at the reset.
        const parked = live ? this.ports.parkedOf(event) : undefined;
        if (parked) {
          slots(this.hub).release(task.taskId);
          this.put({
            task: { ...task, state: "idle", parked },
            ...(stored.pendingMessage !== undefined ? { pendingMessage: stored.pendingMessage } : {}),
          });
          if (resumed === "queued" || (event.seq <= this.applied && this.resumedLimit(event.seq) === "queued")) this.resumeUsage(task.taskId, event.seq);
        }
        return;
      }
      // A cancel interrupts the thread itself and has already ended the task.
      case "thread.failed":
      case "thread.interrupted":
        if (live) await this.died(stored, threadRef, event);
        return;
    }
  }

  /** Whether a completed turn made zero tool calls, armed no wait, asked no question, and made no PR/branch change. */
  private async isAnnounceOnlyTurn(task: Task, threadRef: ThreadRef, event: HubEvent): Promise<boolean> {
    const rawToolCalls = (event.data as Record<string, unknown> | undefined)?.toolCalls;
    const toolCalls = typeof rawToolCalls === "number" ? rawToolCalls : undefined;
    const watchingUntil = store(this.hub).threadGet(threadRef)?.thread.watchingUntil;
    const hasArmedWait =
      Boolean(openCiWaits(this.db).get(task.taskId)?.length) || (watchingUntil !== undefined && watchingUntil > this.nowIso()) || this.openHelpers(task).length > 0;
    // Review tasks always have `task.pr` set to the PR under review; only a writer's own PR or worktree changes count.
    let hasPrOrBranchChange = task.kind === "write" && (task.result?.prUrl ?? task.pr) !== undefined;
    if (!hasPrOrBranchChange && task.kind === "write" && toolCalls === 0) {
      const changes = await this.ports.changes(threadRef);
      if (changes?.paths.length) hasPrOrBranchChange = true;
    }
    return isAnnounceOnly({
      kind: task.kind,
      toolCalls,
      closedOrder: this.closedOrder(task) !== undefined,
      hasQuestion: this.askedAt(task.taskId) !== undefined,
      hasArmedWait,
      hasPrOrBranchChange,
    });
  }

  /** Whether the turn's last words say the agent waits on a job while nothing armed would wake it (./waiting.ts). */
  private async isUnarmedWaitTurn(task: Task, threadRef: ThreadRef): Promise<boolean> {
    const thread = this.tryDb(() => store(this.hub).threadGet(threadRef))?.thread;
    const text = thread?.latestMessageTail ?? "";
    const watchingUntil = thread?.watchingUntil;
    const hasArmedWait =
      Boolean(openCiWaits(this.db).get(task.taskId)?.length) || (watchingUntil !== undefined && watchingUntil > this.nowIso()) || this.openHelpers(task).length > 0;
    const base = { text, closedOrder: this.closedOrder(task) !== undefined, hasQuestion: this.askedAt(task.taskId) !== undefined, hasArmedWait };
    // The thread's steps are read only for a turn that says it waits with nothing else armed.
    if (!isUnarmedWait({ ...base, backgroundRunning: false })) return false;
    const backgroundRunning = this.ports.backgroundRunning ? await this.bounded(this.ports.backgroundRunning(threadRef, this.now())) : undefined;
    return isUnarmedWait({ ...base, backgroundRunning });
  }

  /**
   * Whether a thread event's run is older than the one the task is on: the task was continued and that run hasn't
   * shown up yet, or a newer run has started on the thread since. One that never shows up is given up on after a while.
   */
  private earlierRun(task: Task, event: HubEvent): boolean {
    const run = (event.data as Record<string, unknown> | undefined)?.runId;
    if (typeof run !== "string") return false;
    const now = this.now();
    let awaited = false;
    const sent = this.continuing.get(task.taskId);
    if (sent) {
      // Any run that starts now is the continued one or a later one.
      if (sent[0] !== run && event.type !== "thread.started" && now - sent[1] < CONTINUED_RUN_WAIT_MS) awaited = true;
      else this.continuing.delete(task.taskId);
    }
    const ends = event.type === "thread.completed" || event.type === "thread.failed" || event.type === "thread.interrupted" || event.type === "thread.usage_limited";
    const started = ends && task.threadRef ? this.ports.startedRun(task.threadRef) : undefined;
    const earlier = awaited || (started !== undefined && started !== run);
    if (earlier) console.info(`task event for an earlier run ignored (${task.taskId}, seq ${event.seq}, run ${run})`);
    return earlier;
  }

  private async follow(from: number, signal: AbortSignal): Promise<void> {
    let cursor = from;
    while (!signal.aborted) {
      let page: Awaited<ReturnType<ReturnType<typeof events>["wait"]>>;
      try {
        page = await events(this.hub).wait({ cursor, types: THREAD_EVENTS, timeoutSec: 300 }, signal);
      } catch (error) {
        console.warn("tasks: event wait failed:", error);
        await sleep(1000, signal);
        continue;
      }
      cursor = page.cursor;
      await this.readWholeReplies(page.events);
      for (const event of page.events) {
        await this.lock.with(() => this.apply(event));
        // An end that took no read leaves none behind.
        if (event.machineId !== undefined && event.threadId !== undefined) this.wholeReads.delete(threadKey({ machineId: event.machineId, threadId: event.threadId }));
      }
    }
  }

  private owned(caller: TaskCaller, taskId: TaskId): StoredTask {
    let stored: StoredTask | undefined;
    try {
      stored = TaskRecords.get(this.db, taskId);
    } catch (error) {
      throw storeError(error);
    }
    if (stored && sameProject(stored.task.projectRef, caller.projectRef)) return stored;
    throw leadError("not_found", `No task ${taskId} in this bot.`, "Call `agents`.");
  }

  /** The task as stored: running, queued with its reason, or failed if the node refused the launch. */
  async spawn(caller: TaskCaller, input: SpawnInput): Promise<Task> {
    return (await this.spawnNoted(caller, input)).task;
  }

  /**
   * `spawn`, with what a writer's duplicate check has to say, and the writers' changed paths it gathered. A writer that
   * repeats work in flight is refused.
   */
  async spawnNoted(caller: TaskCaller, input: SpawnInput, spawnKey?: string, missingSpawn?: ToolError): Promise<Spawned> {
    const r = caller.projectRef;
    const recent = () => spawnKey === undefined
      ? undefined
      : TaskRecords.recentSpawn(this.db, r, input.workstreamId, spawnKey, isoMs(this.now() - SPAWN_RETRY_MS));
    const existing = recent();
    if (existing) return { task: existing, reused: true };
    if (missingSpawn) throw missingSpawn;
    if (input.placement === "hosted") {
      throw leadError("invalid", "This self-hosted hub can't use fleetd's computers.", "Omit placement to use the workspace's own machines.");
    }
    // An archived project (W79) starts nothing: its directory is another project's repo now.
    let holder: { project: ProjectRef; repo: ProjectRepo } | undefined;
    let isArchived: boolean;
    try {
      holder = repos.holders(this.db, r)[0];
      isArchived = archived(this.db, r);
    } catch (error) {
      throw storeError(error);
    }
    if (holder) {
      throw leadError(
        "invalid",
        `This bot is archived: its directory is repo ${holder.repo.name} of bot ${holder.project.projectId} on ${holder.project.machineId}.`,
        "Write to that bot's lead instead; project_repo_remove takes the repo out of it and brings this bot back.",
      );
    }
    // Nor does one archived in the app: its lead takes no turn, even one that outlived its stop.
    if (isArchived) throw leadError("invalid", "This bot is archived: it starts no agents.", "Ask the person to bring it back in the app first.");
    // Binding may ask the node, and so does each writer's changed paths: both happen before the lock.
    const repo = await this.spawnRepo(r, input);
    const other = repo && !sameProject(repo.checkout, r) ? repo : undefined;
    let checked: [SpawnScope, Observed] | undefined;
    if (input.kind === "write") {
      const scope = await this.spawnScope(r, other);
      let observed: Observed = { paths: new Map(), unknown: new Set() };
      if (scope.kind === "bound") {
        try {
          observed = (await this.ports.work()?.observe(scope.scope, OBSERVE_TIMEOUT_MS)) ?? observed;
        } catch (error) {
          throw storeError(error);
        }
      }
      checked = [scope, observed];
    }
    await this.ports.refreshModels?.();
    const release = await this.lock.acquire();
    let stored: StoredTask;
    let partner: Task | undefined;
    let note: string | undefined;
    try {
      const concurrent = recent();
      if (concurrent) {
        release();
        return { task: concurrent, reused: true };
      }
      const ws = this.workstream(input.workstreamId);
      if (!ws || !sameProject(ws.projectRef, r)) {
        throw leadError("not_found", `No workstream ${input.workstreamId} in this bot.`, "Use a workstream id from your digest.");
      }
      if (ws.state !== "open") {
        throw leadError("invalid", `Workstream ${input.workstreamId} is ${ws.state}; tasks run only for open workstreams.`);
      }
      const chips = caller.chips ?? orderChips(this.hub, input.workstreamId);
      if (chips.length && !input.reviewProfile) {
        requireChip(chips, { model: input.model ?? "", ...(input.reasoning ? { effort: input.reasoning } : {}), ...(input.speed ? { speed: input.speed } : {}) }, "Agent");
      }
      const reviewers = input.reviewers && bindReviewers(chips, input.reviewers);
      // A writer whose PRs would open as a person who hasn't connected GitHub (D187).
      const github = this.ports.githubRefusal(r, input.workstreamId, input.kind, repo?.repoId);
      if (github) throw leadError("invalid", github[0], github[1]);
      if (input.reviewers !== undefined) {
        if (input.kind !== "write") throw leadError("invalid", "Set reviewers on a writer, not a reader or reviewer.");
        const models = offered(this.hub).filter(m => orderRefusal(this.hub.db, m.id, input.workstreamId) === undefined);
        const problem = reviewerError(input.reviewers, models);
        if (problem) throw leadError("invalid", problem, "Use available models and effort levels. Ask the person if a required reviewer can't run.");
      }
      let chip: ModelChip | undefined;
      let profile: string;
      try {
        profile = this.ports.spawnProfile(r, { ...input, chipBound: !!chips.length });
        if (chips.length) {
          const chosen = profiles(this.hub).chosen(profile);
          const speed = speedOf(chosen);
          chip = { model: chosen.model ?? "", effort: chosen.effort, ...(speed ? { speed } : {}) };
          requireChip(chips, chip, "Resolved agent");
        }
      } catch (error) {
        if (error instanceof ToolError) throw error;
        throw leadError("invalid", `Not spawned: ${(error as Error).message}.`, "Leave `model` and `reasoning` out for the bot's Agents pick, or name one of those.");
      }
      // Its starter has no account to run it on (Claude, or Google on Antigravity): refused now, in plain words, before
      // any agent waits.
      const claude = this.ports.claudeRefusal(r, input.workstreamId, profile);
      if (claude) throw leadError("invalid", claude[0], claude[1]);
      // No cap on open tasks: past the bot's max agents a spawn queues and starts by itself once a slot frees.
      const cap = slots(this.hub).agents(r).maxAgents;
      const plan = planSplit(input, input.split !== undefined && splitWork(this.db, r) && cap >= 2);
      let overridden: string[] = [];
      if (checked) {
        [note, overridden] = this.checkDuplicates(r, checked[0], checked[1], { ...input, prompt: plan.prompt, ...(plan.paths && { paths: plan.paths }) });
        if (plan.partner) {
          const [otherNote, otherOverrides] = this.checkDuplicates(r, checked[0], checked[1], { ...input, ...plan.partner });
          note = [note, otherNote].filter(Boolean).join(" ");
          overridden.push(...otherOverrides);
        }
      }
      // A broken policy file refuses the spawn now, not at its launch. An offline machine's file can't be read.
      const checkout = other?.checkout ?? r;
      try {
        await this.ports.policy(checkout);
      } catch (error) {
        if (!(error instanceof ToolError) || error.code !== "machine_offline") throw error;
      }
      const draft: Task = {
        taskId: "T0",
        projectRef: r,
        ...(repo ? { repoId: repo.repoId } : {}),
        workstreamId: input.workstreamId,
        title: input.title,
        kind: input.kind,
        prompt: plan.prompt,
        profile,
        ...(input.routine === true && !chip ? { routine: true } : {}),
        ...(input.helperOf !== undefined ? { helperOf: input.helperOf } : {}),
        ...(input.qa !== undefined ? { qa: input.qa } : {}),
        ...(input.screens !== undefined ? { screens: input.screens } : {}),
        ...(input.pr !== undefined ? { pr: input.pr } : {}),
        ...(plan.paths !== undefined ? { paths: plan.paths } : {}),
        ...(input.notDuplicateOf?.length ? { notDuplicateOf: input.notDuplicateOf } : {}),
        state: "queued",
        attempt: 1,
        createdAt: this.nowIso(),
      };
      let task: Task;
      try {
        const create = (lane: Task) => {
          const created = TaskRecords.create(this.db, lane, lane.integrationOwner ? undefined : spawnKey);
          if (chip) this.db.query("UPDATE tasks SET model_chip = ?, model_chips = ? WHERE n = ?")
            .run(JSON.stringify(chip), JSON.stringify(chips), Number(created.taskId.slice(1)));
          if (reviewers) {
            this.db.query("UPDATE tasks SET reviewers = ? WHERE n = ?").run(JSON.stringify(roster(reviewers)), Number(created.taskId.slice(1)));
          }
          return created;
        };
        task = this.db.transaction(() => {
          const created = create(draft);
          if (plan.partner) partner = create({ ...draft, ...plan.partner, integrationOwner: created.taskId });
          input.onReviewCreated?.(created.taskId);
          return created;
        })();
      } catch (error) {
        throw storeError(error);
      }
      if (overridden.length > 0) {
        console.info(
          `tasks: spawned over a possible duplicate (${task.taskId} in ${r.projectId} over ${overridden.join(", ")}: ${input.notDuplicateWhy ?? ""})`,
        );
      }
      stored = { task };
      if (plan.note) note = [plan.note, partner && `${partner.taskId} hands off to ${task.taskId}.`, note].filter(Boolean).join(" ");
    } catch (error) {
      release();
      throw error;
    }
    // The launch goes on off the lock: other calls and starts don't wait for this one's node.
    const task = await this.startNow(release, stored, partner);
    return { task, ...(note !== undefined ? { note } : {}), observed: checked?.[1] ?? { paths: new Map(), unknown: new Set() } };
  }

  /**
   * The repo and base for a writer's duplicate check: `other`'s as recorded, else the project's. The project's
   * unrecorded are read from its root, waiting at most BIND_WAIT_MS; a slow remote finishes in the background.
   */
  private async spawnScope(r: ProjectRef, other: ProjectRepo | undefined): Promise<SpawnScope> {
    const work = this.ports.work();
    let scope: WorkScope | undefined;
    try {
      scope = this.scopeFor(r, other);
    } catch (error) {
      throw storeError(error);
    }
    if (scope) return { kind: "bound", scope };
    if (other || !work) return { kind: "no_repo" };
    const key = projectKey(r);
    if (this.binding.has(key)) return { kind: "binding" };
    this.binding.add(key);
    // However the read ends, the project is free to be read again.
    const bound = work.bindFromRoot(r).then(
      (s) => ({ ok: s }) as const,
      (error) => {
        console.warn(`tasks: repo and base not read (${r.projectId}):`, error);
        return { error } as const;
      },
    );
    void bound.finally(() => this.binding.delete(key));
    const done = await within(BIND_WAIT_MS, bound);
    if (done === undefined) return { kind: "binding" };
    if ("error" in done) throw storeError(done.error);
    return done.ok ? { kind: "bound", scope: done.ok } : { kind: "no_repo" };
  }

  /** The work in flight a writer may overlap, read again from the store as it starts, for its prompt. */
  private elsewhereFor(task: Task): string[] {
    const work = this.ports.work();
    if (!work) return [];
    try {
      const r = task.projectRef;
      const scope = this.scopeFor(r, this.otherRepo(r, task.repoId));
      if (!scope) return [];
      const intent = work.matcher.intent(r, scope, task.title, task.prompt, task.pr, task.paths ?? []);
      return duplicates.forWriter(work.checkObserved(scope, intent, new Map()), task.taskId);
    } catch (error) {
      console.warn(`tasks: work elsewhere not read (${task.taskId}):`, error);
      return [];
    }
  }

  /**
   * The repo a new task works in (W79): `repo` by name, else the project's repo `pr` is in, else its own repo. A writer
   * works on a branch, so in a bot with no repo of its own (a folder fleetd made, its repos added after: Drift,
   * 2026-12-03) whose folder has no commit to branch from, as its node says, it works in the bot's one repo; of
   * several, it names one. A folder its node can't read leaves the one repo the likelier.
   */
  private async spawnRepo(r: ProjectRef, input: SpawnInput): Promise<ProjectRepo | undefined> {
    let all: ProjectRepo[];
    try {
      all = this.hub.db.transaction((c) => {
        repos.ensureOwn(c, r);
        return repos.of(c, r);
      });
    } catch (error) {
      throw storeError(error);
    }
    if (input.repo !== undefined) {
      const named = all.find((repo) => repo.name === input.repo);
      if (named) return named;
      if (all.length === 0) {
        throw leadError("not_found", `No repo ${input.repo} in this bot: it has none.`, "Leave repo out: the agent works in the bot's directory.");
      }
      throw leadError("not_found", `No repo ${input.repo} in this bot.`, `Use one of its repos: ${all.map((x) => x.name).join(", ")}.`);
    }
    const ofPr = input.pr !== undefined ? all.find((repo) => holdsPr(repo, input.pr as string)) : undefined;
    const found = ofPr ?? all.find((repo) => sameProject(repo.checkout, r));
    if (found || input.kind !== "write" || all.length === 0) return found;
    const bare = await this.folderBare(r);
    if (bare === false) return undefined;
    if (all.length === 1) return all[0];
    if (!bare) return undefined;
    throw leadError(
      "invalid",
      `This bot's own folder has no commit for a writer's branch, and it has ${all.length} repos: name the one this writer works in.`,
      `Call again with repo: one of ${all.map((x) => x.name).join(", ")}.`,
    );
  }

  /**
   * Whether the bot's own folder has no commit for a writer's branch to start from, as its node says (the launch's own
   * read): undefined when the node didn't say, offline or slow.
   */
  private async folderBare(r: ProjectRef): Promise<boolean | undefined> {
    const project = store(this.hub).projectGet(r);
    if (!project) return undefined;
    try {
      return (await this.ports.defaultBranch(r.machineId, project.workspaceRoot)) === undefined;
    } catch (error) {
      console.warn(`tasks: the bot's folder not read for a writer's repo (${r.projectId}):`, error);
      return undefined;
    }
  }

  /** The project's repos, oldest first; none when they can't be read. */
  reposOf(r: ProjectRef): ProjectRepo[] {
    try {
      return repos.of(this.db, r);
    } catch (error) {
      console.warn("tasks: repos not read:", error);
      return [];
    }
  }

  /** One of the project's other repos, the task's `repoId`: its files are in another checkout (W79). */
  private otherRepo(r: ProjectRef, repoId: RepoId | undefined): ProjectRepo | undefined {
    if (repoId === undefined) return undefined;
    try {
      const found = repos.get(this.db, repoId);
      return found && sameProject(found.project, r) && !sameProject(found.repo.checkout, r) ? found.repo : undefined;
    } catch (error) {
      console.warn(`tasks: repo not read (${repoId}):`, error);
      return undefined;
    }
  }

  /** The repo a task works in when it is one of the project's other repos; a repo the project no longer has fails it. */
  private repoOf(task: Task): ProjectRepo | undefined {
    if (task.repoId === undefined) return undefined;
    const found = repos.get(this.db, task.repoId);
    if (found && sameProject(found.project, task.projectRef)) {
      return sameProject(found.repo.checkout, task.projectRef) ? undefined : found.repo;
    }
    throw new StartError(false, `its repo ${task.repoId} was removed from the bot`);
  }

  /** The node checkout a task works in: its repo's, else the project's own directory. */
  private checkoutOf(task: Task): ProjectRef {
    const repo = this.repoOf(task);
    const r = task.projectRef;
    const leadRow = this.db
      .query<{ m: string }, [string, string]>(
        "SELECT coalesce(thread_machine, machine_id) AS m FROM leads WHERE machine_id = ? AND project_id = ?",
      )
      .get(r.machineId, r.projectId);
    const runMachine = leadRow?.m;
    if (runMachine && runMachine !== (repo?.checkout ?? r).machineId) {
      const repoName = repo && !sameProject(repo.checkout, r) ? repo.name : "";
      const ck = store(this.hub).checkoutGet(r, runMachine, repoName);
      if (ck) return { machineId: runMachine, projectId: ck.nodeProjectId };
    }
    return repo?.checkout ?? r;
  }

  /** The repo and base work lands on: `other`'s as recorded, else the project's. */
  private scopeFor(r: ProjectRef, other: ProjectRepo | undefined): WorkScope | undefined {
    const work = this.ports.work();
    if (!work) return undefined;
    return other ? work.scopeOfRepo(other.repoId) : work.scopeOf(r);
  }

  /** A writer against the work in flight: refused when it repeats some, else its note and what it overrode. */
  private checkDuplicates(r: ProjectRef, scope: SpawnScope, observed: Observed, input: SpawnInput): [string | undefined, string[]] {
    if (scope.kind === "no_repo") return [duplicates.UNBOUND, []];
    if (scope.kind === "binding") return [duplicates.BINDING, []];
    const work = this.ports.work();
    if (!work) return [duplicates.UNBOUND, []];
    let matches: ReturnType<typeof work.checkObserved>;
    try {
      const intent = work.matcher.intent(r, scope.scope, input.title, input.prompt, input.pr, input.paths ?? []);
      matches = work.checkObserved(scope.scope, intent, observed.paths);
    } catch (error) {
      throw storeError(error);
    }
    const passed = duplicates.judge(matches, input.notDuplicateOf, observed.unknown);
    return [passed.elsewhere.length > 0 ? `elsewhere: ${passed.elsewhere.join("; ")}` : undefined, passed.overridden];
  }

  hasSlot(taskId: TaskId): boolean {
    const board = slots(this.hub);
    board.catchUp();
    return board.placeOf(taskId) !== undefined;
  }

  /** Steers a running task; continues an ended one in the same thread, which re-takes its slot. */
  async message(caller: TaskCaller, taskId: TaskId, text: string, hold?: () => void, monitor?: { thread: ThreadRef; runId: string }): Promise<Task> {
    const release = await this.lockTask(taskId, true);
    let handedOver = false;
    try {
      const stored = this.owned(caller, taskId);
      const task = stored.task;
      if (monitor && (!sameThread(task.threadRef, monitor.thread) || task.state === "cancelled" || this.closedOrder(task))) return task;
      hold?.();
      const needsSlot = task.state === "running" && !this.hasSlot(taskId);
      switch (needsSlot ? "idle" : task.state) {
        case "cancelled":
          throw leadError("invalid", `${taskId} was cancelled.`, "Spawn a new task for the remaining work.");
        case "queued": {
          // A recovering task resumes now (once a node just back has settled), with the note and this.
          const next: Task = { ...task };
          const recovering = recovery.waiting(next.recovery, this.now());
          if (recovering && next.recovery) next.recovery = { ...next.recovery, nextAt: this.nowIso() };
          // Over the machine's breaker too.
          const held = this.held_(task);
          this.breakers.release(taskId);
          try {
            this.put(appendTurn({ ...stored, task: next }, text, monitor?.runId));
          } catch (error) {
            throw storeError(error);
          }
          if (recovering || held) {
            // An answer to its question goes with the resume.
            this.asking.delete(taskId);
            this.retryLater();
            return next;
          }
          // A paused agent held back for this answer can continue now, if a slot is free.
          if (this.asking.delete(taskId)) this.retryLater();
          return task;
        }
        case "running": {
          this.asking.delete(taskId);
          const thread = task.threadRef as ThreadRef;
          if (monitor || caller.by === CI_WAIT) {
            return this.queue({ task: { ...task, attempt: task.attempt + 1 }, pendingMessage: text, monitorRunId: monitor?.runId }, "stopping", TURN_END);
          }
          // It started while the steer waited on the lock. Bind its receipt to this send, not the previous start.
          const id = requestId(task, ["msg", crypto.randomUUID()]);
          const steer = hold ? this.ports.takeHeld(taskId, thread, id, text) : undefined;
          // A busy node may take a while to take it (the executor's `callPatient`): other tasks' calls go on.
          handedOver = true;
          release();
          try {
            if (steer) await this.ports.sendSteer(thread, text, id, steer);
            else await this.ports.send(thread, text, id);
          } catch (error) {
            throw portError(error).toToolError(thread.machineId);
          }
          return task;
        }
        default: {
          const closed = this.closedOrder(task);
          if (closed) throw leadError("invalid", closed[0], closed[1]);
          this.asking.delete(taskId);
          const next: Task = { ...task, attempt: task.attempt + 1 };
          // The lead continued it: a death like the last one is resumed again, within the same cap.
          if (next.recovery) {
            const { signature: _s, resumedAt: _r, ...kept } = next.recovery;
            next.recovery = kept as TaskRecovery;
          }
          // What other agents sent while it was ended goes first, in the order it came.
          const pending = appendTurn({ ...stored, task: next }, text, monitor?.runId);
          if (monitor) return this.queueWake(pending);
          handedOver = true;
          return await this.startNow(release, pending);
        }
      }
    } finally {
      if (!handedOver) release();
    }
  }

  /** The newest open ask's time is for display and wait guards only, never for choosing an answer. */
  askedAt(taskId: TaskId): number | undefined {
    return this.db.query<{ at: number | null }, [string]>("SELECT MAX(asked_ms) AS at FROM task_questions WHERE task_id = ?").get(taskId)?.at ?? undefined;
  }

  /** A lead can recover the question and its id even if the wake was interrupted. */
  questions(taskId: TaskId) {
    return this.db.query<{ questionId: string; question: string }, [string]>(
      "SELECT question_id AS questionId, question FROM pending_task_questions WHERE task_id = ? ORDER BY asked_ms, ask_order",
    ).all(taskId);
  }

  answered(taskId: TaskId, answerTo?: string, queuedMs?: number): void {
    const cutoff = answerTo === undefined ? queuedMs : this.db.query<{ asked_ms: number }, [string, string]>(
      "SELECT asked_ms FROM task_questions WHERE task_id = ? AND question_id = ?",
    ).get(taskId, answerTo)?.asked_ms;
    this.db.query("DELETE FROM task_questions WHERE task_id = ? AND (question_id = ? OR asked_ms < ?)")
      .run(taskId, answerTo ?? null, cutoff ?? null);
    if (this.askedAt(taskId) === undefined) this.asking.delete(taskId);
    this.reportsBack.add(taskId);
  }

  /** Keeps another agent's message for a task that isn't running, without starting it: its next run carries it,
   * whatever starts that run (a Monitor of its own, its wait_ci, its lead). One running again by now takes it at once. */
  async holdMessage(taskId: TaskId, text: string, hold?: () => void): Promise<void> {
    const release = await this.lockTask(taskId, true);
    let released = false;
    try {
      const stored = TaskRecords.get(this.db, taskId);
      if (!stored) return;
      hold?.();
      if (stored.task.state === "running" && stored.task.threadRef) {
        released = true;
        release();
        await this.deliver(stored.task, stored.task.threadRef, text);
        return;
      }
      this.put(appendTurn(stored, text));
    } finally {
      if (!released) release();
    }
  }

  /** A writer's helpers still at work, whose answers each wake it (tasks/helpers.ts). */
  openHelpers(writer: Task): Task[] {
    if (writer.kind !== "write") return [];
    const live = new Set<Task["state"]>(["queued", "running", "idle"]);
    return this.tryDb(() => this.list({ projectRef: writer.projectRef, workstreamId: writer.workstreamId, limit: 500 }))?.filter((x) => x.helperOf === writer.taskId && live.has(x.state)) ?? [];
  }

  /** What an ended task still waits on, which may wake it by itself: its wait_ci, a Monitor its claude keeps
   * armed or a helper still at work, besides its waits on the PR `except`. Undefined for one that isn't done, or waits on nothing. */
  waitingOn(taskId: TaskId, except?: string): string | undefined {
    const task = this.tryDb(() => TaskRecords.get(this.db, taskId)?.task);
    if (task?.state !== "done") return undefined;
    const ci = openCiWaits(this.db, except).get(taskId);
    if (ci?.length) return `wait_ci on ${ci.join(", ")}`;
    // Each of its helpers' answers wakes it (tasks/helpers.ts).
    const helpers = this.openHelpers(task);
    if (helpers.length > 0) return `${helpers.length === 1 ? "a helper" : "helpers"} (${helpers.map((x) => x.taskId).join(", ")})`;
    const monitor = this.tryDb(() => TaskRecords.monitorWait(this.db, numberOf(taskId), this.nowIso()));
    if (!monitor) return undefined;
    return monitor.watching.length > 0 ? `a Monitor (${monitor.watching.join(", ")})` : "a Monitor";
  }

  /** In how many ms a message wake for `taskId` would go, once one is due: what else is sent by then rides it. */
  wakeInMs(taskId: TaskId): number {
    const last = this.lastWake.get(taskId);
    return Math.max(this.wakeBatchMs, last === undefined ? 0 : last + this.wakeGapMs - this.now());
  }

  /** Whether a message wake is due for `taskId`. */
  wakeDue(taskId: TaskId): boolean {
    return this.wakesDue.has(taskId);
  }

  /** Another agent's message, held for a done task of an open order, wakes it (`wakeHeld`'s batch): one that still
   * waits (its wait_ci, a Monitor) says on what. A review that waits on nothing has filed its verdict, and isn't
   * woken; nor is a task that failed or was cancelled, or one of a closed order. Undefined: it isn't woken. */
  wakeForMessage(taskId: TaskId): { on?: string; inMs: number } | undefined {
    const task = this.tryDb(() => TaskRecords.get(this.db, taskId)?.task);
    if (task?.state !== "done" || this.closedOrder(task)) return undefined;
    const on = this.waitingOn(taskId);
    if (on === undefined && task.kind === "review") return undefined;
    this.wakeHeld(taskId);
    return { ...(on !== undefined ? { on } : {}), inMs: this.wakeInMs(taskId) };
  }

  private wakesAbortWired = false;

  /** Other agents' messages wait for a done task: one wake carries every one sent within `wakeBatchMs`, at most one per
   * `wakeGapMs`, so two agents can't wake each other faster than that. It continues the task in its own thread, as its
   * lead does, and touches no wait of its: its wait_ci stays open and its claude, with its Monitor, takes the turn. */
  wakeHeld(taskId: TaskId): void {
    if (this.wakesDue.has(taskId) || this.hub.shutdown.signal.aborted) return;
    if (!this.wakesAbortWired) {
      this.wakesAbortWired = true;
      this.hub.shutdown.signal.addEventListener(
        "abort",
        () => {
          for (const t of this.wakesDue.values()) clearTimeout(t);
          this.wakesDue.clear();
        },
        { once: true },
      );
    }
    const timer = setTimeout(() => {
      this.wakesDue.delete(taskId);
      spawnInBackground("a message wake", this.wakeNow(taskId));
    }, this.wakeInMs(taskId));
    this.wakesDue.set(taskId, timer);
  }

  private async wakeNow(taskId: TaskId): Promise<void> {
    const release = await this.lockTask(taskId);
    let handedOver = false;
    try {
      const stored = TaskRecords.get(this.db, taskId);
      // Started meanwhile (its wait fired, its lead continued it), it took the messages with that run.
      if (stored?.task.state !== "done" || stored.pendingMessage === undefined || this.closedOrder(stored.task)) return;
      const held = this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM steers WHERE task_id = ? AND held = 1 AND stage = 'queued'").get(taskId)?.n ?? 0;
      if (held === 0) return;
      const now = this.now();
      this.lastWake.set(taskId, now);
      if (this.lastWake.size > 256) {
        const cutoff = now - this.wakeGapMs;
        for (const [id, at] of this.lastWake) if (at < cutoff) this.lastWake.delete(id);
      }
      handedOver = true;
      await this.startNow(release, { task: { ...stored.task, attempt: stored.task.attempt + 1 }, pendingMessage: stored.pendingMessage });
    } catch (error) {
      console.warn(`message wake failed (${taskId}):`, error);
    } finally {
      if (!handedOver) release();
    }
  }

  /** A writer's files changed so far, as its node reads its worktree, for `agents` on one task. */
  async changing(task: Task, self = false): Promise<string | undefined> {
    const SHOWN = 30;
    if (task.kind !== "write" || !task.threadRef) return undefined;
    const detail = self && splitWork(this.db, task.projectRef);
    const changes = await within(OBSERVE_TIMEOUT_MS, this.ports.changes(task.threadRef, detail));
    if (self && task.integrationOwner) {
      const owner = this.get(task.integrationOwner);
      const theirs = changes && owner?.threadRef && await within(OBSERVE_TIMEOUT_MS, this.ports.changes(owner.threadRef));
      const stop = splitFallback(task, changes?.paths ?? [], owner, theirs?.paths);
      if (stop) return stop;
    }
    if (!changes) return detail ? "Overlap check unavailable; carry on." : undefined;
    const paths = changes.paths;
    const id = task.taskId;
    if (paths.length === 0) return `${id} has changed no files yet.`;
    const note = detail && await awareness(this.hub, task, changes, (order) => this.workstream(order), async (peer) =>
      peer.threadRef && within(OBSERVE_TIMEOUT_MS, this.ports.changes(peer.threadRef, true)),
    ).catch(() => "Overlap check unavailable; carry on.");
    const more = paths.length > SHOWN ? `, +${paths.length - SHOWN} more` : "";
    return `${note ? `${note}\n` : ""}${id} changes: ${paths.slice(0, SHOWN).join(", ")}${more}.`;
  }

  /** Removes `text` from a task's pending message (a withdrawn steer); false once that run went out. */
  async takeBack(taskId: TaskId, text: string): Promise<boolean> {
    const release = await this.lockTask(taskId);
    try {
      const stored = TaskRecords.get(this.db, taskId);
      if (stored?.pendingMessage === undefined) return false;
      const turns = pendingTurns(stored);
      const ours = text.split("\n\n");
      for (const [index, turn] of turns.entries()) {
        if (turn.monitorRunId) continue;
        const parts = turn.text.split("\n\n");
        const at = parts.findIndex((_, offset) => ours.every((part, pos) => parts[offset + pos] === part));
        if (at < 0) continue;
        parts.splice(at, ours.length);
        if (parts.length) turn.text = parts.join("\n\n");
        else turns.splice(index, 1);
        this.put(withTurns(stored.task, turns));
        return true;
      }
      return false;
    } catch (error) {
      throw storeError(error);
    } finally {
      release();
    }
  }

  /** Interrupts a running task and releases its slot. */
  async cancel(caller: TaskCaller, taskId: TaskId, reason?: string): Promise<Task> {
    return (await this.stop(caller, taskId, reason)).task;
  }

  async stop(caller: TaskCaller, taskId: TaskId, reason?: string): Promise<{ task: Task; said?: string }> {
    const release = await this.lockTask(taskId);
    let task: Task;
    let next: Task;
    try {
      task = this.owned(caller, taskId).task;
      if (task.state === "cancelled") return { task };
      if (task.state === "failed") throw leadError("invalid", `${taskId} already ended (${task.state}); there is nothing to cancel.`);
      const monitor = task.state === "done" && task.threadRef && (this.hasSlot(taskId) || TaskRecords.monitorWait(this.db, numberOf(taskId), ""));
      const dropped = task.state === "done" && this.tryDb(() => this.db.query("DELETE FROM ci_waits WHERE task_id = ?").run(taskId).changes);
      // The slot goes only once the agent's claude has exited: a cancel the node could not carry out leaves the task
      // as it was, still holding it, and says so.
      if ((task.state === "running" || task.state === "idle" || task.queuedReason === TURN_END || monitor) && task.threadRef) {
        try {
          await this.ports.stop(task.threadRef);
        } catch (error) {
          const e = portError(error);
          console.warn(`task cancel: stop failed (${taskId}):`, e.message);
          const why = e.offline ? `machine ${task.threadRef.machineId} has no live node link` : e.message;
          const kept = monitor ? `${dropped ? "its wait_ci is dropped, but " : ""}its Monitor may still wake it` : "it keeps running and keeps its slot";
          throw leadError("failed", `${taskId} could not be stopped (${why}); ${kept}.`, "Call stop_agent again shortly.");
        }
      }
      const finished = task.state === "done" ? task.result : undefined;
      const at = finished?.at ?? this.nowIso();
      const result: TaskResult = {
        ...finished,
        status: "cancelled",
        tail: tailOf(reason ?? finished?.tail ?? `Cancelled by ${caller.by}.`, TAIL_MAX),
        ...(task.branch !== undefined ? { branch: task.branch } : {}),
        endCause: "requested",
        at,
      };
      const { queuedReason: _q, ...rest } = task;
      next = { ...rest, state: "cancelled", result, endedAt: at };
      // A stopped writer's files and commits too, before its stop is said.
      if (task.state !== "done" && task.kind === "write" && task.threadRef) {
        const paths = (await within(OBSERVE_TIMEOUT_MS, this.ports.changes(task.threadRef)))?.paths;
        next = { ...next, result: { ...result, ...(await this.readWork(next, task.threadRef, paths)) } };
      }
      try {
        this.put({ task: next });
        if (task.state === "queued") cancelHeld(this.hub, taskId);
        this.releaseAll(task);
        this.reportsBack.delete(task.taskId);
        this.quietEnds.delete(task.taskId);
        this.emit(next, "task.cancelled", `${taskId} cancelled: ${task.title}`);
      } catch (error) {
        throw storeError(error);
      }
      if (task.state === "done") {
        clearTimeout(this.wakesDue.get(taskId));
        this.wakesDue.delete(taskId);
        return { task: next, said: `${taskId} is stopped for good. Messages and waits can't wake it again.` };
      }
      // A helper's writer may have ended its turn to wait for it: it is told no answer comes.
      if (next.helperOf !== undefined) this.answerWriter(next, next.result ?? result);
      spawnInBackground(`what ${taskId} did`, this.keep(next));
      if (task.kind !== "write") this.removeWorktree(next);
      await this.retryQueue();
    } finally {
      release();
    }
    return { task: next };
  }

  /** A writer's PR merged: its worktree goes, unless its agent is still at work or something of its own will continue
   * it: a wait_ci (often this very merge's), or an ask_lead question not answered yet (a Monitor's the node refuses
   * for). The worktree, and the scratch dir that goes with it, are where it goes on. Such a task's worktree goes at
   * its next PR's merge, else with the nightly sweep's, `policy.worktree_days` after it ends. */
  private merged(event: HubEvent): void {
    const taskId = (event.data as Record<string, unknown> | undefined)?.taskId;
    if (typeof taskId !== "string" || !/^T[1-9][0-9]*$/.test(taskId)) return;
    const task = this.get(taskId);
    if (!task || task.kind !== "write" || (task.state !== "done" && task.state !== "failed")) return;
    if (this.askedAt(taskId) !== undefined || openCiWaits(this.db).has(taskId)) return;
    this.removeWorktree(task, true);
  }

  /** Has the node close an ended task's agent, off the lock, unless it may still go on by itself (the node decides):
   * an agent in a hosted box otherwise keeps it running until the idle reap. One it can't reach closes then anyway. */
  private stopIdle(task: Task): void {
    const thread = task.threadRef;
    if (!thread) return;
    if (!this.canRelease(task.taskId)) return;
    spawnInBackground(
      "closing an ended task's agent",
      this.ports.stopIdle(thread).catch((error) => console.warn(`ended task's agent not closed (${task.taskId}):`, portError(error).message)),
    );
  }

  canRelease(taskId: TaskId): boolean {
    return !this.wakeDue(taskId) && TaskRecords.endedSince(this.db, "", this.nowIso(), taskId).length === 1 && !this.db.query(
      "SELECT 1 FROM requests WHERE state IN ('open', 'approved') AND json_extract(data, '$.taskGated.taskId') = ? LIMIT 1",
    ).get(taskId);
  }

  /** Whether a done writer's PR is still on its way in, or still being looked up or read for the train: red CI, a
   * conflict or a finding brings its agent back. A merge (`merged`) doesn't wait for that lookup. */
  private prComing(task: Task, merged: boolean): boolean {
    if (task.kind !== "write" || task.state !== "done" || this.closedOrder(task)) return false;
    if ((!merged && TaskRecords.prLookupPending(this.db, task.taskId)) || (task.result?.prUrl !== undefined && this.ports.prEntering?.(task.result.prUrl))) return true;
    return !!this.db.query(`SELECT 1 FROM changes WHERE state NOT IN ('merged', 'refused', 'abandoned')
      AND (json_extract(data, '$.taskId') = ?1 OR lower(json_extract(data, '$.prUrl')) IN (lower(?2), lower(?3))) LIMIT 1`).get(task.taskId, task.pr ?? null, task.result?.prUrl ?? null);
  }

  async reconcileStorage(machineId: MachineId, owners: unknown[]): Promise<void> {
    const pending = this.storageQueue.get(machineId);
    const queue = pending ?? new Set<string>();
    for (const id of owners.slice(0, 32)) {
      if (typeof id === "string" && TaskRecords.byThread(this.db, { machineId, threadId: id })) queue.add(id);
    }
    if (pending) return;
    this.storageQueue.set(machineId, queue);
    try {
      for (const threadId of queue) {
        const thread = { machineId, threadId };
        try {
          const task = TaskRecords.byThread(this.db, thread)?.task;
          if (task) await this.removeEndedWorktree(task, thread);
        } catch (error) {
          console.info(`Storage kept ${threadId}: ${portError(error).message}`);
        } finally {
          queue.delete(threadId);
        }
      }
    } finally {
      this.storageQueue.delete(machineId);
    }
  }

  /** Has the node stop a task's agent and delete its worktree, off the lock; one it can't is left for the nightly sweep. */
  private removeWorktree(task: Task, merged = false): void {
    spawnInBackground(
      "a worktree removal",
      this.removeEndedWorktree(task, task.threadRef, merged).catch((error) => console.warn(`worktree not removed (${task.taskId}):`, error)),
    );
  }

  pendingMacRemoval(machine: MachineId): (() => void) | undefined {
    return this.macRemovals.get(machine);
  }

  reserveRemoval(taskId: TaskId, mac?: MachineId): (() => void) | undefined {
    if (this.starting.has(taskId) || this.removing.has(taskId)) return undefined;
    if (mac !== undefined) {
      if (this.macRemovals.has(mac)) return undefined;
      this.db.query("INSERT INTO mac_removals (machine_id, task_id) VALUES (?, ?)").run(mac, taskId);
    }
    return this.holdRemoval(taskId, mac);
  }

  private holdRemoval(taskId: TaskId, mac?: MachineId): () => void {
    this.removing.add(taskId);
    const release = () => {
      if (mac !== undefined) {
        if (this.macRemovals.get(mac) !== release) return;
        this.db.query("DELETE FROM mac_removals WHERE machine_id = ? AND task_id = ?").run(mac, taskId);
        this.macRemovals.delete(mac);
      }
      this.removing.delete(taskId);
      if (this.tryDb(() => this.get(taskId))?.state === "queued") this.retryLater();
    };
    if (mac !== undefined) this.macRemovals.set(mac, release);
    return release;
  }

  async removeEndedWorktree(task: Task, thread = task.threadRef, merged = false): Promise<boolean> {
    const { taskId } = task;
    const current = this.get(taskId);
    if (!current?.threadRef || !thread || !this.canRelease(taskId)) return false;
    const previous = !sameThread(current.threadRef, thread);
    if (previous && !current.previousThreads?.some((old) => sameThread(old, thread))) return false;
    if (current.state !== task.state || current.attempt !== task.attempt || current.endedAt !== task.endedAt) return false;
    if (!previous && this.prComing(current, merged)) return false;
    const release = this.reserveRemoval(taskId);
    if (!release) return false;
    try {
      if (previous) {
        await this.ports.removeWorktree(thread, true);
        return true;
      }
      slots(this.hub).release(taskId);
      await this.ports.removeWorktree(current.threadRef);
      try {
        TaskRecords.setWorktree(this.db, taskId, "removed");
        if (current.kind === "write") await approvals(this.hub).closeTaskCommands(current.projectRef, current.workstreamId, taskId);
      } catch (error) {
        console.warn(`worktree removal not recorded (${taskId}):`, error);
      }
      return true;
    } finally {
      slots(this.hub).invalidateCheckout(thread);
      release();
    }
  }

  get(taskId: TaskId): Task | undefined {
    return TaskRecords.get(this.db, taskId)?.task;
  }

  /** The task's whole final result, when its `result.tail` cuts it. */
  fullResult(taskId: TaskId): string | undefined {
    return TaskRecords.fullResult(this.db, taskId);
  }

  /** The task whose agent runs in `thread`, if one does. */
  taskOfThread(thread: ThreadRef): Task | undefined {
    return TaskRecords.byThread(this.db, thread)?.task;
  }

  /** A task's agent asks its lead (`ask_lead`): the lead is woken with the question; `message_agent` answers. */
  askLead(taskId: TaskId, question: string): { taskId: TaskId; questionId: string } {
    let task: Task | undefined;
    try {
      task = this.get(taskId);
    } catch (error) {
      throw storeError(error);
    }
    if (!task) throw leadError("not_found", `No task ${taskId}.`);
    const questionId = crypto.randomUUID();
    this.db.query("INSERT INTO task_questions (task_id, question_id, asked_ms, question) VALUES (?, ?, ?, ?)").run(taskId, questionId, this.now(), question);
    this.asking.add(taskId);
    this.ports.wake(task.projectRef, "task_waiting", taskWaitingLines(taskId, task.title, question, questionId), undefined, task.workstreamId, { taskId, questionId });
    return { taskId, questionId };
  }

  /** A task's agent reads its workstream's brief (`brief_read`), whole. */
  briefRead(taskId: TaskId): Record<string, unknown> {
    let task: Task | undefined;
    try {
      task = this.get(taskId);
    } catch (error) {
      throw storeError(error);
    }
    if (!task) throw leadError("not_found", `No task ${taskId}.`);
    const w = this.workstream(task.workstreamId);
    if (!w) throw leadError("not_found", `No workstream ${task.workstreamId}.`);
    return {
      workstreamId: w.workstreamId,
      title: w.title,
      ...(w.brief ? { brief: agentBrief(w.brief) } : { next: "Your workstream has no brief yet: your task message is all there is." }),
    };
  }

  /** Newest first. */
  list(filter: TaskFilter): Task[] {
    return TaskRecords.list(this.db, filter);
  }

  // --- what leads read from tasks (leads' TasksHook) ---

  /** Where each of the machine's projects last started a worktree, for the doctor. */
  latestBases(machineId: string): [ProjectRef, WorktreeBase][] {
    return this.tryDb(() => TaskRecords.latestBases(this.db, machineId)) ?? [];
  }

  /** A line per task; the agents line is `agents`, at the top of the state block. */
  digestLines(r: ProjectRef, since: string | undefined, limit: number): string[] {
    const offline = this.offlineSince();
    const openWaits = openCiWaits(this.db);
    const now = this.nowIso();
    const monitors = this.tryDb(() => TaskRecords.monitorWaits(this.db, r, now)) ?? new Map();
    const tasks = this.tryDb(() => TaskRecords.forDigest(this.db, r, since, limit, now));
    if (!tasks) return [];
    // Other agents' messages an ended agent reads only if its lead continues it.
    const unread = this.tryDb(() => unreadLines(this.hub.db, r, this.now())) ?? [];
    return [...taskDigestLines(tasks, since, now, (m) => offline.get(m), (t) => openWaits.get(t) ?? [], (t) => monitors.get(t)), ...unread];
  }

  /** Every offline machine, with when its offline spell started. */
  private offlineMachines(): [MachineId, string][] {
    try {
      return store(this.hub)
        .machinesList()
        .filter((m) => m.status === "offline")
        .map((m) => [m.machineId, m.lastSeenAt]);
    } catch (error) {
      console.warn("tasks: machines not read:", error);
      return [];
    }
  }

  /** Offline machines by id, with the `HH:MM` their spell started at. */
  private offlineSince(): Map<string, string> {
    return new Map(this.offlineMachines().map(([m, since]) => [m, since.length >= 16 ? since.slice(11, 16) : since]));
  }

  /**
   * The sweep's check: a running task whose machine has been offline for `recovery.UNREACHABLE_MS` gets one quiet line
   * to its lead per offline spell. It keeps its slot and resumes when the machine is back.
   */
  unreachable(): void {
    const now = this.now();
    const offline = this.offlineMachines();
    // A spell that ended is forgotten, so the next one is told again.
    for (const [taskId, [machine, since]] of this.unreachableTold) {
      if (!offline.some(([m, s]) => m === machine && s === since)) this.unreachableTold.delete(taskId);
    }
    for (const [machine, since] of offline) {
      const at = parseMs(since);
      if (at === undefined) continue;
      const away = now - at;
      if (away < recovery.UNREACHABLE_MS) continue;
      for (const task of TaskRecords.runningOn(this.db, machine)) {
        if (this.unreachableTold.has(task.taskId)) continue;
        this.unreachableTold.set(task.taskId, [machine, since]);
        this.ports.wake(task.projectRef, "recovery", taskUnreachableLines(task, Math.trunc(away / 60_000)), undefined, task.workstreamId);
      }
    }
  }

  /** Tells each agent running on `machine` that git there can't reach GitHub now, or (`reached`) that it can again. */
  async githubReach(machine: MachineId, reached: boolean): Promise<void> {
    const [text, part] = reached ? [GITHUB_BACK, "github-back"] : [GITHUB_DOWN, "github-down"];
    const at = String(this.now());
    // All at once, each waiting at most 15 s: a notice is best-effort, and the landing pass awaits them.
    await Promise.all(
      TaskRecords.runningOn(this.db, machine).map(async (task) => {
        const thread = task.threadRef;
        if (!thread || thread.machineId !== machine || gitTools(this.reposOf(task.projectRef), task)) return;
        try {
          await this.ports.sendBrief(thread, text, requestId(task, [part, at]));
        } catch (error) {
          console.warn(`the GitHub notice not delivered (${task.taskId}):`, error);
        }
      }),
    );
  }

  /** A task waiting for a slot, as its spawn answers. */
  queuedNext(task: Task): string | undefined {
    if (task.state !== "queued") return undefined;
    const position = slots(this.hub).position(task.taskId);
    if (position === undefined || task.queuedReason === undefined) return undefined;
    return `queued: ${task.queuedReason}, starts when a slot frees, position ${position}. fleetd starts it by itself; don't spawn it again.`;
  }

  /** The project's other writers that have started, with the first files each changed so far, for a writer's spawn. */
  async alsoWriting(task: Task, observed: Observed): Promise<string | undefined> {
    if (task.kind !== "write") return undefined;
    const others = (["running", "idle"] as TaskState[])
      .flatMap((state) => this.tryDb(() => this.list({ projectRef: task.projectRef, state, limit: ALSO_WRITING_MAX })) ?? [])
      .filter((t) => t.kind === "write" && t.taskId !== task.taskId && t.repoId === task.repoId)
      .slice(0, ALSO_WRITING_MAX);
    if (others.length === 0) return undefined;
    // Undefined: its node didn't say, or not within OBSERVE_TIMEOUT_MS.
    const changes = await Promise.all(
      others.map(async (t) => {
        const known = observed.paths.get(t.taskId);
        if (known) return known;
        if (observed.unknown.has(t.taskId)) return undefined;
        if (!t.threadRef) return [];
        return (await within(OBSERVE_TIMEOUT_MS, this.ports.changes(t.threadRef)))?.paths;
      }),
    );
    const lines = others.map((t, i) => {
      const p = changes[i];
      const paths =
        p === undefined
          ? "changes unknown"
          : p.length === 0
            ? "no changes yet"
            : p.length > ALSO_WRITING_PATHS
              ? `${p.slice(0, ALSO_WRITING_PATHS).join(", ")}, +${p.length - ALSO_WRITING_PATHS} more`
              : p.join(", ");
      return `${t.taskId} ${t.title} (${paths})`;
    });
    return `also writing: ${lines.join("; ")}`;
  }

  /** The project's agents against its max agents, from the slot board. */
  agents(r: ProjectRef): { running: number; cap: number; queued: number; source: string; idleSinceMs: number; idleMinutes: number } {
    const a = slots(this.hub).agents(r);
    const source =
      a.source.kind === "project"
        ? "max agents set"
        : a.source.kind === "fleet"
          ? "fleet cap set"
          : a.source.kind === "machine"
            ? "machine cap set"
            : `auto: ${a.source.why}`;
    return {
      running: a.running,
      cap: a.maxAgents,
      queued: a.queued,
      source,
      idleSinceMs: a.movedMs,
      idleMinutes: Math.trunc(Math.max(this.now() - a.movedMs, 0) / 60_000),
    };
  }

  live(r: ProjectRef | undefined): { taskId: TaskId; projectRef: ProjectRef }[] {
    return LIVE_TASKS.flatMap((state) =>
      (this.tryDb(() => this.list({ ...(r ? { projectRef: r } : {}), state, limit: SCAN_LIMIT })) ?? []).map((t) => ({
        taskId: t.taskId,
        projectRef: t.projectRef,
      })),
    );
  }

  /** The workstream's live tasks in the project, oldest first. */
  liveIn(r: ProjectRef, workstreamId: WorkstreamId): TaskId[] {
    return (this.tryDb(() => this.list({ projectRef: r, workstreamId, limit: SCAN_LIMIT })) ?? [])
      .filter((t) => LIVE_TASKS.includes(t.state))
      .map((t) => t.taskId)
      .reverse();
  }

  /**
   * Why an ended task can't run again: its order is closed, and its variables (its GitHub token among them) went with
   * it, so it would run on the token its claude started with, which GitHub has ended by then. The line and its fix;
   * undefined while its order is open.
   */
  closedOrder(task: Task): [string, string] | undefined {
    const w = this.workstream(task.workstreamId);
    if (!w || w.state === "open") return undefined;
    return [
      `${task.taskId} can't go on: its order ${task.workstreamId} is ${w.state}, and its variables (its GitHub token among them) went with it.`,
      // The lead says so in plain words before it spawns (decision M): a new agent, not the old one picked up again.
      "Tell the person in one plain line that you'll start a new agent for it, since a finished agent in a closed order can't be picked up again, then spawn it in an open order with a short handoff of what the old one did.",
    ];
  }

  /** Stops a previous thread that was superseded by a move or fresh restart, marking it superseded on its node. */
  private async stopSupersededThread(thread: ThreadRef): Promise<void> {
    await this.ports.stop(thread, { superseded: true }).catch((error) => {
      const e = portError(error);
      if (!e.gone && !e.offline) console.warn(`stale thread not stopped (${thread.machineId}/${thread.threadId}):`, e.message);
    });
  }

  /**
   * Stops any earlier threads on `machineId` whose tasks have since moved to a newer thread (e.g. on another machine),
   * so a reconnecting machine never lets an orphan thread act or push alongside the task's current thread.
   */
  async stopStaleThreadsOn(machineId: MachineId): Promise<void> {
    const moved = this.tryDb(() => TaskRecords.staleThreadTasksOn(this.db, machineId)) ?? [];
    await Promise.all(recovery.staleThreadsOn(moved, machineId).map((thread) => this.stopSupersededThread(thread)));
  }

  /**
   * The order closed: its ended tasks go on no more. Their wait_ci waits are dropped, and their agents' claude is
   * closed, a Monitor of theirs with it. The ids of those whose waits were dropped, oldest first.
   */
  endFor(r: ProjectRef, workstreamId: WorkstreamId): TaskId[] {
    const ended = (this.tryDb(() => this.list({ projectRef: r, workstreamId, limit: SCAN_LIMIT })) ?? [])
      .filter((t) => t.state === "done" || t.state === "failed")
      .reverse();
    const waited: TaskId[] = [];
    for (const task of ended) {
      const dropped = this.tryDb(() => this.db.query("DELETE FROM ci_waits WHERE task_id = ?").run(task.taskId).changes) ?? 0;
      if (dropped > 0) waited.push(task.taskId);
      const thread = task.threadRef;
      if (!thread) continue;
      spawnInBackground(
        "closing a closed order's ended agent",
        this.ports.stop(thread).catch((error) => {
          // One its node no longer knows is closed already.
          const e = portError(error);
          if (!e.gone) console.warn(`closed order's ended agent not closed (${task.taskId}):`, e.message);
        }),
      );
    }
    return waited;
  }

  /** `cancel({ projectRef, by: "hub" }, taskId, reason)` for a removed project, errors ignored. */
  async cancelForRemoval(r: ProjectRef, taskId: TaskId, reason: string): Promise<void> {
    try {
      await this.cancel({ projectRef: r, by: "hub" }, taskId, reason);
    } catch {}
  }

  // --- cap.rs: pausing the agents above a lowered max ---

  /**
   * Tells each running writer or reader above `maxAgents` to push its work and end its turn, and queues it with a
   * resume message. One the node can't reach, or one waiting on its lead's answer, keeps running.
   */
  async pauseExtras(r: ProjectRef, maxAgents: number): Promise<TaskId[]> {
    // Starts in flight are recorded first, so a task one starts is paused as it runs.
    const release = await this.lockSettled();
    try {
      const paused: TaskId[] = [];
      for (const holder of slots(this.hub).extras(r)) {
        const stored = this.tryDb(() => TaskRecords.get(this.db, holder));
        if (!stored) continue;
        const task = stored.task;
        const thread = task.state === "running" ? task.threadRef : undefined;
        if (!thread || this.asking.has(task.taskId)) continue;
        const set = prompts(this.hub.db).forThread(thread.machineId, thread.threadId);
        const pause = set.render("task.pause", { maxAgents });
        try {
          // Under the tasks lock: a busy node holds it up 15 s at most, not two minutes.
          await this.ports.sendBrief(thread, pause, requestId(task, ["pause", String(task.attempt)]));
        } catch (error) {
          console.warn(`pause not delivered; the agent keeps running (${holder}):`, error);
          continue;
        }
        try {
          this.queue({ task: { ...task, attempt: task.attempt + 1 }, pendingMessage: set.render("task.resume", {}) }, "paused", pausedReasonOf(maxAgents));
          paused.push(task.taskId);
        } catch (error) {
          console.warn(`paused agent not queued (${holder}):`, error);
        }
      }
      return paused;
    } finally {
      release();
    }
  }

  // --- sweep.rs: the sweep's check and the machine breaker ---

  /** The sweep's check: the breakers' quiet spells, orphaned tasks, and sessions nobody owns. */
  async sweep(): Promise<void> {
    await this.lock.with(async () => {
      // Events appended but not yet applied aren't orphans: apply them first.
      await this.catchUp();
      await this.retryQueue();
      const now = this.now();
      let failed: unknown;
      try {
        await this.reconcile(now);
      } catch (error) {
        failed = error;
      }
      this.unownedSessions(now);
      if (failed) throw failed;
    });
  }

  private async reconcile(now: number): Promise<void> {
    for (const task of this.list({ state: "running", limit: 10_000 })) {
      const thread = task.threadRef;
      if (!thread) continue;
      // Unreachable is not dead: it waits for its node. One whose start is with the node is recorded once it answers.
      if (!this.ports.isConnected(thread.machineId) || this.continuing.has(task.taskId) || this.starting.has(task.taskId)) continue;
      const row = store(this.hub).threadGet(thread);
      const known = row && !row.thread.stale ? row : undefined;
      if (known && (known.thread.status === "running" || known.thread.status === "waiting" || known.thread.status === "idle")) continue;
      const last = this.lastEventMs(thread);
      if (last !== undefined && now - last < ORPHAN_MS) continue;
      const stored = TaskRecords.get(this.db, task.taskId);
      if (!stored) continue;
      if (known) {
        const event = this.endEvent(thread, known.lastRunId) ?? syntheticEnd(task, thread, known, now);
        console.warn(`sweep: a running task's end was never applied; applying it now (${task.taskId}, ${event.type})`);
        await this.onThreadEvent(event);
      } else {
        const machine = thread.machineId;
        console.warn(`sweep: a running task's node has no session for it (${task.taskId} on ${machine})`);
        await this.finish(
          stored,
          "failed",
          `[session_lost] the node on ${machine} has no session for this agent any more`,
          undefined,
          "its node no longer has its session, so it can't be resumed in it",
        );
      }
    }
  }

  /** When the hub last logged anything about the thread. */
  private lastEventMs(thread: ThreadRef): number | undefined {
    const row = this.db
      .query<{ at: number | null }, [string, string]>("SELECT MAX(created_ms) AS at FROM events WHERE machine_id = ? AND json_extract(data, '$.threadId') = ?")
      .get(thread.machineId, thread.threadId);
    return row?.at ?? undefined;
  }

  /** The first end the hub logged for the thread's run `run`. */
  private endEvent(thread: ThreadRef, run: string | undefined): HubEvent | undefined {
    if (run === undefined) return undefined;
    const row = this.db
      .query<{ seq: number; data: string }, [string, string, string]>(
        `SELECT seq, data FROM events
         WHERE ${THREAD_END_TYPES_SQL} AND machine_id = ?1
           AND json_extract(data, '$.threadId') = ?2 AND json_extract(data, '$.data.runId') = ?3
         ORDER BY seq LIMIT 1`,
      )
      .get(thread.machineId, thread.threadId, run);
    return row ? storedEvent(row.seq, row.data) : undefined;
  }

  /** Reports each running session on a linked node that no task or lead owns, once it was so for ORPHAN_MS. */
  private unownedSessions(now: number): void {
    const seen = new Set<string>();
    for (const thread of store(this.hub).threadsRunning()) {
      const r: ThreadRef = { machineId: thread.machineId, threadId: thread.threadId };
      if (!this.ports.isConnected(r.machineId) || this.ownedThread(r)) continue;
      const key = threadKey(r);
      seen.add(key);
      const entry = this.unowned.get(key) ?? [r, now, false];
      const due = !entry[2] && now - entry[1] >= ORPHAN_MS;
      this.unowned.set(key, [r, entry[1], entry[2] || due]);
      if (!due) continue;
      console.warn(`sweep: a session nobody owns (${r.machineId}/${r.threadId})`);
      events(this.hub).append({
        at: isoMs(now),
        type: "thread.orphaned",
        machineId: r.machineId,
        projectId: thread.projectId,
        threadId: r.threadId,
        summary: renderSummary(`${r.machineId} runs "${thread.title}", a Claude session that belongs to no agent or lead of this workspace`),
        data: { title: thread.title, since: isoMs(entry[1]) },
        attention: "loud",
      });
    }
    for (const key of this.unowned.keys()) if (!seen.has(key)) this.unowned.delete(key);
  }

  /** Whether a task, a lead, a memory refresh or tidy, a memory import, an approval check or a watcher's look runs in the thread. */
  private ownedThread(r: ThreadRef): boolean {
    if (TaskRecords.byThread(this.db, r)) return true;
    const row = this.db
      .query<{ owned: number }, [string, string]>(
        `SELECT (EXISTS (SELECT 1 FROM leads WHERE coalesce(thread_machine, machine_id) = ?1 AND thread_id = ?2)
           OR EXISTS (SELECT 1 FROM memory_refreshes WHERE machine_id = ?1 AND thread_id = ?2)
           OR EXISTS (SELECT 1 FROM memory_tidies WHERE host_machine = ?1 AND thread_id = ?2)
           OR EXISTS (SELECT 1 FROM memory_imports WHERE machine_id = ?1 AND thread_id = ?2)
           OR EXISTS (SELECT 1 FROM approval_checks WHERE machine_id = ?1 AND thread_id = ?2)
           OR EXISTS (SELECT 1 FROM automation_runs r JOIN automations a ON a.automation_id = r.automation_id
             WHERE a.machine_id = ?1 AND r.thread_id = ?2)) AS owned`,
      )
      .get(r.machineId, r.threadId);
    return Boolean(row?.owned);
  }

  /** The reported sessions on the machine that no task or lead owns, for the doctor. */
  unownedOn(machine: MachineId): Unowned[] {
    return [...this.unowned.values()]
      .filter(([r, , reported]) => reported && r.machineId === machine)
      .map(([r]) => ({ threadId: r.threadId, title: this.tryDb(() => store(this.hub).threadGet(r))?.thread.title ?? "" }))
      .sort((a, b) => (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0));
  }

  /** The machine's breaker while it is open, for the doctor. */
  recoveryPausedOn(machine: MachineId): Paused | undefined {
    return this.breakers.paused(machine);
  }

  /** Counts a death toward its machine's breaker; what opened, if this opened it. Only exits and stalls count. */
  private countDeath(task: Task, kind: recovery.Kind): Opened | undefined {
    if (kind !== "Exited" && kind !== "Stalled") return undefined;
    return this.breakers.death(runsOnLine(task), task.taskId, this.now());
  }

  /** Whether the task waits on its machine's breaker. */
  private held_(task: Task): boolean {
    return this.breakers.holds(runsOnLine(task), task.taskId);
  }

  /** A dead task about to resume waits instead while its machine's breaker is open, and says so. */
  private holdIfPaused(taskId: TaskId, machine: MachineId): void {
    const stored = TaskRecords.get(this.db, taskId);
    if (!stored) return;
    const recovering = stored.task.state === "queued" && stored.task.recovery?.nextAt !== undefined;
    if (!recovering || !this.breakers.hold(machine, taskId)) return;
    const paused = this.breakers.paused(machine);
    if (!paused) return;
    this.queue(
      stored,
      "recover",
      `recovering: automatic recovery is paused on ${machine} after ${paused.openedBy.length} agents died there; resumes after ${clockTime(paused.untilMs)}`,
    );
  }

  /** The breaker on `machine` opened: dead agents there wait on it, and the leads of them and of the dead are told. */
  private recoveryPaused(machine: MachineId, opened: Opened): void {
    for (const stored of TaskRecords.queued(this.db)) if (runsOnLine(stored.task) === machine) this.holdIfPaused(stored.task.taskId, machine);
    const held = this.breakers.paused(machine)?.held ?? [];
    const leads = new Map<string, [ProjectRef, TaskId[]]>();
    for (const taskId of [...opened.taskIds, ...held]) {
      const stored = TaskRecords.get(this.db, taskId);
      if (!stored) continue;
      const r = stored.task.projectRef;
      const key = projectKey(r);
      const entry = leads.get(key) ?? [r, []];
      leads.set(key, entry);
      if (held.includes(taskId) && !entry[1].includes(taskId)) entry[1].push(taskId);
    }
    const summary = `fleetd stopped restarting agents on ${machine}: ${opened.taskIds.length} agents stopped unexpectedly there within ${WINDOW_MS / 60_000} min (${list(opened.taskIds)})`;
    console.warn(`tasks: machine breaker open: ${summary}`);
    this.breakerEvent(machine, summary, { paused: true, taskIds: opened.taskIds, until: isoMs(opened.untilMs) });
    // Rust's BTreeMap: the leads in key order.
    for (const key of [...leads.keys()].sort()) {
      const [r, waiting] = leads.get(key) as [ProjectRef, TaskId[]];
      this.ports.wake(r, "recovery_paused", pausedLines(machine, opened.taskIds, opened.untilMs, waiting));
    }
    this.retryAt(opened.untilMs);
  }

  /** Closes the machine's breaker, if open: `completed`, an agent there that got its work done, or its quiet spell. */
  private closeBreaker(machine: MachineId, completed: Task | undefined): void {
    const held = this.breakers.close(machine);
    if (!held) return;
    const why = completed ? `${completed.taskId} finished there` : `no agent stopped unexpectedly there for ${QUIET_MS / 60_000} min`;
    const resumes = held.length === 0 ? "" : `; ${list(held)} start${held.length === 1 ? "s" : ""} again`;
    const summary = `fleetd restarts stopped agents on ${machine} again: ${why}${resumes}`;
    console.info(`tasks: machine breaker closed: ${summary}`);
    this.breakerEvent(machine, summary, { paused: false });
  }

  /** Closes every breaker whose quiet spell is over. The caller runs the queue. */
  private closeQuietBreakers(now: number): void {
    for (const machine of this.breakers.quiet(now)) {
      try {
        this.closeBreaker(machine, undefined);
      } catch (error) {
        console.warn("tasks: breaker close not recorded:", error);
      }
    }
  }

  private breakerEvent(machine: MachineId, summary: string, data: { paused: boolean; taskIds?: TaskId[]; until?: string }): void {
    events(this.hub).append({
      at: this.nowIso(),
      type: "machine.recovery_paused",
      machineId: machine,
      summary: renderSummary(summary),
      data,
      ...(data.paused ? { attention: "loud" } : {}),
    });
  }

  /** At hub start: each machine's breaker as its last `machine.recovery_paused` left it, holding its dead agents. */
  private restoreBreakers(): void {
    const latest =
      this.tryDb(() =>
        this.db
          .query<{ created_ms: number; data: string }, []>(
            `SELECT created_ms, data FROM events WHERE seq IN
               (SELECT MAX(seq) FROM events WHERE type = 'machine.recovery_paused' GROUP BY machine_id)`,
          )
          .all(),
      ) ?? [];
    const now = this.now();
    for (const { created_ms: at, data } of latest) {
      let event: HubEvent;
      try {
        event = storedEvent(0, data);
      } catch {
        continue;
      }
      const machine = event.machineId;
      const paused = event.data as { paused?: boolean; taskIds?: TaskId[]; until?: string } | undefined;
      const until = paused?.until !== undefined ? parseMs(paused.until) : undefined;
      if (machine === undefined || paused?.paused !== true || until === undefined) continue;
      this.breakers.restore(machine, { taskIds: paused.taskIds ?? [], untilMs: until }, at);
      for (const stored of this.tryDb(() => TaskRecords.queued(this.db)) ?? []) {
        if (runsOnLine(stored.task) === machine) {
          try {
            this.holdIfPaused(stored.task.taskId, machine);
          } catch {}
        }
      }
      this.retryAt(Math.max(until, now));
    }
  }
}

/** A paused agent's reason, as its task shows it while it waits (cap.rs `paused_reason`). */
const pausedReasonOf = (maxAgents: number) => `paused: max agents lowered to ${maxAgents}; resumes when a slot frees`;

/** The run's end cause a `thread.*` event carries; absent from events of nodes that don't record it. */
function endCauseOf(event: HubEvent): string | undefined {
  const end = (event.data as Record<string, unknown> | undefined)?.endCause;
  return typeof end === "string" ? end : undefined;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, Math.max(0, ms));
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/** The hub's tasks area: `tasks(hub).spawn(…)`. */
export const tasks = (hub: Hub): Tasks => hub.area("tasks", (h) => new Tasks(h));

