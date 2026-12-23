// Apps from before a review's time was split read `change.review` alone: a kind they don't know shows as a nameless
// part. An app that knows the two says so in its features; any other gets them back as the one it knows, with the
// same totals. Pure, so every channel that answers apps folds the same way.
import type { CategoryMs, CategoryTotal, KindTotal, PathSegment, PeriodBreakdown, Span, SpanKind, TimeBreakdownOutput, TimeSpansOutput } from "../../shared/contracts.ts";

/** The feature an app lists when it reads `change.reviewing` and `change.fixing`. */
export const REVIEW_SPLIT = "review_split";

const WHOLE = "change.review";
const SPLIT: readonly SpanKind[] = ["change.reviewing", "change.fixing"];
const whole = (k: SpanKind): SpanKind => (SPLIT.includes(k) ? WHOLE : k);

/** `input` of a call to `tool` from an app without the split: asking for reviews, it means both halves too. */
export function unsplitInput(tool: string, input: unknown): unknown {
  if (tool !== "time_spans" || typeof input !== "object" || input === null) return input;
  const kinds = (input as { kinds?: unknown }).kinds;
  return Array.isArray(kinds) && kinds.includes(WHOLE) ? { ...input, kinds: [...new Set([...kinds, ...SPLIT])] } : input;
}

const oneKind = <T extends { kind: SpanKind }>(x: T): T => (SPLIT.includes(x.kind) ? { ...x, kind: WHOLE } : x);

function kindsOf(kinds: KindTotal[]): KindTotal[] {
  const out = new Map<SpanKind, KindTotal>();
  for (const k of kinds) {
    const was = out.get(whole(k.kind));
    out.set(whole(k.kind), { kind: whole(k.kind), ms: (was?.ms ?? 0) + k.ms, n: (was?.n ?? 0) + k.n });
  }
  return [...out.values()];
}
const category = <T extends CategoryTotal | CategoryMs>(c: T): T =>
  c.kinds?.some((k) => SPLIT.includes(k.kind)) ? { ...c, kinds: kindsOf(c.kinds) } : c;

/** `output` of `tool` for an app without the split. */
export function unsplitOutput(tool: string, output: unknown): unknown {
  if (tool === "time_spans") {
    const o = output as TimeSpansOutput;
    return { ...o, spans: o.spans.map((s): Span => ({ ...oneKind(s), ...(s.family !== undefined ? { family: whole(s.family as SpanKind) } : {}) })) };
  }
  if (tool !== "time_breakdown") return output;
  const o = output as TimeBreakdownOutput;
  return {
    ...o,
    byCategory: o.byCategory.map(category),
    ...(o.compare === undefined ? {} : { compare: { ...o.compare, byCategory: o.compare.byCategory.map(category) } satisfies PeriodBreakdown }),
    ...(o.criticalPath === undefined
      ? {}
      : { criticalPath: { ...o.criticalPath, totals: o.criticalPath.totals.map(category), segments: o.criticalPath.segments.map((s): PathSegment => oneKind(s)) } }),
  };
}
