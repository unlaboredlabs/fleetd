// Call-based reads through TanStack Query, wired to the store: main's frames feed the store, events invalidate the
// reads they make stale, and results the store holds by entity (board, order) are folded into it.
import { hashKey, QueryClient, type Query, type QueryKey } from "@tanstack/react-query";
import {
  typedCall,
  type Call,
  type RawCall,
  type ToolInput,
  type ToolName,
  type ToolOutput,
} from "../../../shared/contracts";
import { CONNECT_QUIET_MS, type HubError, type HubFrame } from "../../../shared/hub";
import { FIRST_HUB, type HubId } from "../../../shared/hubs";
import type { ChatScope, OrderFocus } from "../../../shared/ipc";
import { keepCache, type CacheIo } from "./cache";
import { createChatActions, refOf, type ChatActions } from "./chat-layer";
import { effectsOf, matches, type Invalidation } from "./effects";
import { previewKey, previews, type Previews } from "./previews";
import { SectionTimings } from "./timings";
import { applyFrame, applySlots, createDataStore, ingest, pairingChanged, projectKey, type DataState, type DataStore, type Effects } from "./store";

export class CallError extends Error {
  constructor(readonly error: HubError) {
    super(error.message);
    this.name = "CallError";
  }
}

/** The hub refused the input or the key: asking again won't help. */
const FINAL_CODES = new Set(["invalid", "forbidden", "not_found"]);

/** How long a file's bytes stay cached once nothing shows them. */
export const ATTACHMENT_GC_MS = 10_000;
/**
 * How long a picture's preview does: a few dozen KB each, so the chats gone back to show theirs at once rather than
 * reading every one again.
 */
export const PREVIEW_GC_MS = 30 * 60_000;
/**
 * How long Usage's and the Factory's answers do after their screen closes: one small answer each, so going back shows
 * the last one at once (the default five minutes sent it back to the hub, seconds on a busy one).
 */
export const SCREEN_GC_MS = 30 * 60_000;

export const callKey = <T extends ToolName>(tool: T, input: ToolInput<T>) => ["call", tool, input] as const;

/** The slice of `window.fleetd.hub` the data layer uses, for one hub (`bindHub`). */
export interface HubApi {
  readonly call: RawCall;
  subscribe(listener: (frame: HubFrame) => void): () => void;
  resync(): Promise<void>;
  chat(project: ChatScope | null): Promise<void>;
  focus(workstreamId: OrderFocus | null): Promise<void>;
  /** Dial the hub now instead of at the next retry. */
  retryNow?(): Promise<void>;
  /** The disk cache (cache.ts); without it the layer keeps only what this window saw. */
  readonly cache?: CacheIo;
  /** Pictures' previews kept on disk (previews.ts); without it, only in memory. */
  readonly previews?: Previews;
}

/** How long events coalesce before their refetches go out: a burst (a merge, a batch) costs one round. */
const INVALIDATE_EVERY_MS = 100;

/** How often the board reads again while an agent waits on its PR's checks: the hub's own reads of them (ci_rules.ts
 * POLL_EVERY_MS). */
const CHECKS_READ_MS = 60_000;

/** Whether an idle lane's reason has a wait_ci on checks, not only merges: "waiting on wait_ci for <url>[ (…)], …", or
 * the waits counted, "… for 4 waits (3 merges, 1 on checks)" (fleetd/src/hub/orders/cards.ts stillWaitingReason). */
export const waitsOnChecks = (reason: string | undefined): boolean => {
  const many = /^waiting on wait_ci for \d+ waits \(([^)]*)\)$/u.exec(reason ?? "");
  if (many !== null) return /\b\d+ (?:on checks|runs?)\b/u.test(many[1] ?? "");
  const m = /^waiting on wait_ci for (.+)$/su.exec(reason ?? "");
  return m !== null && (m[1] ?? "").split(/,\s+(?=https?:\/\/)/u).some((part) => !part.includes("(until it merges)"));
};
/**
 * Reads that coalesce longer: work_list reads every project on the repo, and agents starting, finishing and opening
 * PRs fire task and change events in runs, so a run of them costs one read every two seconds at most.
 */
const SLOW_EVERY_MS: Partial<Record<ToolName, number>> = { work_list: 2_000, metrics_get: 2_000 };
/**
 * Trailing burst pacing for fleet-wide reads: the first event after a quiet spell fires in INVALIDATE_EVERY_MS (100 ms)
 * for instant UI response, while sustained bursts across 30+ running agents coalesce to at most one refetch per window.
 */
const BURST_EVERY_MS: Partial<Record<ToolName, number>> = {
  orders_board: 1_000,
  agents_list: 1_000,
  status_get: 1_000,
  pr_list: 1_000,
};

export interface DataLayer {
  /** The hub it reads (shared/hubs.ts): each hub the app is paired with has a layer of its own. */
  readonly hub: HubId;
  readonly store: DataStore;
  readonly queryClient: QueryClient;
  readonly call: Call;
  /** What its screens' sections waited for (useSectionShown), reported to the hub a batch at a time. */
  readonly timings: SectionTimings;
  /** Query options for `tool(input)`; screens pass them to useQuery (see `useToolQuery`). */
  toolQuery<T extends ToolName>(
    tool: T,
    input: ToolInput<T>,
  ): { queryKey: QueryKey; queryFn: () => Promise<ToolOutput<T>>; gcTime?: number };
  /**
   * Reads are numbered as they go out: `readsStarted()` is the last number handed out, and `readOf(tool, input)` the
   * number of the read whose answer the cache holds. A read numbered above a mark taken after a write landed went
   * out after the hub took the write, so what it says includes it.
   */
  readonly readsStarted: () => number;
  readonly readOf: <T extends ToolName>(tool: T, input: ToolInput<T>) => number | undefined;
  /** The lead chats: history, and the person's messages (chat-layer.ts). */
  readonly chat: ChatActions;
  /** Reconnect now, not at the next retry (the offline banner's Retry now). */
  retryNow(): void;
  /** Read the hub's snapshot again (the projects, the machines) on the live link, as a project.added event does. */
  resync(): void;
  /** The order whose lanes stream their text, or null. Main always subscribes to every open order's lanes. */
  focus(workstreamId: OrderFocus | null): void;
  /** Start applying main's frames; returns the stop. */
  start(): () => void;
  /** A frame from elsewhere than main (a screen's peer, screens/sessions/rtc.ts), applied as main's are. */
  frame(frame: HubFrame): void;
  /** Each `browser_rtc` frame from main from now on, until the returned stop. */
  onRtc(fn: (frame: Extract<HubFrame, { t: "browser_rtc" }>) => void): () => void;
  /** Each live `browser_frame` as it arrives, bypassing rAF batching and React renders (for WebCodecs decode and perf). */
  onScreenFrame(fn: (frame: Extract<HubFrame, { t: "browser_frame" }>) => void): () => void;
}

/** `window.fleetd.hub` for one hub: every call names it. */
export const bindHub = (api: Window["fleetd"]["hub"], id: HubId): HubApi => ({
  call: (tool, input, options) => {
    const reply = api.call(id, tool, input, options);
    if (tool !== "approval_answer" && tool !== "ai_connection_add") return reply;
    return reply.then((out) => {
      if (out.ok) window.fleetd.app.metrics?.(id, tool === "approval_answer" ? "approval_answered" : "account_connected");
      return out;
    });
  },
  subscribe: (listener) => api.subscribe(id, listener),
  resync: () => api.resync(id),
  chat: (project) => api.chat(id, project),
  focus: (workstreamId) => api.focus(id, workstreamId),
  retryNow: () => api.retryNow(id),
  cache: { read: () => api.cache.read(id), write: (text) => api.cache.write(id, text) },
  previews: previews(),
});

/**
 * Runs `flush` once, later; returns its cancel. The app's is `nextFrame`; tests and anything without frames apply
 * each frame at once (`atOnce`).
 */
export type Batch = (flush: () => void) => () => void;

export const atOnce: Batch = (flush) => {
  flush();
  return () => undefined;
};

/** How long a batch waits for its frame before it goes anyway (a window whose frames stopped mid-wait). */
const FRAME_FALLBACK_MS = 100;

/**
 * The next painted frame, so a burst of arrivals renders once a frame and not once each. A hidden window paints no
 * frames: there it goes at once, as does a batch waiting when the window hides, so notifications never wait.
 */
export const nextFrame: Batch = (flush) => {
  if (document.visibilityState === "hidden") return atOnce(flush);
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    cancel();
    flush();
  };
  const frame = requestAnimationFrame(run);
  const timer = setTimeout(run, FRAME_FALLBACK_MS);
  document.addEventListener("visibilitychange", run);
  const cancel = () => {
    done = true;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", run);
  };
  return cancel;
};

/**
 * The most frames one batch holds: the store keeps the newest 200 events (store.ts), and what reads them as they come
 * (the notifications) must see every one.
 */
const BATCH_MAX = 100;

export const createDataLayer = (
  hub: HubApi,
  now: () => number = Date.now,
  id: HubId = FIRST_HUB,
  batch: Batch = atOnce,
  /** Whether the first connect's reads wait for the open chat's (the app's layers: hubs.ts). */
  chatFirst = false,
): DataLayer => {
  const store = createDataStore();
  const raw = typedCall(hub.call);
  // Each call goes out under a request id the workspace times it by; sections read back which calls they waited for.
  // An older hub answers the report with no such tool: it is sent nothing more.
  const timings = new SectionTimings(async (sections) => {
    const out = await raw("timings_report", { sections });
    // Usage's slowest list, open meanwhile, reads them again with these kept.
    if (out.ok) void queryClient.invalidateQueries({ queryKey: ["call", "timings_get"] });
    return out.ok || (out.error.code !== "not_found" && out.error.code !== "invalid");
  });
  const typed: Call = async (tool, input, options) => {
    const mark = timings.call(tool);
    const out = await raw(tool, input, { ...options, rid: mark.rid });
    mark.answered();
    return out;
  };
  // The open chat's first page goes out ahead of every other read of the first connect. A cold start (no chat open
  // yet: an empty cache) starts the screens' reads the moment the snapshot lands (the sidebar's lines, the board,
  // people, status, …), a render before the screen opens the chat `#/` names; fleetd cloud answers a person's calls
  // first come first served on a few connections (FRONT_MAX), so the read the chat waits on queued behind them all,
  // about 190 ms of a cold start (perf/cloud-start.ts). So they wait here until the chat's read is asked, or until the
  // snapshot's render has committed without opening one (Settings, Usage): the store's change renders in a microtask
  // (useSyncExternalStore) and the Shell opens its chat at that commit (a layout effect), so the next task finds it
  // done either way. Then they go in the order asked. With a chat already open at the snapshot (a start from the
  // cache, a reconnect), its read goes first by itself (onState, before the refetches).
  let held: (() => void)[] | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (held === null) return;
    clearTimeout(holdTimer);
    const go = held;
    held = null;
    for (const send of go) send();
  };
  const chatCall: Call = (tool, input, options) => {
    const out = typed(tool, input, options);
    release();
    return out;
  };
  const chat = createChatActions(store, chatCall, (key) => void hub.chat(key === null ? null : refOf(key)), now);
  let heldOnce = false;
  /** At the first snapshot, before anything watching the store hears of it: whether reads wait for the chat's. */
  const holdForChat = (prev: DataState, next: DataState) => {
    if (heldOnce || prev.fresh || !next.fresh) return;
    heldOnce = true;
    if (!chatFirst || chat.focus() !== null) return;
    held = [];
    holdTimer = setTimeout(release, 0);
  };
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        // Events say when a read is stale; nothing goes stale by time, and the window regaining focus is the live
        // subscription's business, not a refetch storm.
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        retry: (failures, error) => !(error instanceof CallError && FINAL_CODES.has(error.error.code)) && failures < 2,
      },
    },
  });

  // A file's bytes (base64, up to 25 MiB each) leave memory soon after nothing shows them, rather than the default
  // five minutes: scrolled through, a chat of screenshots held every one. Shown again, it is read again.
  queryClient.setQueryDefaults(["call", "attachment_get"], { gcTime: ATTACHMENT_GC_MS });
  // The Factory's and Agent time's figures are kept cached across revisits rather than dropping after 5 minutes.
  queryClient.setQueryDefaults(["call", "metrics_get"], { gcTime: SCREEN_GC_MS });
  queryClient.setQueryDefaults(["call", "time_breakdown"], { gcTime: SCREEN_GC_MS, retry: false, refetchOnMount: "always" });
  queryClient.setQueryDefaults(["call", "time_insights"], { gcTime: SCREEN_GC_MS, retry: false, refetchOnMount: "always" });
  queryClient.setQueryDefaults(["call", "workspace_usage"], { gcTime: SCREEN_GC_MS, refetchOnMount: "always" });
  queryClient.setQueryDefaults(["call", "ai_presets_get"], { staleTime: 0 });
  queryClient.setQueryDefaults(["call", "ai_chip_catalog"], { staleTime: 0 });
  // A provider connecting or a person joining sends no event; a preview is always as things are now.
  // The page waits for the setups before it shows: a failure is known soon, and showing it doesn't ask again.
  queryClient.setQueryDefaults(["call", "ai_setups_get"], { staleTime: 0, retryDelay: 300, retryOnMount: false });
  queryClient.setQueryDefaults(["call", "ai_setup_preview"], { staleTime: 0, gcTime: 0 });
  // Another admin connecting or disconnecting GitCafe or Origin sends no event.
  queryClient.setQueryDefaults(["call", "host_app_get"], { staleTime: 0 });
  queryClient.setQueryDefaults<ToolOutput<"checklist_get">>(["call", "checklist_get"], {
    refetchOnMount: (query) => query.state.data?.items.some(({ state, link, person }) =>
      state === "doing" && !person && link?.workstreamId && !link.taskId && !link.pr,
    ) ? "always" : true,
  });
  // A bot's screens, read ahead with its chat (chat/prefetch.ts): their cards stand among the messages, so a chat read
  // ahead and opened later still has them in its first frame.
  queryClient.setQueryDefaults(["call", "browser_sessions"], { gcTime: SCREEN_GC_MS });
  // Each provider's row of Settings › Account: a workspace key saved or removed, or the members' switch flipped, sends
  // no event, and from another device no refetch either, so the rows read again each time they show.
  const nextReading = (query: Query) => {
    const accounts = (query.state.data as ToolOutput<"claude_accounts_get"> | undefined)?.me?.accounts;
    if (!accounts?.length) return false;
    const now = Date.now();
    let delay = 60_000;
    for (const { limitedUntil } of accounts) {
      const remaining = limitedUntil && Date.parse(limitedUntil) - now;
      if (remaining && remaining > 0) delay = Math.min(delay, remaining);
    }
    return delay;
  };
  queryClient.setQueryDefaults(["call", "claude_accounts_get"], { refetchOnMount: "always", refetchInterval: nextReading });
  queryClient.setQueryDefaults(["call", "model_accounts_get"], { refetchOnMount: "always", refetchInterval: nextReading });
  // An agent waiting on its PR's checks: the hub reads how far they have got each minute (fleetd/src/hub/tasks/ci_wait.ts)
  // and sends no event for it, so while one waits on checks the board, and the agents list the card takes the rows a
  // trimmed board leaves off from (screens/live/strip.ts), read again each minute, for the card's "#3028 checks 9/14".
  // A merge wait moves with the train's own events.
  // Read loosely: a read may be partial (a test's fake answers with less than the whole contract).
  type Loose = { status?: string; statusReason?: string | undefined };
  const onChecks = (lanes: readonly Loose[] | undefined): boolean => lanes?.some((l) => l.status === "idle" && waitsOnChecks(l.statusReason)) === true;
  const boardOnChecks = (query: Query) =>
    (query.state.data as { orders?: { lanes?: Loose[] }[] } | undefined)?.orders?.some((o) => onChecks(o.lanes)) === true ? CHECKS_READ_MS : false;
  const listOnChecks = (query: Query) => (onChecks((query.state.data as { agents?: Loose[] } | undefined)?.agents) ? CHECKS_READ_MS : false);
  queryClient.setQueryDefaults(["call", "orders_board"], { refetchInterval: boardOnChecks });
  queryClient.setQueryDefaults(["call", "agents_list"], { refetchInterval: listOnChecks });
  // Usage's slowest list: what the apps timed since it last showed comes with no event, so it reads them each time it shows.
  queryClient.setQueryDefaults(["call", "timings_get"], { refetchOnMount: "always" });

  let reads = 0;
  /** By query hash: the newest read that answered. A read a reset made moot can land after; it never wins. */
  const answeredBy = new Map<string, number>();
  /**
   * A picture's preview's key on disk, while the hub and who this is on it are known: a read of one at a side
   * (attachment_get with maxSide), never a file or a piece of one.
   */
  const keptAs = (tool: ToolName, input: unknown): string | undefined => {
    if (tool !== "attachment_get" || hub.previews === undefined) return undefined;
    const get = input as ToolInput<"attachment_get">;
    if (get.maxSide === undefined || get.offset !== undefined) return undefined;
    const s = store.getState();
    if (s.hub.phase === "unpaired" || s.hub.hub === "" || s.me === undefined) return undefined;
    return previewKey(`${s.hub.hub}\n${s.me}`, projectKey(get.projectRef), get.attachmentId, get.maxSide);
  };
  const toolQuery = <T extends ToolName>(tool: T, input: ToolInput<T>) => {
    const queryKey = callKey(tool, input);
    const kept = keptAs(tool, input);
    const preview = tool === "attachment_get" && (input as ToolInput<"attachment_get">).maxSide !== undefined;
    return {
      queryKey,
      queryFn: async (): Promise<ToolOutput<T>> => {
        const read = ++reads;
        const hash = hashKey(queryKey);
        const held = kept === undefined ? undefined : await hub.previews?.read(kept);
        if (held !== undefined) {
          answeredBy.set(hash, Math.max(answeredBy.get(hash) ?? 0, read));
          return held;
        }
        const outcome = await call(tool, input);
        if (!outcome.ok) throw new CallError(outcome.error);
        answeredBy.set(hash, Math.max(answeredBy.get(hash) ?? 0, read));
        if (kept !== undefined) void hub.previews?.keep(kept, outcome.output as ToolOutput<"attachment_get">);
        return outcome.output;
      },
      ...(preview ? { gcTime: PREVIEW_GC_MS } : {}),
    };
  };
  const readOf = <T extends ToolName>(tool: T, input: ToolInput<T>): number | undefined => answeredBy.get(hashKey(callKey(tool, input)));

  // Queries an event made stale while their call was in flight. That answer predates the event, so it is not folded
  // into the store, and the query runs once more when it lands: at most one call per read in flight, none cancelled
  // (a steady event stream would otherwise keep restarting a slow call), and never an older answer over a newer one.
  const dirty = new Set<string>();

  // One batch per wait: the first event starts its timer, and later ones join the batch until it goes out.
  const pending = new Map<number, Invalidation[]>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const lastFlushed = new Map<ToolName, number>();
  const later = (everyMs: number, invalidations: readonly Invalidation[]): void => {
    if (invalidations.length === 0) return;
    pending.set(everyMs, [...(pending.get(everyMs) ?? []), ...invalidations]);
    if (timers.has(everyMs)) return;
    timers.set(
      everyMs,
      setTimeout(() => {
        timers.delete(everyMs);
        const batch = pending.get(everyMs) ?? [];
        pending.delete(everyMs);
        const at = now();
        for (const i of batch) lastFlushed.set(i.tool, at);
        invalidateNow(batch);
      }, everyMs),
    );
  };

  // A file's bytes never change under its id (and its project's, which no other hub has), so they outlast a reconnect.
  // Dropped too, every picture in the chat would go back to its file chip and load again, its row shrinking and
  // growing under the reader.
  const reset = () => {
    dirty.clear();
    pending.clear();
    void queryClient.resetQueries({ predicate: (q) => q.queryKey[0] !== "call" || q.queryKey[1] !== "attachment_get" });
  };

  // The store takes call results only from what the query cache kept: a cancelled or superseded fetch never lands.
  const onCache: Parameters<ReturnType<QueryClient["getQueryCache"]>["subscribe"]>[0] = (e) => {
    if (e.type !== "updated") return;
    const q = e.query as Query<unknown, Error, unknown>;
    if (e.action.type === "error") {
      dirty.delete(q.queryHash);
      return;
    }
    if (e.action.type !== "success") return;
    if (dirty.delete(q.queryHash)) {
      void queryClient.invalidateQueries({ queryKey: q.queryKey, exact: true });
      return;
    }
    const [scope, tool, input] = q.queryKey;
    if (scope !== "call") return;
    store.setState((s) => ingest(s, { tool, input, output: q.state.data } as Parameters<typeof ingest>[1]));
  };


  /** Refetch what `batch` names. */
  function invalidateNow(batch: readonly Invalidation[]): void {
    refetchWhere((q) => {
      const [scope, tool, input] = q.queryKey;
      return scope === "call" && batch.some((i) => i.tool === tool && matches(input, i.where));
    });
  }

  /** Refetch the reads `stale` picks, keeping their answers meanwhile; one in flight is marked dirty, so its (older) answer never lands. */
  function refetchWhere(stale: (q: Query) => boolean): void {
    const inFlight = (q: Query): boolean => q.state.fetchStatus === "fetching";
    for (const q of queryClient.getQueryCache().findAll({ predicate: (q) => stale(q) && inFlight(q) })) dirty.add(q.queryHash);
    void queryClient.invalidateQueries({ predicate: (q) => stale(q) && !inFlight(q) });
  }

  // A saved max agents shows at once, before the next live frame's slots; a hub update's progress before its event.
  const afterWrite = (tool: ToolName, output: unknown): void => {
    if (tool === "cap_set") store.setState(applySlots(store.getState(), (output as ToolOutput<"cap_set">).slots));
  };

  const call: Call = async (tool, input, options) => {
    const wait = held;
    if (wait !== null) await new Promise<void>((resolve) => wait.push(resolve));
    const outcome = await typed(tool, input, options);
    if (outcome.ok) afterWrite(tool, outcome.output);
    return outcome;
  };

  /** What a frame that changed the store asks besides: refetches, a resync, or dropping every cached answer. */
  const afterFrame = (frame: HubFrame, prev: DataState, next: DataState, effects: Effects): void => {
    // Forget, or another hub paired: the pictures seen on the old one go from the disk too.
    if (frame.t === "state" && pairingChanged(prev.hub, frame.state)) void hub.previews?.clear();
    // A resync on a link that stayed up (an event changed the fleet's shape: a project's settings saved, a project
    // added): what the reads hold is still this connection's, so they run again in place and screens keep showing
    // it meanwhile, never a page dropping to Loading… and remounting on every saved setting.
    if (effects.refetchAll === true && prev.fresh) {
      pending.clear();
      refetchWhere(() => true);
      return;
    }
    // A reconnect that resumed: the replayed events make stale what changed meanwhile; what failed while the link was
    // down, or never landed, goes out again.
    if (effects.resumed === true) {
      refetchWhere((q) => q.state.status !== "success");
      return;
    }
    // A snapshot after a (re)connect that couldn't resume: every cached answer describes a connection that is gone.
    // Reset drops it (screens show skeletons, not old data as live); reads run again once the connection is fresh.
    // While the link is down the answers stay, under the offline banner, for the reconnect to resume onto.
    if (effects.refetchAll === true) {
      reset();
      return;
    }
    if (frame.t !== "event") return;
    const { invalidate, resync } = effectsOf(frame.event, prev.machines, prev.projects);
    if (resync) void hub.resync();
    const slow = new Map<number, Invalidation[]>();
    const at = now();
    for (const i of invalidate) {
      let every = SLOW_EVERY_MS[i.tool] ?? INVALIDATE_EVERY_MS;
      const burst = BURST_EVERY_MS[i.tool];
      if (burst !== undefined) {
        const last = lastFlushed.get(i.tool);
        if (last !== undefined && at - last < burst) every = Math.max(every, burst);
      }
      slow.set(every, [...(slow.get(every) ?? []), i]);
    }
    for (const [every, group] of slow) later(every, group);
  };

  /** Frames in order, each with when it came, folded into one store change. */
  const apply = (frames: readonly (readonly [HubFrame, number])[]): void => {
    const first = store.getState();
    let s = first;
    const changed: [HubFrame, DataState, DataState, Effects][] = [];
    for (const [frame, at] of frames) {
      const [next, effects] = applyFrame(s, frame, at);
      // A repeated event (the stream resumed past it) changes nothing and refetches nothing.
      if (next === s) continue;
      changed.push([frame, s, next, effects]);
      s = next;
    }
    if (s === first) return;
    holdForChat(first, s);
    store.setState(s, true);
    for (const [frame, prev, next, effects] of changed) afterFrame(frame, prev, next, effects);
  };

  // Frames waiting for the next batch. A state or a snapshot goes at once, after those before it: every change of
  // phase or connection reaches what watches the store (chat-layer.ts's resends) as a change of its own.
  let queued: (readonly [HubFrame, number])[] = [];
  let cancelBatch: (() => void) | undefined;
  const flush = (): void => {
    cancelBatch = undefined;
    const frames = queued;
    queued = [];
    apply(frames);
  };
  const flushNow = (): void => {
    if (queued.length === 0) return;
    cancelBatch?.();
    flush();
  };
  const rtcListeners = new Set<(frame: Extract<HubFrame, { t: "browser_rtc" }>) => void>();
  const screenFrameListeners = new Set<(frame: Extract<HubFrame, { t: "browser_frame" }>) => void>();
  /** Newest seq delivered directly per session+link, so stale/duplicate frames are dropped before decode. */
  let lastScreen: { sessionId: string; link: number | undefined; seq: number } | undefined;
  const onFrame = (frame: HubFrame) => {
    if (frame.t === "browser_rtc") {
      for (const fn of [...rtcListeners]) fn(frame);
      return;
    }
    if (frame.t === "browser_frame") {
      const s = store.getState();
      const f = frame.frame;
      if (frame.rtc !== true && s.browserRtc === f.sessionId) return;
      if (lastScreen !== undefined && lastScreen.sessionId === f.sessionId && lastScreen.link === f.link && lastScreen.seq >= f.seq) return;
      lastScreen = { sessionId: f.sessionId, link: f.link, seq: f.seq };
      if (screenFrameListeners.size > 0) {
        for (const fn of [...screenFrameListeners]) fn(frame);
        // Steady-state H.264 frames with unchanged metadata go straight to the decoder without mutating Zustand
        // or re-rendering React on every frame.
        const shown = s.browserFrame;
        if (
          f.h264B64 !== undefined &&
          shown !== undefined &&
          shown.sessionId === f.sessionId &&
          shown.link === f.link &&
          s.browserWaiting?.sessionId !== f.sessionId &&
          (frame.rtc !== true || s.browserRtc === f.sessionId) &&
          shown.width === f.width &&
          shown.height === f.height &&
          shown.control === f.control &&
          shown.url === f.url
        ) {
          return;
        }
      }
      // First frame, JPEGs, and metadata transitions apply immediately without waiting for the next animation frame.
      flushNow();
      apply([[frame, now()]]);
      return;
    }
    if (frame.t === "state" || frame.t === "snapshot") {
      flushNow();
      apply([[frame, now()]]);
      return;
    }
    queued.push([frame, now()]);
    if (queued.length >= BATCH_MAX) flushNow();
    else if (queued.length === 1) cancelBatch = batch(flush);
  };

  return {
    hub: id,
    store,
    queryClient,
    call,
    toolQuery,
    timings,
    readsStarted: () => reads,
    readOf,
    chat: chat.actions,
    retryNow: () => void hub.retryNow?.(),
    resync: () => void hub.resync(),
    focus: (workstreamId) => void hub.focus(workstreamId),
    frame: onFrame,
    onRtc: (fn) => {
      rtcListeners.add(fn);
      return () => void rtcListeners.delete(fn);
    },
    onScreenFrame: (fn) => {
      screenFrameListeners.add(fn);
      return () => void screenFrameListeners.delete(fn);
    },
    start: () => {
      // The first connect's quiet seconds (DataState.starting), until the hub's first state ends them sooner.
      if (!store.getState().fresh) store.setState({ starting: true });
      const quiet = setTimeout(() => store.setState({ starting: false }), CONNECT_QUIET_MS);
      const stopChat = store.subscribe((s, prev) => chat.onState(prev, s));
      const stopKeep = hub.cache === undefined ? () => undefined : keepCache(store, hub.cache, chat.focus, now);
      const stopCache = queryClient.getQueryCache().subscribe(onCache);
      const stop = hub.subscribe(onFrame);
      return () => {
        cancelBatch?.();
        queued = [];
        stopChat();
        stopKeep();
        stop();
        stopCache();
        clearTimeout(quiet);
        for (const t of timers.values()) clearTimeout(t);
      };
    },
  };
};
