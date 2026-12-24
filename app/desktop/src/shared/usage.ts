// What the Usage page draws from `workspace_usage`: the period's columns (a day each, a week each past a month), the
// figures as the page writes them, and the changes against the period before. Pure, so the phone reads the same.
import type { KnownAiCompany, WorkspaceUsageCounts, WorkspaceUsageDay, WorkspaceUsageModel, WorkspaceUsageOutput, WorkspaceUsageTokens } from "./contracts";

export const PERIODS = [7, 30, 90] as const;
export type Period = (typeof PERIODS)[number];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** "1,284": a count in full, grouped. */
export const count = (n: number): string => Math.round(n).toLocaleString("en-US");

/** Agent or computer time: "42m", "6.5h", "412h". */
export const hours = (ms: number): string => {
  if (ms <= 0) return "0h";
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / MIN))}m`;
  const h = ms / HOUR;
  return h < 10 ? `${h.toFixed(1).replace(/\.0$/u, "")}h` : `${count(h)}h`;
};

/** A wait: "48m", "3h 10m", "2d 4h". */
export const wait = (ms: number): string => {
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / MIN))}m`;
  if (ms < DAY) {
    const m = Math.round(ms / MIN);
    const h = Math.floor(m / 60);
    return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
  }
  const h = Math.round(ms / HOUR);
  return h % 24 === 0 ? `${h / 24}d` : `${Math.floor(h / 24)}d ${h % 24}h`;
};

/** "$1,240" or "€86.50": cents in the team's currency, whole once it is past a hundred. */
export const money = (cents: number, currency: string): string => {
  const whole = Math.abs(cents) >= 10_000;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: whole ? 0 : 2, minimumFractionDigits: whole ? 0 : 2 }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(whole ? 0 : 2)} ${currency}`;
  }
};

/** Review USD amount: "$1.42", "<$0.01", "$0.00", prefixed with "~" when estimated from token counts. */
export const usd = (amount: number, estimated = false): string => {
  const prefix = estimated ? "~" : "";
  if (amount > 0 && amount < 0.005) return `${prefix}<$0.01`;
  return `${prefix}${money(Math.round(amount * 100), "USD")}`;
};

/** Compact token count: "840", "12.4k", "1.4M", "28.4B". */
export const tokens = (n: number): string => {
  if (n < 1_000) return count(n);
  if (n < 1_000_000) return `${(n / 1_000).toFixed(n < 100_000 ? 1 : 0).replace(/\.0$/u, "")}k`;
  if (n < 999_500_000) return `${(n / 1_000_000).toFixed(n < 100_000_000 ? 1 : 0).replace(/\.0$/u, "")}M`;
  return `${(n / 1_000_000_000).toFixed(n < 100_000_000_000 ? 1 : 0).replace(/\.0$/u, "")}B`;
};

/** A dollar axis' tick: "$0", "$250", "$1.5k". */
export const usdTick = (n: number): string => (n < 1_000 ? `$${n < 1 && n > 0 ? n.toFixed(2) : String(Math.round(n * 100) / 100)}` : `$${(n / 1_000).toFixed(1).replace(/\.0$/u, "")}k`);

/** All four kinds of token together. */
export const allTokens = (t: Pick<WorkspaceUsageTokens, "inputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "outputTokens"> | undefined): number =>
  t === undefined ? 0 : t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens + t.outputTokens;

/** "58%", "<1%": its part of the whole; empty for none of it. */
export const part = (v: number, whole: number): string => (v <= 0 || whole <= 0 ? "" : v / whole < 0.01 ? "<1%" : `${String(Math.round((v / whole) * 100))}%`);

export type Better = "up" | "down" | "none";

export interface Change {
  /** "↑ 12%", "↓ 40m", or for a count that was small before, "up from 3". */
  readonly text: string;
  /** By the direction and which way is better: never colour alone, the arrow says it too. */
  readonly tone: "success" | "danger" | "quiet";
  /** The text is the two counts, not a share: "in the 30 days before" follows it, not "against". */
  readonly plain?: true;
}

/** Below this many before, a count's change is said as the two counts: 1 to 133 is not "↑ 13200%". */
const FEW = 10;

/**
 * The change against the period before, as a share for a time spent, as a time for a wait, and for a count as a share
 * or, when the count before was under ten, as the count it rose or fell from. Absent when there is nothing to compare
 * with: a time with nothing before (a new workspace), or a count that was and is none.
 */
export const change = (now: number | undefined, before: number | undefined, better: Better, as: "count" | "share" | "wait" = "share"): Change | undefined => {
  if (now === undefined || before === undefined) return undefined;
  const d = now - before;
  const tone = better === "none" || d === 0 ? "quiet" : d > 0 === (better === "up") ? "success" : "danger";
  if (as === "count" && before < FEW) {
    if (now === 0 && before === 0) return undefined;
    return { text: d === 0 ? `same as ${count(before)}` : `${d > 0 ? "up" : "down"} from ${before === 0 ? "none" : count(before)}`, tone, plain: true };
  }
  if (before <= 0) return undefined;
  const still = as === "wait" ? Math.abs(d) < MIN : Math.abs(d) / before < 0.005;
  if (still) return { text: "→ same", tone: "quiet" };
  const size = as === "wait" ? wait(Math.abs(d)) : `${Math.round((Math.abs(d) / before) * 100)}%`;
  return { text: `${d > 0 ? "↑" : "↓"} ${size}`, tone };
};

/** "↑ 12% against the 30 days before", "up from 1 in the 30 days before". */
export const against = (c: Change, days: Period): string => `${c.text} ${c.plain === true ? "in" : "against"} ${before(days)}`;

/** A column of the charts: one day, or one week of days from the period's first. */
export interface Column {
  readonly from: string;
  readonly to: string;
  /** "Nov 26", or "Nov 20 to Nov 26" for a week. */
  readonly label: string;
  readonly orders: number;
  readonly merged: number;
  readonly failed: number;
  readonly agentMs: number;
  readonly spendCents?: number;
  readonly tokens: number;
  readonly valueUsd: number;
  /** Each model's part of the column, by its id. */
  readonly models: ReadonlyMap<string, { readonly tokens: number; readonly valueUsd: number }>;
}

/** Past a month, a column is a week: 13 of them for 90 days, rather than 90 slivers. */
export const WEEKLY_OVER = 31;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-11-26" → "Nov 26". */
export const dayLabel = (date: string): string => {
  const [, m, d] = date.split("-").map(Number);
  return `${MONTHS[(m ?? 1) - 1] ?? ""} ${d ?? ""}`;
};

const modelsIn = (days: readonly WorkspaceUsageDay[]): Column["models"] => {
  const out = new Map<string, { tokens: number; valueUsd: number }>();
  for (const m of days.flatMap((d) => d.models ?? [])) {
    const had = out.get(m.model);
    if (had === undefined) out.set(m.model, { tokens: m.tokens, valueUsd: m.valueUsd });
    else {
      had.tokens += m.tokens;
      had.valueUsd += m.valueUsd;
    }
  }
  return out;
};

export const columnsOf = (days: readonly WorkspaceUsageDay[]): Column[] => {
  const size = days.length > WEEKLY_OVER ? 7 : 1;
  const out: Column[] = [];
  for (let i = 0; i < days.length; i += size) {
    const chunk = days.slice(i, i + size);
    const first = chunk[0];
    const last = chunk.at(-1);
    if (first === undefined || last === undefined) continue;
    const spend = chunk.some((d) => d.spendCents !== undefined) ? chunk.reduce((a, d) => a + (d.spendCents ?? 0), 0) : undefined;
    out.push({
      from: first.date,
      to: last.date,
      label: size === 1 ? dayLabel(first.date) : `${dayLabel(first.date)} to ${dayLabel(last.date)}`,
      orders: chunk.reduce((a, d) => a + d.orders, 0),
      merged: chunk.reduce((a, d) => a + d.merged, 0),
      failed: chunk.reduce((a, d) => a + d.failed, 0),
      agentMs: chunk.reduce((a, d) => a + d.agentMs, 0),
      ...(spend === undefined ? {} : { spendCents: spend }),
      tokens: chunk.reduce((a, d) => a + allTokens(d.tokens), 0),
      valueUsd: chunk.reduce((a, d) => a + (d.tokens?.valueUsd ?? 0), 0),
      models: modelsIn(chunk),
    });
  }
  return out;
};

/** The ticks of an axis from 0: 1, 2 or 5 × 10ⁿ apart, the last at or over max; `unit` the smallest step. */
export const ticks = (max: number, unit = 1): number[] => {
  const top = Math.max(max, unit);
  const raw = top / 4;
  const mag = 10 ** Math.floor(Math.log10(raw / unit));
  const step = Math.max(unit, [1, 2, 5, 10].map((k) => k * mag * unit).find((s) => s >= raw) ?? 10 * mag * unit);
  const out: number[] = [];
  for (let t = 0; t < top + step - 1e-9; t += step) out.push(t);
  return out;
};

// ---- the models a chart tells apart -----------------------------------------------------------------------------------

/** How many models a chart shows by name; the rest are one "Other models". */
const NAMED = 6;
/** The colours each company's models have (tokens.css, --model-<company>-<n>). */
type Hue = KnownAiCompany | "none";
const HUES: Readonly<Record<Hue, number>> = { claude: 3, openai: 3, google: 3, xai: 1, none: 1 };
const ORDER = Object.keys(HUES) as readonly Hue[];

const hueOf = (m: WorkspaceUsageModel): Hue => ORDER.find((x) => x === m.company) ?? "none";

/** A chart's series: one model, or every other one together. */
export interface ModelSeries {
  /** Its colour, "claude-1"; "other" for the rest together. */
  readonly slot: string;
  readonly label: string;
  /** The models in it, by id. */
  readonly models: readonly string[];
}

/**
 * The series of the period's models, in the order they stack: a company's side by side, and the smaller models together
 * last. A model keeps the colour it had in `held` (the periods seen before), so switching the period repaints none;
 * its company's hue says whose it is. What counts is its part of the value or of the tokens, whichever is larger, so a
 * model without a known price has its place too. `held` is changed.
 */
export const seriesOf = (models: readonly WorkspaceUsageModel[], held: Map<string, string>): ModelSeries[] => {
  const value = models.reduce((a, m) => a + m.tokens.valueUsd, 0);
  const tokens = models.reduce((a, m) => a + allTokens(m.tokens), 0);
  const weight = (m: WorkspaceUsageModel) => Math.max(value > 0 ? m.tokens.valueUsd / value : 0, tokens > 0 ? allTokens(m.tokens) / tokens : 0);
  const named: WorkspaceUsageModel[] = [];
  // Not toSorted: Hermes, which runs the phone, has none.
  for (const m of [...models].sort((a, b) => weight(b) - weight(a))) {
    const of = hueOf(m);
    if (named.length < NAMED && named.filter((x) => hueOf(x) === of).length < HUES[of]) named.push(m);
  }
  const taken = new Set<string>();
  for (const m of named) {
    const had = held.get(m.model);
    if (had !== undefined && !taken.has(had)) taken.add(had);
    else held.delete(m.model);
  }
  for (const m of named) {
    if (held.has(m.model)) continue;
    const of = hueOf(m);
    const free = Array.from({ length: HUES[of] }, (_, i) => `${of}-${String(i + 1)}`).find((x) => !taken.has(x)) ?? `${of}-1`;
    held.set(m.model, free);
    taken.add(free);
  }
  const at = (slot: string) => ORDER.findIndex((x) => slot.startsWith(`${x}-`)) * 10 + Number(slot.at(-1));
  const out: ModelSeries[] = named.map((m) => ({ slot: held.get(m.model) ?? "other", label: m.modelName, models: [m.model] })).sort((a, b) => at(a.slot) - at(b.slot));
  const rest = models.filter((m) => !named.includes(m));
  if (rest.length === 1 && rest[0] !== undefined) out.push({ slot: "other", label: rest[0].modelName, models: [rest[0].model] });
  else if (rest.length > 1) out.push({ slot: "other", label: "Other models", models: rest.map((m) => m.model) });
  return out;
};

/** Whether the answer is a fleetd cloud team's, with time on fleetd's computers and what it cost. */
export const onCloud = (u: Pick<WorkspaceUsageOutput, "total" | "currency">): boolean => u.currency !== undefined && u.total.spendCents !== undefined;

/** Its share of the largest, 0 to 1, for a row's bar. */
export const share = (v: number, max: number): number => (max <= 0 ? 0 : Math.min(1, Math.max(0, v / max)));

/**
 * A row with nothing in the period: listed quiet, after those that did something. On the cloud, time on fleetd's
 * computers counts too: the "No one" row often holds only that, the leads' own boxes.
 */
export const idle = (c: WorkspaceUsageCounts): boolean =>
  c.messages + c.orders + c.agents + c.agentMs + c.merged + c.approvals + c.failed + (c.computerMs ?? 0) + (c.spendCents ?? 0) + (c.tokens?.runs ?? 0) === 0;

/** "the 30 days before". */
export const before = (days: Period): string => `the ${days} days before`;
