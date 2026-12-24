// The figures, pure: stored rows + range + zone → tiles, calendar days, the
// merge list and per-repo rows. Days are calendar days in the viewer's zone and empty ones count. Medians and p90
// don't add across days, so everything is computed from rows on each read.
import type {
  ActorKind,
  MergeRoute,
  MetricsDay,
  MetricsMerge,
  MetricsRepoRow,
  MetricsRequestOrder,
  MetricsRequests,
  MetricsTiles,
  OrderToMergedBucket,
  ProjectRef,
  RequestedBasis,
  RouteCounts,
  SkipWhy,
  SparkPoint,
} from "../../shared/contracts.ts";
import { isoMs, parseMs } from "../store/time.ts";
import * as human from "./human.ts";
import { type ChartTouch, type MergeRow, SKIPPED } from "./rows.ts";
import { addDays, dateText, dayStart, type LocalDate, localDate } from "./zone.ts";

/** The day list's bound: a range is clamped to this many calendar days in its zone. */
export const MAX_DAYS = 400;
export const SPARK_POINTS = 12;
const HOUR_MS = 3_600_000;

export const ROUTES: MergeRoute[] = ["train", "fleetd_by_hand", "outside", "direct"];
const madeByFleetd = (r: MergeRoute) => r === "train" || r === "fleetd_by_hand";

/** One calendar day of a range, cut to the range: `[start, end)`; `len` is the whole day's (23, 24 or 25 hours). */
export type Day = { date: LocalDate; start: number; end: number; len: number };

/** The `since` that keeps `[since, until)` within MAX_DAYS calendar days in `tz`. */
export function clampSince(since: number, until: number, tz: string): number {
  const last = localDate(until - 1, tz);
  return Math.max(since, dayStart(addDays(last, -(MAX_DAYS - 1)), tz));
}

/** The calendar days of `[since, until)` in `tz`, oldest first, each cut to the range. */
export function days(since: number, until: number, tz: string): Day[] {
  const out: Day[] = [];
  let date = localDate(since, tz);
  let start = dayStart(date, tz);
  while (out.length < MAX_DAYS) {
    const next = addDays(date, 1);
    const end = dayStart(next, tz);
    if (start >= until || end <= start) break;
    out.push({ date, start: Math.max(start, since), end: Math.min(end, until), len: end - start });
    date = next;
    start = end;
  }
  return out;
}

/** How many days a run of days is worth for a rate: whole days 1 each, a cut one its share, at least an hour. */
const dayWeight = (ds: Day[]) => ds.reduce((sum, d) => sum + Math.min(Math.max(d.end - d.start, HOUR_MS) / Math.max(d.len, 1), 1), 0);

export const routeOf = (row: MergeRow): MergeRoute | undefined => (ROUTES as string[]).includes(row.route) ? (row.route as MergeRoute) : undefined;

const ACTORS = new Set(["human", "bot", "train", "unknown"]);
const actorOf = (s?: string): ActorKind | undefined => (s !== undefined && ACTORS.has(s) ? (s as ActorKind) : undefined);
const BASES = new Set(["source", "chat", "opened"]);
const basisOf = (s?: string): RequestedBasis | undefined => (s !== undefined && BASES.has(s) ? (s as RequestedBasis) : undefined);

const count = (n: number) => Math.max(n, 0);
const ts = (ms: number) => isoMs(ms);
const num = (v: number) => (Number.isFinite(v) ? Math.max(v, 0) : 0);

/** The middle value; the mean of the two middle ones when even (integer division, as Rust's i64). */
export function median(sorted: number[]): number | undefined {
  const n = sorted.length;
  if (n === 0) return undefined;
  return n % 2 === 1 ? sorted[(n - 1) / 2] : Math.trunc((sorted[n / 2 - 1]! + sorted[n / 2]!) / 2);
}

/** Nearest rank: the smallest value with at least `p` of the values at or under it. */
export function percentile(sorted: number[], p: number): number | undefined {
  const n = sorted.length;
  return n > 0 ? sorted[Math.min(Math.max(Math.ceil(p * n), 1), n) - 1] : undefined;
}

/** Time from order to merged of a landed change that belongs to an order. */
export function orderMs(row: MergeRow): number | undefined {
  const route = routeOf(row);
  return route && madeByFleetd(route) && row.requestedMs !== undefined ? Math.max(row.mergedMs - row.requestedMs, 0) : undefined;
}

const prOpenMs = (row: MergeRow) => (row.prCreatedMs === undefined ? undefined : Math.max(row.mergedMs - row.prCreatedMs, 0));

const byNumber = (a: number, b: number) => a - b;

/** The four routes' figures over a set of rows. */
export class Stats {
  byRoute = [0, 0, 0, 0];
  orderMs: number[] = [];
  fromOpened = 0;
  prOpenMs: number[] = [];
  /** (additions, deletions, rows with lines) per route. */
  lines: [number, number, number][] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];

  static of(rows: Iterable<MergeRow>): Stats {
    const s = new Stats();
    for (const row of rows) {
      const route = routeOf(row);
      if (!route) continue;
      const i = ROUTES.indexOf(route);
      s.byRoute[i]!++;
      const ms = orderMs(row);
      if (ms !== undefined) {
        s.orderMs.push(ms);
        if (row.requestedBasis === "opened") s.fromOpened++;
      }
      const open = prOpenMs(row);
      if (open !== undefined) s.prOpenMs.push(open);
      if (row.additions !== undefined || row.deletions !== undefined) {
        const l = s.lines[i]!;
        l[0] += row.additions ?? 0;
        l[1] += row.deletions ?? 0;
        l[2] += 1;
      }
    }
    s.orderMs.sort(byNumber);
    s.prOpenMs.sort(byNumber);
    return s;
  }

  n(): number {
    return this.byRoute[0]! + this.byRoute[1]! + this.byRoute[2]! + this.byRoute[3]!;
  }
  madeByFleetd(): number {
    return this.byRoute[0]! + this.byRoute[1]!;
  }
  noOrder(): number {
    return this.byRoute[2]! + this.byRoute[3]!;
  }
  pct(): number | undefined {
    return this.n() > 0 ? (100 * this.byRoute[0]!) / this.n() : undefined;
  }
  madePct(): number | undefined {
    return this.n() > 0 ? (100 * this.madeByFleetd()) / this.n() : undefined;
  }
  counts(): RouteCounts {
    return {
      train: count(this.byRoute[0]!),
      fleetdByHand: count(this.byRoute[1]!),
      outside: count(this.byRoute[2]!),
      direct: count(this.byRoute[3]!),
    };
  }
}

function inDays(rows: MergeRow[], ds: Day[]): MergeRow[] {
  const from = ds[0]?.start ?? 0;
  const to = ds[ds.length - 1]?.end ?? 0;
  return rows.filter((r) => r.mergedMs >= from && r.mergedMs < to);
}

/** Up to SPARK_POINTS runs of whole days, as even as they divide. */
export function slices(ds: Day[]): Day[][] {
  const k = Math.min(ds.length, SPARK_POINTS);
  const out: Day[][] = [];
  for (let i = 0; i < k; i++) out.push(ds.slice(Math.floor((i * ds.length) / k), Math.floor(((i + 1) * ds.length) / k)));
  return out;
}

const point = (since: number, value: number | undefined): SparkPoint =>
  value === undefined ? { since: ts(since) } : { since: ts(since), value: num(value) };

function sliceStats(rows: MergeRow[], sl: Day[][]): { slice: Day[]; stats: Stats }[] {
  const buckets: MergeRow[][] = sl.map(() => []);
  const bounds = sl.map((s) => [s[0]!.start, s[s.length - 1]!.end] as const);
  for (const r of rows) {
    let lo = 0;
    let hi = bounds.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [from, to] = bounds[mid]!;
      if (r.mergedMs < from) hi = mid - 1;
      else if (r.mergedMs >= to) lo = mid + 1;
      else {
        buckets[mid]!.push(r);
        break;
      }
    }
  }
  return sl.map((slice, i) => ({ slice, stats: Stats.of(buckets[i]!) }));
}

function spark(rows: MergeRow[], ds: Day[], value: (s: Stats, d: Day[]) => number | undefined): SparkPoint[] {
  return sliceStats(rows, slices(ds)).map(({ slice, stats }) => point(slice[0]!.start, value(stats, slice)));
}

function perDay(s: Stats, ds: Day[]): number {
  const w = dayWeight(ds);
  return w > 0 ? s.n() / w : 0;
}

/** A range's rows (landed and skipped), the person's touches around it, and its days. */
export type Period = { rows: MergeRow[]; touches: ChartTouch[]; days: Day[] };

function bounds(p: Period): [number, number] {
  return [p.days[0]?.start ?? 0, p.days[p.days.length - 1]?.end ?? 0];
}

/** The spans of the touches `keep` admits, cut to the period. */
function spans(p: Period, keep: (t: ChartTouch) => boolean): human.Span[] {
  const [from, to] = bounds(p);
  const clipped: human.Span[] = [];
  for (const touch of p.touches) {
    if (!keep(touch)) continue;
    const span = human.span(touch);
    span.start = Math.max(span.start, from);
    span.end = Math.min(span.end, to);
    if (span.end > span.start) clipped.push(span);
  }
  return clipped;
}

export type HumanMinutes = {
  fleetd: human.Minutes;
  outside: human.Minutes;
  fleetdPieces: human.Span[];
  fleetdView?: human.PieceView;
  allView?: human.PieceView;
};

export function humanMinutes(p: Period): HumanMinutes {
  const fleetd = human.sessionMinutes(spans(p, (t) => !t.outside));
  return {
    fleetd: fleetd.minutes,
    outside: human.minutes(spans(p, (t) => t.outside)),
    fleetdPieces: fleetd.pieces,
  };
}

/** Minutes over landed changes; none when there are no changes. */
const perPr = (ms: number, prs: number) => (prs > 0 ? count(Math.trunc(ms / prs)) : undefined);

const opt = <K extends string, V>(key: K, v: V | undefined) => (v === undefined ? {} : ({ [key]: v } as { [P in K]: V }));

/** One sample per timed change, before the detail list's cap. Empty intervals have counts but no durations. */
function orderTimes(s: Stats) {
  return {
    ...opt("medianMs", median(s.orderMs)),
    ...opt("p90Ms", percentile(s.orderMs, 0.9)),
    n: s.orderMs.length,
    fromOpened: s.fromOpened,
  };
}

/** Factory's columns start at the first viewer day, not the start of a calendar week. Pool rows, not day medians. */
function orderTrend(p: Period, width: number): OrderToMergedBucket[] {
  const groups: Day[][] = [];
  for (let i = 0; i < p.days.length; i += width) groups.push(p.days.slice(i, i + width));
  return sliceStats(p.rows, groups).map(({ slice, stats }) => ({
    from: dateText(slice[0]!.date),
    to: dateText(slice[slice.length - 1]!.date),
    ...orderTimes(stats),
  }));
}

/** The KPI row. `previous` is the period of the same length before, when its merges were known. */
export function tiles(
  cur: Period,
  previous?: Period,
  minutes = humanMinutes(cur),
  prevMinutes?: HumanMinutes,
): MetricsTiles {
  const s = Stats.of(cur.rows);
  const prev = previous ? { s: Stats.of(previous.rows), days: previous.days } : undefined;
  const prevPerPr = previous && prev ? perPr((prevMinutes ?? humanMinutes(previous)).fleetd.totalMs, prev.s.madeByFleetd()) : undefined;
  const prevPct = prev?.s.pct();
  const sl = sliceStats(cur.rows, slices(cur.days));
  const trendDays = cur.days.length > 31 ? 7 : 1;
  return {
    merged: {
      perDay: num(perDay(s, cur.days)),
      n: count(s.n()),
      byRoute: s.counts(),
      ...opt("previousPerDay", prev ? num(perDay(prev.s, prev.days)) : undefined),
      spark: sl.map(({ slice, stats }) => point(slice[0]!.start, perDay(stats, slice))),
    },
    orderToMerged: {
      ...orderTimes(s),
      trend: orderTrend(cur, trendDays),
      noOrder: count(s.noOrder()),
      ...opt("prOpenMedianMs", median(s.prOpenMs)),
      ...opt("previousMedianMs", prev ? median(prev.s.orderMs) : undefined),
      ...opt("previousP90Ms", prev ? percentile(prev.s.orderMs, 0.9) : undefined),
      ...opt("previousN", prev?.s.orderMs.length),
      ...opt("previousFromOpened", prev?.s.fromOpened),
      ...opt("previousTrend", previous ? orderTrend(previous, trendDays) : undefined),
      spark: sl.map(({ slice, stats }) => point(slice[0]!.start, median(stats.orderMs))),
    },
    human: {
      ...opt("perPrMs", perPr(minutes.fleetd.totalMs, s.madeByFleetd())),
      totalMs: count(minutes.fleetd.totalMs),
      lowMs: count(minutes.fleetd.lowMs),
      prs: count(s.madeByFleetd()),
      ...opt("outsidePerPrMs", perPr(minutes.outside.totalMs, s.noOrder())),
      outsideTotalMs: count(minutes.outside.totalMs),
      outsidePrs: count(s.noOrder()),
      ...opt("previousPerPrMs", prevPerPr),
      spark: sl.map(({ slice, stats }) => {
        const from = slice[0]!.start;
        const to = slice[slice.length - 1]!.end;
        const ms = minutes.fleetdView
          ? human.withinPieceView(minutes.fleetdView, from, to)
          : human.withinSessions(minutes.fleetdPieces, from, to);
        return point(from, perPr(ms, stats.madeByFleetd()));
      }),
    },
    throughFleetd: {
      ...opt("pct", s.pct() === undefined ? undefined : num(s.pct()!)),
      ...opt("madeByFleetdPct", s.madePct() === undefined ? undefined : num(s.madePct()!)),
      n: count(s.n()),
      lines: ROUTES.flatMap((route, i) => {
        const l = s.lines[i]!;
        return l[2] > 0 ? [{ route, additions: count(l[0]), deletions: count(l[1]) }] : [];
      }),
      ...opt("previousPct", prevPct === undefined ? undefined : num(prevPct)),
      spark: sl.map(({ slice, stats }) => point(slice[0]!.start, stats.pct())),
    },
  };
}

/** Things by day: each day's, by `at`, in one pass over them sorted any way. */
export function byDay<T>(items: readonly T[], at: (x: T) => number, ds: Day[]): T[][] {
  const out: T[][] = ds.map(() => []);
  for (const x of items) {
    const ms = at(x);
    let lo = 0;
    let hi = ds.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const d = ds[mid]!;
      if (ms < d.start) hi = mid - 1;
      else if (ms >= d.end) lo = mid + 1;
      else {
        out[mid]!.push(x);
        break;
      }
    }
  }
  return out;
}

const SKIP_ORDER: SkipWhy[] = ["bot", "other_base", "merge_back"];
const SOURCE_IDX: Record<string, number> = { chat: 0, reviews: 1, app: 2, sessions: 3, other: 4 };
const ROUTE_IDX: Record<string, number> = { train: 0, fleetd_by_hand: 1, outside: 2, direct: 3 };
const SKIP_IDX: Record<string, number> = { bot: 0, other_base: 1, merge_back: 2 };

function findDay(ds: Day[], ms: number, hint: number): number {
  const n = ds.length;
  if (hint < n) {
    const d = ds[hint]!;
    if (ms >= d.start && ms < d.end) return hint;
    if (hint + 1 < n) {
      const next = ds[hint + 1]!;
      if (ms >= next.start && ms < next.end) return hint + 1;
    }
  }
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const d = ds[mid]!;
    if (ms < d.start) hi = mid - 1;
    else if (ms >= d.end) lo = mid + 1;
    else return mid;
  }
  return -1;
}

export type TouchSlice = { touches: readonly ChartTouch[]; start: number; end: number; prefixSrc?: Int32Array };

function sweepPieces(
  pieces: readonly human.Span[],
  startIdx: number,
  endIdx: number,
  ds: Day[],
  dayMs: Float64Array,
  di: number,
): number {
  const n = ds.length;
  for (let i = startIdx; i < endIdx; i++) {
    const piece = pieces[i]!;
    const srcIdx = SOURCE_IDX[piece.source] ?? 4;
    while (di < n && ds[di]!.end <= piece.start) di++;
    if (di >= n) break;
    let j = di;
    for (; j < n; j++) {
      const d = ds[j]!;
      if (d.start >= piece.end) break;
      const ov = (piece.end < d.end ? piece.end : d.end) - (piece.start > d.start ? piece.start : d.start);
      if (ov > 0) {
        const idx = j * 5 + srcIdx;
        dayMs[idx] = dayMs[idx]! + ov;
      }
    }
    if (j > di) di = j - 1;
  }
  return di;
}

function sweepPiecesPrefix(
  pieces: readonly human.Span[],
  startIdx: number,
  endIdx: number,
  prefixMs: Float64Array,
  ds: Day[],
  dayMs: Float64Array,
): void {
  if (startIdx >= endIdx) return;
  let pos = startIdx;
  for (let dayIdx = 0; dayIdx < ds.length; dayIdx++) {
    const d = ds[dayIdx]!;
    // First piece in [pos, endIdx) with end > d.start.
    let lo = pos;
    let hi = endIdx;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pieces[mid]!.end <= d.start) lo = mid + 1;
      else hi = mid;
    }
    const pFirst = lo;
    if (pFirst >= endIdx) break;
    if (pieces[pFirst]!.start >= d.end) {
      pos = pFirst;
      continue;
    }
    // First piece in [pFirst, endIdx) with start >= d.end.
    lo = pFirst;
    hi = endIdx;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pieces[mid]!.start < d.end) lo = mid + 1;
      else hi = mid;
    }
    const pLast = lo;
    const base = dayIdx * 5;
    if (pLast - pFirst <= 2) {
      for (let k = pFirst; k < pLast; k++) {
        const p = pieces[k]!;
        const ov = (p.end < d.end ? p.end : d.end) - (p.start > d.start ? p.start : d.start);
        if (ov > 0) {
          const idx = base + (SOURCE_IDX[p.source] ?? 4);
          dayMs[idx] = dayMs[idx]! + ov;
        }
      }
    } else {
      const first = pieces[pFirst]!;
      const ovFirst = first.end - (first.start > d.start ? first.start : d.start);
      if (ovFirst > 0) {
        const idx = base + (SOURCE_IDX[first.source] ?? 4);
        dayMs[idx] = dayMs[idx]! + ovFirst;
      }
      const midLo = (pFirst + 1) * 5;
      const midHi = (pLast - 1) * 5;
      dayMs[base] = dayMs[base]! + (prefixMs[midHi]! - prefixMs[midLo]!);
      dayMs[base + 1] = dayMs[base + 1]! + (prefixMs[midHi + 1]! - prefixMs[midLo + 1]!);
      dayMs[base + 2] = dayMs[base + 2]! + (prefixMs[midHi + 2]! - prefixMs[midLo + 2]!);
      dayMs[base + 3] = dayMs[base + 3]! + (prefixMs[midHi + 3]! - prefixMs[midLo + 3]!);
      dayMs[base + 4] = dayMs[base + 4]! + (prefixMs[midHi + 4]! - prefixMs[midLo + 4]!);
      const last = pieces[pLast - 1]!;
      const ovLast = (last.end < d.end ? last.end : d.end) - last.start;
      if (ovLast > 0) {
        const idx = base + (SOURCE_IDX[last.source] ?? 4);
        dayMs[idx] = dayMs[idx]! + ovLast;
      }
    }
    pos = pieces[pLast - 1]!.end > d.end ? pLast - 1 : pLast;
  }
}

function lowerBoundTouchAt(touches: readonly ChartTouch[], lo: number, hi: number, target: number): number {
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (touches[mid]!.atMs < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Every day of the period, empty ones too: merges by route, merges not counted by why, the minutes by source. */
export function dayList(p: Period, known?: HumanMinutes, touchSlice?: TouchSlice): MetricsDay[] {
  const ds = p.days;
  const n = ds.length;
  if (n === 0) return [];

  // Linear two-pointer sweep (or O(days * log N) prefix sums when midPrefixMs is available).
  const dayMs = new Float64Array(n * 5);
  if (known?.allView) {
    const v = known.allView;
    if (v.head.length > 0) sweepPieces(v.head, 0, v.head.length, ds, dayMs, 0);
    if (v.midPrefixMs && v.midEnd > v.midStart) {
      sweepPiecesPrefix(v.mid, v.midStart, v.midEnd, v.midPrefixMs, ds, dayMs);
    } else if (v.midEnd > v.midStart) {
      sweepPieces(v.mid, v.midStart, v.midEnd, ds, dayMs, 0);
    }
    if (v.tail.length > 0) sweepPieces(v.tail, 0, v.tail.length, ds, dayMs, 0);
  } else {
    const pieces =
      known && !p.touches.some((t) => t.outside) ? known.fleetdPieces : human.sessions(spans(p, () => true), human.BRIDGE_MS);
    sweepPieces(pieces, 0, pieces.length, ds, dayMs, 0);
  }

  // Count touches per (day, source) via prefix sums in O(days * log N) when available, else single pass.
  const dayTouchCounts = new Int32Array(n * 5);
  const firstStart = ds[0]!.start;
  const lastEnd = ds[n - 1]!.end;
  if (touchSlice?.prefixSrc) {
    const touches = touchSlice.touches;
    const prefix = touchSlice.prefixSrc;
    let pos = touchSlice.start;
    const end = touchSlice.end;
    for (let i = 0; i < n; i++) {
      const d = ds[i]!;
      const lo = lowerBoundTouchAt(touches, pos, end, d.start);
      const hi = lowerBoundTouchAt(touches, lo, end, d.end);
      pos = hi;
      if (hi > lo) {
        const base = i * 5;
        const pLo = lo * 5;
        const pHi = hi * 5;
        dayTouchCounts[base] = prefix[pHi]! - prefix[pLo]!;
        dayTouchCounts[base + 1] = prefix[pHi + 1]! - prefix[pLo + 1]!;
        dayTouchCounts[base + 2] = prefix[pHi + 2]! - prefix[pLo + 2]!;
        dayTouchCounts[base + 3] = prefix[pHi + 3]! - prefix[pLo + 3]!;
        dayTouchCounts[base + 4] = prefix[pHi + 4]! - prefix[pLo + 4]!;
      }
    }
  } else {
    const touches = touchSlice ? touchSlice.touches : p.touches;
    const tStart = touchSlice ? touchSlice.start : 0;
    const tEnd = touchSlice ? touchSlice.end : touches.length;
    let thint = 0;
    for (let i = tStart; i < tEnd; i++) {
      const t = touches[i]!;
      if (t.atMs < firstStart || t.atMs >= lastEnd) continue;
      const idx = findDay(ds, t.atMs, thint);
      if (idx < 0) continue;
      thint = idx;
      const src = human.TOUCH_SOURCE[t.kind] ?? "other";
      const tIdx = idx * 5 + (SOURCE_IDX[src] ?? 4);
      dayTouchCounts[tIdx] = dayTouchCounts[tIdx]! + 1;
    }
  }

  // Count routes and skip reasons per day in a single pass.
  const dayRoutes = new Int32Array(n * 4);
  const daySkips = new Int32Array(n * 3);
  let rhint = 0;
  for (let i = 0; i < p.rows.length; i++) {
    const r = p.rows[i]!;
    if (r.mergedMs < firstStart || r.mergedMs >= lastEnd) continue;
    const idx = findDay(ds, r.mergedMs, rhint);
    if (idx < 0) continue;
    rhint = idx;
    const rIdx = ROUTE_IDX[r.route];
    if (rIdx !== undefined) {
      const k = idx * 4 + rIdx;
      dayRoutes[k] = dayRoutes[k]! + 1;
    } else if (r.route === SKIPPED && r.skipWhy !== undefined) {
      const sIdx = SKIP_IDX[r.skipWhy];
      if (sIdx !== undefined) {
        const k = idx * 3 + sIdx;
        daySkips[k] = daySkips[k]! + 1;
      }
    }
  }

  const out: MetricsDay[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const d = ds[i]!;
    const rOff = i * 4;
    const sOff = i * 3;
    const hOff = i * 5;
    const notCounted: { why: SkipWhy; n: number }[] = [];
    for (let s = 0; s < 3; s++) {
      const cnt = daySkips[sOff + s]!;
      if (cnt > 0) notCounted.push({ why: SKIP_ORDER[s]!, n: cnt });
    }
    const humanOut: { source: (typeof human.HUMAN_SOURCES)[number]; ms: number; touches: number }[] = [];
    for (let s = 0; s < 5; s++) {
      const ms = dayMs[hOff + s]!;
      const touches = dayTouchCounts[hOff + s]!;
      if (ms > 0 || touches > 0) humanOut.push({ source: human.HUMAN_SOURCES[s]!, ms: count(ms), touches: count(touches) });
    }
    out[i] = {
      day: dateText(d.date),
      merged: {
        train: dayRoutes[rOff]!,
        fleetdByHand: dayRoutes[rOff + 1]!,
        outside: dayRoutes[rOff + 2]!,
        direct: dayRoutes[rOff + 3]!,
      },
      notCounted,
      human: humanOut,
    };
  }
  return out;
}

const MACHINE_ID = /^[a-z0-9-]{1,32}$/;
const projectRef = (m: string, p: string): ProjectRef | undefined =>
  MACHINE_ID.test(m) && p !== "" ? ({ machineId: m, projectId: p } as ProjectRef) : undefined;

/** The person's touches on each PR: "repo#pr" → touches. */
export type PrTouches = Map<string, number>;

export function prTouches(touches: ChartTouch[]): PrTouches {
  const out: PrTouches = new Map();
  for (const t of touches) {
    if (t.repo !== undefined && t.prNumber !== undefined) {
      const key = `${t.repo}#${t.prNumber}`;
      out.set(key, (out.get(key) ?? 0) + 1);
    }
  }
  return out;
}

const remoteRepoCache = new Map<string, boolean>();

/** A remote repository as `projects::short_remote` writes it: host, then path, no scheme, user or `.git`. */
export function isRemoteRepo(repo: string): boolean {
  const hit = remoteRepoCache.get(repo);
  if (hit !== undefined) return hit;
  const slash = repo.indexOf("/");
  let ok = false;
  if (slash >= 0) {
    const host = repo.slice(0, slash);
    const path = repo.slice(slash + 1);
    ok =
      repo.length <= 300 &&
      host !== "" &&
      path !== "" &&
      !path.endsWith("/") &&
      !repo.includes("://") &&
      !repo.includes("//") &&
      !repo.includes("@") &&
      !/[\s\p{Cc}]/u.test(repo);
  }
  if (remoteRepoCache.size >= 512) remoteRepoCache.clear();
  remoteRepoCache.set(repo, ok);
  return ok;
}

/** At most `max` UTF-16 units, never inside a character (node/util.rs head_utf16). */
export function headUtf16(text: string, max: number): string {
  if (text.length <= max) return text;
  let units = 0;
  let out = "";
  for (const ch of text) {
    units += ch.length;
    if (units > max) return out;
    out += ch;
  }
  return text;
}

/** A Line<1, max>: one line, 1..=max UTF-16 units. */
export const line = (s: string | undefined, max: number) =>
  s !== undefined && s.length >= 1 && s.length <= max && !/[\r\n]/.test(s) ? s : undefined;

const positive = (n?: number) => (n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined);
const matching = (re: RegExp, s?: string) => (s !== undefined && re.test(s) ? s : undefined);

/** Whether `mergeItem` will produce an entry for `row`. */
export const isValidMergeRow = (row: MergeRow): boolean => routeOf(row) !== undefined && isRemoteRepo(row.repo);

/** One landed change for the list; undefined for a skipped merge or a row this build can't name. */
export function mergeItem(row: MergeRow, touches: PrTouches): MetricsMerge | undefined {
  const route = routeOf(row);
  if (!route || !isRemoteRepo(row.repo)) return undefined;
  const made = madeByFleetd(route);
  const ref = row.machineId !== undefined && row.projectId !== undefined ? projectRef(row.machineId, row.projectId) : undefined;
  const url = row.url !== undefined && row.url.length >= 1 && row.url.length <= 500 ? row.url : undefined;
  const item = {
    repo: row.repo,
    ...opt("prNumber", positive(row.prNumber)),
    ...opt("sha", matching(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, row.mergedSha)),
    ...opt("title", row.title === undefined ? undefined : line(headUtf16(row.title, 200), 200)),
    ...opt("url", url),
    route,
    mergedAt: ts(row.mergedMs),
    ...opt("projectRef", ref),
    ...opt("workstreamId", matching(/^W[1-9][0-9]*$/, row.workstreamId)),
    ...opt("taskId", matching(/^T[1-9][0-9]*$/, row.taskId)),
    ...opt("changeId", matching(/^X[1-9][0-9]*$/, row.changeId)),
    ...opt("batchPr", positive(row.batchPr)),
    ...opt("requestedAt", made && row.requestedMs !== undefined ? ts(row.requestedMs) : undefined),
    ...opt("requestedBasis", made ? basisOf(row.requestedBasis) : undefined),
    ...opt("firstPrAt", row.firstPrMs === undefined ? undefined : ts(row.firstPrMs)),
    ...opt("reviewPassedAt", row.reviewPassedMs === undefined ? undefined : ts(row.reviewPassedMs)),
    ...opt("orderToMergedMs", orderMs(row)),
    ...opt("prCreatedAt", row.prCreatedMs === undefined ? undefined : ts(row.prCreatedMs)),
    ...opt("prOpenToMergedMs", prOpenMs(row)),
    ...opt("author", actorOf(row.authorKind)),
    ...opt("mergedBy", actorOf(row.mergedByKind)),
    ...opt("additions", row.additions === undefined ? undefined : count(row.additions)),
    ...opt("deletions", row.deletions === undefined ? undefined : count(row.deletions)),
    touches: count(row.prNumber === undefined ? 0 : (touches.get(`${row.repo}#${row.prNumber}`) ?? 0)),
    ...opt("seenClaim", line(row.seenClaim, 120)),
  };
  return item as MetricsMerge;
}

/** Projects by repo: each repo with its "machine\0project" pairs, in order. */
export type Projects = Map<string, Set<string>>;
export const pairKey = (m: string, p: string) => `${m}\u0000${p}`;
export const pairOf = (key: string): [string, string] => key.split("\u0000") as [string, string];

/** One row per repo, every repo in `projects` included even with no merges, for the cross-fleet table. */
export function repoRows(p: Period, projects: Projects, repoHumanMs?: ReadonlyMap<string, number>): MetricsRepoRow[] {
  const byRepo = new Map<string, MergeRow[]>();
  for (const r of p.rows) {
    let list = byRepo.get(r.repo);
    if (!list) byRepo.set(r.repo, (list = []));
    list.push(r);
  }
  let touchesOf: Map<string, ChartTouch[]> | undefined;
  if (!repoHumanMs) {
    // Each repo's touches, in one pass: a touch on the repo, or one with no repo in a project that has it checked out.
    const reposOf = new Map<string, string[]>();
    for (const [repo, refs] of projects) {
      for (const k of refs) {
        let list = reposOf.get(k);
        if (!list) reposOf.set(k, (list = []));
        list.push(repo);
      }
    }
    touchesOf = new Map<string, ChartTouch[]>();
    const add = (repo: string, t: ChartTouch) => {
      let list = touchesOf!.get(repo);
      if (!list) touchesOf!.set(repo, (list = []));
      list.push(t);
    };
    for (const t of p.touches) {
      if (t.outside) continue;
      if (t.repo !== undefined) add(t.repo, t);
      else if (t.machineId !== undefined && t.projectId !== undefined) for (const repo of reposOf.get(pairKey(t.machineId, t.projectId)) ?? []) add(repo, t);
    }
  }
  const out: MetricsRepoRow[] = [];
  for (const repo of [...projects.keys()].sort()) {
    const refs = projects.get(repo)!;
    if (!isRemoteRepo(repo)) continue;
    const rows = byRepo.get(repo) ?? [];
    const s = Stats.of(rows);
    const humanMs = repoHumanMs
      ? (repoHumanMs.get(repo) ?? 0)
      : human.sessionsMs(spans({ ...p, touches: touchesOf!.get(repo) ?? [] }, () => true), human.BRIDGE_MS);
    out.push({
      repo,
      projects: [...refs]
        .sort()
        .flatMap((k) => {
          const ref = projectRef(...pairOf(k));
          return ref ? [ref] : [];
        })
        .slice(0, 20),
      mergedPerDay: num(perDay(s, p.days)),
      n: count(s.n()),
      ...opt("orderToMergedMedianMs", median(s.orderMs)),
      ...opt("humanPerPrMs", perPr(humanMs, s.madeByFleetd())),
      ...opt("throughFleetdPct", s.pct() === undefined ? undefined : num(s.pct()!)),
      spark: spark(rows, p.days, (x, d) => perDay(x, d)),
    });
  }
  return out;
}

/** Max orders returned in `doneOrders` and `openOrders`; totals and percentiles always cover every order. */
export const MAX_REQUEST_ORDERS = 200;

/** One order row for per-request timing, plain so hub (SQLite) and cloud (Postgres) share the same calculation. */
export type RequestOrderRow = {
  /** Internal order id ("W12"); used only as a stable key, never shown in user-facing text. */
  workstreamId: string;
  title?: string;
  projectRef?: ProjectRef;
  state: "open" | "done" | "stopped";
  channel: string;
  by?: string;
  clientRequestId?: string;
  automationRevision?: string;
  /** A lead may fold a bot's ask into an existing human order. */
  hasBotAsk?: boolean;
  hasStarter?: boolean;
  botArchived?: boolean;
  messageId?: string;
  requestedMs: number;
  requestedBasis?: RequestedBasis;
  /** When the order closed as done or stopped, in epoch ms (`updatedAt` for closed orders). */
  closedMs?: number;
};

export type RequestTimeRange = {
  /** Start of the chosen period (inclusive, epoch ms). */
  since: number;
  /** End of the chosen period (exclusive, epoch ms). */
  until: number;
  /** Start of the previous period (inclusive, epoch ms); previous period is `[prevSince, since)`. */
  prevSince?: number;
  /** Clock for open-order age; defaults to `until`. */
  now?: number;
  /** Cap for `doneOrders` and `openOrders`; defaults to `MAX_REQUEST_ORDERS`. */
  maxListed?: number;
};

/**
 * Whether an order came from an automation or scheduled/main check (nobody waits for it) rather than a person's request:
 * - any `automation` channel, `automation:` actor, or `automationRevision` (cron & webhook automations), or
 * - any `train` order except `train-label:*` (where a person explicitly labelled a PR to land it).
 */
export function isAutomatedOrder(
  row: Pick<RequestOrderRow, "channel" | "by" | "clientRequestId" | "automationRevision">,
): boolean {
  if (row.channel === "automation" || (row.automationRevision !== undefined && row.automationRevision !== "")) return true;
  if (row.by?.startsWith("automation:")) return true;
  if (row.channel === "train" && !row.clientRequestId?.startsWith("train-label:")) return true;
  return false;
}

/**
 * Pure equivalent of `getRequested` in `hub/leads/requested.ts`, shared by SQLite and Postgres reads:
 * uses the stamped `(requestedMs, requestedBasis)` when valid, else `createdAt` for `lead` orders and `sourceAt` for others.
 */
export function requestedOf(row: {
  requestedMs?: number | null;
  requestedBasis?: string | null;
  channel?: string | null;
  createdAt?: string | null;
  sourceAt?: string | null;
}): { requestedMs: number; requestedBasis: RequestedBasis } {
  const basis = basisOf(row.requestedBasis ?? undefined);
  if (typeof row.requestedMs === "number" && Number.isFinite(row.requestedMs) && basis !== undefined) {
    return { requestedMs: row.requestedMs, requestedBasis: basis };
  }
  const [at, fallback]: [string | null | undefined, RequestedBasis] =
    row.channel === "lead" ? [row.createdAt, "opened"] : [row.sourceAt, "source"];
  return { requestedMs: (typeof at === "string" ? parseMs(at) : undefined) ?? 0, requestedBasis: fallback };
}

const VALID_WORKSTREAM_ID = /^W[1-9][0-9]*$/;

function toRequestOrder(row: RequestOrderRow, durationMs: number, doneMs?: number): MetricsRequestOrder | undefined {
  if (!VALID_WORKSTREAM_ID.test(row.workstreamId)) return undefined;
  const ref = row.projectRef ? projectRef(row.projectRef.machineId, row.projectRef.projectId) : undefined;
  const title = row.title === undefined ? undefined : line(headUtf16(row.title, 200), 200);
  const basis = basisOf(row.requestedBasis);
  return {
    workstreamId: row.workstreamId,
    ...(title === undefined ? {} : { title }),
    ...(ref === undefined ? {} : { projectRef: ref }),
    ...(row.messageId && /^m[1-9][0-9]*$/.test(row.messageId) ? { messageId: row.messageId } : {}),
    requestedAt: ts(row.requestedMs),
    ...(basis === undefined ? {} : { requestedBasis: basis }),
    ...(doneMs === undefined ? {} : { doneAt: ts(doneMs) }),
    durationMs: count(durationMs),
  };
}

/**
 * Per-order request time: asking to done, once per human request (even orders with no PRs),
 * with median, nearest-rank P90, comparison against `[prevSince, since)`, still-open orders longest-first,
 * and cancellations, automations and requests between bots counted apart.
 */
export function requestTime(rows: Iterable<RequestOrderRow>, range: RequestTimeRange): MetricsRequests {
  const clockNow = range.now ?? range.until;
  const limit = Math.max(0, Math.min(range.maxListed ?? MAX_REQUEST_ORDERS, MAX_REQUEST_ORDERS));
  const curDurations: number[] = [];
  const prevDurations: number[] = [];
  const doneEntries: { row: RequestOrderRow; durationMs: number; doneMs: number }[] = [];
  const openEntries: { row: RequestOrderRow; durationMs: number }[] = [];
  let fromOpened = 0;
  let stopped = 0;
  let automated = 0;
  let betweenBots = 0;

  for (const row of rows) {
    if (!Number.isFinite(row.requestedMs)) continue;
    if (row.state === "open" && row.requestedMs > clockNow) continue;
    const inRange = row.state === "open" ||
      (row.closedMs !== undefined && row.closedMs >= range.since && row.closedMs < range.until);
    if (isAutomatedOrder(row)) {
      if (inRange) automated++;
      continue;
    }
    if (row.state === "open" && row.botArchived) {
      stopped++;
      continue;
    }
    if (row.channel === "lead" && row.hasBotAsk && !row.hasStarter && row.requestedBasis !== "chat") {
      if (inRange) betweenBots++;
      continue;
    }
    if (row.state === "open") {
      openEntries.push({ row, durationMs: count(Math.trunc(clockNow - row.requestedMs)) });
      continue;
    }
    if (row.closedMs === undefined || !Number.isFinite(row.closedMs)) continue;
    if (row.state === "stopped") {
      if (inRange) stopped++;
      continue;
    }
    if (row.state === "done") {
      const dur = count(Math.trunc(row.closedMs - row.requestedMs));
      if (inRange) {
        curDurations.push(dur);
        if (row.requestedBasis === "opened") fromOpened++;
        doneEntries.push({ row, durationMs: dur, doneMs: row.closedMs });
      } else if (range.prevSince !== undefined && row.closedMs >= range.prevSince && row.closedMs < range.since) {
        prevDurations.push(dur);
      }
    }
  }

  curDurations.sort(byNumber);
  prevDurations.sort(byNumber);
  openEntries.sort(
    (a, b) =>
      b.durationMs - a.durationMs ||
      a.row.requestedMs - b.row.requestedMs ||
      a.row.workstreamId.localeCompare(b.row.workstreamId),
  );
  doneEntries.sort(
    (a, b) =>
      b.doneMs - a.doneMs ||
      b.durationMs - a.durationMs ||
      a.row.workstreamId.localeCompare(b.row.workstreamId),
  );

  const openOrders: MetricsRequestOrder[] = [];
  for (let i = 0; i < openEntries.length && openOrders.length < limit; i++) {
    const item = toRequestOrder(openEntries[i]!.row, openEntries[i]!.durationMs);
    if (item !== undefined) openOrders.push(item);
  }
  const doneOrders: MetricsRequestOrder[] = [];
  for (let i = 0; i < doneEntries.length && doneOrders.length < limit; i++) {
    const item = toRequestOrder(doneEntries[i]!.row, doneEntries[i]!.durationMs, doneEntries[i]!.doneMs);
    if (item !== undefined) doneOrders.push(item);
  }

  return {
    done: count(curDurations.length),
    fromOpened: count(fromOpened),
    ...opt("medianMs", median(curDurations)),
    ...opt("p90Ms", percentile(curDurations, 0.9)),
    ...opt("previousDone", range.prevSince === undefined ? undefined : count(prevDurations.length)),
    ...opt("previousMedianMs", range.prevSince === undefined ? undefined : median(prevDurations)),
    ...opt("previousP90Ms", range.prevSince === undefined ? undefined : percentile(prevDurations, 0.9)),
    open: count(openEntries.length),
    ...opt("oldestOpenMs", openEntries.length > 0 ? openEntries[0]!.durationMs : undefined),
    stopped: count(stopped),
    automated: count(automated),
    betweenBots: count(betweenBots),
    doneOrders,
    openOrders,
  };
}
