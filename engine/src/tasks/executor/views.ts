// The executor's followed sessions (the hub's hub/executor/views.ts: `tail`, `work`, `latestText`, `messages`, `runs`,
// `reads`, `actions`, `window`, `follow`, `release`, `progress`): a thread read follows its session on its node,
// keeps the node's snapshot plus the live events after it, and releases it once nobody has read it for a minute (a
// pinned follow stays until released).
//
// What the hub keeps in memory, and where it is here: the Watch of each followed session, in the hub's one process.
// A node sends a followed session's events down its one socket, so here the watches live on the instance holding
// that socket, and die with the link as the hub's do. They are a cache the node fills again: nothing is lost with
// an instance but the follows, and the next read follows afresh on whoever holds the machine then. A read on
// another instance goes to the holder over the peer server (POST /tasks/view) and its answer comes back the same way
// (POST /tasks/viewed), as the link's own requests do: a read can take longer than the 2 s a peer call may. `window`
// reads the node's own log and needs no watch, so it runs on any instance.
import { clip } from "fleetd/hub/api/refusals";
import type { ThreadRef } from "fleetd/contracts";
import { ExecutorError } from "fleetd/hub/executor/error";
import { WATCH_IDLE_MS } from "fleetd/hub/executor/rules";
import { fromThread, type Summary, withAssistantText } from "fleetd/hub/executor/shell_mapper";
import {
  type Action,
  actionsOf,
  applyThreadEvent,
  latestAssistantText,
  newView,
  omittedOutputs,
  type OpenTool,
  openTool,
  readOf,
  type TailRow,
  tailOf,
  type ThreadView,
  toAction,
  workPage,
} from "fleetd/hub/executor/thread_view";
import { parseMs } from "fleetd/hub/store/time";
import type { RunInfo, ThreadEventFrame, ThreadItem, ThreadMessage } from "fleetd/shared/sessions";
import type { Service } from "../../area.ts";
import { links } from "../../link/links.ts";
import { DEAD_SECONDS, holder } from "../../link/rows.ts";
import type { Executors } from "./index.ts";
import * as store from "./store.ts";


type Ready = { state: "pending" } | { state: "open" } | { state: "failed"; error: ExecutorError };

class Watch {
  view: ThreadView = newView();
  lastUsedMs: number;
  /** Any machine or thread frame for the session counts as progress, but not the snapshot a follow starts with. One
   * quiet since before this link starts at its last on the links before. */
  lastFrameMs: number;
  /** When the follow began. */
  readonly openedMs: number;
  /** Followed by the watchdog or an active run: stays open however long nobody reads it. */
  pinned = false;
  ready: Ready = { state: "pending" };
  private readonly waiters = new Set<() => void>();
  /** Ends the follow's idle wait early: its link dropped. */
  readonly stop = new AbortController();
  /** Wakes the idle wait when the watch is used or unpinned. */
  nudge: (() => void) | undefined;

  constructor(now: number, since = now) {
    this.lastUsedMs = now;
    this.lastFrameMs = since;
    this.openedMs = now;
  }

  /** Settles a pending watch; a ready one stays ready. */
  settle(to: Ready): void {
    if (this.ready.state !== "pending") return;
    this.ready = to;
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  /** Resolves once settled, or after `ms`. */
  async settled(ms: number): Promise<Ready | undefined> {
    if (this.ready.state !== "pending") return this.ready;
    let timer: Timer | undefined;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      this.waiters.add(done);
      timer = setTimeout(done, ms);
    });
    return this.ready.state === "pending" ? undefined : this.ready;
  }
}

/** Set while the session is followed: when its last frame came, and the open tool calls of its active run. */
export type Progress = { lastFrameMs: number; openedMs: number; tool?: OpenTool };

export type Tail = { items: TailRow[]; thread: Summary; truncated: boolean };
export type Work = { rows: [string, TailRow][]; more: boolean; running: boolean };

/** The reads another instance can ask the holder for, each with its arguments and what it answers. */
type Reads = {
  tail: { args: [n: number, kinds: string[] | undefined]; value: Tail };
  work: { args: [before: [string, string] | undefined, limit: number]; value: Work };
  latestText: { args: [ends?: string, runId?: string]; value: string | undefined };
  messages: { args: []; value: ThreadMessage[] };
  runs: { args: []; value: RunInfo[] };
  reads: { args: [limit: number]; value: [string, string][] };
  actions: { args: [limit: number, failedOnly: boolean]; value: Action[] };
};
type Read = keyof Reads;

/** An ExecutorError as it crosses between instances. */
type Failure = { kind: ExecutorError["kind"]; machineId: string; message: string; extra: ExecutorError["extra"] };
type Asked = { machineId: string; address: string; timer: Timer; resolve(value: unknown): void; reject(error: ExecutorError): void };

const keyOf = (team: string, r: ThreadRef) => `${team}\u0000${r.machineId}\u0000${r.threadId}`;

const failureOf = (machineId: string, error: unknown): Failure =>
  error instanceof ExecutorError
    ? { kind: error.kind, machineId: error.machineId, message: error.message, extra: error.extra }
    : failureOf(machineId, ExecutorError.failed(machineId, "read", error instanceof Error ? error.message : String(error)));

const errorOf = (failure: Failure): ExecutorError => new ExecutorError(failure.kind, failure.machineId, failure.message, failure.extra);

export class Views {
  /** How long each wait is; a test shortens them. */
  readonly timings = { idleMs: WATCH_IDLE_MS, askMs: 60_000 };
  private readonly watches = new Map<string, Watch>();
  /** Reads this instance asked the holder of a machine's link for, until their answer comes back. */
  private readonly asked = new Map<string, Asked>();

  constructor(
    private readonly service: Service,
    private readonly ex: Executors,
  ) {}

  private now(): number {
    return this.service.clock.now();
  }

  private call(team: string, r: ThreadRef, call: Parameters<Executors["call"]>[3]) {
    return this.ex.call(team, r.machineId, "read", call, this.ex.timings.readMs);
  }

  /** A link went down: every follow of the machine fails, so the next read follows afresh. */
  dropMachine(team: string, machineId: string): void {
    for (const [k, w] of this.watches) {
      if (!k.startsWith(`${team}\u0000${machineId}\u0000`)) continue;
      this.watches.delete(k);
      w.stop.abort();
      w.settle({ state: "failed", error: ExecutorError.notConnected(machineId) });
    }
  }

  /** One thread frame of a followed session. */
  applyFrame(team: string, machineId: string, frame: ThreadEventFrame): void {
    const w = this.watches.get(keyOf(team, { machineId, threadId: frame.sessionId }));
    if (w) this.apply(w, frame);
  }

  private apply(w: Watch, frame: ThreadEventFrame): void {
    if (frame.event.type === "snapshot") {
      // What it did between the links is only in the node's records: how old the newest is, by the node's own clock.
      const last = Math.max(...[frame.event.summary, ...frame.event.items].map((said) => parseMs(said.updatedAt) ?? 0));
      w.lastFrameMs = Math.max(w.lastFrameMs, this.now() - Math.max(0, (parseMs(frame.at) ?? Infinity) - last));
    }
    applyThreadEvent(w.view, frame.event);
    if (w.view.ready) w.settle({ state: "open" });
  }

  /** When each followed session of the machine last gave a sign of life. */
  lastFrames(team: string, machineId: string): [threadId: string, atMs: number][] {
    const prefix = `${team}\u0000${machineId}\u0000`;
    return [...this.watches].flatMap(([k, w]) => (k.startsWith(prefix) ? [[k.slice(prefix.length), w.lastFrameMs] as [string, number]] : []));
  }

  /** A frame of a session counts as progress of its follow. */
  touched(team: string, r: ThreadRef): void {
    const w = this.watches.get(keyOf(team, r));
    if (w) w.lastFrameMs = this.now();
  }

  /** The thread's live view, following the session if nobody does yet. */
  private async view(team: string, r: ThreadRef): Promise<Watch> {
    if (!this.ex.liveHere(team, r.machineId)) throw ExecutorError.notConnected(r.machineId);
    const key = keyOf(team, r);
    let w = this.watches.get(key);
    if (!w) {
      w = new Watch(this.now(), this.ex.sinceHere(team, r));
      this.watches.set(key, w);
      void this.followThread(team, r, w);
    }
    w.lastUsedMs = this.now();
    w.nudge?.();
    const ready = await w.settled(this.ex.timings.readMs);
    if (!ready) throw ExecutorError.failed(r.machineId, "read", `no thread snapshot within ${Math.floor(this.ex.timings.readMs / 1000)} s`);
    if (ready.state === "failed") throw ready.error;
    return w;
  }

  /** Follows one session until the follow fails, or until it is unpinned and nobody read it for WATCH_IDLE_MS. */
  private async followThread(team: string, r: ThreadRef, w: Watch): Promise<void> {
    const key = keyOf(team, r);
    let end: ExecutorError;
    try {
      const out = await this.call(team, r, { op: "follow", sessionId: r.threadId });
      if (out.kind === "snapshot") {
        const { kind: _kind, ...snapshot } = out;
        const frame: ThreadEventFrame = { sessionId: r.threadId, at: new Date(this.now()).toISOString(), event: { type: "snapshot", ...snapshot } };
        this.apply(w, frame);
        this.ex.tell(() => this.ex.sinks.thread?.(team, r.machineId, frame));
        // A push made while nobody followed it: the link was down, or another instance held it.
        this.ex.pushes(team, r, snapshot.items);
      }
      for (;;) {
        const { idleMs } = this.timings;
        const idle = Math.max(0, this.now() - w.lastUsedMs);
        if ((idle >= idleMs && !w.pinned) || w.stop.signal.aborted) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, w.pinned ? idleMs : idleMs - idle);
          function done() {
            clearTimeout(timer);
            w.stop.signal.removeEventListener("abort", done);
            w.nudge = undefined;
            resolve();
          }
          w.nudge = done;
          w.stop.signal.addEventListener("abort", done, { once: true });
        });
      }
      if (!w.stop.signal.aborted) {
        try {
          await this.call(team, r, { op: "release", sessionId: r.threadId });
        } catch {}
      }
      end = ExecutorError.failed(r.machineId, "read", "the follow went idle");
    } catch (error) {
      end = error instanceof ExecutorError ? error : ExecutorError.failed(r.machineId, "read", (error as Error).message);
    }
    if (this.watches.get(key) === w) this.watches.delete(key);
    w.settle({ state: "failed", error: end });
  }

  /** Fills in the outputs the bounded snapshot cut, for the items about to be returned; four fetches at a time. */
  private async fillOutputs(team: string, r: ThreadRef, w: Watch, ids: string[]): Promise<void> {
    const omitted = omittedOutputs(w.view, ids);
    let failed: unknown;
    for (let i = 0; i < omitted.length; i += 4) {
      const results = await Promise.allSettled(omitted.slice(i, i + 4).map((itemId) => this.call(team, r, { op: "read_item", sessionId: r.threadId, itemId })));
      // Every fetch that worked is kept, even when another failed: that one keeps its stored tail.
      for (const res of results) {
        if (res.status === "fulfilled") {
          if (res.value.kind === "item") w.view.items.set(res.value.item.id, res.value.item);
        } else failed ??= res.reason;
      }
    }
    if (failed !== undefined) throw failed;
  }

  /** The thread's summary as the stream of the link held here last said, else its row. */
  private async summaryOf(team: string, r: ThreadRef): Promise<Summary> {
    const tracked = this.ex.trackedHere(team, r);
    if (tracked) return tracked.summary;
    const stored = await this.service.db.transaction(team, (tx) => store.thread(tx, r));
    if (!stored) throw ExecutorError.threadNotFound(r.machineId, r.threadId);
    return fromThread(stored.thread);
  }

  private refreshed(w: Watch, rows: [string, TailRow][]): [string, TailRow][] {
    return rows.map(([id, row]) => {
      if (row.kind !== "action") return [id, row];
      const item = w.view.items.get(id);
      const action = (item && toAction(item)) ?? row.action;
      return [id, { kind: "action", at: row.at, action }];
    });
  }

  /** The reads, on the instance holding the machine's link. */
  private readonly here: { [K in Read]: (team: string, r: ThreadRef, ...args: Reads[K]["args"]) => Promise<Reads[K]["value"]> } = {
    tail: async (team, r, n, kinds) => {
      const summary = await this.summaryOf(team, r);
      const w = await this.view(team, r);
      const [rows, truncated] = tailOf(w.view, n, kinds);
      await this.fillOutputs(
        team,
        r,
        w,
        rows.filter(([, row]) => row.kind === "action").map(([id]) => id),
      );
      const items = this.refreshed(w, rows).map(([, row]) => row);
      return { items, thread: withAssistantText(summary, latestAssistantText(w.view)), truncated };
    },
    work: async (team, r, before, limit) => {
      const summary = await this.summaryOf(team, r);
      const w = await this.view(team, r);
      const [rows, more] = workPage(w.view, before, limit);
      await this.fillOutputs(
        team,
        r,
        w,
        rows.filter(([, row]) => row.kind === "action").map(([id]) => id),
      );
      return { rows: this.refreshed(w, rows), more, running: summary.status === "running" };
    },
    latestText: async (team, r, ends, runId) => {
      const { view } = await this.view(team, r);
      if (ends === undefined) return latestAssistantText(view);
      // A Monitor may already have written another message. Match on the holder so only
      // the requested reply crosses to the instance running the keep job.
      const matches = [...view.messages.values()].filter(m => m.role === "assistant" && m.text.trim().endsWith(ends));
      return (matches.findLast(m => m.runId === runId) ?? matches.at(-1))?.text;
    },
    messages: async (team, r) => {
      await this.summaryOf(team, r);
      const w = await this.view(team, r);
      return [...w.view.messages.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    runs: async (team, r) => {
      await this.summaryOf(team, r);
      return [...(await this.view(team, r)).view.runs.values()];
    },
    reads: async (team, r, limit) => {
      await this.summaryOf(team, r);
      const w = await this.view(team, r);
      const ids = actionsOf(w.view, limit, false).map(([id]) => id);
      // A whole output that couldn't be fetched leaves its tail.
      try {
        await this.fillOutputs(team, r, w, ids);
      } catch (error) {
        console.warn(`a read's whole output not fetched, its tail kept: ${(error as Error).message}`);
      }
      return ids.flatMap((id) => {
        const item = w.view.items.get(id);
        const read = item && readOf(item);
        return read ? [read] : [];
      });
    },
    actions: async (team, r, limit, failedOnly) => {
      await this.summaryOf(team, r);
      const w = await this.view(team, r);
      const picked = actionsOf(w.view, limit, failedOnly);
      await this.fillOutputs(
        team,
        r,
        w,
        picked.map(([id]) => id),
      );
      return picked.map(([id, a]) => {
        const item = w.view.items.get(id);
        return (item && toAction(item)) ?? a;
      });
    },
  };

  /** One read, here when this instance holds the machine's link, else on the instance that does. */
  private async read<K extends Read>(team: string, r: ThreadRef, op: K, ...args: Reads[K]["args"]): Promise<Reads[K]["value"]> {
    const { db, instance, peer } = this.service;
    if (links(this.service).local(team, r.machineId)) return (this.here[op] as (team: string, r: ThreadRef, ...args: Reads[K]["args"]) => Promise<Reads[K]["value"]>)(team, r, ...args);
    const at = await db.transaction(team, (tx) => holder(tx, r.machineId));
    if (!at || at.instanceId === instance.id) throw ExecutorError.notConnected(r.machineId);
    const id = crypto.randomUUID();
    return new Promise<Reads[K]["value"]>((resolve, reject) => {
      const fail = (error: ExecutorError) => {
        const waiting = this.asked.get(id);
        if (!waiting) return;
        this.asked.delete(id);
        clearTimeout(waiting.timer);
        reject(error);
      };
      const timer = setTimeout(() => fail(ExecutorError.failed(r.machineId, "read", `no answer within ${Math.floor(this.timings.askMs / 1000)} s`)), this.timings.askMs);
      this.asked.set(id, { machineId: r.machineId, address: at.address, timer, resolve: resolve as (value: unknown) => void, reject: fail });
      void peer(at.address, "/tasks/view", { id, team, ref: r, op, args, from: instance.peerAddress }).then(
        async (answer) => {
          // A holder that doesn't answer in 2 s has died or is cut off, and the machine's link with it.
          if (!answer?.ok) return fail(ExecutorError.notConnected(r.machineId));
          const { error } = (await answer.json()) as { error?: Failure };
          if (error) fail(errorOf(error));
        },
        () => fail(ExecutorError.notConnected(r.machineId)),
      );
    });
  }

  /** POST /tasks/view, on the holder: the read's answer, or why none came, goes back to `from`. */
  async onView(request: Request): Promise<Response> {
    const { id, team, ref, op, args, from } = (await request.json()) as { id: string; team: string; ref: ThreadRef; op: Read; args: unknown[]; from: string };
    if (!links(this.service).local(team, ref.machineId)) return Response.json({ error: failureOf(ref.machineId, ExecutorError.notConnected(ref.machineId)) });
    const answer = async (body: Record<string, unknown>) => {
      // Once more when the asker didn't take it; an asker that died waits for nothing.
      if (!(await this.service.peer(from, "/tasks/viewed", { id, ...body }))?.ok) await this.service.peer(from, "/tasks/viewed", { id, ...body });
    };
    // JSON keeps no undefined: an argument left out crossed as null.
    const given = args.map((arg) => arg ?? undefined) as Reads[Read]["args"];
    void (this.here[op] as (team: string, r: ThreadRef, ...args: unknown[]) => Promise<unknown>)(team, ref, ...given).then(
      (value) => answer({ value }),
      (error) => answer({ error: failureOf(ref.machineId, error) }),
    );
    return Response.json({});
  }

  /** POST /tasks/viewed, on the asker. */
  async onViewed(request: Request): Promise<Response> {
    const { id, value, error } = (await request.json()) as { id: string; value?: unknown; error?: Failure };
    const waiting = this.asked.get(id);
    if (waiting && error) waiting.reject(errorOf(error));
    else if (waiting) {
      this.asked.delete(id);
      clearTimeout(waiting.timer);
      waiting.resolve(value);
    }
    return Response.json({});
  }

  /** With the instance's beat: a read whose holder died since it took it will never be answered. */
  async beat(): Promise<void> {
    if (this.asked.size === 0) return;
    const rows = await this.service.db.sql<{ address: string }[]>`select address from instances where seen_at > now() - make_interval(secs => ${DEAD_SECONDS})`;
    const alive = new Set(rows.map((row) => row.address));
    for (const waiting of [...this.asked.values()]) {
      if (!alive.has(waiting.address)) waiting.reject(ExecutorError.notConnected(waiting.machineId));
    }
  }

  /** Newest first. `kinds` are "message" and "action"; none means both. */
  tail(team: string, r: ThreadRef, n: number, kinds: string[] | undefined): Promise<Tail> {
    return this.read(team, r, "tail", n, kinds);
  }

  /** A page of the session's steps for the agents view, newest first, strictly older than `before`. */
  work(team: string, r: ThreadRef, before: [string, string] | undefined, limit: number): Promise<Work> {
    return this.read(team, r, "work", before, limit);
  }

  /** The thread's latest assistant message whole, read from its followed view (the summary keeps only its ends). */
  latestText(team: string, r: ThreadRef, ends?: string, runId?: string): Promise<string | undefined> {
    return this.read(team, r, "latestText", ends, runId);
  }

  /** The session's messages as its view holds them, oldest first. */
  messages(team: string, r: ThreadRef): Promise<ThreadMessage[]> {
    return this.read(team, r, "messages");
  }

  /** The session's runs as its view holds them, every one its node keeps, each with how it is or ended. */
  runs(team: string, r: ThreadRef): Promise<RunInfo[]> {
    return this.read(team, r, "runs");
  }

  /** What the session read lately: its newest tool calls and commands, each with its call and whole output. */
  reads(team: string, r: ThreadRef, limit: number): Promise<[string, string][]> {
    return this.read(team, r, "reads", limit);
  }

  /** Newest first. */
  actions(team: string, r: ThreadRef, limit: number, failedOnly: boolean): Promise<Action[]> {
    return this.read(team, r, "actions", limit, failedOnly);
  }

  /** The items and messages around `itemId`, oldest first, from the node's own log, and the item's index among them. */
  async window(team: string, r: ThreadRef, itemId: string, before: number, after: number): Promise<[TailRow[], number | undefined]> {
    if (itemId === "") throw ExecutorError.failed(r.machineId, "read", "the item id is empty");
    const out = await this.call(team, r, { op: "window", sessionId: r.threadId, itemId, before: Math.min(before, 25), after: Math.min(after, 25) });
    if (out.kind !== "window") return [[], undefined];
    const rows: TailRow[] = [];
    for (const e of out.entries) {
      if (typeof e.kind === "object") {
        const item = e as ThreadItem;
        const action = toAction(item);
        if (action) rows.push({ kind: "action", at: item.startedAt, action });
      } else {
        const m = e as ThreadMessage;
        rows.push({ kind: "message", at: m.createdAt, role: m.role, text: clip(m.text, 2000) });
      }
    }
    return [rows, out.focus];
  }

  // What follows is the holder's: the instance with the machine's socket, for a session of a link it holds.

  /** Follows the session if needed and keeps following until `release`. */
  async follow(team: string, r: ThreadRef): Promise<void> {
    const w = await this.view(team, r);
    w.pinned = true;
  }

  /** The follow then ends a minute from now unless something reads it. */
  release(team: string, r: ThreadRef): void {
    const w = this.watches.get(keyOf(team, r));
    if (!w) return;
    w.pinned = false;
    w.lastUsedMs = this.now();
    w.nudge?.();
  }

  pin(team: string, r: ThreadRef): boolean {
    const w = this.watches.get(keyOf(team, r));
    if (w) w.pinned = true;
    return w !== undefined;
  }

  /** Undefined when the session is not followed here (never followed, or its link dropped). */
  progress(team: string, r: ThreadRef): Progress | undefined {
    const w = this.watches.get(keyOf(team, r));
    if (!w || !w.view.ready) return undefined;
    const tool = openTool(w.view, this.ex.trackedHere(team, r)?.activeRunId);
    return { lastFrameMs: w.lastFrameMs, openedMs: w.openedMs, ...(tool ? { tool } : {}) };
  }
}

export type { Action, OpenTool, TailRow };
