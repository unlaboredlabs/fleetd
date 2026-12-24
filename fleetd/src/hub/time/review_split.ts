// Apps from before a span kind was split read the older kind alone: a kind they don't know shows as a nameless part.
// An app that knows a newer split says so in its features; any other gets the newer kinds back folded into the older
// one it knows, with the same totals. Pure, so every channel that answers apps folds the same way.
import type { CategoryMs, CategoryTotal, KindTotal, PathSegment, PeriodBreakdown, Span, SpanKind, TimeBreakdownOutput, TimeSpansOutput } from "../../shared/contracts.ts";

/** The feature an app lists when it reads `change.reviewing` and `change.fixing`. */
export const REVIEW_SPLIT = "review_split";
/** The feature an app lists when it reads `change.held` apart from `change.queue`. */
export const HELD_TIME = "held_time";

const WHOLE = "change.review";
const SPLIT: readonly SpanKind[] = ["change.reviewing", "change.fixing"];
const QUEUE = "change.queue";
const HELD: readonly SpanKind[] = ["change.held"];

function foldInput(tool: string, input: unknown, target: SpanKind, folded: readonly SpanKind[]): unknown {
  if (tool !== "time_spans" || typeof input !== "object" || input === null) return input;
  const kinds = (input as { kinds?: unknown }).kinds;
  return Array.isArray(kinds) && kinds.includes(target) ? { ...input, kinds: [...new Set([...kinds, ...folded])] } : input;
}

function foldOutput(tool: string, output: unknown, target: SpanKind, folded: readonly SpanKind[]): unknown {
  const map = (k: SpanKind): SpanKind => (folded.includes(k) ? target : k);
  const oneKind = <T extends { kind: SpanKind }>(x: T): T => (folded.includes(x.kind) ? { ...x, kind: target } : x);
  const kindsOf = (kinds: KindTotal[]): KindTotal[] => {
    const out = new Map<SpanKind, KindTotal>();
    for (const k of kinds) {
      const dest = map(k.kind);
      const was = out.get(dest);
      out.set(dest, { kind: dest, ms: (was?.ms ?? 0) + k.ms, n: (was?.n ?? 0) + k.n });
    }
    return [...out.values()];
  };
  const category = <T extends CategoryTotal | CategoryMs>(c: T): T =>
    c.kinds?.some((k) => folded.includes(k.kind)) ? { ...c, kinds: kindsOf(c.kinds) } : c;
  if (tool === "time_spans") {
    const o = output as TimeSpansOutput;
    return { ...o, spans: o.spans.map((s): Span => ({ ...oneKind(s), ...(s.family !== undefined ? { family: map(s.family as SpanKind) } : {}) })) };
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

/** `input` of a call to `tool` from an app without the split: asking for reviews, it means both halves too. */
export const unsplitInput = (tool: string, input: unknown): unknown => foldInput(tool, input, WHOLE, SPLIT);

/** `output` of `tool` for an app without the split. */
export const unsplitOutput = (tool: string, output: unknown): unknown => foldOutput(tool, output, WHOLE, SPLIT);

/** `input` of a call to `tool` from an app without `held_time`: asking for queue spans, it means held ones too. */
export const unheldInput = (tool: string, input: unknown): unknown => foldInput(tool, input, QUEUE, HELD);

/** `output` of `tool` for an app without `held_time`: `change.held` folds back into `change.queue`. */
export const unheldOutput = (tool: string, output: unknown): unknown => foldOutput(tool, output, QUEUE, HELD);
