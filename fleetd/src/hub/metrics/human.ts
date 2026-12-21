// The person's minutes from their touches, pure. Each touch is credited the
// least time its act could take, as the interval before it was recorded. Touches less than BRIDGE_MS apart join one
// session, and the minutes are the union of the sessions; the low bound is the union of the credits alone.
import type { HumanSource } from "../../shared/contracts.ts";
import type { ChartTouch } from "./rows.ts";

export const MINUTE_MS = 60_000;
/** Touches closer than this join one session; the gap between them counts. */
export const BRIDGE_MS = 5 * MINUTE_MS;
/** Typing speed for a message's or an order's floor: about 30 words a minute. */
export const CHARS_PER_MINUTE = 150;
export const TYPED_MIN_MS = MINUTE_MS;
export const ITEM_MS = 30_000;
export const STEER_MS = MINUTE_MS;
export const DECISION_MS = MINUTE_MS;
export const REVIEW_BASE_MS = 3 * MINUTE_MS;
export const REVIEW_PER_100_LINES_MS = MINUTE_MS;
export const REVIEW_MAX_MS = 20 * MINUTE_MS;
export const COMMENT_MS = 30_000;
export const MERGE_BY_HAND_MS = MINUTE_MS;

/** Each touch kind and the chart series it adds to (contracts metrics.rs `touch_kinds!`). */
export const TOUCH_SOURCE: Record<string, HumanSource> = {
  "chat.message": "chat",
  "item.answered": "chat",
  "order.submitted": "chat",
  "host.review": "reviews",
  "host.comment": "reviews",
  "app.use": "app",
  "session.call": "sessions",
  steer: "other",
  decision: "other",
  "merge.by_hand": "other",
  commit: "other",
};
export const HUMAN_SOURCES: HumanSource[] = ["chat", "reviews", "app", "sessions", "other"];

/** The floor of a typed message or order of `chars` characters. */
export const typedMs = (chars: number) => Math.max(Math.trunc((chars * MINUTE_MS) / CHARS_PER_MINUTE), TYPED_MIN_MS);

/** The estimated credit of a review of a PR with `lines` changed (3 minutes when the host didn't say). */
export const reviewMs = (lines?: number) =>
  Math.min(REVIEW_BASE_MS + Math.trunc(Math.max(lines ?? 0, 0) / 100) * REVIEW_PER_100_LINES_MS, REVIEW_MAX_MS);

/** The person's own logins and emails on the git host, lowercased. */
export class Identities {
  private readonly ids = new Set<string>();

  /** A GitHub noreply email (`12345+login@users.noreply.github.com`) names its login too. */
  constructor(ids: Iterable<string>) {
    for (const raw of ids) {
      const id = raw.trim().toLowerCase();
      if (id === "") continue;
      const suffix = "@users.noreply.github.com";
      if (id.endsWith(suffix)) {
        const local = id.slice(0, -suffix.length);
        const plus = local.indexOf("+");
        this.ids.add(plus < 0 ? local : local.slice(plus + 1));
      }
      this.ids.add(id);
    }
  }

  has(who: string): boolean {
    return this.ids.has(who.trim().toLowerCase());
  }
}

const ON_HOST = new Set(["host.review", "host.comment", "merge.by_hand", "commit"]);

/** Whether a touch is the person's own: one read from the git host only when its account is one of theirs. */
export const attributed = (t: ChartTouch, ids: Identities) => !ON_HOST.has(t.kind) || (t.keyId !== undefined && ids.has(t.keyId));

/** One touch's interval, cut to a range. */
export type Span = { start: number; end: number; source: HumanSource };

/** A touch's interval: the credit before it was recorded, or an observed interval as it is. */
export function span(t: ChartTouch): Span {
  const source = TOUCH_SOURCE[t.kind] ?? "other";
  return t.endMs !== undefined
    ? { start: t.atMs, end: Math.max(t.endMs, t.atMs), source }
    : { start: t.atMs - Math.max(t.creditMs, 0), end: t.atMs, source };
}

/** Spans cut to `[since, until)`; those left empty go. */
export function clip(spans: Iterable<Span>, since: number, until: number): Span[] {
  const out: Span[] = [];
  for (const s of spans) {
    const start = Math.max(s.start, since);
    const end = Math.min(s.end, until);
    if (end > start) out.push({ start, end, source: s.source });
  }
  return out;
}

/** One touch's interval with its recorded time and input order, for indexed window queries. */
export type IndexedSpan = Span & { atMs: number; seq: number };
/** A maximal bridged session cluster of non-empty spans, separated from neighbors by >= BRIDGE_MS. */
type Cluster = {
  start: number;
  end: number;
  spanStart: number;
  spanEnd: number;
  pieceStart: number;
  pieceEnd: number;
};
export type SpanIndex = {
  spans: IndexedSpan[];
  maxLen: number;
  pieces: Span[];
  clusters: Cluster[];
  prefixTotalMs: Float64Array;
  prefixLowMs: Float64Array;
  prefixPieceMs?: Float64Array;
};

/** Zero-copy view over disjoint, start-sorted session pieces: optional head, interior slice of an index, optional tail. */
export type PieceView = {
  head: readonly Span[];
  mid: readonly Span[];
  midStart: number;
  midEnd: number;
  midPrefixMs?: Float64Array;
  tail: readonly Span[];
};

const PIECE_SRC_IDX: Record<HumanSource, number> = { chat: 0, reviews: 1, app: 2, sessions: 3, other: 4 };

/** Lazily build a 5-source prefix-sum table over `idx.pieces` for O(log N) per-day attribution. */
export function ensurePiecePrefixMs(idx: SpanIndex): Float64Array {
  if (idx.prefixPieceMs) return idx.prefixPieceMs;
  const pieces = idx.pieces;
  const out = new Float64Array((pieces.length + 1) * 5);
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i]!;
    const prev = i * 5;
    const next = prev + 5;
    out[next] = out[prev]!;
    out[next + 1] = out[prev + 1]!;
    out[next + 2] = out[prev + 2]!;
    out[next + 3] = out[prev + 3]!;
    out[next + 4] = out[prev + 4]!;
    const k = next + PIECE_SRC_IDX[p.source];
    out[k] = out[k]! + (p.end - p.start);
  }
  idx.prefixPieceMs = out;
  return out;
}

const byIndexedStart = (a: IndexedSpan, b: IndexedSpan) => a.start - b.start || a.end - b.end || a.seq - b.seq;
const byEndSeq = (a: IndexedSpan, b: IndexedSpan) => a.end - b.end || a.seq - b.seq;
const bySeq = (a: IndexedSpan, b: IndexedSpan) => a.seq - b.seq;

/** Pre-index a list of touches into start-sorted non-empty spans and disjoint bridged clusters for O(log N) queries. */
export function indexSpans(touches: readonly ChartTouch[], keep?: (t: ChartTouch) => boolean): SpanIndex {
  const spans: IndexedSpan[] = [];
  let maxLen = 0;
  for (let seq = 0; seq < touches.length; seq++) {
    const t = touches[seq]!;
    if (keep && !keep(t)) continue;
    const source = TOUCH_SOURCE[t.kind] ?? "other";
    const start = t.endMs !== undefined ? t.atMs : t.atMs - Math.max(t.creditMs, 0);
    const end = t.endMs !== undefined ? Math.max(t.endMs, t.atMs) : t.atMs;
    if (end <= start) continue;
    const len = end - start;
    if (len > maxLen) maxLen = len;
    spans.push({ start, end, source, atMs: t.atMs, seq });
  }
  spans.sort(byIndexedStart);

  const pieces: Span[] = [];
  const clusters: Cluster[] = [];
  const totals: number[] = [];
  const lows: number[] = [];

  let i = 0;
  while (i < spans.length) {
    const first = spans[i]!;
    const spanStart = i;
    const pieceStart = pieces.length;
    const cStart = first.start;
    let end = first.end;
    let lowEnd = first.end;
    let totalMs = first.end - first.start;
    let lowMs = first.end - first.start;
    pieces.push({ start: first.start, end: first.end, source: first.source });
    i++;
    while (i < spans.length) {
      const s = spans[i]!;
      if (s.start - end >= BRIDGE_MS && s.start >= end) break;
      if (s.end > end) {
        pieces.push({ start: end, end: s.end, source: s.source });
        totalMs += s.end - end;
        end = s.end;
      }
      if (s.start < lowEnd) {
        if (s.end > lowEnd) {
          lowMs += s.end - lowEnd;
          lowEnd = s.end;
        }
      } else {
        lowMs += s.end - s.start;
        lowEnd = s.end;
      }
      i++;
    }
    clusters.push({ start: cStart, end, spanStart, spanEnd: i, pieceStart, pieceEnd: pieces.length });
    totals.push(totalMs);
    lows.push(lowMs);
  }

  const prefixTotalMs = new Float64Array(clusters.length + 1);
  const prefixLowMs = new Float64Array(clusters.length + 1);
  for (let c = 0; c < clusters.length; c++) {
    prefixTotalMs[c + 1] = prefixTotalMs[c]! + totals[c]!;
    prefixLowMs[c + 1] = prefixLowMs[c]! + lows[c]!;
  }
  return { spans, maxLen, pieces, clusters, prefixTotalMs, prefixLowMs };
}

export const EMPTY_SPAN_INDEX: SpanIndex = {
  spans: [],
  maxLen: 0,
  pieces: [],
  clusters: [],
  prefixTotalMs: new Float64Array(1),
  prefixLowMs: new Float64Array(1),
};

function scanRange(
  spans: readonly IndexedSpan[],
  startIdx: number,
  endIdx: number,
  from: number,
  to: number,
  atFrom: number,
  atTo: number,
  wantPieces: boolean,
  bridgeMs: number,
): { pieces: Span[]; minutes: Minutes } {
  const pieces: Span[] = [];
  let end: number | undefined;
  let lowEnd: number | undefined;
  let totalMs = 0;
  let lowMs = 0;

  const consume = (sStart: number, sEnd: number, source: HumanSource) => {
    if (end !== undefined && (sStart - end < bridgeMs || sStart < end)) {
      if (sEnd > end) {
        if (wantPieces) pieces.push({ start: end, end: sEnd, source });
        totalMs += sEnd - end;
        end = sEnd;
      }
    } else {
      if (wantPieces) pieces.push({ start: sStart, end: sEnd, source });
      totalMs += sEnd - sStart;
      end = sEnd;
    }
    if (lowEnd !== undefined && sStart < lowEnd) {
      if (sEnd > lowEnd) {
        lowMs += sEnd - lowEnd;
        lowEnd = sEnd;
      }
    } else {
      lowMs += sEnd - sStart;
      lowEnd = sEnd;
    }
  };

  let i = startIdx;
  const head: IndexedSpan[] = [];
  for (; i < endIdx; i++) {
    const s = spans[i]!;
    if (s.start > from) break;
    if (s.end <= from || s.atMs < atFrom || s.atMs >= atTo) continue;
    const clippedEnd = s.end < to ? s.end : to;
    if (clippedEnd > from) head.push({ start: from, end: clippedEnd, source: s.source, atMs: s.atMs, seq: s.seq });
  }
  if (head.length > 1) head.sort(byEndSeq);
  for (let h = 0; h < head.length; h++) {
    const s = head[h]!;
    consume(s.start, s.end, s.source);
  }

  for (; i < endIdx; i++) {
    const s = spans[i]!;
    if (s.start >= to) break;
    if (s.atMs < atFrom || s.atMs >= atTo) continue;
    if (s.end > to && i + 1 < endIdx && spans[i + 1]!.start === s.start && spans[i + 1]!.end > to) {
      const tie: IndexedSpan[] = [s];
      while (i + 1 < endIdx && spans[i + 1]!.start === s.start) {
        i++;
        const next = spans[i]!;
        if (next.atMs >= atFrom && next.atMs < atTo) tie.push(next);
      }
      tie.sort(bySeq);
      for (let t = 0; t < tie.length; t++) consume(s.start, to, tie[t]!.source);
      continue;
    }
    const clippedEnd = s.end < to ? s.end : to;
    if (clippedEnd > s.start) consume(s.start, clippedEnd, s.source);
  }

  return { pieces, minutes: { totalMs, lowMs } };
}

/**
 * Union and low-bound minutes (and optionally a zero-copy piece view) over a pre-indexed span list, clipped to
 * `[from, to)` and restricted to touches whose `atMs` is in `[atFrom, atTo)`. Matches `sessionMinutes(clip(...))`
 * exactly; interior clusters are answered in O(1) from cluster prefix sums.
 */
export function sessionMinutesIndexed(
  idx: SpanIndex,
  from: number,
  to: number,
  atFrom: number,
  atTo: number,
  wantPieces: boolean,
  bridgeMs = BRIDGE_MS,
): { view: PieceView; minutes: Minutes } {
  const emptyView: PieceView = { head: [], mid: [], midStart: 0, midEnd: 0, tail: [] };
  if (to <= from || idx.spans.length === 0) return { view: emptyView, minutes: { totalMs: 0, lowMs: 0 } };
  const spans = idx.spans;
  const clusters = idx.clusters;

  // Fast O(log N) cluster-prefix path for BRIDGE_MS when [from, to) lies within [atFrom, atTo).
  // Every span satisfies start <= atMs <= end, so any cluster with start > from && end < to is completely unclipped
  // and completely within [atFrom, atTo), and is separated by >= BRIDGE_MS from adjacent clusters.
  if (bridgeMs === BRIDGE_MS && atFrom <= from && to <= atTo && clusters.length > 0) {
    // First cluster with c.start > from.
    let lo = 0;
    let hi = clusters.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (clusters[mid]!.start <= from) lo = mid + 1;
      else hi = mid;
    }
    const firstClean = lo;
    // First cluster with c.end >= to.
    lo = firstClean;
    hi = clusters.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (clusters[mid]!.end < to) lo = mid + 1;
      else hi = mid;
    }
    const lastClean = lo;
    if (firstClean < lastClean) {
      // Only clusters immediately before `firstClean` with `end > from` can overlap `[from, to)`.
      let leftCluster = firstClean;
      while (leftCluster > 0 && clusters[leftCluster - 1]!.end > from) leftCluster--;
      const leftStart = leftCluster < firstClean ? clusters[leftCluster]!.spanStart : clusters[firstClean]!.spanStart;
      const leftEnd = clusters[firstClean]!.spanStart;
      const left = leftStart < leftEnd
        ? scanRange(spans, leftStart, leftEnd, from, to, atFrom, atTo, wantPieces, bridgeMs)
        : { pieces: [], minutes: { totalMs: 0, lowMs: 0 } };

      // Only clusters from `lastClean` onward with `start < to` can overlap `[from, to)`.
      let rightCluster = lastClean;
      while (rightCluster < clusters.length && clusters[rightCluster]!.start < to) rightCluster++;
      const rightStart = lastClean < rightCluster ? clusters[lastClean]!.spanStart : spans.length;
      const rightEnd = rightCluster > lastClean ? clusters[rightCluster - 1]!.spanEnd : rightStart;
      const right = rightStart < rightEnd
        ? scanRange(spans, rightStart, rightEnd, from, to, atFrom, atTo, wantPieces, bridgeMs)
        : { pieces: [], minutes: { totalMs: 0, lowMs: 0 } };

      const midTotal = idx.prefixTotalMs[lastClean]! - idx.prefixTotalMs[firstClean]!;
      const midLow = idx.prefixLowMs[lastClean]! - idx.prefixLowMs[firstClean]!;
      return {
        view: wantPieces
          ? {
              head: left.pieces,
              mid: idx.pieces,
              midStart: clusters[firstClean]!.pieceStart,
              midEnd: clusters[lastClean - 1]!.pieceEnd,
              midPrefixMs: idx.prefixPieceMs,
              tail: right.pieces,
            }
          : emptyView,
        minutes: {
          totalMs: left.minutes.totalMs + midTotal + right.minutes.totalMs,
          lowMs: left.minutes.lowMs + midLow + right.minutes.lowMs,
        },
      };
    }
  }

  const minStart = from - idx.maxLen;
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.start < minStart) lo = mid + 1;
    else hi = mid;
  }
  const res = scanRange(spans, lo, spans.length, from, to, atFrom, atTo, wantPieces, bridgeMs);
  return {
    view: wantPieces ? { head: res.pieces, mid: [], midStart: 0, midEnd: 0, tail: [] } : emptyView,
    minutes: res.minutes,
  };
}

function withinSlice(pieces: readonly Span[], startIdx: number, endIdx: number, from: number, to: number): number {
  if (startIdx >= endIdx) return 0;
  let first = startIdx;
  let end = endIdx;
  while (first < end) {
    const mid = (first + end) >> 1;
    if (pieces[mid]!.end <= from) first = mid + 1;
    else end = mid;
  }
  let sum = 0;
  for (let index = first; index < endIdx; index++) {
    const piece = pieces[index]!;
    if (piece.start >= to) break;
    const hi = piece.end < to ? piece.end : to;
    const lo = piece.start > from ? piece.start : from;
    if (hi > lo) sum += hi - lo;
  }
  return sum;
}

export function withinPieceView(view: PieceView, from: number, to: number): number {
  return (
    withinSlice(view.head, 0, view.head.length, from, to) +
    withinSlice(view.mid, view.midStart, view.midEnd, from, to) +
    withinSlice(view.tail, 0, view.tail.length, from, to)
  );
}

/** The time spans add to the union, each credited to the source of the touch that added it. */
export function sessions(spans: Span[], bridgeMs: number): Span[] {
  return piecesOf([...spans].sort(byStart), bridgeMs);
}

const byStart = (a: Span, b: Span) => a.start - b.start || a.end - b.end;

function piecesOf(sorted: Span[], bridgeMs: number): Span[] {
  const out: Span[] = [];
  let end: number | undefined;
  for (const s of sorted) {
    if (end !== undefined && (s.start - end < bridgeMs || s.start < end)) {
      if (s.end > end) {
        out.push({ start: end, end: s.end, source: s.source });
        end = s.end;
      }
    } else {
      out.push(s);
      end = s.end;
    }
  }
  return out;
}

/** Total duration of the bridged union without allocating pieces. */
export function sessionsMs(spans: Span[], bridgeMs: number): number {
  if (spans.length === 0) return 0;
  const sorted = [...spans].sort(byStart);
  let end: number | undefined;
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]!;
    if (end !== undefined && (s.start - end < bridgeMs || s.start < end)) {
      if (s.end > end) {
        sum += s.end - end;
        end = s.end;
      }
    } else {
      sum += s.end - s.start;
      end = s.end;
    }
  }
  return sum;
}

export const total = (pieces: Span[]) => pieces.reduce((sum, p) => sum + (p.end - p.start), 0);

/** The estimate and the low bound over the same spans. */
export type Minutes = { totalMs: number; lowMs: number };

export function sessionMinutes(spans: Span[]) {
  const sorted = [...spans].sort(byStart);
  const pieces: Span[] = [];
  let end: number | undefined;
  let lowEnd: number | undefined;
  let totalMs = 0;
  let lowMs = 0;
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]!;
    if (end !== undefined && (s.start - end < BRIDGE_MS || s.start < end)) {
      if (s.end > end) {
        pieces.push({ start: end, end: s.end, source: s.source });
        totalMs += s.end - end;
        end = s.end;
      }
    } else {
      pieces.push(s);
      totalMs += s.end - s.start;
      end = s.end;
    }
    if (lowEnd !== undefined && s.start < lowEnd) {
      if (s.end > lowEnd) {
        lowMs += s.end - lowEnd;
        lowEnd = s.end;
      }
    } else {
      lowMs += s.end - s.start;
      lowEnd = s.end;
    }
  }
  return { pieces, minutes: { totalMs, lowMs } };
}

export const minutes = (spans: Span[]): Minutes => {
  if (spans.length === 0) return { totalMs: 0, lowMs: 0 };
  const sorted = [...spans].sort(byStart);
  let end: number | undefined;
  let lowEnd: number | undefined;
  let totalMs = 0;
  let lowMs = 0;
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]!;
    if (end !== undefined && (s.start - end < BRIDGE_MS || s.start < end)) {
      if (s.end > end) {
        totalMs += s.end - end;
        end = s.end;
      }
    } else {
      totalMs += s.end - s.start;
      end = s.end;
    }
    if (lowEnd !== undefined && s.start < lowEnd) {
      if (s.end > lowEnd) {
        lowMs += s.end - lowEnd;
        lowEnd = s.end;
      }
    } else {
      lowMs += s.end - s.start;
      lowEnd = s.end;
    }
  }
  return { totalMs, lowMs };
};

/** The part of `pieces` inside `[from, to)`. */
export const within = (pieces: Span[], from: number, to: number) =>
  pieces.reduce((sum, p) => sum + Math.max(Math.min(p.end, to) - Math.max(p.start, from), 0), 0);

export function withinSessions(pieces: Span[], from: number, to: number): number {
  let first = 0;
  let end = pieces.length;
  while (first < end) {
    const mid = (first + end) >> 1;
    if (pieces[mid]!.end <= from) first = mid + 1;
    else end = mid;
  }
  let sum = 0;
  for (let index = first; index < pieces.length; index++) {
    const piece = pieces[index]!;
    if (piece.start >= to) break;
    sum += Math.max(Math.min(piece.end, to) - Math.max(piece.start, from), 0);
  }
  return sum;
}
