// The stall watchdog. Every running thread gets a persistent thread stream; a
// run with no frame for longer than its threshold is stalled. The hub emits thread.failed{reason:"stalled"} and
// interrupts the run, once. Its task is then resumed (`tasks/recovery.ts`), or failed for its lead to decide when it
// stalled the same way twice or ran out of recoveries; a lead's own stalled turn carries on once by itself
// (`leads/cut_off.ts`). A run still starting is timed the same way: each step of its start (its computer, its files,
// setup) says itself, so a start quiet for as long is stopped, saying its computer was starting. A start that waits is
// passed over, and its clock starts when the wait ends, so the wait uses up no recovery: at its image step (an
// account's first image build says so once and is quiet for up to 15 minutes, each of the build's own steps under a
// deadline of its own), held for its team's billing, or until its next try after one refused at capacity (fleetd's
// computers out of starts: until a cap frees, an hour off or more) or failed. A wait for a free slot on the slot
// board is no run yet, so it is never timed. Deterministic, no LLM.
import type { Hub } from "../api/hub.ts";
import type { Approvals } from "../approvals/index.ts";
import { reconcilePending } from "../approvals/permissions.ts";
import { projectKey } from "../approvals/request.ts";
import { executors } from "../executor/index.ts";
import { interrupt, latestRun } from "../executor/sessions.ts";
import type { OpenTool } from "../executor/thread_view.ts";
import type { Progress } from "../executor/views.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { every } from "../sweep/index.ts";
import { ORPHAN_PROMPT_RETRY_MS, STALL_MS, startWhy, stallWhy, thresholdMs, waitingWhy } from "./rules.ts";

export type { OpenTool };
export { ORPHAN_PROMPT_RETRY_MS, STALL_MS, thresholdMs, waitingWhy } from "./rules.ts";

/** `machineId \0 threadId`. */
export type Key = string;
export const key = (machineId: string, threadId: string): Key => `${machineId}\0${threadId}`;
const parts = (k: Key) => k.split("\0") as [string, string];

/** What the watchdog reads and drives: the executor's thread watch and interrupt, and the event log. */
export interface WatchPort {
  nowMs(): number;
  /**
   * `[key, runId, starting, waitingPromptId]` of threads whose shell row says running, on machines with a live node
   * link, plus any lead thread stuck in `waiting` with no open approval card for a person (`waitingPromptId` set).
   * A thread genuinely waiting on a person's card is left out: its node sends nothing until they answer. `starting`:
   * its run hasn't started yet (its computer still coming up), which only changes how a stall is told.
   */
  running(): [Key, string, boolean?, string?][];
  /** Re-drives an orphaned lead permission prompt once before stalling its turn. */
  retryWaiting?(k: Key): Promise<boolean> | boolean;
  /** `{ runId, running }` as last seen, running while its run is on (waiting on a person too); undefined for an unknown thread. */
  latestRun(k: Key): { runId?: string; running: boolean } | undefined;
  /** Opens the thread's stream if needed and keeps it open; false when it could not. */
  follow(k: Key): Promise<boolean>;
  release(k: Key): void;
  /** `{ lastFrameMs, tool, waitsUntilMs }`; undefined when no stream is open. */
  progress(k: Key): Progress | undefined;
  interrupt(k: Key): Promise<void>;
  /** The model the thread runs on. */
  model?(k: Key): string | undefined;
  /** Appends a thread event; the port fills in the thread's title and project from the store. */
  emit(k: Key, kind: "thread.failed", detail: string, data: Record<string, unknown>): Promise<void> | void;
}

export class Watchdog {
  /** The run each thread stalled in: nothing more happens to that run. */
  private readonly stalled = new Map<Key, string>();
  /** The orphaned waiting prompt (`runId:promptId`) already re-driven once for each thread. */
  private readonly retriedWaiting = new Map<Key, string>();
  /** Threads this watchdog has pinned a stream for. */
  private readonly followed = new Set<Key>();
  /** One pass at a time (the Rust state's mutex). */
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    readonly stallMs: number,
    readonly port: WatchPort,
  ) {}

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => {});
    return next;
  }

  private async follow(k: Key): Promise<boolean> {
    const ok = await this.port.follow(k);
    if (ok) this.followed.add(k);
    return ok;
  }

  /** Opens a stream for every running thread without one; returns how many it opened. */
  resubscribe(): Promise<number> {
    return this.exclusive(async () => {
      const missing = this.port
        .running()
        .map(([k]) => k)
        .filter((k) => this.port.progress(k) === undefined);
      let opened = 0;
      for (const k of missing) if (await this.follow(k)) opened++;
      return opened;
    });
  }

  private async checkRunning(k: Key, runId: string, starting: boolean, waitingPromptId: string | undefined, now: number): Promise<void> {
    if (waitingPromptId === undefined) this.retriedWaiting.delete(k);
    if (this.stalled.get(k) === runId) return;
    this.stalled.delete(k);
    const progress = this.port.progress(k);
    if (!progress) {
      await this.follow(k);
      return;
    }
    const waitsUntil = progress.waitsUntilMs ?? 0;
    if (waitsUntil > now) return;
    const orphanedWaiting = waitingPromptId !== undefined;
    const idle = Math.max(0, now - Math.max(progress.lastFrameMs, waitsUntil));
    if (orphanedWaiting) {
      const retryAfter = Math.min(ORPHAN_PROMPT_RETRY_MS, Math.floor(this.stallMs / 2));
      const retryKey = `${runId}:${waitingPromptId}`;
      if (idle >= retryAfter && this.retriedWaiting.get(k) !== retryKey && this.port.retryWaiting) {
        this.retriedWaiting.set(k, retryKey);
        let retried = false;
        try {
          retried = (await this.port.retryWaiting(k)) === true;
        } catch (error) {
          const [machineId, threadId] = parts(k);
          console.warn(`watchdog: re-driving pending prompt of ${machineId}/${threadId} failed:`, error);
        }
        if (retried || idle < this.stallMs) return;
      }
    }
    // While waiting on an orphaned permission prompt, the tool has not started executing yet, so its timeout doesn't extend the stall limit.
    const limit = orphanedWaiting ? this.stallMs : thresholdMs(this.stallMs, progress.tool);
    if (idle < limit) return;
    const inTool = !orphanedWaiting && progress.tool !== undefined;
    const why = orphanedWaiting ? waitingWhy(idle) : starting ? startWhy(idle) : stallWhy(idle, inTool);
    // Under way with no step open, it waited on its model: a stall the model's provider is behind (tasks/recovery.ts).
    const model = inTool || orphanedWaiting || starting ? undefined : this.port.model?.(k);
    const data = {
      status: "failed",
      ...(model !== undefined ? { model } : {}),
      runId,
      reason: "stalled",
      inTool,
      idleSec: Math.round(idle / 1000),
      thresholdSec: Math.round(limit / 1000),
      error: { class: "stalled", message: why },
    };
    // Before the interrupt, so the task fails with this reason rather than as a plain interrupt.
    await this.port.emit(k, "thread.failed", `stalled: ${why}`, data);
    this.stalled.set(k, runId);
    try {
      await this.port.interrupt(k);
    } catch (error) {
      const [machineId, threadId] = parts(k);
      console.warn(`watchdog: interrupt of ${machineId}/${threadId} failed:`, error);
    }
  }

  /** A stalled or followed thread that is no longer running. */
  private checkEnded(k: Key): void {
    this.retriedWaiting.delete(k);
    // Running but not listed: its machine is disconnected, or it waits on an open person approval card.
    if (this.port.latestRun(k)?.running) return;
    this.stalled.delete(k);
    if (this.followed.delete(k)) this.port.release(k);
  }

  /** One pass over running threads: open missing streams and detect stalls. */
  check(): Promise<void> {
    return this.exclusive(async () => {
      const now = this.port.nowMs();
      const running = this.port.running();
      for (const [k, runId, starting, waitingPromptId] of running) await this.checkRunning(k, runId, starting === true, waitingPromptId, now);
      const listed = new Set(running.map(([k]) => k));
      const ended = [...new Set([...this.followed, ...this.stalled.keys(), ...this.retriedWaiting.keys()])].filter((k) => !listed.has(k));
      for (const k of ended) this.checkEnded(k);
    });
  }

  /** Checks every 30 s (sooner under a short lab threshold), until the hub stops. */
  start(hub: Hub): void {
    every(hub, Math.min(30_000, Math.max(1000, Math.floor(this.stallMs / 20))), () => this.check());
  }
}

/** The watch over the hub's own executor, its followed sessions, the store and the event log (`HubWatch`). */
export function hubWatch(hub: Hub): WatchPort {
  // A static import (D355): a variable-path import() finds nothing in the compiled binary.
  const ex = () => executors(hub);
  const ref = (k: Key) => {
    const [machineId, threadId] = parts(k);
    return { machineId, threadId };
  };
  // The active run's own status: the summary's latest run when that is it, else as the followed view holds it. A
  // message sent while the run waits for its computer queues a run behind it, which is then the latest.
  const waitsToStart = (r: { machineId: string; threadId: string }): boolean => {
    const tracked = ex().tracked(r);
    if (tracked?.activeRunId === undefined) return false;
    const status = ex().views.runStatus(r, tracked.activeRunId);
    if (status !== undefined) return status === "queued" || status === "starting";
    return tracked.activeRunStarting;
  };
  const isLeadThread = (machineId: string, threadId: string): boolean => {
    try {
      return (
        hub.db.conn
          .query<{ n: number }, [string, string]>(
            "SELECT 1 AS n FROM leads WHERE coalesce(thread_machine, machine_id) = ? AND thread_id = ? LIMIT 1",
          )
          .get(machineId, threadId) !== null
      );
    } catch {
      return false;
    }
  };
  const hasOpenApproval = (machineId: string, projectId: string, threadId: string, requestId: string): boolean => {
    try {
      const bot = store(hub).botForNodeProject(machineId, projectId) ?? { machineId, projectId };
      return (
        hub.db.conn
          .query<{ n: number }, [string, string, string]>(
            `SELECT 1 AS n FROM requests
             WHERE project_key = ?1 AND kind = 'approval' AND state = 'open'
               AND json_extract(data, '$.permission.threadId') = ?2
               AND json_extract(data, '$.permission.requestId') = ?3
               AND COALESCE(json_extract(data, '$.permission.checker.verdict'), '') != 'block'
             LIMIT 1`,
          )
          .get(projectKey(bot), threadId, requestId) !== null
      );
    } catch {
      return false;
    }
  };
  return {
    nowMs: () => Math.max(0, hub.clock.now()),
    running: () =>
      ex()
        .running()
        .flatMap(({ thread }): [Key, string, boolean?, string?][] => {
          // `running()` lists waiting threads too: non-leads and leads with an open person approval card are left alone,
          // while a lead stuck waiting with no open approval card is watched and recovered.
          const run = latestRun(hub, thread);
          if (run?.running && run.runId !== undefined) {
            // One whose run is still queued or starting (its computer not up yet) is said so, for its stall's words.
            const starting = waitsToStart(thread);
            return [[key(thread.machineId, thread.threadId), run.runId, starting]];
          }
          const tracked = ex().tracked(thread);
          if (tracked?.summary.status === "waiting" && run?.runId !== undefined && isLeadThread(thread.machineId, thread.threadId)) {
            const pendingId = tracked.pending?.requestId;
            if (pendingId !== undefined && hasOpenApproval(thread.machineId, tracked.summary.projectId, thread.threadId, pendingId)) return [];
            return [[key(thread.machineId, thread.threadId), run.runId, false, pendingId ?? ""]];
          }
          return [];
        }),
    retryWaiting: async (k) => {
      const a = hub.peek<Approvals>("approvals");
      if (!a) return false;
      const r = ref(k);
      const tracked = ex().tracked(r);
      if (!tracked || tracked.summary.status !== "waiting") return false;
      return reconcilePending(a, { machineId: r.machineId, projectId: tracked.summary.projectId }, r.threadId);
    },
    latestRun: (k) => {
      const r = ref(k);
      const run = latestRun(hub, r);
      // A run waiting on a person is still on: its follow stays, so the live lanes keep it too.
      return run && { ...run, running: run.running || ex().tracked(r)?.summary.status === "waiting" };
    },
    follow: async (k) => {
      try {
        await ex().views.follow(ref(k));
        return true;
      } catch {
        return false;
      }
    },
    release: (k) => ex().views.release(ref(k)),
    progress: (k) => ex().views.progress(ref(k)),
    interrupt: (k) => interrupt(hub, ref(k)),
    model: (k) => store(hub).threadGet(ref(k))?.thread.model,
    emit: (k, kind, detail, data) => {
      const [machineId, threadId] = parts(k);
      const stored = store(hub).threadGet({ machineId, threadId });
      const title = stored?.thread.title ?? threadId;
      try {
        events(hub).append({
          at: isoMs(hub.clock.now()),
          type: kind,
          machineId,
          ...(stored ? { projectId: stored.thread.projectId } : {}),
          threadId,
          summary: `"${title}" on ${machineId} ${detail}`,
          data,
        });
      } catch (error) {
        console.error("watchdog: event append failed:", error);
      }
    },
  };
}

/** The hub's watchdog: `watchdog(hub)`. Tests make their own with `new Watchdog(ms, port)`. */
export const watchdog = (hub: Hub) => hub.area("watchdog", (h) => new Watchdog(STALL_MS, hubWatch(h)));
