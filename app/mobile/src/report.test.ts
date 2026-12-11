// The phone's report geometry: which x labels draw (never two on top of each other, the newest always), where a
// finger lands, how end labels nudge apart or give way to the legend, a bar's rounded data end, and a range chip's slice.
import { describe, expect, it } from "vitest";
import { axisFromZero, axisUnit, barPath, endLabels, LABEL_PAD, lastPoints, nearestIndex, parseReportBlock, pointIn, shownLabels, sideways, stackGap, tipLeft, textWidth, valueExtent, type ReportChart } from "./report";

const TICK = 11;

/** Each shown label's drawn span, as Chart places it: centred on its point, held inside the plot's ends. */
const spans = (labels: readonly string[], shown: readonly number[], length: number, banded: boolean) =>
  shown.map((i) => {
    const n = labels.length;
    const step = n <= 1 ? length : banded ? length / n : length / (n - 1);
    const w = textWidth(labels[i] ?? "", TICK) + LABEL_PAD;
    const l = Math.max(-4, Math.min((banded ? i + 0.5 : i) * step - w / 2, length + 4 - w));
    return [l, l + w] as const;
  });

const weeks = ["Sep 21", "Sep 28", "Oct 5", "Oct 12", "Oct 19", "Oct 26", "Nov 2", "Nov 9", "Nov 16", "Nov 23", "Nov 30", "Dec 7"];

describe("shownLabels", () => {
  it("keeps every label when they fit", () => {
    expect(shownLabels(["Q1", "Q2", "Q3", "Q4"], 300, TICK, true)).toEqual([0, 1, 2, 3]);
  });

  it("thins crowded labels evenly so none overlap, the first held in at the plot's edge included", () => {
    for (const length of [180, 213, 260, 320]) {
      const shown = shownLabels(weeks, length, TICK, false);
      const at = spans(weeks, shown, length, false);
      for (let k = 1; k < at.length; k++) expect((at[k]?.[0] ?? 0) - (at[k - 1]?.[1] ?? 0)).toBeGreaterThanOrEqual(4);
      expect(shown[0]).toBe(0);
    }
  });

  it("always keeps the newest point's label", () => {
    for (const length of [60, 120, 213, 400]) expect(shownLabels(weeks, length, TICK, false).slice(-1)).toEqual([weeks.length - 1]);
  });

  it("keeps the last over the first when only one fits", () => {
    expect(shownLabels(["Monday", "Tuesday"], 50, TICK, false)).toEqual([1]);
  });
});

describe("nearestIndex", () => {
  it("snaps a finger to the nearest point of a line", () => {
    expect(nearestIndex(0, 5, 200, false)).toBe(0);
    expect(nearestIndex(49, 5, 200, false)).toBe(1);
    expect(nearestIndex(200, 5, 200, false)).toBe(4);
  });

  it("finds the band a finger is in for bars", () => {
    expect(nearestIndex(10, 4, 200, true)).toBe(0);
    expect(nearestIndex(199, 4, 200, true)).toBe(3);
  });

  it("is nothing well past either end", () => {
    expect(nearestIndex(-40, 5, 200, false)).toBeUndefined();
    expect(nearestIndex(240, 5, 200, false)).toBeUndefined();
  });
});

describe("endLabels", () => {
  it("leaves labels that already sit far enough apart where they are", () => {
    expect(endLabels([10, 40, 80], 16, 0, 200)).toEqual([10, 40, 80]);
  });

  it("nudges close labels apart to the pitch, in the order given, as the desktop's", () => {
    const ys = endLabels([80, 10, 74], 16, 0, 200) ?? [];
    expect(ys[1]).toBe(10);
    expect((ys[0] ?? 0) - (ys[2] ?? 0)).toBeCloseTo(16);
    expect(((ys[0] ?? 0) + (ys[2] ?? 0)) / 2).toBeCloseTo(77);
  });

  it("keeps nudged labels inside the plot", () => {
    const ys = endLabels([198, 199], 16, 4, 180) ?? [];
    expect(Math.max(...ys)).toBeLessThanOrEqual(180);
    expect(Math.abs((ys[0] ?? 0) - (ys[1] ?? 0))).toBeCloseTo(16);
  });

  it("gives way to the legend when they can't all fit", () => {
    expect(endLabels([10, 11, 12, 13], 16, 0, 40)).toBeUndefined();
  });
});

describe("barPath", () => {
  it("rounds only the data end of an upright bar", () => {
    expect(barPath(0, 0, 20, 100, 4, false)).toBe("M0,100V4Q0,0 4,0H16Q20,0 20,4V100Z");
  });

  it("rounds only the tip of a sideways bar", () => {
    expect(barPath(0, 0, 100, 20, 4, true)).toBe("M0,0H96Q100,0 100,4V16Q100,20 96,20H0Z");
  });

  it("draws nothing for a zero or negative size", () => {
    expect(barPath(0, 0, 20, 0, 4, false)).toBe("");
  });
});

describe("sideways bars with negative values", () => {
  const values = [120, -40, 75, -85];
  const tipW = textWidth("-85", 11) + 8;
  const o = { nameW: 90, gap: 8, tipW, tips: true, width: 320 };
  const { ticks, sx } = sideways(values, o);

  it("runs the axis through 0 and past the lowest value", () => {
    expect(ticks).toContain(0);
    expect(ticks[0]).toBeLessThanOrEqual(-85);
    expect(ticks[ticks.length - 1]).toBeGreaterThanOrEqual(120);
  });

  it("draws a negative bar left of 0, clear of the names, and every tick on screen", () => {
    for (const v of values.filter((x) => x < 0)) {
      expect(sx(v)).toBeLessThan(sx(0));
      expect(sx(v)).toBeGreaterThanOrEqual(o.nameW + o.gap);
      // The bar's path, drawn from its value to 0, is a real bar with its rounded end at the value.
      expect(barPath(sx(v), 0, sx(0) - sx(v), 20, 4, true, true)).toMatch(new RegExp(`^M${(Math.round(sx(0) * 10) / 10).toString()},`));
    }
    for (const t of ticks) {
      expect(sx(t)).toBeGreaterThanOrEqual(o.nameW + o.gap);
      expect(sx(t)).toBeLessThanOrEqual(o.width);
    }
  });

  it("puts each value past its bar's end, on its side of 0, inside the row and off the names", () => {
    for (const v of values) {
      const w = textWidth(String(v), 11);
      const l = tipLeft(v, sx(v), w);
      expect(l).toBeGreaterThanOrEqual(o.nameW + o.gap);
      expect(l + w).toBeLessThanOrEqual(o.width);
      if (v < 0) expect(l + w).toBeLessThan(sx(v));
      else expect(l).toBeGreaterThan(sx(v));
    }
  });

  it("leaves no room left of 0 when nothing is negative", () => {
    expect(sideways([10, 20], o).sx(0)).toBe(o.nameW + o.gap);
  });
});

describe("a tapped point", () => {
  it("stays while the points are the same", () => {
    expect(pointIn({ i: 3, n: 12 }, 12)).toBe(3);
  });

  it("is forgotten when a range chip changes how many points there are, even one still in range", () => {
    expect(pointIn({ i: 10, n: 12 }, 4)).toBeUndefined();
    expect(pointIn({ i: 2, n: 12 }, 4)).toBeUndefined();
  });

  it("is nothing out of range or unpicked", () => {
    expect(pointIn({ i: 4, n: 4 }, 4)).toBeUndefined();
    expect(pointIn(undefined, 4)).toBeUndefined();
  });
});

describe("stackGap", () => {
  it("leaves the full gap under a segment with room for it", () => {
    expect(stackGap(30, 2)).toBe(2);
  });

  it("keeps the gap under a thin segment's length, so it draws thinner instead of inside out", () => {
    expect(stackGap(1.5, 2)).toBe(0.75);
    expect(1.5 - stackGap(1.5, 2)).toBeGreaterThan(0);
  });

  it("is nothing for an empty segment", () => {
    expect(stackGap(0, 2)).toBe(0);
    expect(stackGap(-3, 2)).toBe(0);
  });
});

describe("a chart's data", () => {
  const parsed = parseReportBlock(
    "chart",
    JSON.stringify({ chart: "area", stacked: true, x: ["a", "b", "c", "d"], series: [{ name: "One", values: [1, 2, 3, 4] }, { name: "Two", values: [10, 20, 30, 40] }] }),
  );
  if (!parsed.ok || parsed.block.kind !== "chart") throw new Error("the shared validator refused a good chart");
  const chart: ReportChart = parsed.block;

  it("stacks to the axis's max", () => {
    expect(valueExtent(chart)).toEqual({ min: 0, max: 44 });
  });

  it("keeps the last points for a range chip", () => {
    const last = lastPoints(chart, 2);
    expect(last.x).toEqual(["c", "d"]);
    expect(last.series.map((s) => s.values)).toEqual([[3, 4], [30, 40]]);
  });
});

describe("the value axis", () => {
  const line = (values: number[]): ReportChart => {
    const parsed = parseReportBlock("chart", JSON.stringify({ chart: "line", x: values.map((_, i) => String(i)), series: [{ name: "p95", values }] }));
    if (!parsed.ok || parsed.block.kind !== "chart") throw new Error("the shared validator refused a good chart");
    return parsed.block;
  };

  it("lets a line whose values all sit high start above 0, as the desktop's", () => {
    const high = line([410, 420, 405, 430]);
    expect(valueExtent(high)).toEqual({ min: 405, max: 430 });
    expect(axisFromZero(high, valueExtent(high))).toBe(false);
  });

  it("starts a line near 0, and every bar or area, at 0", () => {
    const low = line([10, 40, 25]);
    expect(axisFromZero(low, valueExtent(low))).toBe(true);
    const bars: ReportChart = { ...line([410, 420]), chart: "bar" };
    expect(axisFromZero(bars, valueExtent(bars))).toBe(true);
  });

  it("prints a unit over the axis only when its ticks don't carry it", () => {
    expect(axisUnit("ms")).toBe("ms");
    expect(axisUnit("$")).toBeUndefined();
    expect(axisUnit("%")).toBeUndefined();
    expect(axisUnit(undefined)).toBeUndefined();
  });
});
