// The parts Agent time splits time into, named by what was happening: the app's table, timeline and cards and
// `fleetd time` all use these. The wire keeps its categories; a part is built from the kinds inside them, so the parts
// of an answer add up to exactly what its categories do.
import type { Category, SpanKind } from "./contracts/contracts.ts";

export const TIME_HEADINGS = ["Working", "Checking", "Waiting"] as const;
export type TimeHeading = (typeof TIME_HEADINGS)[number];

/** Every part, in the order a legend lists them. */
export const TIME_PARTS = {
  thinking: { heading: "Working", label: "Thinking and writing" },
  commands: { heading: "Working", label: "Running commands" },
  // Reads, edits, the web and the rest, and the time several tools ran at once: the wire doesn't say which ones those were.
  files: { heading: "Working", label: "Other and parallel tools" },
  overhead: { heading: "Working", label: "Retries and overhead" },
  unsplit: { heading: "Working", label: "Not broken down", note: "older runs, recorded only from start to end" },
  reviewing: { heading: "Checking", label: "Being reviewed" },
  fixing: { heading: "Checking", label: "Fixing what it found" },
  // A review as recorded before its two halves were: which of its time was the writer's can't be told.
  review: { heading: "Checking", label: "Review", note: "includes fixing what it found" },
  ci: { heading: "Checking", label: "CI" },
  conflicts: { heading: "Checking", label: "Conflicts and blocked" },
  merge: { heading: "Checking", label: "Waiting to merge" },
  you: { heading: "Waiting", label: "Waiting on you" },
  held: { heading: "Waiting", label: "Held changes" },
  start: { heading: "Waiting", label: "Waiting to start" },
  usage: { heading: "Waiting", label: "Usage limit" },
} as const satisfies Record<string, { heading: TimeHeading; label: string; note?: string }>;

export type TimePart = keyof typeof TIME_PARTS;
export const TIME_PART_IDS = Object.keys(TIME_PARTS) as TimePart[];

export const partLabel = (part: TimePart): string => TIME_PARTS[part].label;
/** Whether a period holds reviews from before and after their two halves were recorded apart. */
export const bothReviews = (parts: readonly { readonly part: TimePart; readonly ms: number }[]): boolean => {
  const has = (...ids: TimePart[]) => parts.some((p) => p.ms > 0 && ids.includes(p.part));
  return has("review") && has("reviewing", "fixing");
};
/** What a part's time also holds that its name doesn't say, among the other `parts` of its period. */
export const partNote = (part: TimePart, parts: Parameters<typeof bothReviews>[0]): string | undefined => {
  const p: { label: string; note?: string } = TIME_PARTS[part];
  return part === "review" && bothReviews(parts) ? `older time, ${p.note ?? ""}` : p.note;
};
/** The parts a legend names: a review is one part or two, whichever `has` time; runs not broken down only where there are any. */
export const legendParts = (has: (part: TimePart) => boolean): TimePart[] =>
  TIME_PART_IDS.filter((p) => (p === "review" || p === "unsplit" ? has(p) : p === "reviewing" || p === "fixing" ? has(p) || !has("review") : true));

/** Each kind's part. `null`: nothing ran, which no part counts. */
export const KIND_PART = {
  run: "overhead",
  "model.message": "thinking",
  "model.first_token": "thinking",
  "model.thinking": "thinking",
  "model.output": "thinking",
  "tool.bash": "commands",
  git: "commands",
  "tool.read": "files",
  "tool.edit": "files",
  "tool.web": "files",
  "tool.mcp": "files",
  "tool.other": "files",
  "tools.parallel": "files",
  "wait.retry.api": "overhead",
  "wait.retry.node": "overhead",
  compaction: "overhead",
  "runner.other": "overhead",
  "run.unsplit": "unsplit",
  "change.review": "review",
  "change.reviewing": "reviewing",
  "change.fixing": "fixing",
  "change.ci": "ci",
  "ci.check": "ci",
  "ci.queue": "ci",
  "change.blocked": "conflicts",
  "change.held": "held",
  "change.queue": "merge",
  // Every PR passes through this on its way in; one with a conflict goes on to `change.blocked`.
  "change.rebase": "merge",
  "change.merge": "merge",
  "wait.permission": "you",
  "wait.request": "you",
  "intake.route": "start",
  "queue.slot": "start",
  "queue.lease": "start",
  "queue.offline": "start",
  "run.queued": "start",
  "wake.debounce": "start",
  "wait.offline": "start",
  "run.startup": "start",
  "queue.usage": "usage",
  "park.usage": "usage",
  idle: null,
  gap: null,
} as const satisfies Record<SpanKind, TimePart | null>;

/** Where a kind a newer workspace records goes until this app knows it, so its time still counts. */
const CATEGORY_PART: Record<Category, TimePart | null> = {
  model: "thinking",
  tools: "files",
  machine: "overhead",
  queue: "start",
  human: "you",
  pipeline: "review",
  idle: null,
};

/** The part a span's time goes to; undefined when nothing ran. */
export const partOf = (kind: SpanKind, cat: Category): TimePart | undefined =>
  (Object.hasOwn(KIND_PART, kind) ? KIND_PART[kind] : CATEGORY_PART[cat]) ?? undefined;

/** These hold other steps' time and none of their own, so a list of a part's steps leaves them out. */
const ENVELOPES: readonly SpanKind[] = ["run", "model.message"];

/** The kinds whose steps make up a part, as a click on it lists them. */
export const partKinds = (part: TimePart): SpanKind[] =>
  (Object.keys(KIND_PART) as SpanKind[]).filter((k) => KIND_PART[k] === part && !ENVELOPES.includes(k));

export interface PartKind {
  readonly kind: SpanKind;
  readonly ms: number;
  readonly n: number;
}

export interface PartTotal {
  readonly part: TimePart;
  readonly ms: number;
  readonly kinds: readonly PartKind[];
}

/**
 * An answer's categories as parts, adding up to exactly the same time. Each category and each kind arrives rounded on
 * its own, so a category can differ from its kinds by a few ms: its largest part takes the difference.
 */
export function partTotals(cats: readonly { readonly cat: Category; readonly ms: number; readonly kinds?: readonly PartKind[] }[]): PartTotal[] {
  const all = new Map<TimePart, { ms: number; kinds: PartKind[] }>();
  for (const c of cats) {
    const rest = CATEGORY_PART[c.cat];
    if (rest === null) continue;
    const own = new Map<TimePart, { ms: number; kinds: PartKind[] }>();
    for (const k of c.kinds ?? []) {
      const part = partOf(k.kind, c.cat) ?? rest;
      const p = own.get(part) ?? { ms: 0, kinds: [] };
      own.set(part, p);
      p.ms += k.ms;
      p.kinds.push(k);
    }
    if (own.size === 0) own.set(rest, { ms: 0, kinds: [] });
    let off = c.ms - [...own.values()].reduce((n, p) => n + p.ms, 0);
    for (const p of [...own.values()].sort((a, b) => b.ms - a.ms)) {
      const take = Math.max(off, -p.ms);
      p.ms += take;
      off -= take;
    }
    for (const [part, p] of own) {
      const sum = all.get(part) ?? { ms: 0, kinds: [] };
      all.set(part, { ms: sum.ms + p.ms, kinds: [...sum.kinds, ...p.kinds] });
    }
  }
  return TIME_PART_IDS.flatMap((part) => {
    const p = all.get(part);
    return p === undefined ? [] : [{ part, ...p }];
  });
}

export interface HeadingTotal<T extends PartTotal = PartTotal> {
  readonly heading: TimeHeading;
  readonly ms: number;
  /** Longest first. */
  readonly parts: readonly T[];
}

/** The parts under their headings, each heading with its own total; a heading with no parts is left out. */
export const byHeading = <T extends PartTotal>(parts: readonly T[]): HeadingTotal<T>[] =>
  TIME_HEADINGS.flatMap((heading) => {
    const own = parts.filter((p) => TIME_PARTS[p.part].heading === heading).sort((a, b) => b.ms - a.ms);
    return own.length === 0 ? [] : [{ heading, ms: own.reduce((n, p) => n + p.ms, 0), parts: own }];
  });
