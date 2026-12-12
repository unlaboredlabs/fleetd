import { describe, expect, it } from "vitest";
import type { MetricsMerge } from "../../../shared/contracts";
import { metricsAnswer } from "./fixture";
import { columnsOf, fmtMs, routeTotal } from "./model";
import { bounds, buckets, direction, linePath, quantiles, timeAxis, trendOf, type Timing } from "./trend";

const projects = [{ machineId: "devbox", projectId: "shop", title: "Shop" }];
const now = "2026-10-19T13:00:00.000Z";
const answer = () => metricsAnswer({ now, projects, days: 105, compare: true });

describe("order to merge", () => {
  it("includes each change, not each order, retains recorded zero and breaks paths across unknown times", () => {
    const days = answer().days.slice(0, 3);
    const merge = (day: number, ms?: number): MetricsMerge => ({
      workstreamId: "W1", repo: "github.com/acme/shop", route: "train", touches: 0,
      mergedAt: `${days[day]?.day ?? ""}T10:00:00`, requestedBasis: "opened", ...(ms === undefined ? {} : { orderToMergedMs: ms }),
    });
    const rows = [merge(0, 0), merge(0, 5), merge(1), merge(2, 0)];
    const daily = buckets(columnsOf(days), rows);
    expect(daily[0]).toMatchObject({ medianMs: 2, p90Ms: 5, n: 2, fromOpened: 2 });
    expect(daily[1]).not.toHaveProperty("medianMs");
    expect(daily[2]).toMatchObject({ medianMs: 0, p90Ms: 0, n: 1 });
    expect(linePath(daily.map((b) => b.medianMs), (i) => i, (n) => n)).toBe("M0,2M2,0");
    expect(buckets(columnsOf(days, true), rows)[0]).toMatchObject({ medianMs: 0, p90Ms: 5, n: 3 });
    expect(quantiles([10, 9, 8, 7, 6, 5, 4, 3, 2, 1])).toEqual({ n: 10, medianMs: 5, p90Ms: 9 });
  });

  it("uses complete buckets on both sides, including weeks older than the newest rows", () => {
    const data = answer();
    const lead: Timing = data.tiles.orderToMerged;
    const columns = columnsOf(data.days);
    expect(columns).toHaveLength(15);
    expect(columns.reduce((n, c) => n + routeTotal(c.merged), 0)).toEqual(data.mergesTotal);
    expect(lead.trend?.[0]?.from).toEqual(columns[0]?.from);
    expect(lead.trend?.reduce((n, c) => n + c.n, 0)).toEqual(lead.n);
    expect(lead.previousTrend?.reduce((n, c) => n + c.n, 0)).toEqual(lead.previousN);
    const times = data.merges.flatMap((m) => m.orderToMergedMs === undefined ? [] : [m.orderToMergedMs]).sort((a, b) => a - b);
    expect(lead.p90Ms).toBe(times[Math.ceil(times.length * 0.9) - 1]);
    const first = lead.trend?.[0];
    data.merges = data.merges.slice(0, 3);
    data.truncated = true;
    expect(trendOf(data, columns)?.[0]).toEqual(first);
    delete lead.trend;
    expect(trendOf(data, columns)).toBeUndefined();
    delete data.truncated;
    expect(trendOf(data, columns)).toBeUndefined();
  });

  it("does not claim a direction when an older hub omits the prior timed count", () => {
    const lead = answer().tiles.orderToMerged;
    delete lead.previousN;
    delete lead.previousTrend;
    expect(direction({ ...lead, medianMs: 7_200_000, previousMedianMs: 3_600_000 })).toBe("1h last period · Sample size unknown");
  });

  it("keeps partial endpoints, whole units and days-long spikes without flattening the median", () => {
    const data = answer();
    const first = columnsOf(data.days)[0];
    if (!first) throw new Error("Missing week");
    const since = new Date(`${first.from}T12:31:00`).toISOString();
    const until = new Date(`${first.to}T23:05:00`).toISOString();
    expect(bounds(first, { since, until })).toEqual({ since, until, partial: true });
    const hour = 3_600_000;
    expect(fmtMs(59 * 60_000 + 59_000)).toBe("1h");
    expect(fmtMs(0)).toBe("0s");
    expect(fmtMs(542_000)).toBe("9m 2s");
    expect(fmtMs(24 * hour)).toBe("1d");
    expect(fmtMs(27 * hour)).toBe("1d 3h");
    expect(fmtMs(51 * hour)).toBe("2d 3h");
    expect(timeAxis(240 * hour, hour).fraction(hour)).toBeGreaterThan(0.04);
    expect(timeAxis(240 * hour, hour).fraction(240 * hour)).toBeLessThanOrEqual(1);
    expect(direction({ ...data.tiles.orderToMerged, medianMs: hour, previousMedianMs: hour * 2 })).toContain("1h faster");
    expect(direction({ ...data.tiles.orderToMerged, previousN: 1, medianMs: hour, previousMedianMs: 0 })).toContain("Too few to compare");
    expect(direction({ ...data.tiles.orderToMerged, n: 1, medianMs: hour, previousMedianMs: 0 })).toContain("Too few to compare");
    expect(direction({ ...data.tiles.orderToMerged, medianMs: hour, previousMedianMs: 0 })).toContain("1h slower");
    expect(direction({ ...data.tiles.orderToMerged, medianMs: hour + 10_000, previousMedianMs: hour })).toBe("10s slower than the previous period");
  });
});
