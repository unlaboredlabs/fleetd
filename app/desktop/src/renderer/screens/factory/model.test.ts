import { describe, expect, it } from "vitest";
import type { MetricsMerge } from "../../../shared/contracts";
import { metricsAnswer } from "./fixture";
import {
  ROUTES,
  ROUTE_FIELD,
  csvCell,
  mergesCsv,
  routeTotal,
} from "./model";

const merge = (over: Partial<MetricsMerge>): MetricsMerge => ({
  repo: "github.com/acme/storefront",
  route: "train",
  mergedAt: "2026-10-12T10:00:00.000Z",
  touches: 0,
  ...over,
});

describe("the merge list", () => {
  it("never copies a cell a spreadsheet would run as a formula: titles come from outside fleetd", () => {
    for (const bad of ["=HYPERLINK(\"http://x\")", "+1+1", "-2+3", "@SUM(A1)", "\tcmd", "\rcmd"]) {
      expect(csvCell(bad).replace(/^"/u, "").startsWith("'"), JSON.stringify(bad)).toBe(true);
    }
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("\rcmd")).toBe('"\'\rcmd"');
    // Plain text, and numbers (counts, minutes), stay as they are.
    expect(csvCell("Fix -- the docs")).toBe("Fix -- the docs");
    expect(csvCell(-3)).toBe("-3");
    const row = mergesCsv([merge({ prNumber: 9, title: "=cmd|' /C calc'!A0" })]).trim().split("\n")[1] ?? "";
    expect(row).toContain(",'=cmd|' /C calc'!A0,");
  });

  it("copies as CSV, quoting what needs it", () => {
    const csv = mergesCsv([merge({ prNumber: 7, title: 'Say "hi", then go', orderToMergedMs: 90 * 60_000 })]);
    const [head, row] = csv.trim().split("\n");
    expect(head?.split(",")[0]).toBe("merged_at");
    expect(row).toContain('"Say ""hi"", then go"');
    expect(row).toContain(",90,");
  });
});

describe("the fixture's answer", () => {
  const projects = [
    { machineId: "devbox", projectId: "p1", title: "storefront" },
    { machineId: "buildbox", projectId: "p2", title: "billing" },
  ];
  const now = "2026-10-19T09:03:00.000Z";

  it("adds up: the days, the tiles and the list agree", () => {
    const out = metricsAnswer({ now, projects });
    expect(out.days).toHaveLength(30);
    const fromDays = out.days.reduce((n, d) => n + routeTotal(d.merged), 0);
    expect(fromDays).toBe(out.tiles.merged.n);
    expect(out.merges).toHaveLength(out.mergesTotal);
    for (const r of ROUTES) expect(out.merges.filter((m) => m.route === r)).toHaveLength(out.tiles.merged.byRoute[ROUTE_FIELD[r]]);
    expect(out.repos).toHaveLength(2);
    expect(out.tiles.merged.spark.length).toBeLessThanOrEqual(12);
  });
});
