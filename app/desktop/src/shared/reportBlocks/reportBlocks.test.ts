import { describe, expect, it } from "vitest";
import {
  compactNumber,
  dateAxis,
  formatDelta,
  formatTick,
  formatValue,
  layoutDiagram,
  niceTicks,
  parseReportBlock,
  rangeChips,
  reportBlockWarnings,
  reportFences,
  type ReportDiagram,
} from ".";

const parse = (kind: Parameters<typeof parseReportBlock>[0], spec: unknown) => parseReportBlock(kind, JSON.stringify(spec));

describe("report block validation", () => {
  it("normalizes a good chart and keeps the chat chart's fields", () => {
    const got = parse("chart", { chart: "bar", title: "Merged", x: ["Claude", "Gemini"], series: [{ name: "PRs", values: [101, 125] }] });
    expect(got).toEqual({
      ok: true,
      block: {
        kind: "chart",
        chart: "bar",
        title: "Merged",
        x: ["Claude", "Gemini"],
        series: [{ name: "PRs", values: [101, 125] }],
        stacked: false,
        horizontal: false,
      },
    });
  });

  it("degrades a chart whose series is short to its data as a table, with what was wrong", () => {
    const got = parse("chart", { title: "WAU", x: ["Mon", "Tue", "Wed"], series: [{ name: "Web", values: [1, 2] }] });
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.note).toBe('series "Web" has 2 values for 3 x labels');
    expect(got.title).toBe("WAU");
    expect(got.table).toEqual({
      columns: ["", "Web"],
      rows: [
        ["Mon", "1"],
        ["Tue", "2"],
        ["Wed", ""],
      ],
    });
  });

  it("refuses what would draw wrong rather than drawing it", () => {
    const why = (kind: Parameters<typeof parseReportBlock>[0], spec: unknown) => {
      const got = parse(kind, spec);
      return got.ok ? "ok" : got.note;
    };
    const x = ["a", "b"];
    expect(why("chart", { chart: "pie", x, series: [{ name: "s", values: [1, 2] }] })).toBe('chart is line, area or bar, not "pie"');
    expect(why("chart", { chart: "line", stacked: true, x, series: [{ name: "s", values: [1, 2] }] })).toBe("stacked is for bar and area charts");
    expect(why("chart", { x, series: [{ name: "s", values: [1, "2"] }] })).toBe('series "s" value 2 should be a number, not "2"');
    expect(why("chart", { x, series: [1, 2, 3, 4, 5, 6].map((i) => ({ name: String(i), values: [1, 2] })) })).toContain("at most 5 series");
    expect(why("chart", { x, series: [{ name: "s", values: [1, 2] }], colors: ["red"] })).toContain('no field "colors"');
    expect(why("heatmap", { rows: ["Mon"], columns: ["1", "2"], values: [[1]] })).toBe('values row 1 ("Mon") has 1 values for 2 columns');
    expect(why("diagram", { nodes: [{ id: "a" }], edges: [{ from: "a", to: "b" }] })).toBe('an edge ends at "b", which is no node\'s id');
    expect(why("checks", [{ label: "Lint", status: "ok" }])).toBe('"Lint" status is pass, fail or warn, not "ok"');
    expect(why("stats", [{ label: "Rows" }])).toBe("Rows's value is missing");
  });

  it("tells where JSON that doesn't parse broke, with no table", () => {
    const got = parseReportBlock("stats", '[\n  {"label": "Rows", "value": "150,000"},\n  {"label": oops}\n]');
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.note).toMatch(/^the JSON doesn't parse/);
    expect(got.table).toBeUndefined();
  });

  it("reads a stat's delta direction and whether it is good news", () => {
    const got = parse("stats", [
      { label: "WAU", value: "48.2K", delta: "+2.1%" },
      { label: "Latency", value: "182 ms", delta: "-12 ms", good: "down" },
      { label: "Conversion", value: "3.4%", delta: -0.2 },
      { label: "Rows", value: 150000 },
    ]);
    expect(got.ok).toBe(true);
    if (!got.ok || got.block.kind !== "stats") return;
    expect(got.block.tiles.map((t) => t.delta)).toEqual([
      { text: "+2.1%", direction: "up", tone: "good" },
      { text: "−12 ms", direction: "down", tone: "good" },
      { text: "−0.2", direction: "down", tone: "bad" },
      undefined,
    ]);
    expect(got.block.tiles[3]?.value).toBe("150,000");
  });

  it("gives a diagram's nodes the groups they name, in order", () => {
    const got = parse("diagram", { nodes: [{ id: "a", group: "Training" }, { id: "b", group: "Serving" }, "c"], edges: [{ from: "a", to: "b" }] });
    expect(got.ok).toBe(true);
    if (!got.ok || got.block.kind !== "diagram") return;
    expect(got.block.groups).toEqual([
      { id: "Training", label: "Training" },
      { id: "Serving", label: "Serving" },
    ]);
  });
});

describe("a report's blocks", () => {
  const report = [
    "# Report",
    "```chart",
    '{"x": ["a"], "series": [{"name": "s", "values": [1]}]}',
    "```",
    "",
    "````md",
    "```checks",
    "[]",
    "```",
    "````",
    "",
    "~~~heatmap",
    '{"rows": ["r"], "columns": ["c"], "values": [[1, 2]]}',
    "~~~",
    "```python",
    "print(1)",
    "```",
  ].join("\n");

  it("finds only top-level fences whose language is a kind", () => {
    expect(reportFences(report).map((f) => [f.kind, f.line])).toEqual([
      ["chart", 2],
      ["heatmap", 12],
    ]);
  });

  it("warns the publisher about each bad block by its line", () => {
    expect(reportBlockWarnings(report)).toEqual(['The heatmap block at line 12 shows as a plain table: values row 1 ("r") has 2 values for 1 columns.']);
  });
});

describe("numbers and dates", () => {
  it("formats values short, with their unit where it belongs", () => {
    expect([9800, 48_200, 13_500_000, 1_000_000, 3.4, 0.25].map((v) => compactNumber(v))).toEqual(["9,800", "48.2K", "13.5M", "1M", "3.4", "0.25"]);
    expect(formatValue(72, "%")).toBe("72%");
    expect(formatValue(182, "ms")).toBe("182 ms");
    expect(formatValue(4200, "$")).toBe("$4,200");
    expect(formatDelta(-12, "ms")).toBe("−12 ms");
  });

  it("puts every tick of an axis in its largest tick's scale", () => {
    expect([0, 2500, 5000, 7500, 10_000].map((t) => formatTick(t, undefined, 10_000))).toEqual(["0", "2.5K", "5K", "7.5K", "10K"]);
    expect([0, 0.5e6, 1e6].map((t) => formatTick(t, "$", 1e6))).toEqual(["$0", "$0.5M", "$1M"]);
    expect([0, 100, 200].map((t) => formatTick(t, "%", 200))).toEqual(["0%", "100%", "200%"]);
  });

  it("keeps 0 on a bar's axis when every value is negative, so each bar grows from it", () => {
    expect(niceTicks(-40, -10)).toEqual([-40, -30, -20, -10, 0]);
    expect(niceTicks(10, 40)[0]).toBe(0);
    expect(niceTicks(52, 60, 4, false)[0]).toBeGreaterThan(0);
  });

  it("offers range chips for weekly dates, the last one every point", () => {
    const weeks = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 8, 21 + 7 * i)).toISOString().slice(0, 10));
    const axis = dateAxis(weeks);
    expect(axis?.short[0]).toBe("Sep 21");
    expect(rangeChips(axis).map((c) => c.label)).toEqual(["4W", "8W", "12W"]);
    expect(rangeChips(dateAxis(["Mon", "Tue"]))).toEqual([]);
  });
});

describe("diagram layout", () => {
  const diagram: ReportDiagram = {
    kind: "diagram",
    groups: [
      { id: "t", label: "Training" },
      { id: "s", label: "Serving" },
    ],
    nodes: [
      { id: "src", label: "Sources", group: "t", highlight: false },
      { id: "w", label: "Weights", group: "t", highlight: false },
      { id: "app", label: "Web app", group: "s", highlight: false },
      { id: "eng", label: "Engine", group: "s", highlight: true },
      { id: "model", label: "Model", group: "s", highlight: false },
    ],
    edges: [
      { from: "src", to: "w" },
      { from: "w", to: "model", label: "deploy" },
      { from: "app", to: "eng" },
      { from: "eng", to: "model", label: "writes" },
      { from: "model", to: "eng" },
    ],
  };
  const sizes = { nodeSize: () => ({ w: 120, h: 44 }), labelSize: (t: string) => ({ w: t.length * 7, h: 16 }) };

  it("lays flows out left to right without overlapping boxes, a hand-off between bands running straight down", () => {
    const got = layoutDiagram(diagram, { direction: "right", ...sizes });
    const at = new Map(got.nodes.map((n) => [n.node.id, n]));
    for (const a of got.nodes) {
      for (const b of got.nodes) {
        if (a === b) continue;
        expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
      }
    }
    expect((at.get("app")?.x ?? 0) < (at.get("eng")?.x ?? 0)).toBe(true);
    expect((at.get("eng")?.x ?? 0) < (at.get("model")?.x ?? 0)).toBe(true);
    expect(at.get("model")?.x).toBe(at.get("w")?.x);
    expect((at.get("w")?.y ?? 0) < (at.get("model")?.y ?? 0)).toBe(true);
    expect(got.groups.map((g) => g.group.label)).toEqual(["Training", "Serving"]);
    expect(got.edges).toHaveLength(5);
  });

  it("stacks ranks top to bottom when asked, still without overlaps", () => {
    const got = layoutDiagram(diagram, { direction: "down", ...sizes });
    const at = new Map(got.nodes.map((n) => [n.node.id, n]));
    expect((at.get("app")?.y ?? 0) < (at.get("eng")?.y ?? 0)).toBe(true);
    expect(got.width).toBeLessThan(layoutDiagram(diagram, { direction: "right", ...sizes }).width);
  });

  // A detour is drawn of straight runs with rounded corners: the points its path names trace it.
  const runs = (path: string) => {
    const pts = [...path.matchAll(/(-?[\d.]+),(-?[\d.]+)/gu)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
    return pts.slice(1).map((q, i) => [pts[i] ?? q, q] as const);
  };
  const through = (p: { x: number; y: number }, q: { x: number; y: number }, b: { x: number; y: number; w: number; h: number }) =>
    Math.max(p.x, q.x) > b.x + 2 && Math.min(p.x, q.x) < b.x + b.w - 2 && Math.max(p.y, q.y) > b.y + 2 && Math.min(p.y, q.y) < b.y + b.h - 2;
  const node = (id: string, group?: string) => ({ id, label: id, highlight: false, ...(group === undefined ? {} : { group }) });

  it("routes an edge that skips a rank around every box, the ones beside its ends included", () => {
    const skips: ReportDiagram[] = [
      {
        kind: "diagram",
        groups: [],
        nodes: ["a", "b", "c"].map((id) => node(id)),
        edges: [
          { from: "a", to: "b" },
          { from: "b", to: "c" },
          { from: "a", to: "c", label: "direct" },
        ],
      },
      // A second source shares the first one's column (or row, going down).
      {
        kind: "diagram",
        groups: [],
        nodes: ["data", "logs", "train", "eval"].map((id) => node(id)),
        edges: [
          { from: "data", to: "train" },
          { from: "logs", to: "train" },
          { from: "train", to: "eval" },
          { from: "data", to: "eval", label: "skip" },
        ],
      },
      // A band below the skip.
      {
        kind: "diagram",
        groups: [
          { id: "t", label: "Training" },
          { id: "s", label: "Serving" },
        ],
        nodes: [node("data", "t"), node("train", "t"), node("eval", "t"), node("api", "s"), node("model", "s"), node("cache", "s")],
        edges: [
          { from: "data", to: "train" },
          { from: "train", to: "eval" },
          { from: "data", to: "eval", label: "direct" },
          { from: "api", to: "model" },
          { from: "model", to: "cache" },
        ],
      },
    ];
    for (const skip of skips) {
      for (const direction of ["right", "down"] as const) {
        const got = layoutDiagram(skip, { direction, ...sizes });
        const detours = got.edges.filter((e) => e.path.includes("Q"));
        expect(detours).toHaveLength(1);
        for (const e of detours) {
          for (const [p, q] of runs(e.path)) {
            for (const b of got.nodes) expect(through(p, q, b), `${direction}: ${e.edge.from}→${e.edge.to} runs through ${b.node.id}`).toBe(false);
            // Nor through a band's label, at the band's top left.
            for (const g of got.groups) expect(through(p, q, { x: 0, y: g.labelY, w: 80, h: g.y - g.labelY })).toBe(false);
          }
          const label = e.label;
          expect(label !== undefined && label.x + label.w / 2 <= got.width + 0.5 && label.y + label.h / 2 <= got.height + 0.5).toBe(true);
          if (label === undefined) continue;
          for (const b of got.nodes) expect(through({ x: label.x - label.w / 2, y: label.y - label.h / 2 }, { x: label.x + label.w / 2, y: label.y + label.h / 2 }, b)).toBe(false);
        }
      }
    }
  });

  it("keeps every line, arrowhead and label inside the picture, a loop back to the first column's included", () => {
    const loops: ReportDiagram[] = [
      {
        kind: "diagram",
        groups: [],
        nodes: ["a", "d", "b", "c"].map((id) => node(id)),
        edges: [
          { from: "a", to: "b" },
          { from: "d", to: "b" },
          { from: "b", to: "c" },
          { from: "c", to: "a", label: "retry" },
        ],
      },
      {
        kind: "diagram",
        groups: [
          { id: "i", label: "Ingest" },
          { id: "s", label: "Serve" },
        ],
        nodes: [node("a", "i"), node("b", "i"), node("c", "s"), node("d", "s")],
        edges: [
          { from: "a", to: "c", label: "direct" },
          { from: "b", to: "d" },
        ],
      },
    ];
    for (const loop of loops) {
      for (const direction of ["right", "down"] as const) {
        const got = layoutDiagram(loop, { direction, ...sizes });
        for (const e of got.edges) {
          for (const [p] of runs(`${e.path} ${e.arrow}`)) {
            expect(p.x >= -0.5 && p.x <= got.width + 0.5 && p.y >= -0.5 && p.y <= got.height + 0.5, `${direction}: ${e.edge.from}→${e.edge.to} at ${String(p.x)},${String(p.y)}`).toBe(true);
          }
          const l = e.label;
          if (l !== undefined) expect(l.x - l.w / 2 >= -0.5 && l.x + l.w / 2 <= got.width + 0.5 && l.y - l.h / 2 >= -0.5 && l.y + l.h / 2 <= got.height + 0.5).toBe(true);
        }
        for (const b of got.nodes) expect(b.x >= 0 && b.y >= 0 && b.x + b.w <= got.width + 0.5 && b.y + b.h <= got.height + 0.5).toBe(true);
        // Two detours never run along the same line, where one would hide the other.
        const legs = got.edges.filter((e) => e.path.includes("Q")).map((e) => runs(e.path));
        legs.forEach((mine, i) =>
          legs.slice(i + 1).forEach((theirs) => {
            for (const [p, q] of mine) {
              for (const [r, s] of theirs) {
                const upright = Math.abs(p.x - q.x) < 0.5 && Math.abs(r.x - s.x) < 0.5 && Math.abs(p.x - r.x) < 0.5;
                const level = Math.abs(p.y - q.y) < 0.5 && Math.abs(r.y - s.y) < 0.5 && Math.abs(p.y - r.y) < 0.5;
                const [a0, a1, b0, b1] = upright ? [p.y, q.y, r.y, s.y] : [p.x, q.x, r.x, s.x];
                const shared = Math.min(Math.max(a0, a1), Math.max(b0, b1)) - Math.max(Math.min(a0, a1), Math.min(b0, b1));
                expect((upright || level) && shared > 1, `${direction}: two detours share a line`).toBe(false);
              }
            }
          }),
        );
      }
    }
  });
});
