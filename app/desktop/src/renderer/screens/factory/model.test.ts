import { describe, expect, it } from "vitest";
import type { MetricsMerge } from "../../../shared/contracts";
import {
  csvCell,
  mergesCsv,
  orderName,
  sortMerges,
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

  it("names, sorts and copies a merge's order by its title, the board's where the workspace sends none", () => {
    const board = (id: string) => (id === "W7" ? "Audit the invoices" : undefined);
    const merges = [
      merge({ prNumber: 1, workstreamId: "W30", workstreamTitle: "Zip the exports" }),
      merge({ prNumber: 2 }),
      merge({ prNumber: 3, workstreamId: "W7" }),
      merge({ prNumber: 4, workstreamId: "W90", workstreamTitle: "Fix the currency cache" }),
    ];
    expect(merges.map((m) => orderName(m, board))).toEqual(["Zip the exports", undefined, "Audit the invoices", "Fix the currency cache"]);
    expect(sortMerges(merges, { key: "order", desc: false }, board).map((m) => m.prNumber)).toEqual([3, 4, 1, 2]);
    expect(sortMerges(merges, { key: "order", desc: true }, board).map((m) => m.prNumber)).toEqual([1, 4, 3, 2]);
    const csv = mergesCsv(merges, board);
    expect(csv).toContain(",Zip the exports,");
    expect(csv).toContain(",Audit the invoices,");
    expect(csv).not.toMatch(/W\d/u);
  });
});
