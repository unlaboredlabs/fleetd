// What the time inspector reads, all through the app's one data layer (src/renderer/src/data): its queries wait for
// a fresh connection and refetch when an event makes them stale (data/effects.ts names the time_* reads), so this
// screen neither subscribes nor polls. Cached answers in `queryClient` show immediately on reopen or when returning
// to a filter already seen, and refresh in place; an unseen filter keeps the previous figures visible (dimmed) until
// the new ones arrive, and a failed refresh keeps the last figures with a way to try again.
import { useInfiniteQuery, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { CallError } from "../../src/data/queries";
import { selectOrderEvents } from "../../src/data/selectors";
import { useData, useDataLayer, useToolQuery } from "../../src/data/react";
import type { HubError, HubEvent } from "../../../shared/hub";
import { spansInput, type TimeQuery } from "./filters";
import type { Call, OrderCard, ProfileName, TimeSpansInput, TimeSpansOutput, ToolInput, ToolOutput } from "../../../shared/contracts";
import { NO_NAMES, numberCollisions, type Lane, type Names } from "./format";
import { known, type DataState } from "../../src/data/store";
import type {
  AgentRole,
  Coverage,
  InsightRule,
  Span,
  SpanKind,
  ThreadWindowOutput,
  TimeBreakdownInput,
  TimeBreakdownOutput,
  TimeFilters,
  TimeInsightsInput,
  TimeInsightsOutput,
  TimeScope,
} from "./types";

export type Answer<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

const SAID: Record<string, string> = {
  offline: "Not connected to the workspace. The figures come back when it reconnects.",
  disconnected: "Not connected to the workspace. The figures come back when it reconnects.",
  timeout: "The workspace took too long to answer. Try a shorter range.",
  forbidden: "This app's key can't read time data on this workspace.",
  not_found: "The workspace has no time data for this yet.",
};

/**
 * What a failed call says on screen: a sentence for the code, plus the hub's own fix when it gave one. The raw
 * message (tool names, inputs) is for logs, never the screen.
 */
export const errorText = (error: HubError): string => {
  const said = SAID[error.code] ?? "The workspace couldn't answer.";
  return error.fix === undefined ? said : `${said} ${error.fix}`;
};

const failureText = (error: unknown): string =>
  error instanceof CallError ? errorText(error.error) : "The workspace couldn't answer.";

const failure = (error: unknown): Answer<never> => ({
  ok: false,
  error: failureText(error),
});

/** A query's state as the screens read it: undefined while it is out. */
const answerOf = <T>(q: { data?: T | undefined; error: unknown; isError: boolean }): Answer<T> | undefined =>
  q.isError ? failure(q.error) : q.data === undefined ? undefined : { ok: true, value: q.data };

const HOUR_MS = 3_600_000;

const sameScope = (a: TimeScope, b: TimeScope): boolean => {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "fleet":
      return true;
    case "machine":
      return b.kind === "machine" && a.machineId === b.machineId;
    case "order":
      return b.kind === "order" && a.workstreamId === b.workstreamId;
    case "project":
      return b.kind === "project" && a.projectRef.machineId === b.projectRef.machineId && a.projectRef.projectId === b.projectRef.projectId;
    case "task":
      return b.kind === "task" && a.taskId === b.taskId;
    default:
      return false;
  }
};

const sameFilters = (a: TimeFilters | undefined, b: TimeFilters | undefined): boolean =>
  (a?.machineId ?? undefined) === (b?.machineId ?? undefined) && (a?.role ?? undefined) === (b?.role ?? undefined);

const isLocalMidnight = (ms: number): boolean => {
  const d = new Date(ms);
  return d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0 && d.getMilliseconds() === 0;
};

/** Whether a cached query's [since, until] belongs to the same logical filter window (allowing clock drift on rolling ranges). */
const sameWindow = (
  query: TimeQuery,
  wantSince: string,
  wantUntil: string | undefined,
  inSince: string,
  inUntil: string | undefined,
  isCompare: boolean,
): boolean => {
  if (query.scope.kind === "order") return inUntil === undefined;
  if (query.range === "custom") return inSince === wantSince && inUntil === wantUntil;
  const wantSinceMs = Date.parse(wantSince);
  const inSinceMs = Date.parse(inSince);
  if (!Number.isFinite(wantSinceMs) || !Number.isFinite(inSinceMs)) return false;
  if (!isCompare) {
    if (inUntil !== undefined) return false;
    if (query.range === "today") return inSince === wantSince;
    const diff = Math.abs(inSinceMs - wantSinceMs);
    if (query.range === "hour") {
      if (isLocalMidnight(inSinceMs) && !isLocalMidnight(wantSinceMs)) return false;
      return diff <= 25 * 60_000;
    }
    if (query.range === "week") return diff <= 12 * HOUR_MS;
    return diff <= 24 * HOUR_MS;
  }
  if (inUntil === undefined || wantUntil === undefined) return false;
  const wantUntilMs = Date.parse(wantUntil);
  const inUntilMs = Date.parse(inUntil);
  if (!Number.isFinite(wantUntilMs) || !Number.isFinite(inUntilMs)) return false;
  const inDur = inUntilMs - inSinceMs;
  if (query.range === "today") return inUntil === wantUntil && Math.abs(inSinceMs - wantSinceMs) <= 12 * HOUR_MS;
  if (query.range === "hour") return Math.abs(inUntilMs - wantUntilMs) <= 25 * 60_000 && Math.abs(inDur - HOUR_MS) <= 60_000;
  if (query.range === "week") return Math.abs(inUntilMs - wantUntilMs) <= 12 * HOUR_MS && Math.abs(inDur - 7 * DAY_MS) <= 2 * HOUR_MS;
  return Math.abs(inUntilMs - wantUntilMs) <= 24 * HOUR_MS && Math.abs(inDur - 30 * DAY_MS) <= 2 * HOUR_MS;
};

/** Whether a cached `time_breakdown` entry in `queryClient` answers the same logical filter (main or compare period). */
export const matchesBreakdownCache = (query: TimeQuery, input: TimeBreakdownInput, isCompare: boolean): boolean => {
  const want = isCompare ? query.compareBreakdown : query.breakdown;
  if (want === undefined || input.compare !== undefined) return false;
  return (
    sameScope(want.scope, input.scope) &&
    sameFilters(want.filters, input.filters) &&
    sameWindow(query, want.since, want.until, input.since, input.until, isCompare)
  );
};

/** Whether a cached `time_insights` entry in `queryClient` answers the same logical filter. */
export const matchesInsightsCache = (query: TimeQuery, input: TimeInsightsInput): boolean => {
  const want = query.insights;
  if ((input.compare !== undefined) !== (want.compare !== undefined)) return false;
  return (
    sameScope(want.scope, input.scope) &&
    sameFilters(want.filters, input.filters) &&
    sameWindow(query, want.since, want.until, input.since, input.until, false)
  );
};

/** Finds the newest cached answer for `tool` in the app's `queryClient` matching `match` (no extra store beside it). */
export const cachedTimeQuery = <T extends "time_breakdown" | "time_insights">(
  queryClient: QueryClient,
  tool: T,
  match: (input: ToolInput<T>) => boolean,
): ToolOutput<T> | undefined => {
  let bestData: ToolOutput<T> | undefined;
  let bestAt = -1;
  for (const q of queryClient.getQueryCache().findAll({ queryKey: ["call", tool] })) {
    if (q.state.data === undefined) continue;
    const input = q.queryKey[2] as ToolInput<T> | undefined;
    if (input === undefined || !match(input)) continue;
    if (q.state.dataUpdatedAt >= bestAt) {
      bestAt = q.state.dataUpdatedAt;
      bestData = q.state.data as ToolOutput<T>;
    }
  }
  return bestData;
};

/** Merges a page into spans kept sorted by id; a span sent again (it closed since) replaces the old copy. */
export const mergeSpans = (spans: readonly Span[], page: readonly Span[]): Span[] => {
  const out = spans.slice();
  for (const span of page) {
    let lo = 0;
    let hi = out.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((out[mid]?.id ?? 0) < span.id) lo = mid + 1;
      else hi = mid;
    }
    if (out[lo]?.id === span.id) out[lo] = span;
    else out.splice(lo, 0, span);
  }
  return out;
};

/** Where to resume after an event: just before the oldest span still open, so those come back with their end. */
export const resumeAfter = (spans: readonly Span[]): number | undefined => {
  let open: number | undefined;
  for (const s of spans) if (s.endMs === undefined && (open === undefined || s.id < open)) open = s.id;
  return open !== undefined ? open - 1 : spans.at(-1)?.id;
};

const CONCERNS = ["task.", "change.", "ask.", "workstream."];

/** Whether an event about an order can add or close its spans (the order's events are already filtered by order). */
export const changesSpans = (event: HubEvent): boolean =>
  CONCERNS.some((p) => event.type.startsWith(p)) || event.type === "lead.woken" || event.type === "pr.merged";

const noEvents: readonly HubEvent[] = [];
const noOrderEvents = () => noEvents;

export interface TimeData {
  readonly retryBreakdown: () => void;
  readonly retryInsights: () => void;
  readonly retrySpans: () => void;
  readonly breakdown?: Answer<TimeBreakdownOutput> | undefined;
  /** True while fresh breakdown or comparison figures are in flight alongside shown figures. */
  readonly breakdownRefreshing: boolean;
  /** True while shown breakdown figures belong to the previous filter (an unseen filter is loading). */
  readonly breakdownDimmed: boolean;
  /** Non-empty when a refresh failed while keeping the last breakdown figures on screen. */
  readonly breakdownRefreshError?: string | undefined;
  /** True when compare is on and main totals are shown while the comparison period is still loading. */
  readonly comparePending: boolean;
  readonly insights?: Answer<TimeInsightsOutput> | undefined;
  /** True while fresh insights are in flight alongside shown findings. */
  readonly insightsRefreshing: boolean;
  /** True while shown insights belong to the previous filter (an unseen filter is loading). */
  readonly insightsDimmed: boolean;
  /** Non-empty when a refresh failed while keeping the last findings on screen. */
  readonly insightsRefreshError?: string | undefined;
  /** The open order's spans, by id; pages keep arriving until `spansDone`. */
  readonly spans: readonly Span[];
  readonly spansDone: boolean;
  /** Every page is in: only then does a stretch without a step mean that nothing ran. */
  readonly spansWhole: boolean;
  /** Why the last read of them failed; the steps read before it stay. */
  readonly spansError?: string | undefined;
  /** What the hub knows is missing from those spans. */
  readonly spansCoverage?: Coverage | undefined;
  /** When those spans were last read, pages or a later top-up: their open ones run to the hub's now then. */
  readonly spansReadMs?: number | undefined;
}

const noSpans: readonly Span[] = [];

/** Spans read after an order's pages, with the query they belong to and when they were last read whole. */
export interface Newer {
  readonly key: string;
  readonly spans: readonly Span[];
  readonly readMs?: number;
}

/**
 * A top-up merged into the spans read before it. Its read time moves on only when every page came: a failed or cut
 * short read says nothing of the open spans it missed, which may have closed since.
 */
export const topUp = (prev: Newer, key: string, got: readonly Span[], whole: boolean, readMs: number): Newer => {
  const same = prev.key === key;
  const at = whole ? readMs : same ? prev.readMs : undefined;
  return { key, spans: mergeSpans(same ? prev.spans : noSpans, got), ...(at === undefined ? {} : { readMs: at }) };
};

const BATCH_PAGES = 8;
const PROGRESS_MS = 100;

export async function readSpanBatch(call: Call, base: TimeSpansInput, after: number | undefined, signal: AbortSignal): Promise<TimeSpansOutput> {
  const spans: Span[] = [];
  const started = performance.now();
  const limit = after === undefined ? 1 : BATCH_PAGES;
  let cursor = after;
  signal.throwIfAborted();
  for (let page = 1; ; page++) {
    const outcome = await call("time_spans", cursor === undefined ? base : { ...base, afterId: cursor });
    signal.throwIfAborted();
    if (!outcome.ok) throw new CallError(outcome.error);
    spans.push(...outcome.output.spans);
    cursor = outcome.output.nextAfterId;
    if (cursor === undefined || page >= limit || performance.now() - started >= PROGRESS_MS) return { ...outcome.output, spans };
  }
}

/** The breakdown, the insights and (for an order) every span, page by page. */
export const useTimeData = (query: TimeQuery, activeTab: "timeline" | "breakdown" | "insights" = "breakdown"): TimeData => {
  const layer = useDataLayer();
  const fresh = useData((s) => s.fresh);
  const generation = useData((s) => s.generation);

  // Main totals and comparison period are separate `time_breakdown` calls so main totals never wait for compare.
  const main = useToolQuery("time_breakdown", query.breakdown);
  const cmp = useToolQuery("time_breakdown", query.compareBreakdown ?? query.breakdown, { enabled: query.compareBreakdown !== undefined });

  // Breakdown never waits for Insights: unless the user is on Insights, Insights starts once main breakdown settles.
  const mainSettled = !main.isFetching && (main.data !== undefined || main.isError);
  const insights = useToolQuery("time_insights", query.insights, { enabled: activeTab === "insights" || mainSettled });

  // Reopen after a minute or return to a filter already seen: read the newest matching entry straight from `queryClient`.
  const cachedMain = main.data ?? cachedTimeQuery(layer.queryClient, "time_breakdown", (input) => matchesBreakdownCache(query, input, false));
  const cachedCompare =
    query.compareBreakdown === undefined
      ? undefined
      : (cmp.data ?? cachedTimeQuery(layer.queryClient, "time_breakdown", (input) => matchesBreakdownCache(query, input, true)));
  const insightsFilterKey = `${query.filterKey}:${query.insights.compare !== undefined ? "cmp" : "plain"}`;
  const cachedInsights = insights.data ?? cachedTimeQuery(layer.queryClient, "time_insights", (input) => matchesInsightsCache(query, input));

  // Keep the last shown value across an unseen filter change (dimmed) until the new filter lands.
  const lastMain = useRef<{ generation: number; filterKey: string; value: TimeBreakdownOutput } | undefined>(undefined);
  const lastCompare = useRef<{ generation: number; filterKey: string; since: string; until: string; value: TimeBreakdownOutput } | undefined>(undefined);
  const lastInsights = useRef<{ generation: number; filterKey: string; value: TimeInsightsOutput } | undefined>(undefined);

  useEffect(() => {
    if (cachedMain !== undefined) lastMain.current = { generation, filterKey: query.filterKey, value: cachedMain };
  }, [generation, query.filterKey, cachedMain]);
  useEffect(() => {
    if (cachedCompare !== undefined && query.compareBreakdown?.until !== undefined) {
      lastCompare.current = {
        generation,
        filterKey: query.filterKey,
        since: query.compareBreakdown.since,
        until: query.compareBreakdown.until,
        value: cachedCompare,
      };
    }
  }, [generation, query.filterKey, query.compareBreakdown?.since, query.compareBreakdown?.until, cachedCompare]);
  useEffect(() => {
    if (cachedInsights !== undefined) lastInsights.current = { generation, filterKey: insightsFilterKey, value: cachedInsights };
  }, [generation, insightsFilterKey, cachedInsights]);

  const prevMain = lastMain.current?.generation === generation ? lastMain.current : undefined;
  const breakdownDimmed = cachedMain === undefined && prevMain !== undefined;
  const shownMain = cachedMain ?? prevMain?.value;

  // Pair comparison data only with the matching filter's main figures so two filters' numbers never mix.
  const shownCompare = (() => {
    if (query.compareBreakdown === undefined || shownMain === undefined) return undefined;
    if (!breakdownDimmed) {
      if (cachedCompare === undefined) return undefined;
      return {
        since: query.compareBreakdown.since,
        until: query.compareBreakdown.until ?? query.breakdown.since,
        wallMs: cachedCompare.wallMs,
        agentMs: cachedCompare.agentMs,
        byCategory: cachedCompare.byCategory,
      };
    }
    const prevCmp = lastCompare.current;
    if (prevCmp !== undefined && prevCmp.generation === generation && prevCmp.filterKey === prevMain.filterKey) {
      return {
        since: prevCmp.since,
        until: prevCmp.until,
        wallMs: prevCmp.value.wallMs,
        agentMs: prevCmp.value.agentMs,
        byCategory: prevCmp.value.byCategory,
      };
    }
    return undefined;
  })();

  const combinedBreakdown = useMemo((): TimeBreakdownOutput | undefined => {
    if (shownMain === undefined) return undefined;
    if (shownCompare === undefined) {
      // Drop any stale embedded `compare` if Compare was toggled off.
      if (shownMain.compare === undefined) return shownMain;
      const { compare: _drop, ...rest } = shownMain;
      return rest;
    }
    return { ...shownMain, compare: shownCompare };
  }, [shownMain, shownCompare]);

  const breakdownAnswer: Answer<TimeBreakdownOutput> | undefined =
    combinedBreakdown !== undefined ? { ok: true, value: combinedBreakdown } : main.isError ? failure(main.error) : undefined;
  const breakdownRefreshing =
    combinedBreakdown !== undefined && (main.isFetching || (query.compareBreakdown !== undefined && cmp.isFetching));
  const breakdownRefreshError =
    combinedBreakdown !== undefined && !breakdownRefreshing
      ? main.isError
        ? failureText(main.error)
        : query.compareBreakdown !== undefined && cmp.isError
          ? failureText(cmp.error)
          : undefined
      : undefined;
  const comparePending =
    combinedBreakdown !== undefined && !breakdownDimmed && query.compareBreakdown !== undefined && shownCompare === undefined && cmp.isFetching;

  const prevInsights = lastInsights.current?.generation === generation ? lastInsights.current : undefined;
  const insightsDimmed = cachedInsights === undefined && prevInsights !== undefined;
  const shownInsights = cachedInsights ?? prevInsights?.value;
  const insightsAnswer: Answer<TimeInsightsOutput> | undefined =
    shownInsights !== undefined ? { ok: true, value: shownInsights } : insights.isError ? failure(insights.error) : undefined;
  const insightsRefreshing = shownInsights !== undefined && insights.isFetching;
  const insightsRefreshError = shownInsights !== undefined && !insightsRefreshing && insights.isError ? failureText(insights.error) : undefined;

  const base = spansInput(query, undefined);
  const order = query.scope.kind === "order" ? query.scope.workstreamId : undefined;
  // An order's spans come 500 a time by `afterId`. Kept out of the data layer's "call" keys on purpose: an event
  // there refetches a query whole, which for ~30 pages would mean ~30 calls per event. A reconnect that couldn't resume still reads it whole, behind what is shown.
  const pages = useInfiniteQuery({
    queryKey: ["time_spans", base],
    queryFn: ({ pageParam, signal }) => readSpanBatch(layer.call, base, pageParam, signal),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextAfterId,
    enabled: fresh && query.spans,
    retry: false,
  });
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = pages;
  // Keyed on the page count too: a fast answer can start and finish a fetch between two commits, so the fetching
  // flag alone may never be seen to change.
  const pageCount = pages.data?.pages.length ?? 0;
  useEffect(() => {
    if (fresh && query.spans && hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [fresh, query.spans, hasNextPage, isFetchingNextPage, isError, fetchNextPage, pageCount]);
  const data = pages.data;
  const loaded = useMemo(() => data?.pages.flatMap((page) => page.spans) ?? noSpans, [data]);
  const done = data !== undefined && !hasNextPage;
  // A read tried again keeps its old error until it answers.
  const spansFailed = isError && !pages.isFetching;

  // Then, as the order's events arrive, only what changed: from just before the oldest open span (GPUI's rule).
  // Kept with the pages it was read onto, so a new query, or the pages read again (a reconnect), starts from them.
  const baseKey = JSON.stringify(base);
  const key = `${baseKey}#${pages.dataUpdatedAt}`;
  const [newer, setNewer] = useState<Newer>({ key, spans: noSpans });
  const extra = newer.key === key ? newer.spans : noSpans;
  const toppedUp = newer.key === key ? newer.readMs : undefined;
  const spans = useMemo(() => (extra.length === 0 ? loaded : mergeSpans(loaded, extra)), [loaded, extra]);
  const events = useData(order === undefined ? noOrderEvents : selectOrderEvents(order));
  const seen = useRef<{ key: string; baseKey: string; done: boolean; event: HubEvent | undefined }>({ key, baseKey, done, event: events.at(-1) });
  const latest = useRef(spans);
  useEffect(() => {
    latest.current = spans;
  });
  const busy = useRef({ running: false, again: false });
  useEffect(() => {
    // Whole pages took the place of whole pages: what the events meanwhile changed on the first of them is read once.
    const replaced = seen.current.key !== key && seen.current.baseKey === baseKey && seen.current.done;
    if (seen.current.key !== key) seen.current = { key, baseKey, done, event: events.at(-1) };
    const from = seen.current.event === undefined ? 0 : events.lastIndexOf(seen.current.event) + 1;
    const fresh = events.slice(from);
    seen.current = { key, baseKey, done, event: events.at(-1) };
    if (!done || !query.spans || !(replaced || fresh.some(changesSpans))) return;
    const flags = busy.current;
    if (flags.running) {
      flags.again = true;
      return;
    }
    flags.running = true;
    const askedAgain = () => flags.again;
    void (async () => {
      do {
        flags.again = false;
        let after = resumeAfter(latest.current);
        let got: Span[] = [];
        let whole = false;
        for (;;) {
          const outcome = await layer.call("time_spans", after === undefined ? base : { ...base, afterId: after });
          if (!outcome.ok) break;
          got = mergeSpans(got, outcome.output.spans);
          if (outcome.output.nextAfterId === undefined) {
            whole = true;
            break;
          }
          after = outcome.output.nextAfterId;
        }
        const readMs = Date.now();
        setNewer((prev) => topUp(prev, key, got, whole, readMs));
      } while (askedAgain());
      flags.running = false;
    })();
    // `base` is in `key`; the pages being done and the events are what start a refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, done, key]);

  const retryBreakdown = () => {
    const retryMain = main.isError || main.data === undefined;
    const retryCmp = query.compareBreakdown !== undefined && (cmp.isError || cmp.data === undefined);
    if (retryMain || !retryCmp) void main.refetch();
    if (retryCmp) void cmp.refetch();
  };

  return {
    retryBreakdown,
    retryInsights: () => void insights.refetch(),
    retrySpans: () => void (pages.isFetchNextPageError ? pages.fetchNextPage() : pages.refetch()),
    breakdown: breakdownAnswer,
    breakdownRefreshing,
    breakdownDimmed,
    breakdownRefreshError,
    comparePending,
    insights: insightsAnswer,
    insightsRefreshing,
    insightsDimmed,
    insightsRefreshError,
    spans,
    spansDone: spansFailed || done,
    spansWhole: done,
    spansError: spansFailed ? failureText(pages.error) : undefined,
    spansCoverage: data?.pages.at(-1)?.coverage,
    spansReadMs: data === undefined ? undefined : Math.max(pages.dataUpdatedAt, toppedUp ?? 0),
  };
};

/** The spans a finding or a breakdown row links to. An older hub narrows by rule and kind only, so the rest is checked here too. */
export interface Linked {
  readonly title: string;
  readonly rule?: InsightRule;
  readonly kinds?: readonly SpanKind[];
  readonly label?: string;
  readonly check?: string;
  /** Exactly these spans, as a finding or the critical path names them. */
  readonly spanIds?: readonly number[];
  /** They are the compared period's steps: a finding that fired only then. */
  readonly before?: boolean;
  /** Spans already lit on the timeline: listed from here, never asked again by rule or kind. */
  readonly ids?: ReadonlySet<number>;
  /** When the list was opened: a hub answer read before then may describe a wait that has since ended. */
  readonly openedMs?: number;
}

/** Whether a span is one of those `l` links to. */
export const keeperOf = (l: Linked): ((s: Span) => boolean) => {
  if (l.spanIds !== undefined) {
    const ids = new Set(l.spanIds);
    return (s) => ids.has(s.id);
  }
  return (s) =>
    (l.kinds === undefined || l.kinds.length === 0 || l.kinds.includes(s.kind)) &&
    (l.label === undefined || s.label === l.label) &&
    (l.check === undefined || s.extra?.check === l.check);
};

/** The role a span's time belongs to; undefined for a lane no agent ran in, as a PR's. */
export const roleOf = (names: Names, s: Span): AgentRole | undefined =>
  s.threadId === undefined ? undefined : names.leads.has(s.threadId) ? "lead" : names.threads.get(s.threadId)?.role;

const byStart = (a: Span, b: Span): number => a.startMs - b.startMs || a.id - b.id;

/** The spans a highlight lit, oldest first: what "List them" shows, never a fresh query that could differ. */
export const litSpans = (spans: readonly Span[], ids: ReadonlySet<number>): Span[] =>
  spans.filter((s) => ids.has(s.id)).sort(byStart);

/**
 * What a list's open spans run to: when the answer came (the hub's now then), never before the screen's own minute,
 * and cut at the period's end when that came first (the hub cuts open spans there). A period ending later has not
 * reached its end: its waits have run only until now.
 */
export const openSpansTo = (query: TimeQuery, readMs: number | undefined, nowMs: number): number => {
  const live = Math.max(nowMs, readMs ?? nowMs);
  return query.breakdown.until === undefined ? live : Math.min(Date.parse(query.breakdown.until), live);
};

/** Whether a hub answer was read since the list opened; none read before can say a wait is still going on. */
export const readSinceOpen = (readMs: number, openedMs: number | undefined): boolean => openedMs === undefined || readMs >= openedMs;

export interface LinkedList {
  readonly answer: Answer<Span[]> | undefined;
  /** When the listed spans were read, which their open ones run to. */
  readonly readMs: number | undefined;
  /** The hub has more steps than it sent, so the list may not be all of them. */
  readonly more: boolean;
  /** A role was picked and the hub, an older one, sent every role's. */
  readonly everyRole: boolean;
}

/**
 * The linked spans' list, oldest first: the lit ones from `local` (read at `localReadMs`), else the hub's first page
 * (500) of exactly what was asked, read again when an earlier answer predates the list's opening.
 */
export const useLinked = (
  query: TimeQuery,
  linked: Linked | undefined,
  local: readonly Span[],
  localReadMs: number | undefined,
): LinkedList => {
  const layer = useDataLayer();
  const role = query.breakdown.filters?.role;
  const input = {
    ...spansInput(query, undefined),
    ...(linked?.before === true ? query.insights.compare : undefined),
    ...(linked?.rule === undefined ? {} : { rule: linked.rule }),
    ...(linked?.kinds === undefined || linked.kinds.length === 0 ? {} : { kinds: [...linked.kinds] }),
    ...(linked?.label === undefined ? {} : { label: linked.label }),
    ...(linked?.check === undefined ? {} : { check: linked.check }),
    ...(linked?.spanIds === undefined ? {} : { ids: [...linked.spanIds] }),
    ...(role === undefined ? {} : { filters: { role } }),
  };
  const asks = linked !== undefined && linked.ids === undefined;
  const hub = useToolQuery("time_spans", input, { enabled: asks });
  // The query keeps its answer while the sheet is closed, and no task event marks it stale: reopened, it is read again.
  const read = Math.max(hub.dataUpdatedAt, hub.errorUpdatedAt);
  const current = !asks || read === 0 || readSinceOpen(read, linked.openedMs);
  const inputKey = JSON.stringify(input);
  useEffect(() => {
    if (!current) void layer.queryClient.invalidateQueries({ queryKey: layer.toolQuery("time_spans", input).queryKey, exact: true });
    // `input` is in `inputKey`; one read per opening (or input) that an older answer would otherwise stand for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, inputKey, linked?.openedMs, layer]);
  if (linked === undefined) return { answer: undefined, readMs: undefined, more: false, everyRole: false };
  if (linked.ids !== undefined) return { answer: { ok: true, value: litSpans(local, linked.ids) }, readMs: localReadMs, more: false, everyRole: false };
  const a = current ? answerOf(hub) : undefined;
  return {
    answer: a?.ok === true ? { ok: true, value: a.value.spans.filter(keeperOf(linked)).sort(byStart) } : a,
    readMs: a?.ok === true ? hub.dataUpdatedAt : undefined,
    more: a?.ok === true && a.value.nextAfterId !== undefined,
    everyRole: a?.ok === true && role !== undefined && a.value.role !== role,
  };
};

/** The transcript around one span's item; undefined while asked, or when no span is open. */
export const useWindow = (span: Span | undefined): Answer<ThreadWindowOutput> | undefined => {
  const input = { machineId: span?.machineId ?? "", threadId: span?.threadId ?? "", itemId: span?.itemId ?? "", before: 10, after: 10 };
  const q = useToolQuery("thread_window", input, { enabled: span?.machineId !== undefined && span.threadId !== undefined && span.itemId !== undefined });
  return span === undefined ? undefined : answerOf(q);
};

export type NamesInput = Pick<DataState, "orders" | "details" | "projects" | "machines"> & {
  /** The orders Time read itself, finished ones included, which the board leaves out. */
  readonly done?: readonly OrderCard[] | undefined;
  /** The hub's first snapshot is in (store.ts `known`). */
  readonly known: boolean;
};

/** What ids are called on screen, from the store: lanes by role, task and title, PRs by number, orders by title. */
export const namesOf = (s: NamesInput): Names => {
  if (!s.known) return NO_NAMES;
  const seen = new Map<string, Lane & { startedAt?: string }>();
  const leads = new Set<string>();
  const changes = new Map<string, number>();
  const orders = new Map<string, { title: string; project: string; ref: { machineId: string; projectId: string } }>();
  const lane = (l: { role: AgentRole; title: string; model?: string | undefined; profile?: ProfileName | undefined; laneId: string; startedAt?: string | undefined; threadRef?: { threadId: string } | undefined }) => {
    if (l.threadRef === undefined) return;
    seen.set(l.threadRef.threadId, {
      role: l.role,
      title: l.title,
      laneId: l.laneId,
      ...(l.model === undefined ? {} : { model: l.model }),
      ...(l.profile === undefined ? {} : { profile: l.profile }),
      ...(l.startedAt === undefined ? {} : { startedAt: l.startedAt }),
    });
    if (l.role === "lead") leads.add(l.threadRef.threadId);
  };
  const projects = Object.values(s.projects);
  const titleOf = (r: { machineId: string; projectId: string }) =>
    projects.find((p) => p.machineId === r.machineId && p.projectId === r.projectId)?.title ?? r.projectId;
  for (const card of [...(s.done ?? []), ...Object.values(s.orders ?? {})]) {
    orders.set(card.workstreamId, { title: card.title, project: titleOf(card.projectRef), ref: card.projectRef });
    card.lanes.forEach(lane);
    for (const pr of card.prs) changes.set(pr.changeId, pr.number);
  }
  for (const d of Object.values(s.details)) {
    d.doneLanes.forEach(lane);
    if (d.lead !== undefined) lane(d.lead);
  }
  return {
    threads: numberCollisions(seen),
    leads,
    changes,
    orders,
    projects: projects.map((p) => ({ machineId: p.machineId, projectId: p.projectId, title: p.title })),
    machines: Object.keys(s.machines),
  };
};

const DAY_MS = 86_400_000;

/** The names, kept stable until the store's orders, details, projects or machines change. */
export const useNames = (order: string | undefined): Names => {
  // An order's finished lanes and its lead come with order_get, which also folds them into the store; its card names
  // it here when it is off the board (finished before the last day).
  const opened = useToolQuery("order_get", { workstreamId: order ?? "" }, { enabled: order !== undefined }).data?.order;
  // The board holds open orders only; the picker also lists the last day's finished work.
  // Hour-bucketed so reopening Agent time reuses the cached board instead of refetching it every open.
  const [doneSince] = useState(() => new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS - DAY_MS).toISOString());
  const lastDay = useToolQuery("orders_board", { includeDoneSince: doneSince }).data?.orders;
  const done = useMemo(() => (opened === undefined ? lastDay : [...(lastDay ?? []), opened]), [lastDay, opened]);
  const isKnown = useData(known);
  const orders = useData((s) => s.orders);
  const details = useData((s) => s.details);
  const projects = useData((s) => s.projects);
  const machines = useData((s) => s.machines);
  return useMemo(() => namesOf({ known: isKnown, orders, details, projects, machines, done }), [isKnown, orders, details, projects, machines, done]);
};
