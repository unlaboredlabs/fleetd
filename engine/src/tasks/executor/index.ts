// The service's side of a machine's sessions (the hub's hub/executor/index.ts): the machine link hands each welcomed
// socket over with `attach`, the executor subscribes to the machine's stream and writes what it says (thread and
// project rows, the transitions as events, the cursor), and a session call goes to a machine from any instance.
//
// What the hub keeps in memory, and where it is here:
// - A Slot per machine, for as long as the hub runs: its link, the shell state the stream builds, whether the node
//   accepted the subscription. Here a slot lives on the instance holding the machine's socket and only as long as
//   that link; what anyone else needs of it is rows (./store.ts). The hub keeps the shell across links and has a
//   node replay what it missed. Here a link on any instance goes on from the stored cursor, and the shell reads from
//   the rows what it needs (`resumed`), avoiding loading a full snapshot of every historical session. The node
//   sends its snapshot, held against the rows as on a hub that restarted, to a machine's first link, when its history
//   isn't the one the cursor is of or came to too much since (`replayed`), and when the stream has to start again on a link.
// - The stream applied on the hub's one thread, each write on its own and a failed one logged. Here what one event
//   said is one transaction, taken under the machine's row (`holds`), so a replaced link writes nothing and the
//   rows, the events and the cursor move together. What the event is held against, the rows of the sessions it names
//   that aren't in memory, is read before that, a page at a time, and found unchanged under the lock (`before`), as a
//   rejoining machine's snapshot can be long. A write Postgres refuses for what it holds (a team at its limit
//   of projects, a value a column won't take) is logged and passed over as on the hub, and the rest of the event is
//   written (`writeAll`). An event that isn't written for any other reason leaves the memory ahead of the rows: the
//   stream starts again from a snapshot, after a wait that grows while it keeps failing.
// - Calls in flight, matched to replies by frame id. Here that is the link's own request (src/link/links.ts), which
//   reaches the machine through whichever instance holds it.
import { codexModel } from "fleetd/box/codex";
import { isConnectionModel } from "fleetd/shared/connections";
import { CAP_AGENTS_MAC, CAP_CODEX, CAP_OPENCODE, CAP_XAI_KEY } from "fleetd/shared/node_link";
import { isGrokBeta } from "fleetd/shared/ai_models";
import { noGrokBeta } from "fleetd/hub/projects/grok_models";
import { grokModel } from "fleetd/box/grok";
import type { ProjectSummary, ThreadRef } from "fleetd/contracts";
import { ExecutorError, type NodeOperation } from "fleetd/hub/executor/error";
import {
  applyMachineEvent,
  fromThread,
  newShellState,
  type ProjectRow,
  removedProjects,
  type ShellState,
  type StoredThread as ShellThread,
  type Summary,
  type TrackedThread,
  toThread,
  transitionEvent,
} from "fleetd/hub/executor/shell_mapper";
import { fromSessionError, LAUNCH_TIMEOUT_MS, namesAPr, PATIENCE_MS, READ_TIMEOUT_MS, STOP_TIMEOUT_MS, skillRan } from "fleetd/hub/executor/rules";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { MAX_DATA_BYTES, type NewEvent } from "fleetd/hub/store/new_event";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { MachineEvent, MachineEventFrame, SessionCall, SessionOutput, SessionResult, SessionSummary, SteerReceipt, ThreadEventFrame, ThreadItem } from "fleetd/shared/sessions";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { jsPrefix } from "fleetd/shared/text";
import type { ToolOptionsStart } from "fleetd/shared/tool_options";
import { addJob, append, type CallRuns, eventsFirst, failure, limitRefusal, perInstance, type Run, type Service, type Tx } from "../../area.ts";
import { progressBinding } from "../../leads/requester.ts";
import { checkReceipts } from "../../leads/receipts.ts";
import { links, refusedFrame } from "../../link/links.ts";
import { machine, machineLink } from "../../link/rows.ts";
import { advice, lacking } from "../../machines/node_requires.ts";
import { nodeUpdateRow, nodeUpdates } from "../../machines/node_update.ts";
import { leaving, projectForget, projectsUpsert } from "../../projects/store.ts";
import { noNul, spansAfter } from "../../status/time/ingest.ts";
import { FOLLOW, retryDue } from "../tasks.ts";
import { creditsGone } from "fleetd/hub/usage/classify";
import { limitHit, ready } from "../usage/usage.ts";
import { within } from "../work/bind.ts";
import { recordKeyFallback } from "../../vault/key_fallback.ts";
import { type Push, pushesOf } from "fleetd/hub/executor/pushes";
import * as store from "./store.ts";
import { Views } from "./views.ts";
import { sharedByAll } from "../../seeing.ts";

/** What a capability brings beside Codex, for the words of a refusal. */
const RUNTIME: Record<string, string> = { [CAP_XAI_KEY]: "Grok Build", [CAP_OPENCODE]: "OpenCode" };

export { ExecutorError, type NodeOperation } from "fleetd/hub/executor/error";

export { LAUNCH_TIMEOUT_MS, READ_TIMEOUT_MS, STOP_TIMEOUT_MS };

/** A stream that held this long starts its resubscribe waits over; one that fails sooner waits longer each time. */
export const STEADY_MS = 60_000;

/**
 * Resubscribe delay: doubles from 1 s (`baseMs`) to a 30 s cap, ±25 % jitter so machines don't retry in step. The
 * hub's `backoffMs` (fleetd/hub/executor/rules) has its 1 s fixed; this one's base is `timings.retryMs`, which tests shorten.
 */
export function backoffMs(attempt: number, random: number, baseMs = 1000): number {
  return Math.min(Math.round(baseMs * 2 ** Math.min(attempt, 5) * (0.75 + random * 0.5)), 30 * baseMs);
}

const toShell = (s: store.StoredThread): ShellThread => ({
  summary: fromThread(s.thread),
  ...(s.lastSequence !== undefined ? { lastSequence: Math.max(0, s.lastSequence) } : {}),
  ...(s.lastRunId !== undefined ? { lastRunId: s.lastRunId } : {}),
  ...(s.lastRunStatus !== undefined ? { lastRunStatus: s.lastRunStatus } : {}),
});

const fromShell = (s: ShellThread): store.StoredThread => ({
  thread: toThread(s.summary),
  ...(s.lastSequence !== undefined ? { lastSequence: s.lastSequence } : {}),
  ...(s.lastRunId !== undefined ? { lastRunId: s.lastRunId } : {}),
  ...(s.lastRunStatus !== undefined ? { lastRunStatus: s.lastRunStatus } : {}),
});

function trackedOf(t: TrackedThread & { runningSession?: SessionSummary }): store.Tracked {
  const { summary: _summary, runningSession: _runningSession, ...tracked } = t;
  return tracked;
}

/** `a` and `b` are the same JSON, as a jsonb column compares them: keys in any order, an undefined one absent. */
function sameJson(a: unknown, b: unknown): boolean {
  const plain = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(plain)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .flatMap((k) => ((v as Record<string, unknown>)[k] === undefined ? [] : [[k, plain((v as Record<string, unknown>)[k])]])),
          )
        : v;
  return a !== undefined && JSON.stringify(plain(a)) === JSON.stringify(plain(b));
}

/** The sessions whose tool started again with the team's flags and variables since `before`, the last of each tool: a
 * snapshot may name thousands. */
function newStarts(shell: ShellState, before: ReadonlyMap<string, string | undefined>): [threadId: string, ToolOptionsStart][] {
  const last = new Map<string, [string, ToolOptionsStart]>();
  for (const [id, at] of before) {
    const start = shell.threads.get(id)?.toolOptions;
    if (start === undefined || start.at === at) continue;
    const known = last.get(start.tool);
    if (known === undefined || Date.parse(known[1].at) < Date.parse(start.at)) last.set(start.tool, [id, start]);
  }
  return [...last.values()];
}

/** How many sessions' rows one read before the machine's lock takes: each read is short, however many a snapshot names. */
const ROWS_PAGE = 500;

/** The sessions an event names, as the node tells each. */
const sessionsOf = (event: MachineEvent) => (event.type === "snapshot" ? event.sessions : event.type === "session_updated" ? [event] : []);

export async function appendLimit(run: Run, event: NewEvent, inputs: string[] = []): Promise<void> {
  const { tx, clock } = run;
  await ready(run);
  const data = event.data as { runId?: string } | undefined;
  if (event.type === "thread.usage_limited" && data?.runId) {
    const [stopped] = await tx`select 1 from (
      select data from events where machine_id = ${event.machineId!} and thread_id = ${event.threadId!}
        and type in ('thread.usage_limited', 'thread.interrupted') order by seq desc limit 1
    ) prior where prior.data #> '{data,stoppedRunIds}' ?| ${tx.array([data.runId, ...inputs], "text")}`;
    if (stopped) return;
  }
  await append(tx, clock, event);
  await limitHit(run, event.machineId!, event.threadId!, { ...event, seq: 0 });
}

/** A project's thread counts and newest activity, as the machine's events left them. */
type Counted = Pick<ProjectSummary, "threads" | "lastActivityAt">;

const NO_THREADS: ProjectSummary["threads"] = { running: 0, waiting: 0, idle: 0, failed: 0 };

/**
 * `rows` with the counts of all their threads: the shell of a link that went on from the cursor holds only some, so
 * the stored counts move by what the event changed, each session `before` it and `after` it.
 */
function recount(counted: Map<string, Counted>, rows: readonly ProjectRow[], before: readonly Summary[], after: readonly Summary[]): ProjectRow[] {
  const of = (projectId: string): Counted => {
    const had = counted.get(projectId) ?? { threads: { ...NO_THREADS }, lastActivityAt: "" };
    counted.set(projectId, had);
    return had;
  };
  for (const [summaries, by] of [[before, -1], [after, 1]] as const) {
    for (const { projectId, status } of summaries) {
      const { threads } = of(projectId);
      const kind = status === "running" || status === "waiting" || status === "failed" ? status : "idle";
      threads[kind] = Math.max(0, threads[kind] + by);
    }
  }
  return rows.map((row) => {
    const had = of(row.projectId);
    if (row.lastActivityAt > had.lastActivityAt) had.lastActivityAt = row.lastActivityAt;
    return { ...row, threads: { ...had.threads }, lastActivityAt: had.lastActivityAt };
  });
}

/** One write of what a machine event said, and what it writes, for the log. */
type Write = { what: string; work: () => void | Promise<void> };

/** A machine event's transaction that held its connection longer says in the log where the time went. */
export const EVENT_HELD_LONG_MS = 1_000;

/**
 * Where the time of a machine event's transaction went, step by step, for the log when it holds long so lock waits
 * can be distinguished from work. Each step is the time since the one before ended; the writes are also kept by what each wrote.
 */
class Took {
  private at = performance.now();
  private readonly steps = new Map<string, number>();
  private slowest: { what: string; ms: number } | undefined;

  /** The step `what` ended now. */
  step(what: string): void {
    const now = performance.now();
    this.steps.set(what, (this.steps.get(what) ?? 0) + now - this.at);
    this.at = now;
  }

  /** One write took `ms`. */
  wrote(what: string, ms: number): void {
    if (this.slowest === undefined || ms > this.slowest.ms) this.slowest = { what, ms };
  }

  /** The steps but the first (the wait for a connection, which holds none), added up. */
  held(): number {
    return [...this.steps.values()].slice(1).reduce((sum, ms) => sum + ms, 0);
  }

  /** The steps for the log: `the wait for a connection 0 ms, …, its writes 12 ms (the slowest, thread s1: 8 ms), the commit 2 ms`. */
  toString(): string {
    const ms = (n: number) => `${Math.round(n)} ms`;
    return [...this.steps]
      .map(([what, n]) => `${what} ${ms(n)}${what === "its writes" && this.slowest ? ` (the slowest, ${this.slowest.what}: ${ms(this.slowest.ms)})` : ""}`)
      .join(", ");
  }
}

/** Postgres refused the row for what it holds: a team's limit (FL001), or a value it can't store or a constraint (classes 22 and 23). */
function refused(error: unknown): boolean {
  const state = (error as { errno?: unknown } | null)?.errno;
  return limitRefusal(error) !== undefined || (typeof state === "string" && /^2[23]/.test(state));
}

/**
 * What one machine event said, written. All of it at once first. When Postgres refuses one of the writes, they go
 * again each on its own, as the hub writes them: a refused one is logged and passed over, and the rest is written,
 * so one row that can never be written doesn't keep the machine's other sessions out. Any other failure is thrown.
 * False when one was passed over.
 */
async function writeAll(tx: Tx, machineId: string, writes: readonly Write[], took: Took): Promise<boolean> {
  const work = async (write: Write) => {
    const began = performance.now();
    await write.work();
    took.wrote(write.what, performance.now() - began);
  };
  await tx`savepoint machine_event`;
  try {
    for (const write of writes) await work(write);
    await tx`release savepoint machine_event`;
    return true;
  } catch (error) {
    if (!refused(error)) throw error;
    await tx`rollback to savepoint machine_event`;
    await tx`release savepoint machine_event`;
  }
  let whole = true;
  for (const write of writes) {
    await tx`savepoint machine_event`;
    try {
      await work(write);
    } catch (error) {
      if (!refused(error)) throw error;
      await tx`rollback to savepoint machine_event`;
      whole = false;
      console.error(`executor: ${write.what} of ${machineId} was not written: ${error instanceof Error ? error.message : String(error)}`);
    }
    await tx`release savepoint machine_event`;
  }
  return whole;
}

/**
 * A snapshot's thread rows, in one statement. When Postgres refuses it, each row goes on its own, as the hub writes
 * them: a refused one is logged and passed over (`passedOver` is told), so one row that can never be written keeps
 * none of the others out.
 */
async function upsertThreads(tx: Tx, machineId: string, rows: readonly { stored: store.StoredThread; tracked?: store.Tracked }[], passedOver: () => void): Promise<void> {
  if (rows.length === 1) {
    const [only] = rows as [{ stored: store.StoredThread; tracked?: store.Tracked }];
    return await store.threadUpsert(tx, only.stored, only.tracked);
  }
  await tx`savepoint machine_threads`;
  try {
    await store.threadsUpsert(tx, rows);
    await tx`release savepoint machine_threads`;
    return;
  } catch (error) {
    if (!refused(error)) throw error;
    await tx`rollback to savepoint machine_threads`;
    await tx`release savepoint machine_threads`;
  }
  for (const { stored, tracked } of rows) {
    await tx`savepoint machine_threads`;
    try {
      await store.threadUpsert(tx, stored, tracked);
    } catch (error) {
      if (!refused(error)) throw error;
      await tx`rollback to savepoint machine_threads`;
      passedOver();
      console.error(`executor: thread ${stored.thread.threadId} of ${machineId} was not written: ${error instanceof Error ? error.message : String(error)}`);
    }
    await tx`release savepoint machine_threads`;
  }
}

/**
 * The snapshot's sessions `unseen` (in no row and not in memory) that last moved before the newest move into the team
 * began, none for a team no move went into: the moved workspace's past, not news.
 */
async function pastOfMove(tx: Tx, sessions: readonly SessionSummary[], unseen: ReadonlySet<string>): Promise<Set<string>> {
  const movedAt = await store.movedInMs(tx);
  if (movedAt === undefined) return new Set();
  return new Set(sessions.filter((s) => unseen.has(s.sessionId) && (parseMs(s.updatedAt) ?? Infinity) < movedAt).map((s) => s.sessionId));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** A link this instance holds, while it does. */
type Slot = {
  readonly team: string;
  readonly machineId: string;
  readonly linkId: number;
  /** Sessions quiet since before this link, by thread: when their last sign of life came, the time between links left
   * out. One that gives another is taken out. */
  readonly since: Map<string, number>;
  /** Aborted when the link is replaced or dropped: its supervisor stops. */
  readonly stop: AbortController;
  /** Machine events waiting for the supervisor, applied in order. */
  inbox: MachineEventFrame[];
  applying?: MachineEventFrame;
  /** The run each session `applying` names was in before it, once the shell has moved on to it. */
  begun?: Map<string, string | undefined>;
  committed?: number;
  readonly originals: Map<string, { summary: SessionSummary; epoch?: string }>;
  readonly receipts: Map<MachineEventFrame, PromiseWithResolvers<boolean>>;
  wake?: () => void;
  /** The node accepted the subscription on this link. */
  live: boolean;
  shell: ShellState;
  /**
   * The stream went on from the stored cursor, so the shell holds only the sessions at work then and those an event
   * named since: what each project's threads count to is kept here. Undefined once a snapshot fills the shell.
   */
  resumed?: Map<string, Counted>;
  /** What the shell's cursor was said by. */
  said?: store.Said;
};

function soleInput(machineId: string, { activeRunId, activeRunStatus, latestRun, status, turnInputsComplete, turnRunIds }: SessionSummary): boolean {
  if (machineId !== RUNNER_ID && turnInputsComplete !== true) return false;
  if (!activeRunId || !atWork(status) || latestRun?.id !== activeRunId || !atWork(latestRun.status)) return false;
  if (activeRunStatus !== undefined && activeRunStatus !== latestRun.status) return false;
  if (latestRun.end || latestRun.endedAt || latestRun.supersededBy || latestRun.supersededByStop || latestRun.failure) return false;
  if (latestRun.carriedRunIds === null || latestRun.carriedRunIds?.length) return false;
  return Array.isArray(turnRunIds) && turnRunIds.length === 1 && turnRunIds[0] === activeRunId;
}

function sameProgress(previous: SessionSummary, next: SessionSummary, progress: boolean): boolean {
  if (next.updatedAt !== previous.updatedAt) {
    if (!progress || typeof previous.updatedAt !== "string" || typeof next.updatedAt !== "string") return false;
    const before = parseMs(previous.updatedAt);
    const after = parseMs(next.updatedAt);
    if (before === undefined || after === undefined || after <= before) return false;
  }
  return sameJson(next, { ...previous, type: "session_updated", updatedAt: next.updatedAt });
}

function lastMatchingUpdate(slot: Slot, threadId: string, original?: SessionSummary, progress = false): MachineEventFrame | "changed" | undefined {
  let last: MachineEventFrame | undefined;
  let through = slot.committed;
  let previous = original;
  for (const frame of slot.applying ? [slot.applying, ...slot.inbox] : slot.inbox) {
    const { event, seq } = frame;
    if (event.type === "snapshot") return "changed";
    if (event.type === "session_updated" && event.sessionId === threadId) {
      if (!previous || through === undefined || !Number.isSafeInteger(seq) || !(seq > through)) return "changed";
      if (!sameProgress(previous, event, progress)) return "changed";
      previous = event;
      last = frame;
    }
    if (through !== undefined) through = Math.max(through, seq);
  }
  return last;
}

/**
 * The runs of a hosted session's turn, as last said on this link: by an update still to be applied, else by the copy.
 * Its node commits a turn's rows before it says the turn, so nothing has to be applied first, and the policy refuses
 * the call unless those rows still name exactly these runs.
 */
function hostedRuns(slot: Slot, threadId: string): string[] {
  for (const { event } of [...(slot.applying ? [slot.applying] : []), ...slot.inbox].reverse()) {
    const said = sessionsOf(event).find((s) => s.sessionId === threadId);
    if (said) return said.activeRunId ? (said.turnRunIds ?? []) : [];
    if (event.type === "snapshot") return [];
  }
  return slot.shell.threads.get(threadId)?.turnRunIds ?? [];
}

/**
 * The start of a linked session's turn received on this link and still to be stored: the last word on the session, when
 * it is at work on a run that the stored one hasn't begun. Any other change of a turn, and a snapshot, is none.
 * `through`: the event to be applied first. In a relink's replay that is its end, as no turn is judged before it: until
 * then a turn whose start is stored already waits too.
 */
function pendingStart(slot: Slot, threadId: string): { through: MachineEventFrame; runs: string[] } | undefined {
  const frames = slot.applying ? [slot.applying, ...slot.inbox] : slot.inbox;
  if (frames.some(({ event }) => event.type === "snapshot")) return undefined;
  const frame = frames.findLast(({ event }) => event.type === "session_updated" && event.sessionId === threadId);
  const end = frames.find(({ event }) => event.type === "caught_up");
  const known = slot.shell.threads.get(threadId);
  const stored = slot.begun?.has(threadId) ? slot.begun.get(threadId) : known?.activeRunStarting === false ? known.activeRunId : undefined;
  if (frame?.event.type !== "session_updated") return end && stored ? { through: end, runs: known?.turnRunIds?.length ? known.turnRunIds : [stored] } : undefined;
  const { activeRunId: run, activeRunStatus, latestRun, turnRunIds } = frame.event;
  const status = latestRun && latestRun.id === run ? latestRun.status : activeRunStatus;
  if (!run || (status !== "running" && status !== "waiting")) return undefined;
  const through = end && (stored === run || frames.indexOf(end) > frames.indexOf(frame)) ? end : frame;
  if (stored === run && !end) return undefined;
  return { through, runs: turnRunIds?.length ? turnRunIds : [run] };
}

/** The runs of a linked session's turn, as the shell has it. */
function turnOf(slot: Slot, threadId: string): string[] {
  const tracked = slot.shell.threads.get(threadId) as store.Tracked | undefined;
  if (tracked?.legacyLatestRunId && tracked.activeRunId && !tracked.turnRunIds?.length) return [tracked.activeRunId];
  return tracked?.turnRunIds ?? [];
}

/** Those runs, when all that is still to be stored of the session says the very same turn at work; else none. */
function sameTurn(slot: Slot, threadId: string): string[] {
  const runs = turnOf(slot, threadId);
  const active = slot.shell.threads.get(threadId)?.activeRunId;
  for (const { event } of slot.applying ? [slot.applying, ...slot.inbox] : slot.inbox) {
    if (event.type === "snapshot") return [];
    if (event.type !== "session_updated" || event.sessionId !== threadId) continue;
    if (!active || event.activeRunId !== active || !atWork(event.status) || !sameJson(event.turnRunIds ?? [active], runs)) return [];
  }
  return runs;
}

/** The summary without what its work alone moves on: when it last moved, its newest words, what its run used so far. */
function bare({ updatedAt: _at, latestAssistantTail: _tail, latestRun, ...rest }: SessionSummary) {
  const { usage: _usage, toolCalls: _calls, ...run } = latestRun ?? {};
  return { ...rest, latestRun: run };
}

/**
 * How many events a link replays, beside its receipts: each is a transaction of about 20 statements, so this many take
 * a few seconds, and a snapshot of thousands of sessions takes no longer.
 */
export const REPLAY_MAX = 200;

/**
 * What of `inbox`, as the node accepted a subscription from `from`, is to be applied; undefined when only a snapshot
 * will do. A node sends its replay before its answer, and its snapshot behind it.
 *
 * The replay starts with the event at the cursor, which was applied before: it is there as it was then, or the machine
 * lost its last events with its power and used their numbers again. Of a session's updates, one whose next in the
 * replay says all it does and is newer is left out: an agent that worked through an outage left one every 10 s.
 */
function replayed(inbox: readonly MachineEventFrame[], { cursor, said }: store.ResumeFrom): MachineEventFrame[] | undefined {
  const end = inbox.findIndex(({ event }) => event.type === "caught_up");
  if (end < 0 || inbox.some(({ event }) => event.type === "snapshot")) return [...inbox];
  const [known, ...missed] = inbox.slice(0, end);
  if (known?.seq !== cursor || !(said.snapshot ? Date.parse(known.at) <= Date.parse(said.at) : known.at === said.at)) return undefined;
  const newer = new Map<string, SessionSummary>();
  const left = missed.reverse().filter(({ event }) => {
    if (event.type !== "session_updated") return true;
    const next = newer.get(event.sessionId);
    newer.set(event.sessionId, event);
    return !next || (event.latestAssistantTail && !next.latestAssistantTail) || !sameJson(bare(event), bare(next));
  }).reverse();
  if (left.filter(({ event }) => event.type !== "steer").length > REPLAY_MAX) return undefined;
  return [...left, ...inbox.slice(end)];
}

export class Executors {
  private readonly slots = new Map<string, Slot>();
  /** The followed sessions: tail, actions, work, window. */
  readonly views: Views;
  /** How long each wait is; a test shortens them. */
  readonly timings = { readMs: READ_TIMEOUT_MS, patienceMs: PATIENCE_MS, retryMs: 1000, steadyMs: STEADY_MS };
  /**
   * Who else is told, on the instance holding the machine's socket. `steer`, `image`, `boxWork`, `caughtUp`,
   * `runStarted` and `asleep` run in the transaction that writes the event they come with; the rest are told of a followed session's
   * thread events as they arrive.
   */
  sinks: {
    /** Each steer receipt, in stream order. */
    steer?: (tx: Tx, machineId: string, receipt: SteerReceipt) => void | Promise<void>;
    /** A checkout's computer image changed on the machine: a build started, ended or failed. */
    image?: (tx: Tx, machineId: string, projectId: string) => void | Promise<void>;
    /** A hosted box's work didn't come back, as the machine said at `at` (../box_work.ts). */
    boxWork?: (tx: Tx, machineId: string, at: string, event: Extract<MachineEvent, { type: "box_work" }>) => void | Promise<void>;
    /** The machine's node has reported every run its restart cut off. */
    caughtUp?: (tx: Tx, machineId: string) => void | Promise<void>;
    /**
     * A session's run began for real: its claude took it (the node's run left `queued` and `starting`). A run that is
     * only starting, such as one whose sandbox is still coming up, counts as running for `thread.started`, but not here.
     */
    runStarted?: (tx: Tx, machineId: string, threadId: string, runId: string) => void | Promise<void>;
    /**
     * A session's computer went to sleep or woke (its summary's `asleep`), or the session went to work or stopped
     * (running or waiting, as its summary says): for its chat's state. A hosted run says it works from its start's
     * first step, which no `thread.started` says until its claude runs in its box.
     */
    asleep?: (tx: Tx, machineId: string, threadId: string) => void | Promise<void>;
    thread?: (team: string, machineId: string, frame: ThreadEventFrame) => void;
    /** A finished command whose output names a GitHub PR. */
    pr?: (team: string, r: ThreadRef) => void;
    /** A skill a session ran with the Skill tool, by the name it ran. */
    skill?: (team: string, r: ThreadRef, skill: string) => void;
    /** The branches a session's finished commands pushed to; told again when the session is followed afresh. */
    pushed?: (team: string, r: ThreadRef, pushes: Push[]) => void;
    /** What a session's start took of its tool's flags and variables, as its summary first says so. */
    toolOptions?: (tx: Tx, team: string, r: ThreadRef, start: ToolOptionsStart) => Promise<void>;
  } = {};

  constructor(private readonly service: Service) {
    this.views = new Views(service, this);
  }

  /** A welcomed link: its machine's stream is subscribed to and applied until the returned detach. */
  attach(team: string, machineId: string, linkId: number, quiet: Record<string, number> = {}): () => void {
    const key = `${team}/${machineId}`;
    const previous = this.slots.get(key);
    // Two links of one machine can get here in either order: an older one coming late must not take over.
    if (previous && previous.linkId >= linkId) return () => {};
    if (previous) this.end(previous);
    const slot: Slot = {
      team, machineId, linkId, since: new Map(Object.entries(quiet).map(([id, ms]) => [id, this.service.clock.now() - ms])), stop: new AbortController(), inbox: [], live: false, shell: newShellState(),
      originals: new Map(), receipts: new Map(),
    };
    this.slots.set(key, slot);
    void this.supervise(slot);
    return () => {
      // A newer link's attach ended this one already: the machine's follows are the newer link's by now.
      if (this.slots.get(key) !== slot) return;
      this.slots.delete(key);
      this.end(slot);
    };
  }

  /** The link is replaced or dropped: its supervisor stops, and every follow of the machine fails. */
  private end(slot: Slot): void {
    slot.stop.abort();
    this.dark(slot);
    slot.wake?.();
  }

  private dark(slot: Slot): void {
    slot.live = false;
    for (const receipt of slot.receipts.values()) receipt.resolve(false);
    slot.receipts.clear();
    slot.originals.clear();
    slot.committed = undefined;
    delete slot.applying;
    delete slot.begun;
    this.views.dropMachine(slot.team, slot.machineId);
  }

  /** Whether this instance holds the machine's link and its node accepted the subscription on it. */
  liveHere(team: string, machineId: string): boolean {
    return this.slots.get(`${team}/${machineId}`)?.live === true;
  }

  /** When a session quiet since before the link held here gave its last sign of life. */
  sinceHere(team: string, r: ThreadRef): number | undefined {
    return this.slots.get(`${team}/${r.machineId}`)?.since.get(r.threadId);
  }

  /** A session gave a sign of life on this link. */
  private heard(slot: Slot, threadId: string): void {
    slot.since.delete(threadId);
    this.views.touched(slot.team, { machineId: slot.machineId, threadId });
  }

  /** How long each session of link `linkId` has been quiet, for the link after it. */
  quietHere(team: string, machineId: string, linkId: number): Record<string, number> {
    const slot = this.slots.get(`${team}/${machineId}`);
    if (slot?.linkId !== linkId) return {};
    const now = this.service.clock.now();
    return Object.fromEntries([...slot.since, ...this.views.lastFrames(team, machineId)].map(([id, at]) => [id, Math.max(0, now - at)]));
  }

  /** The thread as the stream of a link held here last said. */
  trackedHere(team: string, r: ThreadRef): TrackedThread | undefined {
    return this.slots.get(`${team}/${r.machineId}`)?.shell.threads.get(r.threadId);
  }

  /** A call received on this link must not outrun a session update already received on the same socket.
   * These ids are a veto only. The policy still checks the current link, turn and inputs in Postgres. */
  runsAtCall(team: string, r: ThreadRef, link: number, op?: unknown): Promise<CallRuns> {
    return this.atCall(team, r, link, (slot) => this.linkedRuns(slot, r, op));
  }

  /** The runs of the turn such a call is made in, for whether a new mail started it (../../leads/requester.ts
   * `bindMail`): what is still to be stored of that same turn, such as its progress, vetoes nothing. */
  turnAtCall(team: string, r: ThreadRef, link: number): Promise<string[]> {
    return this.atCall(team, r, link, (slot) => sameTurn(slot, r.threadId));
  }

  private async atCall<T extends CallRuns>(team: string, r: ThreadRef, link: number, linked: (slot: Slot) => T | Promise<T>): Promise<T | string[]> {
    const slot = this.slots.get(`${team}/${r.machineId}`);
    if (!slot?.live || slot.linkId !== link) return [];
    if (r.machineId === RUNNER_ID) return hostedRuns(slot, r.threadId);
    const start = pendingStart(slot, r.threadId);
    if (!start) return linked(slot);
    // Its turn's start is still being stored: the call waits for it, `readMs` at most, and is then judged as one
    // that came after it. It never gets another turn than the one that was starting when it came.
    const receipt = slot.receipts.get(start.through) ?? Promise.withResolvers<boolean>();
    slot.receipts.set(start.through, receipt);
    const runs = await within(receipt.promise.then((stored) => (stored && slot.live ? linked(slot) : [])), this.timings.readMs);
    if (!runs || !slot.live) return [];
    return sameJson(Array.isArray(runs) ? runs : [runs.run], start.runs) ? runs : [];
  }

  /** What a linked session's stored turn says of a call received now, and what is still to be stored vetoes. */
  private async linkedRuns(slot: Slot, r: ThreadRef, op?: unknown): Promise<CallRuns> {
    const { team, linkId: link } = slot;
    const captured = slot.originals.get(r.threadId);
    const original = captured?.summary;
    const progress = op === "task_message";
    const last = lastMatchingUpdate(slot, r.threadId, original, progress);
    if (last === "changed") return [];
    if (last && original) {
      const receipt = slot.receipts.get(last) ?? Promise.withResolvers<boolean>();
      slot.receipts.set(last, receipt);
      if (last.event.type === "session_updated" && last.event.updatedAt !== original.updatedAt) {
        const run = original.activeRunId;
        if (typeof run !== "string" || !captured.epoch) return [];
        const binding = this.service.db.transaction(team, tx => progressBinding(tx, r, link, run)).catch(() => undefined);
        const result = await within(Promise.all([receipt.promise, binding]), this.timings.readMs);
        const current = slot.originals.get(r.threadId);
        if (!result?.[0] || !slot.live || current?.epoch !== captured.epoch || result[1]?.epoch !== captured.epoch) return [];
        if (lastMatchingUpdate(slot, r.threadId, current.summary, true) === "changed") return [];
        return { run, updatedAt: isoMs(parseMs(last.event.updatedAt)!), order: result[1].order, binding: result[1].binding };
      }
      if (!(await within(receipt.promise, this.timings.readMs)) || !slot.live) return [];
      if (lastMatchingUpdate(slot, r.threadId, original) === "changed") return [];
      return original.turnRunIds ?? [];
    }
    return turnOf(slot, r.threadId);
  }

  /** A `machine_event` frame, as link `linkId` received it: one of a link replaced meanwhile isn't this stream's. */
  machineEvent(team: string, machineId: string, frame: MachineEventFrame, linkId?: number): void {
    const slot = this.slots.get(`${team}/${machineId}`);
    if (!slot || (linkId !== undefined && slot.linkId !== linkId) || typeof frame.event?.type !== "string") return;
    // What the node repeats as it is subscribed to says nothing new: until then `supervise` tells the two apart.
    if (slot.live && frame.event.type === "session_updated") this.heard(slot, frame.event.sessionId);
    // SQLite stored a NUL; Postgres refuses one in text and jsonb, so none gets as far as a row.
    slot.inbox.push({ seq: frame.seq, at: frame.at, event: noNul(frame.event) as MachineEvent });
    slot.wake?.();
  }

  /** A `thread_event` frame: one event of a session this instance follows. */
  threadEvent(team: string, machineId: string, frame: ThreadEventFrame): void {
    if (typeof frame.sessionId !== "string" || typeof frame.event?.type !== "string") return;
    const r = { machineId, threadId: frame.sessionId };
    const slot = this.slots.get(`${team}/${machineId}`);
    if (slot && frame.event.type !== "snapshot") this.heard(slot, frame.sessionId);
    this.views.applyFrame(team, machineId, frame);
    this.tell(() => this.sinks.thread?.(team, machineId, frame));
    if (frame.event.type !== "item") return;
    const { type: _type, ...item } = frame.event;
    if (namesAPr(item)) this.tell(() => this.sinks.pr?.(team, r));
    const skill = skillRan(item);
    if (skill !== undefined) this.tell(() => this.sinks.skill?.(team, r, skill));
    this.pushes(team, r, [item]);
  }

  /** What `items` pushed to, told once for them all. */
  pushes(team: string, r: ThreadRef, items: readonly ThreadItem[]): void {
    const found = items.flatMap(pushesOf);
    if (found.length > 0) this.tell(() => this.sinks.pushed?.(team, r, found));
  }

  /** A sink that throws is logged alone. */
  tell(sink: () => void): void {
    try {
      sink();
    } catch (error) {
      console.error(`executor: a sink failed on a thread event: ${failure(error)}`);
    }
  }

  /** One `session_call` and its `session_reply`, at most `waitMs`, whichever instance holds the machine's link. */
  call(team: string, machineId: string, operation: NodeOperation, call: SessionCall, waitMs: number, options: { tx?: Tx; trackHandoff?: boolean } = {}): Promise<SessionOutput> {
    return this.ask(team, machineId, operation, call, waitMs, waitMs, options.tx, options.trackHandoff);
  }

  /** What a start asks of its machine before the launch. On either kind of machine a link that drops means the machine is
   * away and the start waits for it: nothing was launched yet. */
  launchRead(team: string, machineId: string, call: Extract<SessionCall, { op: "default_branch" | "read_file" }>): Promise<SessionOutput> {
    return machineId === RUNNER_ID
      ? this.ask(team, machineId, "read", call, this.timings.readMs, this.timings.readMs, undefined, false, undefined, true)
      : this.callPatient(team, machineId, "read", call, this.timings.readMs);
  }

  /**
   * `call` for a launch or a send, which a busy node can take long to answer: one with no answer in `waitMs` goes
   * again, at doubling gaps, until PATIENCE_MS has passed, and the first answer to any copy is the answer. The node
   * dedupes the copies (a launch on its session id, a send on its run id), so a slow node starts or sends once. Only
   * the node's refusal, a link that drops (the machine went offline) or that much silence fails it.
   *
   * The hub sends each copy under the first one's frame id; the link gives every request its own, so a copy is a
   * request of its own here, and the node answers each.
   */
  callPatient(team: string, machineId: string, operation: NodeOperation, call: SessionCall, waitMs: number, options: { tx?: Tx; linkId?: number } = {}): Promise<SessionOutput> {
    return this.ask(team, machineId, operation, call, waitMs, Math.max(this.timings.patienceMs, waitMs), options.tx, false, options.linkId);
  }

  private async ask(team: string, machineId: string, operation: NodeOperation, call: SessionCall, waitMs: number, patienceMs: number, tx: Tx | undefined, trackHandoff = false, linkId?: number, lostIsAway = false): Promise<SessionOutput> {
    const session = "sessionId" in call && call.op !== "launch" && call.op !== "read_image" && call.op !== "read_download" && call.op !== "window" && call.op !== "release" && call.op !== "withdraw" ? call.sessionId : undefined;
    // Check here, not only in launch(): a queued steer and a direct send can both wake an older
    // node's stopped session. Keep its stream, stop, reads and in-flight work available during upgrade.
    if (call.op === "send" || (call.op === "launch" && call.model && (codexModel(call.model) || grokModel(call.model) || isConnectionModel(call.model)))) {
      let betaTurn = false;
      const check = async (tx: Tx) => {
        const link = await machineLink(tx, machineId);
        if (!link?.linked) return undefined;
        const codex = lacking(CAP_CODEX, link);
        const grok = lacking(CAP_XAI_KEY, link);
        const opencode = lacking(CAP_OPENCODE, link);
        if (!codex && !grok && !opencode && !(call.op === "send" && call.modelAccount?.provider === "xai")) return undefined;
        let model = call.op === "launch" ? call.model : undefined;
        if (call.op === "send") {
          const ref = { machineId, threadId: call.sessionId };
          model = this.trackedHere(team, ref)?.summary.model ?? (await store.thread(tx, ref))?.thread.model;
          betaTurn = isGrokBeta(model ?? "");
        }
        const r = model && (isConnectionModel(model) ? opencode : grokModel(model) ? grok : codexModel(model) ? codex : undefined);
        if (!r) return undefined;
        return { r, nodeVersion: link.nodeVersion, tried: await nodeUpdateRow(tx, machineId) };
      };
      const lacks = tx ? await check(tx) : await this.service.db.transaction(team, check);
      if (lacks) {
        // Told to update only while an update that brings Codex is offered to this machine: there may be none,
        // and a build that rolled back or failed on it is never offered to it again. Read, not as last kept,
        // so the first refusal on an instance is as true as the next; unread (or slow to read), it claims neither.
        const said = advice(lacks.r, lacks.nodeVersion, await nodeUpdates(this.service).targetWithin(), lacks.tried);
        const fix =
          said.update === true
            ? "Update fleetd on the machine, then try again."
            : said.update === false
              ? `Choose a model from another company, or run it on a computer with ${RUNTIME[lacks.r.capability] ?? "Codex"}.`
              : "Update fleetd on the machine if an update is offered, or choose a model from another company.";
        throw ExecutorError.failed(machineId, call.op, said.why, fix);
      }
      // A later turn can move to the account of the person who asked for it.
      if (betaTurn && call.op === "send" && call.modelAccount) {
        const { grokBetaAllowed } = await import("../../projects/models.ts");
        if (!await grokBetaAllowed(this.service, team, call.modelAccount.account)) throw ExecutorError.failed(machineId, "send", noGrokBeta(call.modelAccount.account));
        return this.dispatch(team, machineId, operation, { ...call, keyFallback: undefined }, session, waitMs, patienceMs, tx, trackHandoff, linkId);
      }
    }
    return this.dispatch(team, machineId, operation, call, session, waitMs, patienceMs, tx, trackHandoff, linkId, lostIsAway);
  }

  private dispatch(team: string, machineId: string, operation: NodeOperation, call: SessionCall, session: string | undefined, waitMs: number, patienceMs: number, tx: Tx | undefined, trackHandoff: boolean, linkId?: number, lostIsAway = false): Promise<SessionOutput> {
    const patient = patienceMs > waitMs;
    const started = performance.now();
    const until = started + patienceMs;
    return new Promise<SessionOutput>((resolve, reject) => {
      let settled = false;
      let copies = 0;
      let timer: Timer | undefined;
      const settle = (how: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        how();
      };
      const answered = (result: SessionResult | undefined) => {
        if (result && "ok" in result) resolve(result.ok);
        else if (result && "err" in result) {
          const refused = fromSessionError(machineId, operation, session, result.err);
          // An unknown thread's error has words of its own: the node's go with it.
          if (refused.kind === "thread_not_found") refused.cause = result.err.message;
          reject(refused);
        }
        else reject(ExecutorError.failed(machineId, operation, "the node answered without a result"));
      };
      const failed = (error: unknown) => {
        const reason = error instanceof NodeCommandError ? error.reason : undefined;
        if (trackHandoff && (reason === "no_reply" || (reason === "lost" && !refusedFrame(error)))) return reject(ExecutorError.notConnected(machineId, true));
        // Every copy waits until the patience is up, so the first to hear nothing says nobody did.
        if (reason === "no_reply") reject(ExecutorError.failed(machineId, operation, `no answer within ${Math.floor(patienceMs / 1000)} s`));
        // Not linked, or a link that refused the frame (no live link, as the hub's failed send); or, for a patient call or
        // one before a launch, its link dropped: the machine is offline, and its caller waits for it as for any. A request that went out (a
        // frame the link took, or an earlier copy of it) may have reached the node: `handed`, as the hub's executor says.
        else if (reason === "offline" || (reason === "lost" && (patient || lostIsAway || refusedFrame(error)))) {
          reject(ExecutorError.notConnected(machineId, copies > 1 || (reason === "lost" && !refusedFrame(error))));
        }
        // A plain call's link dropped after the frame went out, in the hub's words.
        else if (reason === "lost") reject(ExecutorError.failed(machineId, operation, "the node link dropped before the node answered"));
        else reject(ExecutorError.failed(machineId, operation, error instanceof Error ? error.message : String(error)));
      };
      const send = (gapMs: number) => {
        copies += 1;
        const waitSec = Math.max(until - performance.now(), 0) / 1000;
        links(this.service)
          .request(team, machineId, { t: "session_call", id: "", call } as never, { waitSec, linkId, ...(tx ? { tx } : {}) })
          .then(
            (reply) => settle(() => answered((reply as { result?: SessionResult }).result)),
            (error) => settle(() => failed(error)),
          );
        if (!patient || performance.now() + gapMs >= until) return;
        timer = setTimeout(() => {
          if (settled) return;
          console.info(`executor: a busy node hasn't answered yet; the request goes again (${machineId}, ${operation}, waited ${Math.floor((performance.now() - started) / 1000)} s, ${copies} sent)`);
          send(gapMs * 2);
        }, gapMs);
      };
      send(waitMs);
    });
  }

  /** One link's lifetime: subscribe, then apply the machine's stream until the link is replaced or dropped. */
  private async supervise(slot: Slot): Promise<void> {
    const { team, machineId, linkId } = slot;
    const { signal } = slot.stop;
    const { db, clock } = this.service;
    // The link's first subscription may go on from the stored cursor. One whose replay won't do is followed by one for
    // the snapshot and the receipts past the cursor. A later one starts from a snapshot alone: what the one before
    // still had on its way can't be told from what the node sends again.
    let ask: "missed" | "receipts" | "snapshot" = "missed";
    for (let attempt = 0; !signal.aborted; ) {
      // What the node says from here on starts at its snapshot, or after the cursor.
      slot.shell = newShellState();
      slot.resumed = undefined;
      slot.inbox = [];
      let accepted: number | undefined;
      try {
        const before = await db.transaction(team, async (tx) =>
          (await store.holds(tx, machineId, linkId))
            ? {
                // A node set up as the agents' Mac hosts no session and refuses a subscription, whether or not the
                // workspace uses it as that yet: its link is live once it is up.
                toolOnly: (await machineLink(tx, machineId))?.capabilities.includes(CAP_AGENTS_MAC) === true,
                spans: await spansAfter(tx, machineId),
                // The hosted runner counts its events in memory, anew on each instance: it always sends its snapshot.
                from: ask === "snapshot" || machineId === RUNNER_ID ? undefined : await store.resumeFrom(tx, machineId),
              }
            : undefined,
        );
        // A newer link took over meanwhile, here or on another instance: nothing of this one's is asked of its node.
        if (!before || signal.aborted) return;
        if (!before.toolOnly) {
          const { from } = before;
          const resumes = ask === "missed" && from !== undefined;
          ask = "snapshot";
          if (resumes) this.resume(slot, from);
          // `receiptsAfter`: a node that sends its snapshot sends the receipts past the cursor before it.
          const after = from && { ...(resumes ? { after: from.cursor - 1 } : {}), receiptsAfter: from.cursor };
          await this.call(team, machineId, "read", { op: "subscribe", ...after, spansAfter: before.spans, caughtUp: true }, this.timings.readMs);
          if (resumes) {
            const inbox = replayed(slot.inbox, from);
            if (!inbox) {
              ask = "receipts";
              continue;
            }
            slot.inbox = inbox;
          }
        }
        if (signal.aborted) return;
        // A newer link took over: its own supervisor subscribes.
        const live = await db.transaction(team, async (tx) => {
          if (!(await store.wentLive(tx, clock, machineId, linkId))) return false;
          // The tasks that waited for the machine start now.
          await retryDue(tx);
          return true;
        });
        if (!live) return;
        slot.live = true;
        // What it said between the links, or since.
        for (const { event } of slot.inbox) if (event.type === "session_updated") this.heard(slot, event.sessionId);
        accepted = performance.now();
        if (await this.stream(slot)) {
          // The link is no longer the machine's, and its socket is still open here: nothing of it is live.
          if (!signal.aborted) this.dark(slot);
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ExecutorError && error.kind === "not_connected") return this.dark(slot);
        // An accepted subscription alone starts nothing over: a stream that fails right after each one waits longer each time.
        if (accepted !== undefined && performance.now() - accepted >= this.timings.steadyMs) attempt = 0;
        const delay = backoffMs(attempt++, Math.random(), this.timings.retryMs);
        console.warn(`executor: the session stream of ${machineId} stopped; subscribing again in ${delay} ms: ${error instanceof Error ? error.message : String(error)}`);
        this.dark(slot);
        await db.transaction(team, (tx) => store.wentDark(tx, machineId, linkId)).catch((failed) => console.error(`executor: a dark machine wasn't written: ${failure(failed)}`));
        await sleep(delay, signal);
      }
    }
  }

  /** The shell as the machine's last event left it, for a stream that goes on from there. */
  private resume(slot: Slot, { cursor, said, projects, active }: store.ResumeFrom): void {
    slot.said = said;
    slot.shell = {
      cursor,
      complete: true,
      projects: new Map(projects.map((p) => [p.projectId, { title: p.title, workspaceRoot: p.workspaceRoot, updatedAt: p.lastActivityAt }])),
      threads: new Map(active.map((row) => [row.thread.threadId, { ...row.tracked, summary: fromThread(row.thread) }])),
    };
    slot.resumed = new Map(projects.map((p) => [p.projectId, { threads: { ...NO_THREADS, ...p.threads }, lastActivityAt: p.lastActivityAt }]));
  }

  /** Applies the inbox in order. True when the link ended or was replaced; throws when an event wasn't written. */
  private async stream(slot: Slot): Promise<boolean> {
    const { signal } = slot.stop;
    while (!signal.aborted) {
      const frame = slot.inbox.shift();
      if (!frame) {
        await new Promise<void>((resolve) => {
          slot.wake = resolve;
        });
        slot.wake = undefined;
        continue;
      }
      slot.applying = frame;
      delete slot.begun;
      if (!(await this.apply(slot, frame)) || signal.aborted) return true;
      delete slot.applying;
      delete slot.begun;
      if (frame.event.type === "caught_up" || slot.committed !== undefined) slot.committed = slot.shell.cursor;
      if (frame.event.type === "snapshot") slot.originals.clear();
      for (const summary of sessionsOf(frame.event)) {
        const tracked = slot.shell.threads.get(summary.sessionId) as store.Tracked | undefined;
        if (soleInput(slot.machineId, summary)) slot.originals.set(summary.sessionId, { summary, epoch: tracked?.progressEpoch });
        else slot.originals.delete(summary.sessionId);
      }
      slot.receipts.get(frame)?.resolve(true);
      slot.receipts.delete(frame);
    }
    return true;
  }

  /**
   * What an event of the machine is held against, read before the machine's lock: the rows of `unknown`, the
   * sessions it names that aren't in memory, a page at a time, and what those rows were at when the reads began
   * (`store.threadsVersion`); and for a snapshot, whether the machine ever had a cursor. Nothing reads when nothing
   * is needed.
   */
  private async before(
    team: string,
    machineId: string,
    event: MachineEvent,
    unknown: string[],
  ): Promise<{ rows: Map<string, store.StoredThread & { tracked?: store.Tracked }>; version: string; baseline: boolean }> {
    const rows = new Map<string, store.StoredThread & { tracked?: store.Tracked }>();
    let version = "";
    let baseline = false;
    if (unknown.length === 0 && event.type !== "snapshot") return { rows, version, baseline };
    for (let from = 0; from === 0 || from < unknown.length; from += ROWS_PAGE) {
      await this.service.db.transaction(team, async (tx) => {
        if (from === 0) {
          // The version first: a row written after it is read changes the one the lock reads again.
          if (unknown.length > 0) version = await store.threadsVersion(tx, machineId, unknown);
          // No cursor was ever stored for this machine: its first snapshot is a baseline and tells of nothing.
          baseline = event.type === "snapshot" && (await store.cursorGet(tx, machineId)) === undefined;
        }
        for (const [id, row] of await store.threads(tx, machineId, unknown.slice(from, from + ROWS_PAGE))) rows.set(id, row);
      });
    }
    return { rows, version, baseline };
  }

  /** One machine event: the rows, the event log and the cursor, in one transaction. False when the link is no longer the machine's. */
  private async apply(slot: Slot, frame: MachineEventFrame): Promise<boolean> {
    const { team, machineId, linkId } = slot;
    const { db, clock } = this.service;
    const { event } = frame;
    if (event.type === "snapshot" && slot.resumed) {
      // The node no longer keeps every event after the cursor: it says everything, as on a machine's first link.
      slot.shell = newShellState();
      slot.resumed = undefined;
    }
    const { shell, resumed } = slot;
    // Nothing a node says before its snapshot is held against anything, but the receipts it sends ahead of it.
    if (!shell.complete && event.type !== "snapshot" && event.type !== "steer") return true;
    const ids = sessionsOf(event).map((s) => s.sessionId);
    const confirmed = new Map<string, string>();
    for (const s of sessionsOf(event)) {
      if (typeof s.leadModel === "string" && s.leadModel) confirmed.set(s.sessionId, s.leadModel);
    }
    const now = isoMs(clock.now());
    // What the event is held against is read and worked out before the machine's lock is taken: a rejoining machine's
    // snapshot can name thousands of sessions, so reading and diffing their rows stays outside the lock. Only its writes need the lock.
    const unknown = ids.filter((id) => !shell.threads.has(id));
    const { rows, version, baseline } = await this.before(team, machineId, event, unknown);
    // The sessions not in memory, as their rows say.
    const stored = new Map<string, ShellThread>();
    for (const [id, row] of rows) {
      // After a resume the row is what the stream last said, all of it: the session is known as if it were in memory.
      if (resumed && row.tracked && !row.thread.stale) shell.threads.set(id, { ...row.tracked, summary: fromThread(row.thread) });
      else stored.set(id, toShell(row));
    }
    const summaries = () => ids.flatMap((id) => shell.threads.get(id)?.summary ?? []);
    const counted = resumed ? summaries() : [];
    // Which run each session had begun for real before this event: from memory, else as the stream last said.
    const begun = new Map<string, string | undefined>();
    // And whether its computer was asleep and it was at work, as its row last said.
    const slept = new Map<string, boolean>();
    const worked = new Map<string, boolean>();
    // And when it last started with flags and variables of the team's.
    const started = new Map<string, string | undefined>();
    for (const id of ids) {
      const row = rows.get(id);
      const was = shell.threads.get(id) ?? (row?.tracked && { ...row.tracked, summary: row.thread });
      begun.set(id, was?.activeRunId !== undefined && !was.activeRunStarting ? was.activeRunId : undefined);
      slept.set(id, was?.summary.asleep === true);
      worked.set(id, atWork(was?.summary.status));
      started.set(id, was?.toolOptions?.at);
    }
    slot.begun = begun;
    // The memory moves on here. An event that then isn't written starts the stream again from a snapshot with a
    // fresh shell (`supervise`), and one of a link that is no longer the machine's ends it: neither keeps this one.
    const applied = event.type === "caught_up" ? undefined : applyMachineEvent(shell, frame.seq, event, { machineId, now, stored, baseline });
    if (applied && frame.seq === shell.cursor) slot.said = { at: frame.at, snapshot: event.type === "snapshot" };
    if (event.type === "project_removed") resumed?.delete(event.projectId);
    if (resumed && applied) applied.projects = recount(resumed, applied.projects, counted, summaries());
    // Keep the node's completeness evidence across mapper versions. A later legacy run needs the current follow.
    for (const s of sessionsOf(event)) {
      const tracked = shell.threads.get(s.sessionId) as store.Tracked | undefined;
      if (!tracked?.activeRunId || tracked.activeRunStarting) continue;
      const status = s.latestRun?.id === tracked.activeRunId ? s.latestRun.status : s.activeRunStatus;
      if (status !== "running" && status !== "waiting") continue;
      if ("turnInputsComplete" in s && s.turnInputsComplete === true) {
        tracked.turnInputsComplete = true;
        tracked.turnRunIds = s.turnRunIds ?? [];
        if (machineId !== RUNNER_ID && soleInput(machineId, s)) {
          const previous = slot.originals.get(s.sessionId);
          tracked.progressEpoch = previous?.epoch && event.type === "session_updated" && slot.committed !== undefined &&
            Number.isSafeInteger(frame.seq) && frame.seq > slot.committed && sameProgress(previous.summary, event, true)
            ? previous.epoch : crypto.randomUUID();
        }
      } else {
        const latest = s.latestRun;
        tracked.turnRunIds = s.turnRunIds ?? (latest?.id === tracked.activeRunId ? [tracked.activeRunId] : []);
        if (latest?.id === tracked.activeRunId && latest.ordinal === 1) tracked.legacyFirstRun = true;
        else if (latest) tracked.legacyLatestRunId = latest.id;
      }
    }
    const took = new Took();
    const held = await db.transaction(team, async (tx) => {
      took.step("the wait for a connection");
      const holds = await store.holds(tx, machineId, linkId);
      // Its first statement goes out with the transaction's opening, so this is both: the opening and the row's lock.
      took.step("opening and the machine's lock");
      if (!holds) return false;
      // Whether all of it was written: a row passed over has the machine's next link start from a snapshot again.
      let whole = true;
      const writes: Write[] = [];
      const write = (what: string, work: Write["work"]) => void writes.push({ what, work });
      if (!applied) {
        // The node's replay is applied, so every run its restart cut off is in the events by now.
        write("its catching up", async () => {
          await store.caughtUp(tx, clock, machineId, linkId);
          await retryDue(tx);
          await this.sinks.caughtUp?.(tx, machineId);
          // Past the receipts its replay ended with (below).
          if (shell.cursor !== undefined) await store.cursorSet(tx, machineId, shell.cursor, slot.said);
        });
        await writeAll(tx, machineId, writes, took);
        took.step("its writes");
        return true;
      }
      // Only this link writes the machine's rows while it is the machine's, but a few writers outside the stream touch
      // a row (src/tasks/still_up.ts): one that did since they were read leaves the diff behind them, so the event
      // isn't written and the stream starts again from a snapshot.
      if (unknown.length > 0 && (await store.threadsVersion(tx, machineId, unknown)) !== version) throw new Error(`the rows of ${machineId}'s sessions changed while the event was read`);
      if (event.type === "steer") {
        const { type: _type, ...receipt } = event;
        write(`the receipt of steer ${receipt.steerId}`, () => this.sinks.steer?.(tx, machineId, receipt));
      }
      if (event.type === "image") {
        const { projectId } = event;
        write(`the computer image of ${projectId}`, () => this.sinks.image?.(tx, machineId, projectId));
      }
      if (event.type === "box_work") write(`the box work of thread ${event.sessionId}`, () => this.sinks.boxWork?.(tx, machineId, frame.at, event));
      const cached = event.type === "project_removed" || event.type === "snapshot" ? await store.projectsOf(tx, machineId) : [];
      took.step("its reads");
      // A session of a workspace moved here that the team has no row of and that last moved before the move began is
      // the moved workspace's own past (its row is in the move's history, or the move left it out): nothing happened
      // to it here, and a snapshot that finds it tells of nothing, as the self-hosted hub that had its row would not.
      const unseen = new Set(unknown.filter((id) => !stored.has(id)));
      const asked = event.type === "snapshot" && !baseline && unseen.size > 0;
      const past = asked ? await pastOfMove(tx, event.sessions, unseen) : new Set<string>();
      if (asked) took.step("the move's past");
      const transitions = past.size > 0 ? applied.transitions.filter((t) => !past.has(t.threadId)) : applied.transitions;
      for (const id of baseline ? [] : ids) {
        const is = shell.threads.get(id);
        const run = is?.activeRunId;
        if (run === undefined || is?.activeRunStarting !== false || begun.get(id) === run) continue;
        write(`the start of thread ${id}'s run`, () => this.sinks.runStarted?.(tx, machineId, id, run));
      }
      // The last word on each thread, every row in one statement.
      const upserts = new Map<string, ShellThread>();
      for (const t of applied.threads) upserts.set(t.summary.threadId, t);
      const threadRows = [...upserts].map(([id, u]) => {
        const tracked = shell.threads.get(id);
        return { stored: fromShell(u), ...(tracked ? { tracked: trackedOf(tracked) } : {}) };
      });
      if (threadRows.length > 0) write(threadRows.length === 1 ? `thread ${threadRows[0]?.stored.thread.threadId}` : `its ${threadRows.length} threads`, () => upsertThreads(tx, machineId, threadRows, () => void (whole = false)));
      for (const [id, u] of upserts) {
        const turned = slept.has(id) && (slept.get(id) !== (u.summary.asleep === true) || worked.get(id) !== atWork(u.summary.status));
        if (!baseline && turned) write(`thread ${id} asleep, awake or at work`, () => this.sinks.asleep?.(tx, machineId, id));
      }
      for (const [threadId, start] of baseline ? [] : newStarts(shell, started)) {
        write(`what thread ${threadId} started with`, () => this.sinks.toolOptions?.(tx, team, { machineId, threadId }, start));
      }
      // A thread whose summary didn't change may still have a new run or prompt; one whose row, read before the lock,
      // says it already isn't sent, as a rejoining machine's snapshot finds of nearly all its sessions.
      const said = ids.flatMap((threadId) => {
        const tracked = upserts.has(threadId) ? undefined : shell.threads.get(threadId);
        if (!tracked) return [];
        const told = trackedOf(tracked);
        return sameJson(rows.get(threadId)?.tracked, told) ? [] : [{ threadId, tracked: told }];
      });
      write("its threads' runs", () => store.trackedSet(tx, machineId, said));
      if (confirmed.size) write("its lead model receipts", async () => {
        // Publication also holds the event counter. If an early mismatch crossed it, either publication sees
        // the tracked receipt, or this check sees the newly published lead, never neither.
        if (sessionsOf(event).some((s) => confirmed.has(s.sessionId) && confirmed.get(s.sessionId) !== s.model)) await eventsFirst(tx);
        await checkReceipts(tx, clock, machineId, confirmed);
      });
      // Only the node's word on its bots (a snapshot, project_upserted) makes a bot's row; a session's event updates one
      // that is there. And no event writes a bot whose delete is under way: one deleted while its lead still started
      // would come back with that session's next event, from what the shell still holds of it.
      // The bots' rows go first, before any write that tells of something: an event takes the team's events counter,
      // locked until commit, and every other writer of a bot's row (a rename, a removal) writes the row, then its event.
      // Taken the other way round here, a sink's event then the bot's row, a rename of that bot would deadlock with it.
      const declares = event.type === "snapshot" || event.type === "project_upserted";
      const bots: Write[] = [];
      for (const project of applied.projects)
        bots.push({
          what: `bot ${project.projectId}`,
          work: async () => {
            const [row] = await tx<{ there: boolean; moved: boolean; erasing: boolean; checkout: boolean }[]>`select
                exists (select 1 from projects where machine_id = ${machineId} and project_id = ${project.projectId}) as there,
                exists (select 1 from projects where machine_id = ${RUNNER_ID} and project_id = ${project.projectId}) as moved,
                exists (select 1 from project_erases where machine_id = ${machineId} and project_id = ${project.projectId}) as erasing,
                exists (select 1 from project_checkouts where run_machine_id = ${machineId} and node_project_id = ${project.projectId}) as checkout`;
            // A computer removed and joined again still lists the bots it had, which moved when it was removed: a second
            // bot of one id could never move, so the computer couldn't be removed any more.
            if (row?.erasing || row?.checkout || (!row?.there && (!declares || row?.moved))) return;
            // One erased while this computer was away, and not taken off it yet (../../projects/remove.ts `leaveJob`).
            if (!row?.there && (await leaving(tx, machineId, project.projectId))) return;
            await projectsUpsert(tx, machineId, [project]);
          },
        });
      // Rows the node has no session for never resume.
      const present = applied.present;
      if (present) write("its stale threads", async () => void (await store.threadsMarkStale(tx, machineId, present, now)));
      // The hosted machine's snapshot removes none of its bots: its bots are stored rows, not what a snapshot lists; a
      // bot of its goes by project_removed.
      if (event.type === "project_removed" || (event.type === "snapshot" && machineId !== RUNNER_ID)) {
        const removed = removedProjects(
          shell,
          event,
          cached.map((p) => p.projectId),
        );
        for (const projectId of removed) {
          const title = cached.find((p) => p.projectId === projectId)?.title ?? projectId;
          write(`the removal of project ${projectId}`, async () => {
            await projectForget(tx, { machineId, projectId });
            await append(tx, clock, { at: now, type: "project.removed", machineId, projectId, summary: jsPrefix(`Bot "${title}" on ${machineId} was removed`, 200), data: { title } });
          });
        }
      }
      for (const t of transitions) {
        const tracked = shell.threads.get(t.threadId);
        if (!tracked) continue;
        const told = keepPermissionUnderLimit(transitionEvent(t, tracked, machineId));
        // A limit parks its thread and may pause its login, for every instance from this commit on: the usage gate
        // (../usage/usage.ts) has its row before the event is written, and folds the event in after.
        const limit = told.type === "thread.usage_limited" || creditsGone({ ...told, seq: 0 }) ? { tx, team, clock, service: this.service } : undefined;
        write(`the event of thread ${t.threadId}`, () => limit ? appendLimit(limit, told, tracked.turnRunIds) : append(tx, clock, told));
      }
      // A session on a person's plan that went on on the workspace's key at the plan's limit: its thread's account moves
      // to the key and Usage gets its line, once (../../vault/key_fallback.ts).
      for (const s of sessionsOf(event)) {
        if (s.keyFallback !== undefined) write(`the move of thread ${s.sessionId} to the workspace's key`, () => recordKeyFallback(tx, clock, machineId, s));
      }
      // What a thread did is its task's to act on (../follow.ts), on whichever instance takes the job.
      if (transitions.length > 0) write("its tasks' follower", async () => void (await addJob(tx, FOLLOW, {})));
      took.step("readying its writes");
      if (!(await writeAll(tx, machineId, [...bots, ...writes], took))) whole = false;
      // Until a link has caught up, a receipt doesn't move the cursor: it may come ahead of a snapshot, and a
      // link lost between the two would leave out all that the snapshot was to say. A receipt told twice says nothing new.
      const early = slot.committed === undefined && event.type === "steer";
      if (applied.cursor !== undefined && !early) await store.cursorSet(tx, machineId, applied.cursor, slot.said, event.type === "snapshot" ? whole : whole ? undefined : false);
      took.step("its writes");
      return true;
    });
    took.step("the commit");
    const ms = took.held();
    if (ms > EVENT_HELD_LONG_MS) {
      const n = ids.length;
      console.warn(`executor: a ${event.type} of ${machineId} of team ${team} (${n} ${n === 1 ? "session" : "sessions"}) held its transaction ${Math.round(ms)} ms: ${took}`);
    }
    if (held) this.followActive(slot, sessionsOf(event));
    // A replay names only the sessions that changed: one that worked on through the outage is followed again now.
    if (held && resumed && event.type === "caught_up") this.followActive(slot, [...shell.threads].map(([sessionId, t]) => ({ sessionId, activeRunId: t.activeRunId, status: t.summary.status })));
    return held;
  }

  /**
   * Follows a session the moment a run of it is active, and lets the follow idle out once none is, so whoever reads
   * it sees its tool calls, text and usage from the start.
   */
  private followActive(slot: Slot, sessions: readonly { sessionId: string; activeRunId?: string | undefined; status: string }[]): void {
    for (const s of sessions) {
      const active = s.activeRunId !== undefined || s.status === "running" || s.status === "waiting";
      const r = { machineId: slot.machineId, threadId: s.sessionId };
      if (active) {
        if (!this.views.pin(slot.team, r)) void this.views.follow(slot.team, r).catch(() => {});
      } else this.views.release(slot.team, r);
    }
  }
}

/** A session's summary status that its lead's chat reads as at work (src/leads/mirror.ts `leadWorking`). */
const atWork = (status: string | undefined) => status === "running" || status === "waiting";

const PERMISSION_EVENT_SUMMARY_MAX = 500;

/** Clips `text` to at most `max` UTF-16 code units with a trailing ellipsis, never splitting a surrogate pair. */
function clipUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return max === 1 ? "…" : "";
  let cut = max - 1;
  if (cut > 0 && text.charCodeAt(cut - 1) >= 0xd800 && text.charCodeAt(cut - 1) <= 0xdbff) cut--;
  return `${text.slice(0, cut)}…`;
}

/**
 * Keeps a `thread.waiting` event's JSON `data` within `MAX_DATA_BYTES` so `events.ts`'s `trim()` never replaces it
 * with `{"truncated": true}` and drops `data.permission` (the full summary lives in `threads.tracked.pending`).
 */
function keepPermissionUnderLimit(event: NewEvent): NewEvent {
  if (event.type !== "thread.waiting" || !event.data || typeof event.data !== "object") return event;
  const raw = event.data as Record<string, unknown>;
  const perm = raw.permission as { requestId?: unknown; toolName?: unknown; summary?: unknown } | undefined;
  if (!perm || typeof perm !== "object" || typeof perm.summary !== "string") return event;
  if (Buffer.byteLength(JSON.stringify(raw)) <= MAX_DATA_BYTES) return event;
  const data: Record<string, unknown> = { ...raw, permission: { ...perm, summary: clipUnits(perm.summary, PERMISSION_EVENT_SUMMARY_MAX) } };
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_DATA_BYTES && "error" in data) delete data.error;
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_DATA_BYTES) {
    const p = data.permission as { summary: string };
    let lo = 0;
    let hi = p.summary.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      p.summary = clipUnits(perm.summary, mid);
      if (Buffer.byteLength(JSON.stringify(data)) <= MAX_DATA_BYTES) lo = mid;
      else hi = mid - 1;
    }
    p.summary = clipUnits(perm.summary, lo);
  }
  return { ...event, data };
}

/** A computer runs every bot's sessions, over one connection. */
export const executors = perInstance((service) => sharedByAll("a computer runs every bot's sessions", new Executors(service)));
