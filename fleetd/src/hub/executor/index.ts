// The hub's side of every node's sessions: the node link hands
// each welcomed socket over with `attach`, every session-side frame with `handleFrame`, and its close with
// `detachLink`. The executor subscribes to the machine stream, keeps the hub's thread and project caches from it,
// logs the transitions as events, and makes session calls, matching each reply to its call by frame id.
import type { ClaudeLogin, MachineId, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type {
  CloneProgressFrame,
  MachineEvent,
  MachineEventFrame,
  RunnerInfo,
  SessionCall,
  SessionCallFrame,
  SessionOutput,
  SessionReplyFrame,
  SteerReceipt,
  ThreadEventFrame,
} from "../../shared/sessions.ts";
import { jsPrefix } from "../../shared/text.ts";
import type { Hub } from "../api/hub.ts";
import { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { keyFallbackMove } from "../claude_accounts/fallback.ts";
import { getOn } from "../people/store.ts";
import { ProfileStore } from "../projects/profiles.ts";
import { executorHooks } from "./hooks.ts";
import { pause } from "../serve/every.ts";
import { events, type NewEvent } from "../store/events.ts";
import { type StoredThread as StoreThread, store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { ExecutorError, type NodeOperation } from "./error.ts";
import {
  applyMachineEvent,
  fromThread,
  newShellState,
  removedProjects,
  type ShellState,
  type StoredThread,
  type TrackedThread,
  toThread,
  transitionEvent,
} from "./shell_mapper.ts";
import { type SendOpts, sendWith as sendThread } from "./sessions.ts";
import { Views } from "./views.ts";
import { backoffMs, fromSessionError, namesAPr, PATIENCE_MS, READ_TIMEOUT_MS } from "./rules.ts";
import { newUuid } from "./ids.ts";
import { diskFull } from "../../shared/errors.ts";
import { step } from "../../shared/timing.ts";

export { ExecutorError, type NodeOperation } from "./error.ts";
export { newUuid, uuidFrom } from "./ids.ts";

/** The activity tracker (T2253's src/hub/executor/activity.ts, `hub.area("activity")`), once its area exists. */
type ActivityArea = { onThreadEvent(machineId: MachineId, frame: ThreadEventFrame): void };

/** `hub.peek(name)` (D355): an area another module owns, if it was made; never makes one. */
export const peek = <T>(hub: Hub, name: string): T | undefined => hub.peek<T>(name);

/** A hub -> node frame the executor sends: a session call (node_link.rs `HubToNode::SessionCall`). */
export type HubToNodeSession = { t: "session_call" } & SessionCallFrame;

/** The node -> hub frames the executor takes (node_link.rs `NodeToHub`'s session side). */
export type NodeToHubSession =
  | ({ t: "session_reply" } & SessionReplyFrame)
  | ({ t: "machine_event" } & MachineEventFrame)
  | ({ t: "thread_event" } & ThreadEventFrame)
  | ({ t: "clone_progress" } & CloneProgressFrame);

/** A sender over one welcomed node link, which the link builds per socket. `linkId` tells a newer link from the one it replaced. */
export type NodeSessions = { linkId: number; send(frame: HubToNodeSession): boolean | void };

export {
  backoffMs,
  LAUNCH_TIMEOUT_MS,
  namesAPr,
  PATIENCE_MS,
  READ_TIMEOUT_MS,
  REMOVE_TIMEOUT_MS,
  STOP_TIMEOUT_MS,
  SUMMARY_TAIL_MAX,
  WATCH_IDLE_MS,
} from "./rules.ts";

export const threadRef = (machineId: MachineId, threadId: string): ThreadRef => ({ machineId, threadId });

function toStored(s: StoreThread): StoredThread {
  return {
    summary: fromThread(s.thread),
    ...(s.lastSequence !== undefined ? { lastSequence: Math.max(0, s.lastSequence) } : {}),
    ...(s.lastRunId !== undefined ? { lastRunId: s.lastRunId } : {}),
    ...(s.lastRunStatus !== undefined ? { lastRunStatus: s.lastRunStatus } : {}),
  };
}

function fromStored(s: StoredThread): StoreThread {
  return {
    thread: toThread(s.summary),
    ...(s.lastSequence !== undefined ? { lastSequence: s.lastSequence } : {}),
    ...(s.lastRunId !== undefined ? { lastRunId: s.lastRunId } : {}),
    ...(s.lastRunStatus !== undefined ? { lastRunStatus: s.lastRunStatus } : {}),
  };
}

/** The node of a live link said it had sent everything it replayed on it. */
export type CaughtUp = { atMs: number; head: number };

type Pending = { resolve: (reply: SessionReplyFrame["result"]) => void; reject: (error: Error) => void };

type Slot = {
  link?: NodeSessions;
  /** Aborted when the link is replaced or dropped: its supervisor stops. */
  stop?: AbortController;
  /** Machine events waiting for the supervisor, applied in order. */
  inbox: MachineEventFrame[];
  wake?: () => void;
  /** The link whose subscription the node accepted, while its supervisor runs: live only while it is `link`'s. */
  liveLink?: number;
  /** When `liveLink` was last set, in ms. */
  liveSinceMs: number;
  caughtUp?: CaughtUp;
  /** What the hub settles at each link before it subscribes (`sinks.beforeSubscribe`): every send there waits on it. */
  settling?: Promise<void>;
  shell: ShellState;
  /** The event being applied: a new link's supervisor starts after it, as a full disk can hold it. */
  applying?: Promise<void>;
  /** Calls in flight on the current link, by frame id. */
  pending: Map<string, Pending>;
};

/** Whether the slot's link is the one its node accepted the subscription on. */
const slotLive = (s: Slot) => s.liveLink !== undefined && s.link?.linkId === s.liveLink;

/** A watcher of one boolean per machine (the Rust executor's `watch` channels). */
class Flags {
  private readonly values = new Map<MachineId, boolean>();
  private readonly waiters = new Map<MachineId, Set<() => void>>();
  get(m: MachineId): boolean {
    return this.values.get(m) ?? false;
  }
  set(m: MachineId, value: boolean): void {
    if (this.get(m) === value) return;
    this.values.set(m, value);
    const waiting = this.waiters.get(m);
    if (!waiting) return;
    this.waiters.delete(m);
    for (const w of waiting) w();
  }
  /** Resolves once the flag changes. */
  changed(m: MachineId, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(m) ?? new Set();
      this.waiters.set(m, set);
      const done = () => {
        set.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      set.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }
  /** Resolves once the flag is `value`, at once if it is. */
  async until(m: MachineId, value: boolean, signal?: AbortSignal): Promise<void> {
    while (this.get(m) !== value && !signal?.aborted) await this.changed(m, signal);
  }
}

/** Told of each finished command whose output names a GitHub PR (the train). */
export type PrSink = (r: ThreadRef) => void;
/** Told of each skill a session ran with the Skill tool, by the name it ran (the skills area). */
export type SkillSink = (r: ThreadRef, skill: string) => void;
/** Told when a machine's node has reported every run its restart cut off (the tasks area). */
export type CaughtUpSink = (machineId: MachineId) => void;
/** Told of each steer receipt, in stream order (the steer area). */
export type SteerSink = (machineId: MachineId, receipt: SteerReceipt) => void;
/** Told of each clone's progress (the projects area). */
export type CloneSink = (frame: CloneProgressFrame) => void;
/** Told of each thread event of a followed session (the executor's thread views). */
export type ThreadSink = (machineId: MachineId, frame: ThreadEventFrame) => void;

export class Executors {
  private readonly machines = new Map<MachineId, Slot>();
  private trackedVersion_ = 0;
  /** Per machine: true while live. `awaitLive` waits on it. */
  readonly live = new Flags();
  /** Per machine: true once the link server announced the machine online by its runner's verdict. */
  readonly ready = new Flags();
  /** Per machine: the runner as the node last reported it. */
  private readonly runners = new Map<MachineId, RunnerInfo>();
  private readonly snapshotWaiters = new Set<ThreadSink>();
  sinks: {
    pr?: PrSink;
    skill?: SkillSink;
    caughtUp?: CaughtUpSink;
    steer?: SteerSink;
    clone?: CloneSink;
    thread?: ThreadSink;
    /** The time area's cursor of the node's spans outbox, sent with each subscribe. */
    spansAfter?: (machineId: MachineId) => number | undefined;
    /** Settled at each link before the subscribe, and before any send there: the orders' GitHub tokens that ended while
     * the machine or the hub was away are renewed first (github_app/sessions.ts `renewOnLink`). */
    beforeSubscribe?: (machineId: MachineId) => Promise<void>;
  } = {};

  /** The followed sessions: tail, actions, work, window. */
  readonly views: Views = new Views(this);

  constructor(readonly hub: Hub) {}

  /** Each thread event to the activity tracker (src/hub/executor/activity.ts, looked up at run time) and the sink. */
  feedActivity(machineId: MachineId, frame: ThreadEventFrame): void {
    if (frame.event.type === "snapshot") for (const notify of this.snapshotWaiters) notify(machineId, frame);
    try {
      peek<ActivityArea>(this.hub, "activity")?.onThreadEvent(machineId, frame);
    } catch (error) {
      console.error("executor: activity failed on a thread event:", error);
    }
    this.sinks.thread?.(machineId, frame);
  }

  private slot(machineId: MachineId): Slot {
    let slot = this.machines.get(machineId);
    if (!slot) {
      slot = { inbox: [], liveSinceMs: 0, shell: newShellState(), pending: new Map() };
      this.machines.set(machineId, slot);
    }
    return slot;
  }

  private dropPending(slot: Slot): void {
    for (const p of slot.pending.values()) p.reject(new Error("the node link dropped before the node answered"));
    slot.pending.clear();
  }

  /** Takes over the machine's link and (re)subscribes. Idempotent for the same link. */
  attach(machineId: MachineId, sessions: NodeSessions): void {
    this.takeLink(machineId, sessions, false);
  }

  /**
   * Subscribes again on a link that is up but not live (its heartbeats arrive, `hub/link`): its supervisor is replaced
   * by a new one. Does nothing once the link is live, or after a newer link took over.
   */
  reattach(machineId: MachineId, sessions: NodeSessions): void {
    this.takeLink(machineId, sessions, true);
  }

  private takeLink(machineId: MachineId, sessions: NodeSessions, again: boolean): void {
    const slot = this.slot(machineId);
    // Two links of one machine can get here in either order: an older one coming late must not take over.
    const current = slot.link?.linkId;
    if (current !== undefined && (current > sessions.linkId || (current === sessions.linkId && (!again || slot.liveLink === current)))) return;
    slot.stop?.abort();
    this.endLive(machineId, slot);
    slot.link = sessions;
    slot.inbox = [];
    // Replies to calls on the old link never come: their waiters fail.
    this.dropPending(slot);
    const stop = new AbortController();
    slot.stop = stop;
    void this.supervise(machineId, slot, sessions.linkId, stop.signal);
  }

  /** Drops the link. The machine's shell state is kept, so a later attach resumes from its cursor. */
  detach(machineId: MachineId): void {
    this.setRunnerReady(machineId, false);
    const slot = this.machines.get(machineId);
    if (!slot) return;
    slot.link = undefined;
    slot.inbox = [];
    this.dropPending(slot);
    slot.stop?.abort();
    slot.stop = undefined;
    this.endLive(machineId, slot);
  }

  /** Drops the link only if it is still `linkId` (a newer link may have taken over). */
  detachLink(machineId: MachineId, linkId: number): void {
    if (this.machines.get(machineId)?.link?.linkId === linkId) this.detach(machineId);
  }

  /** Clears the slot's live link, and ends its thread follows, when its link is replaced or dropped. */
  private endLive(machineId: MachineId, slot: Slot): void {
    slot.liveLink = undefined;
    slot.wake?.();
    this.views.dropMachine(machineId);
    this.live.set(machineId, false);
  }

  isConnected(machineId: MachineId): boolean {
    const slot = this.machines.get(machineId);
    return slot !== undefined && slotLive(slot);
  }

  /** What the 2026-11-08 outage left: the link up and heartbeating, its executor not live. */
  goDarkForTest(machineId: MachineId): void {
    const slot = this.machines.get(machineId);
    if (slot) slot.liveLink = undefined;
    this.live.set(machineId, false);
  }

  /** When the machine's current link went live, in ms; undefined while it has no live link. */
  liveSince(machineId: MachineId): number | undefined {
    return this.isConnected(machineId) ? this.machines.get(machineId)?.liveSinceMs : undefined;
  }

  /** When the node of the live link said it had reported every run its restart cut off. */
  caughtUp(machineId: MachineId): CaughtUp | undefined {
    return this.isConnected(machineId) ? this.machines.get(machineId)?.caughtUp : undefined;
  }

  /** Returns once the machine's node accepted the subscription, at once if it has. */
  awaitLive(machineId: MachineId, signal?: AbortSignal): Promise<void> {
    return this.live.until(machineId, true, signal);
  }

  async awaitRunHistory(thread: ThreadRef, runId: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const { machineId, threadId } = thread;
    if (this.isConnected(machineId) && this.views.runStatus(thread, runId) === undefined) {
      const snapshot = new AbortController();
      const notify: ThreadSink = (machine, frame) => {
        if (machine === machineId && frame.sessionId === threadId) snapshot.abort();
      };
      this.snapshotWaiters.add(notify);
      await this.live.changed(machineId, AbortSignal.any([signal, snapshot.signal]));
      this.snapshotWaiters.delete(notify);
    }
    if (!this.isConnected(machineId)) await this.awaitLive(machineId, signal);
  }

  /** The link server sets this after it announced the machine online, and clears it when the runner turns unusable. */
  setRunnerReady(machineId: MachineId, ready: boolean): void {
    this.ready.set(machineId, ready);
  }

  isReady(machineId: MachineId): boolean {
    return this.ready.get(machineId);
  }

  /** Live, and announced online: what the offline queue waits for before it delivers anything. */
  async awaitReady(machineId: MachineId, signal?: AbortSignal): Promise<void> {
    while (!(this.isConnected(machineId) && this.isReady(machineId)) && !signal?.aborted) {
      // One wait per flag; the one that doesn't fire is taken back, so no waiter outlives its turn.
      const turn = new AbortController();
      const stop = () => turn.abort();
      signal?.addEventListener("abort", stop, { once: true });
      await Promise.race([this.live.changed(machineId, turn.signal), this.ready.changed(machineId, turn.signal)]);
      turn.abort();
      signal?.removeEventListener("abort", stop);
    }
  }

  cachedRunner(machineId: MachineId): RunnerInfo | undefined {
    return this.runners.get(machineId);
  }

  rememberRunner(machineId: MachineId, info: RunnerInfo): void {
    this.runners.set(machineId, info);
    try {
      this.keepLogin(machineId, info.login ?? "unknown");
    } catch (error) {
      console.error(`${machineId}'s Claude login was not kept:`, error);
    }
  }

  /** Keeps the machine's own Claude login with it, and says so when it changes: its status needn't (verdictOf). A first
   * "unknown" is kept too: checked, and it couldn't tell, which isn't a machine nothing was said of. */
  private keepLogin(machineId: MachineId, claudeLogin: ClaudeLogin): void {
    const machine = store(this.hub).machineGet(machineId);
    if (machine === undefined || machine.claudeLogin === claudeLogin) return;
    store(this.hub).machineUpsert({ ...machine, claudeLogin });
    const summary = {
      logged_in: `Claude is logged in on ${machineId}`,
      logged_out: `Claude is logged out on ${machineId}`,
      unknown: `fleetd couldn't tell whether Claude is logged in on ${machineId}`,
    }[claudeLogin];
    events(this.hub).append({ at: isoMs(this.hub.clock.now()), type: "machine.claude_login", machineId, summary, data: { claudeLogin } });
  }

  /** Every session-side frame the node sends, as the link received it. */
  handleFrame(machineId: MachineId, frame: NodeToHubSession): void {
    switch (frame.t) {
      case "session_reply": {
        const slot = this.machines.get(machineId);
        const pending = slot?.pending.get(frame.id);
        if (!slot || !pending) return;
        slot.pending.delete(frame.id);
        pending.resolve(frame.result);
        return;
      }
      case "machine_event": {
        if (frame.event.type === "runner_info") {
          const { type: _type, ...info } = frame.event;
          this.rememberRunner(machineId, info);
        }
        if (frame.event.type === "session_updated") this.views.touched(threadRef(machineId, frame.event.sessionId));
        const slot = this.machines.get(machineId);
        if (!slot?.link) return;
        slot.inbox.push({ seq: frame.seq, at: frame.at, event: frame.event });
        slot.wake?.();
        return;
      }
      case "thread_event": {
        const { t: _t, ...thread } = frame;
        this.views.applyFrame(machineId, thread);
        this.feedActivity(machineId, thread);
        if (thread.event.type === "item") {
          const r = { machineId, threadId: thread.sessionId };
          if (namesAPr(thread.event)) executorHooks(this.hub).foundPr(r);
          executorHooks(this.hub).foundPushes(r, [thread.event]);
        }
        return;
      }
      case "clone_progress": {
        const { t: _t, ...progress } = frame;
        this.sinks.clone?.(progress);
        return;
      }
    }
  }

  /** Settles once what the machine's current link settles first is done (`sinks.beforeSubscribe`). */
  settled(machineId: MachineId): Promise<void> {
    return this.machines.get(machineId)?.settling ?? Promise.resolve();
  }

  /** One `session_call` and its `session_reply`, at most `waitMs`. */
  async call(machineId: MachineId, operation: NodeOperation, call: SessionCall, waitMs: number): Promise<SessionOutput> {
    return step("node", `${operation} ${call.op}`, () => this.ask(machineId, operation, call, waitMs, waitMs));
  }

  /**
   * `call` for a launch or a send, which a busy node can take long to answer: one with no answer in `waitMs` goes again
   * under the same frame id, at doubling gaps, until PATIENCE_MS has passed, and the first answer to any copy is the
   * answer. The node dedupes the copies (a launch on its session id, a send on its run id), so a slow node starts or
   * sends once. Only the node's refusal, a link that drops (the machine went offline) or that much silence fails it.
   */
  callPatient(machineId: MachineId, operation: NodeOperation, call: SessionCall, waitMs: number, onHanded?: () => void): Promise<SessionOutput> {
    return step("node", `${operation} ${call.op}`, () => this.ask(machineId, operation, call, waitMs, Math.max(PATIENCE_MS, waitMs), onHanded));
  }

  private async ask(machineId: MachineId, operation: NodeOperation, call: SessionCall, waitMs: number, patienceMs: number, onHanded?: () => void): Promise<SessionOutput> {
    const session = "sessionId" in call && call.op !== "launch" && call.op !== "read_image" && call.op !== "read_download" && call.op !== "window" && call.op !== "release" && call.op !== "withdraw"
      ? call.sessionId
      : undefined;
    const slot = this.machines.get(machineId);
    const link = slot?.link;
    if (!slot || !link) throw ExecutorError.notConnected(machineId);
    const id = newUuid();
    const reply = new Promise<SessionReplyFrame["result"]>((resolve, reject) => slot.pending.set(id, { resolve, reject }));
    // A link that refuses the frame (its socket closed) is no live link, as Rust's failed `send` is.
    const sendCopy = () => {
      let sent: boolean | void;
      try {
        sent = link.send({ t: "session_call", id, call });
      } catch {
        sent = false;
      }
      if (sent === false) {
        slot.pending.delete(id);
        throw ExecutorError.notConnected(machineId);
      }
    };
    sendCopy();
    onHanded?.();
    const started = Date.now();
    const until = started + patienceMs;
    let gap = waitMs;
    let copies = 1;
    let next = started + waitMs;
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), Math.max(Math.min(next, until) - Date.now(), 0));
      });
      let result: SessionReplyFrame["result"] | "timeout";
      try {
        result = await Promise.race([reply, timeout]);
      } catch (error) {
        // A patient call's link dropped: the machine is offline, and its caller waits for it as for any. The request
        // had gone out, so the node may have taken it.
        if (patienceMs > waitMs) throw ExecutorError.notConnected(machineId, true);
        throw ExecutorError.failed(machineId, operation, (error as Error).message);
      } finally {
        clearTimeout(timer);
      }
      if (result !== "timeout") {
        if ("ok" in result) return result.ok;
        throw fromSessionError(machineId, operation, session, result.err);
      }
      if (Date.now() >= until) {
        slot.pending.delete(id);
        throw ExecutorError.failed(machineId, operation, `no answer within ${Math.floor(patienceMs / 1000)} s`);
      }
      console.info(
        `executor: a busy node hasn't answered yet; the request goes again (${machineId}, ${operation}, waited ${Math.floor((Date.now() - started) / 1000)} s, ${copies} sent)`,
      );
      sendCopy();
      copies += 1;
      gap *= 2;
      next = Date.now() + gap;
    }
  }

  /** One link's lifetime: subscribe after the stored cursor, then apply the machine stream until detached. */
  private async supervise(machineId: MachineId, slot: Slot, linkId: number, signal: AbortSignal): Promise<void> {
    if (slot.applying) await slot.applying;
    if (signal.aborted) return;
    const cursor = store(this.hub).cursorGet(machineId);
    // A replay only carries changed rows, and project counts need every row, so the first stream in this process
    // starts from a snapshot; it is diffed against the stored summaries, so nothing is missed.
    const after = slot.shell.complete && cursor !== undefined ? Math.max(0, cursor) : undefined;
    const baseline = cursor === undefined;
    // The agents' Mac hosts no session and refuses a subscription: its link is live once it is up.
    const toolOnly = store(this.hub).machineGet(machineId)?.agentsMac === true;
    // Before the node's sessions are read (its cut-off runs resume from them) and before any send: the node holds the
    // wakes it found at its start for this subscribe.
    if (!toolOnly && this.sinks.beforeSubscribe) {
      const settling = this.sinks.beforeSubscribe(machineId).catch((error) => console.warn(`executor: what a link settles first failed (${machineId}):`, error));
      slot.settling = settling;
      await settling;
      if (signal.aborted) return;
    }
    for (let attempt = 0; !toolOnly && !signal.aborted; ) {
      try {
        const spansAfter = this.sinks.spansAfter?.(machineId);
        await this.call(
          machineId,
          "read",
          {
            op: "subscribe",
            ...(after !== undefined ? { after } : {}),
            // A snapshot after a hub restart: the steer receipts since the cursor come with it.
            ...(after === undefined && cursor !== undefined ? { receiptsAfter: Math.max(0, cursor) } : {}),
            ...(spansAfter !== undefined ? { spansAfter } : {}),
            caughtUp: true,
          },
          READ_TIMEOUT_MS,
        );
        break;
      } catch (error) {
        if (error instanceof ExecutorError && error.kind === "not_connected") return;
        if (signal.aborted) return;
        const delay = backoffMs(attempt++, Math.random());
        console.warn(`node ${machineId} refused the session subscription; retrying in ${delay} ms: ${(error as Error).message}`);
        await pause(delay, signal);
      }
    }
    if (signal.aborted || slot.link?.linkId !== linkId) return;
    slot.liveLink = linkId;
    slot.liveSinceMs = this.hub.clock.now();
    slot.caughtUp = undefined;
    this.live.set(machineId, true);
    // One abort listener for the link's life, waking whichever wait is current.
    const wake = () => slot.wake?.();
    signal.addEventListener("abort", wake, { once: true });
    while (!signal.aborted) {
      // A supervisor slow to stop applies nothing once a newer link took over: its subscription replays it.
      if (slot.link?.linkId !== linkId) break;
      const frame = slot.inbox.shift();
      if (!frame) {
        await new Promise<void>((resolve) => {
          slot.wake = resolve;
        });
        slot.wake = undefined;
        continue;
      }
      slot.applying = this.handleMachineEvent(machineId, frame.seq, frame.event, baseline).catch((error) => console.error(`executor: machine event from ${machineId} failed:`, error));
      await slot.applying;
      slot.applying = undefined;
    }
    signal.removeEventListener("abort", wake);
  }

  /** Applies one machine stream event: caches, the event log, the cursor. */
  async handleMachineEvent(machineId: MachineId, seq: number | undefined, event: MachineEvent, baseline: boolean): Promise<void> {
    if (event.type === "caught_up") return this.caughtUpNow(machineId);
    this.followActive(machineId, event);
    this.flagRefused(machineId, event);
    this.recordKeyFallback(machineId, event);
    if (event.type === "steer") {
      const { type: _type, ...receipt } = event;
      const held = this.write("steer receipt write", () => this.sinks.steer?.(machineId, receipt));
      if (held) await held;
    }
    const slot = this.machines.get(machineId);
    if (!slot) return;
    const ids =
      event.type === "snapshot" ? event.sessions.map((s) => s.sessionId) : event.type === "session_updated" ? [event.sessionId] : [];
    const stored = new Map<string, StoredThread>();
    for (const id of ids.filter((id) => !slot.shell.threads.has(id))) {
      const row = store(this.hub).threadGet(threadRef(machineId, id));
      if (row) stored.set(id, toStored(row));
    }
    const now = isoMs(this.hub.clock.now());
    // Which start's left-out MCP servers each session's summary named before this event (`mcpSkipped`'s time).
    const skippedBefore = new Map(ids.map((id) => [id, slot.shell.threads.get(id)?.mcpSkipped?.at]));
    const startedBefore = new Map(ids.map((id) => [id, slot.shell.threads.get(id)?.toolOptions?.at]));
    const applied = applyMachineEvent(slot.shell, seq, event, { machineId, now, stored, baseline });
    this.trackedVersion_++;
    for (const id of ids) {
      const started = slot.shell.threads.get(id)?.toolOptions;
      if (started && started.at !== startedBefore.get(id)) queueMicrotask(() => executorHooks(this.hub).startedWith({ machineId, threadId: id }, started));
    }
    // A start that left MCP servers out, as its summary first says so (the frame a run's start went on: never the one
    // that carries an older start's fields on, which name the same time): told once, whatever frame brought it.
    for (const id of ids) {
      const skipped = slot.shell.threads.get(id)?.mcpSkipped;
      if (skipped && skipped.at !== skippedBefore.get(id)) queueMicrotask(() => executorHooks(this.hub).skippedMcp({ machineId, threadId: id }, skipped.change, skipped.at));
    }
    const upserts: StoredThread[] = [];
    for (const t of applied.threads) {
      const at = upserts.findIndex((u) => u.summary.threadId === t.summary.threadId);
      if (at >= 0) upserts[at] = t;
      else upserts.push(t);
    }
    // A snapshot's projects first: its sessions' rows go only to projects the hub has.
    if (applied.projects.length > 0) {
      const held = this.write("project write", () => store(this.hub).projectsUpsertMany(machineId, applied.projects as never));
      if (held) await held;
    }
    // TODO(executor): a long reply's headline from a thread read, once the thread views are ported.
    for (const u of upserts) {
      const held = this.write("thread write", () => {
        // A session its node kept of a removed project is no row of the hub's: each start's erase of what deleted
        // projects left found them again and erased them for 20 s before machines could link.
        if (!store(this.hub).projectKnown({ machineId, projectId: u.summary.projectId })) return;
        // A computer that went to sleep or woke changes no status: its chat is told here.
        const was = store(this.hub).threadGet(threadRef(machineId, u.summary.threadId))?.thread.asleep === true;
        store(this.hub).threadUpsert(fromStored(u));
        if (was !== (u.summary.asleep === true)) {
          const thread = { machineId, threadId: u.summary.threadId, projectId: u.summary.projectId };
          queueMicrotask(() => executorHooks(this.hub).sleptOrWoke(thread));
        }
      });
      if (held) await held;
    }
    if (applied.present) {
      // Rows the node has no session for never resume.
      const { present } = applied;
      const held = this.write("stale marking", () => store(this.hub).threadsMarkStale(machineId, present, now));
      if (held) await held;
    }
    if (event.type === "project_removed" || event.type === "snapshot") this.pruneProjects(machineId, slot, event, now);
    for (const t of applied.transitions) {
      const tracked = slot.shell.threads.get(t.threadId);
      if (!tracked) continue;
      const event = transitionEvent(t, tracked, machineId);
      const held = this.write("event append", () => events(this.hub).append(event));
      if (held) await held;
    }
    const { cursor } = applied;
    if (cursor !== undefined) {
      const held = this.write("cursor write", () => store(this.hub).cursorSet(machineId, cursor));
      if (held) await held;
    }
  }

  /**
   * One write of what a node's event changes. While the disk is full it is tried again until there is room, and the
   * node's later events wait their turn behind it: a write given up on was a run's end nobody ever heard of, as the
   * next event's cursor went past it. Any other error is logged and passed over. Undefined once done, so an event is
   * applied in one go but for a full disk.
   */
  private write(what: string, run: () => void): Promise<void> | undefined {
    try {
      run();
      return undefined;
    } catch (error) {
      console.error(`executor: ${what} failed:`, error);
      if (!diskFull(error)) return undefined;
    }
    return (async () => {
      const { signal } = this.hub.shutdown;
      while (!signal.aborted) {
        await pause(DISK_FULL_RETRY_MS, signal);
        try {
          return run();
        } catch (error) {
          if (!diskFull(error)) return console.error(`executor: ${what} failed:`, error);
        }
      }
    })();
  }

  /**
   * Follows a session the moment a run of it is active, and lets the follow idle out once none is, so the live lanes
   * see its tool calls, text and usage from the start.
   */
  private followActive(machineId: MachineId, event: MachineEvent): void {
    const sessions = event.type === "snapshot" ? event.sessions : event.type === "session_updated" ? [event] : [];
    for (const s of sessions) {
      const active = s.activeRunId !== undefined || s.status === "running" || s.status === "waiting";
      const r = threadRef(machineId, s.sessionId);
      if (active) {
        if (!this.views.pin(r)) void this.views.follow(r).catch(() => {});
      } else if (this.views.isFollowed(r)) this.views.release(r);
    }
  }

  /** A session whose model claude refused runs on the runner's own: the profiles on that model are marked refused. */
  private flagRefused(machineId: MachineId, event: MachineEvent): void {
    const sessions = event.type === "snapshot" ? event.sessions : event.type === "session_updated" ? [event] : [];
    for (const s of sessions) {
      if (s.modelRefused === undefined) continue;
      const why = `claude on ${machineId} refused ${s.modelRefused} at ${s.createdAt}: agents run on ${s.model} instead until you set this again.`;
      try {
        if (new ProfileStore(this.hub.db.conn).refuse(s.modelRefused, s.createdAt, why)) {
          console.warn(`claude on ${machineId} refused ${s.modelRefused}; its profiles flagged`);
        }
      } catch (error) {
        console.warn("a refused model was not flagged:", error);
      }
    }
  }

  /** A session on a person's own plan that went on on the workspace's key at the plan's limit: its thread now runs on
   * the key, and Usage gets a line (claude_accounts/fallback.ts). */
  private recordKeyFallback(machineId: MachineId, event: MachineEvent): void {
    const sessions = event.type === "snapshot" ? event.sessions : event.type === "session_updated" ? [event] : [];
    for (const s of sessions) {
      if (s.keyFallback === undefined) continue;
      try {
        const accounts = new ClaudeAccountStore(this.hub.db);
        const name = getOn(this.hub.db.conn, s.keyFallback.personId)?.name ?? "A member";
        const move = keyFallbackMove(accounts.threadAccountKey(machineId, s.sessionId), s.keyFallback, name);
        if (move === undefined) continue;
        accounts.setThreadAccountKey(machineId, s.sessionId, move.account);
        this.append({
          at: s.keyFallback.at,
          type: "usage.key_fallback",
          machineId,
          projectId: s.projectId,
          threadId: s.sessionId,
          summary: jsPrefix(move.data.text, 200),
          data: move.data,
        });
      } catch (error) {
        console.warn("a move to the workspace's key was not recorded:", error);
      }
    }
  }

  /** The node's replay is applied, so every run its restart cut off is logged by now. */
  private caughtUpNow(machineId: MachineId): void {
    const slot = this.machines.get(machineId);
    if (!slot) return;
    slot.caughtUp = { atMs: this.hub.clock.now(), head: events(this.hub).head() };
    // A link back after a drop: its follows ended with it, and a replay carries only the sessions that changed, so one
    // that ran on through the outage is followed again now, not at its next change or the sweep's minutes later.
    for (const [id, t] of slot.shell.threads) {
      const r = threadRef(machineId, id);
      if (t.activeRunId !== undefined && !this.views.isFollowed(r)) void this.views.follow(r).catch(() => {});
    }
    this.sinks.caughtUp?.(machineId);
  }

  /** Projects the node removed: drop local checkouts, and drop the bot only when explicitly removed (never on a clean/rejoined machine snapshot when the bot lives on). */
  private pruneProjects(machineId: MachineId, slot: Slot, event: MachineEvent, now: string): void {
    const s = store(this.hub);
    const cached = s.projectsList(machineId);
    const checkouts = this.hub.db.conn
      .query<{ node_project_id: string }, [string]>("SELECT node_project_id FROM project_checkouts WHERE run_machine_id = ?")
      .all(machineId)
      .map((r) => r.node_project_id);
    const knownIds = [...new Set([...cached.map((p) => p.projectId), ...checkouts])];
    for (const projectId of removedProjects(slot.shell, event, knownIds)) {
      s.checkoutDelete(machineId, projectId);
      const r: ProjectRef = { machineId, projectId };
      const erased = this.hub.db.conn
        .query("SELECT 1 FROM project_erases WHERE machine_id = ? AND project_id = ?")
        .get(machineId, projectId) !== null;
      // On snapshot, a wiped/reinstalled node must never silently delete workspace bots unless explicitly erased.
      if (event.type === "snapshot" && !erased) continue;
      // On project_removed, keep the bot if its lead runs elsewhere or another machine holds a checkout of it.
      if (!erased) {
        const elsewhere =
          this.hub.db.conn
            .query("SELECT 1 FROM leads WHERE machine_id = ? AND project_id = ? AND coalesce(thread_machine, machine_id) != ?")
            .get(machineId, projectId, machineId) !== null ||
          s.checkoutList(r).some((c) => c.runMachineId !== machineId);
        if (elsewhere) continue;
      }
      const existing = cached.find((p) => p.projectId === projectId);
      if (!existing) continue;
      const title = existing.title ?? projectId;
      try {
        s.projectRemove(r);
      } catch (error) {
        console.error("executor: project remove failed:", error);
      }
      this.append({
        at: now,
        type: "project.removed",
        machineId,
        projectId,
        summary: jsPrefix(`Bot "${title}" on ${machineId} was removed`, 200),
        data: { title },
      });
    }
  }

  private append(event: NewEvent): void {
    try {
      events(this.hub).append(event);
    } catch (error) {
      console.error("executor: event append failed:", error);
    }
  }

  /**
   * A send with its mode and steer tag (executor/mod.rs `send_with`), as the write queue's ThreadWriter takes it
   * (queue/ports.rs): `behindRun` is the node's `queued`, the message waiting behind the thread's active run.
   */
  async sendWith(target: ThreadRef, message: string, clientRequestId: string, opts: SendOpts = {}): Promise<{ runId?: string; behindRun: boolean; differentText?: true }> {
    const { queued, ...receipt } = await sendThread(this.hub, target, message, clientRequestId, opts);
    return { ...receipt, behindRun: queued };
  }

  /** The thread as the machine stream last said, while this hub has seen it. */
  /** Monotonic version incremented whenever any machine's tracked thread state changes. */
  trackedVersion(): number {
    return this.trackedVersion_;
  }

  tracked(r: ThreadRef): TrackedThread | undefined {
    return this.machines.get(r.machineId)?.shell.threads.get(r.threadId);
  }

  /** Whether the thread's active run hasn't begun: its computer isn't up yet, or has no room. The run's own status: the
   * summary's latest run when that is it, else as the followed view holds it. A message sent while the run waits for its
   * computer queues a run behind it, which is then the latest. */
  waitsToStart(r: ThreadRef): boolean {
    const tracked = this.tracked(r);
    if (tracked?.activeRunId === undefined) return false;
    const status = this.views.runStatus(r, tracked.activeRunId);
    if (status !== undefined) return status === "queued" || status === "starting";
    return tracked.activeRunStarting;
  }

  /** Unlike a display read, a requester lookup must not see the shell retained from the previous link,
   * or a session summary we already know is about to be replaced. */
  synchronizedThread(r: ThreadRef): TrackedThread | undefined {
    if (!this.caughtUp(r.machineId)) return undefined;
    const pending = this.machines.get(r.machineId)?.inbox.some(({ event }) =>
      event.type === "snapshot" || (event.type === "session_updated" && event.sessionId === r.threadId),
    );
    const tracked = pending ? undefined : this.tracked(r);
    if (!tracked?.legacyLatestRunId) return tracked;
    if (!tracked.activeRunId || !tracked.summary.model) return undefined;
    return { ...tracked, turnRunIds: this.views.legacyTurnInputs(r, tracked.summary.model, tracked.activeRunId, tracked.legacyLatestRunId) };
  }

  pendingProgress(r: ThreadRef): { runId: string; projectId: string } | undefined {
    const slot = this.machines.get(r.machineId);
    if (!slot?.inbox.length || !slot.shell.complete || !this.caughtUp(r.machineId)) return;
    const session = slot.shell.threads.get(r.threadId)?.runningSession;
    if (!session || session.status !== "running" || session.activeRunStatus !== undefined || session.asleep || session.pendingPermission) return;
    const runId = session.activeRunId;
    if (typeof runId !== "string" || session.turnInputsComplete !== true || !Bun.deepEquals(session.turnRunIds, [runId], true)) return;
    const run = session.latestRun;
    if (!run || run.endedAt || run.supersededBy || run.carriedRunIds === null || run.carriedRunIds?.length) return;
    let cursor = slot.shell.cursor;
    let updated = Date.parse(session.updatedAt);
    let pending = false;
    for (const { seq, event } of slot.inbox) {
      if (cursor === undefined || !Number.isSafeInteger(seq) || seq !== cursor + 1 || event.type === "snapshot") return;
      cursor = seq;
      if ((event.type === "project_removed" || event.type === "project_upserted") && event.projectId === session.projectId) return;
      if (event.type !== "session_updated" || event.sessionId !== r.threadId) continue;
      const { type: _type, ...next } = event;
      const at = Date.parse(next.updatedAt);
      if (typeof next.updatedAt !== "string" || !(at >= updated) || !Bun.deepEquals({ ...session, updatedAt: next.updatedAt }, next, true)) return;
      updated = at;
      pending = true;
    }
    if (pending) return { runId, projectId: session.projectId };
  }

  /** Threads running now on every live machine, by the machine stream. */
  running(): { thread: ThreadRef; projectId: string; runId?: string }[] {
    const out: { thread: ThreadRef; projectId: string; runId?: string }[] = [];
    for (const [machineId, slot] of this.machines) {
      if (!slotLive(slot)) continue;
      for (const [id, t] of slot.shell.threads) {
        if (t.summary.status !== "running" && t.summary.status !== "waiting") continue;
        out.push({ thread: threadRef(machineId, id), projectId: t.summary.projectId, ...(t.activeRunId ? { runId: t.activeRunId } : {}) });
      }
    }
    return out;
  }
}

/** How long a write a full disk refused waits for its next try. */
const DISK_FULL_RETRY_MS = 1_000;

/** The hub's executor, `hub.area("executors")`. */
export const executors = (hub: Hub) => hub.area("executors", (h) => new Executors(h));
