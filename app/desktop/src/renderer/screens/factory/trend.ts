// Calendar buckets are anchored to the start of each period. Never pool percentiles or treat a clipped
// detail list as a sample: the omitted changes are precisely the older part of the trend.
import type { MetricsGetOutput, MetricsMerge, OrderToMergedTile } from "../../../shared/contracts";
import { fmtMs, localDay, niceTicks, type Column } from "./model.ts";

export interface Bucket {
  from: string;
  to: string;
  n: number;
  fromOpened: number;
  medianMs?: number;
  p90Ms?: number;
}

export type Timing = OrderToMergedTile & {
  trend?: Bucket[];
  previousTrend?: Bucket[];
  previousN?: number;
  previousP90Ms?: number;
  previousFromOpened?: number;
};

/** As in metrics_get, median truncates the mean of the middle pair; p90 uses nearest rank. */
export function quantiles(values: readonly number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const n = sorted.length;
  const low = sorted[Math.floor((n - 1) / 2)];
  const high = sorted[Math.floor(n / 2)];
  const p90Ms = sorted[Math.ceil(n * 0.9) - 1];
  return low === undefined || high === undefined || p90Ms === undefined ? { n } : { n, medianMs: Math.trunc((low + high) / 2), p90Ms };
}

export function buckets(columns: readonly Column[], merges: readonly MetricsMerge[], dayOf = localDay): Bucket[] {
  const groups = columns.map(() => ({ times: [] as number[], fromOpened: 0 }));
  const indices = new Map(columns.map((c, i) => [c.from, i]));
  for (const m of merges) {
    if (m.orderToMergedMs === undefined) continue;
    const day = dayOf(m.mergedAt);
    const i = indices.get(day) ?? columns.findIndex((c) => day >= c.from && day <= c.to);
    const group = groups[i];
    if (group === undefined) continue;
    group.times.push(m.orderToMergedMs);
    if (m.requestedBasis === "opened") group.fromOpened++;
  }
  return columns.map(({ from, to }, i) => {
    const group = groups[i];
    return { from, to, fromOpened: group?.fromOpened ?? 0, ...quantiles(group?.times ?? []) };
  });
}

export function trendOf(data: MetricsGetOutput, columns: readonly Column[]) {
  const lead: Timing = data.tiles.orderToMerged;
  if (lead.trend !== undefined) return lead.trend;
  if (data.truncated || data.merges.length !== data.mergesTotal || data.merges.length !== data.tiles.merged.n) return undefined;
  const trend = buckets(columns, data.merges);
  return trend.reduce((n, b) => n + b.n, 0) === lead.n ? trend : undefined;
}

export const bounds = (c: Pick<Column, "from" | "to">, data: Pick<MetricsGetOutput, "since" | "until">) => {
  const start = new Date(`${c.from}T00:00:00`);
  const end = new Date(`${c.to}T00:00:00`);
  end.setDate(end.getDate() + 1);
  const since = Math.max(start.getTime(), Date.parse(data.since));
  const until = Math.min(end.getTime(), Date.parse(data.until));
  return { since: new Date(since).toISOString(), until: new Date(until).toISOString(), partial: since > start.getTime() || until < end.getTime() };
};

export function direction(lead: Timing) {
  const { medianMs, previousMedianMs: was } = lead;
  if (medianMs === undefined) return "No recorded order times";
  if (was === undefined) return "No prior median";
  if (lead.n < 2 || (lead.previousN !== undefined && lead.previousN < 2)) return `Too few to compare · ${fmtMs(was)} last period`;
  if (medianMs === was) return "Same as the previous period";
  const change = `${fmtMs(Math.abs(medianMs - was))} ${medianMs < was ? "faster" : "slower"}`;
  return fmtMs(medianMs) === fmtMs(was) ? `${change} than the previous period` : `${change} · ${fmtMs(was)} last period`;
}

const minute = 60_000;
const hour = minute * 60;
const day = hour * 24;

/** Whole time units. Compress only very wide ranges, with a named scale that still has a real zero. */
export function timeAxis(max: number, typical: number) {
  const root = typical > 0 && max > 16 * typical;
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000,
    minute, 2 * minute, 5 * minute, 10 * minute, 15 * minute, 30 * minute, hour, 2 * hour, 3 * hour, 6 * hour, 12 * hour]
    .find((v) => v * 5 >= max);
  const linear = step === undefined ? niceTicks(max, day) : Array.from({ length: Math.max(1, Math.ceil(max / step)) + 1 }, (_, i) => i * step);
  const top = linear.at(-1) ?? 1;
  const ticks = root ? [0, 1, 2, 3, 4].map((x) => Math.round(top * (x / 4) ** 2)) : linear;
  return { ticks, root, fraction: (ms: number) => root ? Math.sqrt(ms / top) : ms / top };
}

/** Undefined lifts the pen. Isolated observations get their own point, never a line through a gap. */
export function linePath(values: readonly (number | undefined)[], x: (i: number) => number, y: (v: number) => number) {
  return values.map((v, i) => v === undefined ? "" : `${values[i - 1] === undefined ? "M" : "L"}${x(i)},${y(v)}`).join("");
}
