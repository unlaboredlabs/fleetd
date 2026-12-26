// The usage layer. A lead or task thread that hits a usage limit is parked
// and sent one "continue" at its reset, leads first, then reviews, then writers. When one login fails the same way on
// two threads within 10 minutes (or its proxy has no account at all), a breaker pauses new turns there with one
// usage.breaker event, until the reset or usage_resume. A limit that names no reset, whose reset a proxy named (its
// credentials' earliest cooldown, which its pool can end sooner), or pool_exhausted is tried on one parked thread
// after 1, 2, 5, 10 and then every 15 minutes, and the pause lifts once that thread's turn completes. Any turn that
// completes on the login after such a limit lifts it at once. A refusal only a person can end (./stop.ts: no credit, a
// key refused, a sign-in ended) holds the login the same way from the first one. The state is rebuilt from the event log at start.
import type { Clock } from "../../shared/clock.ts";
import type {
  HubEvent,
  HubEventType,
  LoginKind,
  ModelStop,
  UsageAccount,
  UsageBreaker,
  UsageStatus,
} from "../../shared/contracts.ts";
import { accountFromKey } from "../claude_accounts/index.ts";
import { localUsageKey } from "../model_accounts/index.ts";
import { BATCH_MS, type NewEvent, type WaitInput, type WaitResult } from "../store/events.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { limitOfEvent, type UsageParked } from "./classify.ts";
import { ranOn } from "./ran_on.ts";
import {
  type EndpointNames,
  type MachineUsage,
  type Owner,
  type ParkedThread,
  type Resumed,
  checkAfterMs,
  resumedEvent,
  resumedEvents,
  splitLogin,
  type ThreadKey,
  UsageState,
  loginKey,
  onCheck,
} from "./state.ts";

export const REPLAYED: HubEventType[] = [
  "thread.usage_limited",
  "thread.started",
  "thread.completed",
  "thread.failed",
  "thread.interrupted",
  "usage.breaker",
  "usage.resumed",
];
const FOLLOWED: HubEventType[] = [
  "thread.usage_limited",
  "thread.started",
  "thread.completed",
  "thread.failed",
  "thread.interrupted",
];

/** The hub's event log as the usage layer uses it (src/hub/store/events.ts `EventLog`). */
export type UsageLog = {
  append(event: NewEvent): HubEvent;
  head(): number;
  wait(input: WaitInput, signal?: AbortSignal): Promise<WaitResult>;
};

export type UsageDeps = {
  events: UsageLog;
  replayPage?: (after: number, limit: number) => WaitResult;
  /** Optional prefix fast-path before the first usage marker event; returns the cursor folded up to and whether the log is done. */
  replayFast?: (state: UsageState, replayAccounts?: Map<string, string>) => { cursor: number; done: boolean } | undefined;
  /** The write queue's send of the `usage.continue` prompt, delivered once per `clientMessageId`. Throws when not. */
  sendContinue(thread: ThreadKey, clientMessageId: string, queueTask: boolean): Promise<void | "queued">;
  /** A task's thread (with its kind and id) or a lead's current thread; undefined for any other thread. */
  ownerOf(thread: ThreadKey): Owner | undefined;
  /** The task has not ended or been cancelled; for a lead, the thread is still its current one. */
  stillParked(parked: ParkedThread): boolean;
  probeQueued?(thread: ThreadKey): boolean;
  /** The Claude account the thread was launched on, by key (`hub`, a person's id); none for the machine's own login. */
  accountOf(thread: ThreadKey): string | undefined;
  /** Whether the row of the account `key` says `machineId` holds it (./ran_on.ts); absent: none does. */
  heldOn?(key: string, machineId: string): boolean;
  /** Optional bulk loader used during initial event-log replay to avoid per-event SQL lookups. */
  allAccounts?: () => Map<string, string>;
  /** An added endpoint's name by its usage key, for what a pause on it says. */
  endpointName?: EndpointNames;
  clock: Clock;
  /** Resolves after `ms` (the hub's: a timer that stops with the hub; tests move a manual clock). */
  sleep(ms: number): Promise<void>;
  /** The thread's next turn would run on another account of whoever pays for it, one with room left now (usage/wire.ts). */
  movesOn?(thread: ThreadKey): boolean;
  /** A reset or check a limit named came due: what waited for room on a login looks again (leads' owed orders). */
  lifted?(): void;
};

/** A login's breaker as usage_status shows it. Keys in the Rust struct's order. */
function breakerView(m: MachineUsage | undefined): UsageBreaker {
  const b = m?.breaker;
  if (!b) return { state: "closed" };
  const view: Record<string, unknown> = { state: "open", class: b.class, since: b.since };
  if (b.until !== undefined) view.until = b.until;
  if (b.checkAt !== undefined) view.checkAt = b.checkAt;
  if (b.proxy) view.proxy = true;
  if (b.stop) view.stop = b.stop;
  view.message = b.message;
  return view as UsageBreaker;
}

/** The machine's login, as its runner reports it: a failure (offline) reads as unknown. */
export type Reading = { login: LoginKind } | { error: string };

export const usageContinueId = (thread: ThreadKey, since: string) =>
  `fleetd-usage:${thread.machineId}/${thread.threadId}:${parseMs(since) ?? 0}`;

export class Usage {
  private readonly state: UsageState;
  /** The follower's cursor; the op lock serialises the follower, `drain`, resets and `resume`. */
  private cursor = 0;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: UsageDeps) {
    this.state = new UsageState(deps.endpointName);
  }

  /** Runs `fn` under the op lock, after every op queued before it. */
  private op<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private nowMs(): number {
    return this.deps.clock.now();
  }

  /**
   * Replays the log, schedules every pending reset, then follows the log from where the replay stopped, until
   * `signal` aborts. `drain`, `status` and `resume` wait for the replay.
   */
  async serve(signal: AbortSignal): Promise<void> {
    await this.op(async () => {
      let cursor = 0;
      let since = performance.now();
      const replayAccounts = this.deps.allAccounts?.();
      const fast = this.deps.replayFast?.(this.state, replayAccounts);
      let done = false;
      if (fast) {
        cursor = fast.cursor;
        done = fast.done;
      }
      while (!done) {
        const page = this.deps.replayPage?.(cursor, 2000) ?? await this.deps.events.wait({ cursor, types: REPLAYED, timeoutSec: 0, limit: 2000 });
        for (const event of page.events) this.apply(event, replayAccounts);
        cursor = page.cursor;
        if (!page.more) break;
        // A long log replays a batch at a time, the hub serving between them; reads meanwhile see the replay so far,
        // as the Rust replay's do.
        if (performance.now() - since >= BATCH_MS) {
          await Bun.sleep(0);
          since = performance.now();
        }
      }
      this.cursor = cursor;
      const resets: string[] = [];
      const parked = this.state.allParked();
      const checkPool = this.deps.movesOn && parked.length > 0;
      for (const login of this.state.logins()) {
        const state = this.state.machines.get(login)!;
        const b = state.breaker;
        if (b?.until !== undefined) resets.push(b.until);
        if (b?.checkAt !== undefined) resets.push(b.checkAt);
        const over = this.state.stopOverAt(login);
        if (over !== undefined) resets.push(isoMs(over));
        // A limit's reset may let an order waiting on its account run (`lifted`), parked thread or not.
        if (checkPool || this.deps.lifted) for (const limit of state.exhausted.values()) {
          const next = limit.checkAt ?? limit.until;
          if (next !== undefined && next > this.nowMs()) resets.push(isoMs(next));
        }
      }
      if (checkPool) resets.push(isoMs(this.nowMs()));
      for (const p of parked) {
        if (p.parked.resumeAt !== undefined) resets.push(p.parked.resumeAt);
        if (p.parked.checkAt !== undefined) resets.push(p.parked.checkAt);
      }
      // A proxy's reset or pool_exhausted kept from before they were checked: its first check now.
      resets.push(...this.state.recheckProxyResets(this.nowMs()));
      for (const at of new Set(resets)) this.schedule(at);
    });
    while (!signal.aborted) {
      try {
        await this.deps.events.wait({ cursor: this.cursor, types: FOLLOWED, timeoutSec: 3600 }, signal);
        if (signal.aborted) return;
        await this.drain();
      } catch (error) {
        console.warn("usage: following the event log failed:", error);
        await this.deps.sleep(1000);
      }
    }
  }

  /** The account the event counts for (./ran_on.ts): none is the machine's own login, `null` no login at all. */
  private accountOfEvent(event: HubEvent, replayAccounts?: Map<string, string>): string | undefined | null {
    if (event.machineId === undefined || event.threadId === undefined) return undefined;
    const machineId = event.machineId;
    const data = event.data as { usageAccount?: unknown; model?: unknown } | undefined;
    const account = replayAccounts !== undefined
      ? replayAccounts.get(`${machineId}\0${event.threadId}`)
      : this.deps.accountOf({ machineId, threadId: event.threadId });
    const recorded = account ?? (typeof data?.model === "string" ? localUsageKey(data.model) : undefined);
    return ranOn(data?.usageAccount, recorded, (key) => this.deps.heldOn?.(key, machineId) === true);
  }

  private apply(event: HubEvent, replayAccounts?: Map<string, string>): void {
    const account = this.accountOfEvent(event, replayAccounts);
    if (account === null) return;
    const owner =
      event.type === "thread.usage_limited" &&
      event.machineId !== undefined &&
      event.threadId !== undefined &&
      limitOfEvent(event) !== undefined
        ? this.deps.ownerOf({ machineId: event.machineId, threadId: event.threadId })
        : undefined;
    this.state.apply(event, owner, account);
  }

  private emit(event: NewEvent): void {
    this.apply(this.deps.events.append(event));
  }

  /** A tick at `at`. Timers are never cancelled: a tick with nothing due does nothing. */
  private schedule(at: string): void {
    const t = parseMs(at);
    const wait = t === undefined ? 0 : Math.max(t - this.nowMs(), 0);
    void this.deps.sleep(wait).then(
      () => this.op(() => this.tick()),
      () => {},
    );
  }

  /** Resumes whatever is due now: everything a lapsed breaker held, parks past their reset or check, and checks. */
  private async tick(): Promise<void> {
    for (const d of this.state.due(this.nowMs())) {
      if (d.inFlightUntil !== undefined) {
        this.schedule(d.inFlightUntil);
        continue;
      }
      if (d.check && !d.breakerCleared) {
        const probe = this.state.machines.get(d.machineId)?.breaker?.probe;
        if (probe && !probe.limited && this.deps.probeQueued?.({ machineId: splitLogin(d.machineId)[0], threadId: probe.threadId })) {
          this.schedule(isoMs(this.nowMs() + checkAfterMs(0)));
          continue;
        }
        await this.check(d.machineId, d.threads);
        continue;
      }
      const by = d.check || d.threads.some((p) => onCheck(p, this.nowMs())) ? "check" : "reset";
      // A thread still limited parks again on its next turn, and onLive schedules its next check then.
      await this.resumeThreads(d.machineId, d.threads, d.breakerCleared, by);
    }
    if (this.deps.movesOn) {
      for (const login of new Set(this.state.allParked().map((park) => park.login))) await this.moveParked(login);
    }
    // A tick runs at a reset or check a limit named: one with no thread parked on it may have lifted too.
    this.deps.lifted?.();
  }

  /**
   * A check of a breaker with no reset: sends the first thread still parked "continue" and names it in a
   * usage.resumed `check` event, which keeps the breaker open and sets the next check. With nothing left to try, the
   * breaker clears, and the queue's next turn tries the login itself.
   */
  private async check(login: string, parked: ParkedThread[]): Promise<void> {
    for (const p of UsageState.inOrder(parked)) {
      this.state.take(p.thread);
      const sent = await this.sendContinue(p);
      if (!sent) continue;
      const event = resumedEvent(login, isoMs(this.nowMs()), [sent], false, "check", this.deps.endpointName);
      if (event) this.emit(event);
      const next = this.state.machines.get(login)?.breaker?.checkAt;
      if (next !== undefined) this.schedule(next);
      // Its turn may have started before this event named it the one tried.
      const over = this.state.stopOverAt(login);
      if (over !== undefined) this.schedule(isoMs(over));
      return;
    }
    const event = resumedEvent(login, isoMs(this.nowMs()), [], true, "unchecked", this.deps.endpointName);
    if (event) this.emit(event);
  }

  /** Sends one parked thread "continue", unless its task ended or its lead moved on. */
  private async sendContinue(p: ParkedThread): Promise<Resumed | undefined> {
    if (!this.deps.stillParked(p)) return undefined;
    // The id names this park, so a resend after a restart is delivered once.
    const id = usageContinueId(p.thread, p.parked.since);
    try {
      const queued = await this.deps.sendContinue(p.thread, id, p.taskId !== undefined);
      return { threadId: p.thread.threadId, kind: p.kind, limitSeq: p.limitSeq, ...(p.taskId !== undefined ? { taskId: p.taskId } : {}), ...(queued ? { queued: true } : {}) };
    } catch (error) {
      console.warn(`usage: continue not delivered to ${p.thread.machineId}/${p.thread.threadId}:`, error);
      return undefined;
    }
  }

  /** Sends "continue" in priority order and reports each delivery in usage.resumed. Returns how many went out. */
  private async resumeThreads(login: string, list: ParkedThread[], breakerCleared: boolean, by: string): Promise<number> {
    const sent: Resumed[] = [];
    const moving = by === "account";
    for (const p of moving ? UsageState.inOrder(list) : this.state.takeInOrder(list)) {
      const r = await this.sendContinue(p);
      if (moving && (r || !this.deps.stillParked(p))) this.state.take(p.thread);
      if (r) sent.push(r);
    }
    for (const event of resumedEvents(login, isoMs(this.nowMs()), sent, breakerCleared, by, this.deps.endpointName)) this.emit(event);
    return sent.length;
  }

  private onLive(event: HubEvent, replayAccounts?: Map<string, string>): Promise<void> | void {
    const account = this.accountOfEvent(event, replayAccounts);
    if (account === null) return;
    const lifted = this.state.liftedBy(event, account);
    this.apply(event, replayAccounts);
    if (lifted) return this.resumeThreads(lifted.machineId, lifted.threads, lifted.breakerCleared, "turn").then(() => {});
    if (event.type === "thread.started" && event.machineId !== undefined) {
      const over = this.state.stopOverAt(loginKey(event.machineId, account));
      if (over !== undefined) this.schedule(isoMs(over));
    }
    if (event.type !== "thread.usage_limited" || event.machineId === undefined) return;
    const machineId = event.machineId;
    const login = loginKey(machineId, account);
    const trip = this.state.trip(login, isoMs(this.nowMs()));
    if (trip) {
      this.emit(trip[0]);
      if (trip[1] !== undefined) this.schedule(trip[1]);
    }
    const resumeAt = limitOfEvent(event)?.resumeAt;
    if (resumeAt !== undefined) this.schedule(resumeAt);
    const checkAt =
      event.threadId === undefined ? undefined : this.state.parked({ machineId, threadId: event.threadId })?.checkAt;
    if (checkAt !== undefined) this.schedule(checkAt);
    const breakerCheck = this.state.machines.get(login)?.breaker?.checkAt;
    if (breakerCheck !== undefined) this.schedule(breakerCheck);
    return this.moveParked(login);
  }

  private async moveParked(login: string): Promise<void> {
    const account = splitLogin(login)[1];
    if (!account || !this.deps.movesOn) return;
    const moving = this.state.parkedOn(login).filter((p) => this.deps.accountOf(p.thread) === account && this.deps.movesOn?.(p.thread) === true);
    if (moving.length > 0) await this.resumeThreads(login, moving, false, "account");
  }

  /** Applies every followed event appended so far. The caller holds the op lock. */
  private async pump(): Promise<void> {
    let accounts: Map<string, string> | undefined;
    for (;;) {
      const page = await this.deps.events.wait({ cursor: this.cursor, types: FOLLOWED, timeoutSec: 0, limit: 2000 });
      if (accounts === undefined && (page.more || page.events.length > 10)) accounts = this.deps.allAccounts?.();
      for (const event of page.events) {
        const pending = this.onLive(event, accounts);
        if (pending !== undefined) await pending;
      }
      this.cursor = page.cursor;
      if (!page.more) return;
    }
  }

  /** Applies the thread events appended so far, so a read right after them sees their effect. */
  drain(): Promise<void> {
    return this.op(() => this.pump());
  }

  reconnected(account: string): Promise<void> {
    return this.tryAgain((login) => splitLogin(login)[1] === account);
  }

  /** A person changed an account or its Test passed: every login stopped until a person acts is tried now, whichever
   * they changed, since a lead stopped on one may run on another from here. */
  stopsAgain(): Promise<void> {
    return this.tryAgain((login) => this.stoppedLogin(login));
  }

  private stoppedLogin(login: string): boolean {
    return this.state.machines.get(login)?.breaker?.stop !== undefined || this.state.parkedOn(login).some((p) => p.parked.stop !== undefined);
  }

  private tryAgain(which: (login: string) => boolean): Promise<void> {
    return this.op(async () => {
      await this.pump();
      for (const [login, state] of this.state.machines) {
        if (!which(login)) continue;
        const parked = this.state.parkedOn(login);
        if (!state.breaker && !state.exhausted.size && !state.recent.length && !parked.length) continue;
        this.emit(resumedEvent(login, isoMs(this.nowMs()), [], true, "signin", this.deps.endpointName)!);
        await this.resumeThreads(login, parked, false, "signin");
      }
    });
  }

  /** Why a new turn may not start on the machine's own login now, as a queued reason ("usage: paused until …"). */
  gate(machineId: string): string | undefined {
    return this.gateFor(machineId, undefined);
  }

  /** `gate` for one Claude account on the machine (by key), or its own login with none. */
  gateFor(machineId: string, account: string | undefined): string | undefined {
    return this.state.gate(loginKey(machineId, account), this.nowMs());
  }

  /** The stop on the thread's login (by `account`), and since when, while only a person can end it. */
  stopOn(machineId: string, account: string | undefined): { stop: ModelStop; since: string } | undefined {
    const b = this.state.machines.get(loginKey(machineId, account))?.breaker;
    return b?.stop && { stop: b.stop, since: b.since };
  }

  /** Whether any login is stopped now. */
  anyStop(): boolean {
    return [...this.state.machines.values()].some((m) => m.breaker?.stop !== undefined);
  }

  isProbe(thread: ThreadKey, account: string | undefined): boolean {
    const probe = this.state.machines.get(loginKey(thread.machineId, account))?.breaker?.probe;
    return probe?.threadId === thread.threadId && !probe.completed && !probe.limited;
  }

  limited(account: string): { until?: string } | undefined {
    const now = this.nowMs();
    let until = 0;
    for (const [login, state] of this.state.machines) {
      if (splitLogin(login)[1] !== account) continue;
      if (state.breaker?.capacity && this.state.gate(login, now) !== undefined) {
        if (!state.breaker?.until) return {};
        until = Math.max(until, parseMs(state.breaker.until) ?? 0);
      }
      for (const limit of state.exhausted.values()) {
        if (limit.checkAt !== undefined && limit.checkAt <= now) continue;
        if (limit.until === undefined) return {};
        until = Math.max(until, limit.until);
      }
    }
    return until > now ? { until: isoMs(until) } : undefined;
  }

  outOfCapacity(machineId: string, account: string | undefined, model: string, knownResetOnly = false): boolean {
    return this.state.outOfCapacity(loginKey(machineId, account), model, this.nowMs(), knownResetOnly);
  }

  retire(thread: ThreadKey): void {
    this.state.take(thread);
  }

  stopParked(thread: ThreadKey, projectId: string): Promise<boolean> {
    return this.op(async () => {
      await this.pump();
      if (!this.state.parked(thread)) return false;
      this.emit({
        type: "thread.interrupted",
        ...thread,
        projectId,
        at: isoMs(this.nowMs()),
        summary: "Stopped the paused lead turn.",
        data: { reason: "usage_stopped" },
      });
      return true;
    });
  }

  /** `gate` of the thread's own login, or why this thread is parked. Lead wakes wait while it is set. */
  hold(thread: ThreadKey): string | undefined {
    const hold = this.state.hold(thread, this.deps.accountOf(thread), this.nowMs());
    return hold && this.deps.movesOn?.(thread) ? undefined : hold;
  }

  parkedOf(thread: ThreadKey): UsageParked | undefined {
    const p = this.state.parked(thread);
    return p && { ...p };
  }

  /** Returns once `hold` is clear for the thread, or `signal` aborts. */
  async whenClear(thread: ThreadKey, signal?: AbortSignal): Promise<void> {
    while (!signal?.aborted) {
      const head = this.deps.events.head();
      if (this.hold(thread) === undefined) return;
      await this.deps.events.wait(
        { cursor: head, types: ["usage.resumed", "thread.started"], machineId: thread.machineId, timeoutSec: 3600 },
        signal,
      );
    }
  }

  /** The machine's usage view; `reading` is its runner's login. `accounts`: each Claude account known there. */
  async status(machineId: string, reading: Reading): Promise<UsageStatus> {
    await this.drain();
    const s = this.state;
    const accounts: UsageAccount[] = [];
    for (const login of s.loginsOf(machineId)) {
      const key = splitLogin(login)[1];
      const account = key === undefined ? undefined : accountFromKey(key);
      if (!account) continue;
      accounts.push({ account, breaker: breakerView(s.machines.get(login)), parked: s.countsOn(login) });
    }
    const m = s.machines.get(machineId);
    // Keys in the Rust struct's order.
    return {
      machineId,
      login: "login" in reading ? reading.login : "unknown",
      breaker: breakerView(m),
      parked: s.countsOn(machineId),
      ...(accounts.length > 0 ? { accounts } : {}),
      lastEvents: m ? [...m.lastEvents] : [],
    };
  }

  /** usage_resume: closes the machine's breakers and sends "continue" to every thread parked there. */
  resume(machineId: string, by: string): Promise<number> {
    return this.op(async () => {
      await this.pump();
      return this.resumeHeld(machineId, by);
    });
  }

  /**
   * A lead's usage_resume: `resume`, unless a lead of any project lifted something on the machine less than
   * `everyMs` ago; then refused with which lead and when (epoch ms). Both under one op lock.
   */
  resumeAsLead(machineId: string, by: string, everyMs: number): Promise<{ resumed: number } | { refused: [string, number] }> {
    return this.op(async () => {
      await this.pump();
      const now = this.nowMs();
      let last: [string, number] | undefined;
      for (const login of this.state.loginsOf(machineId)) {
        for (const [who, at] of this.state.machines.get(login)?.resumedBy ?? []) {
          // A lead's `by` is `lead:<machine>/<project>`.
          if (who.startsWith("lead:") && (!last || at >= last[1])) last = [who, at];
        }
      }
      if (last && now - last[1] < everyMs) return { refused: last };
      return { resumed: await this.resumeHeld(machineId, by) };
    });
  }

  /** `resume`'s work, for the machine's own login and each account's there; the caller holds the op lock. */
  private async resumeHeld(machineId: string, by: string): Promise<number> {
    const logins = this.state.loginsOf(machineId);
    if (!logins.includes(machineId)) logins.unshift(machineId);
    let resumed = 0;
    for (const login of logins) {
      const cleared = this.state.machines.get(login)?.breaker !== undefined;
      resumed += await this.resumeThreads(login, this.state.parkedOn(login), cleared, by);
    }
    return resumed;
  }
}
