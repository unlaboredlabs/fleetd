import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureNames, fixtureOrder } from "./fixture";
import { NO_NAMES, categoryKinds } from "./format";
import { CAT_CODE, bars, barsFor, buildModel, hit, type Model } from "./model";
import type { Category, Span, SpanKind } from "./types";
import { KIND_CATEGORY } from "./types";

const span = (id: number, kind: SpanKind, a: number, b: number, extra: Partial<Span> = {}): Span => ({
  id,
  kind,
  cat: KIND_CATEGORY[kind],
  lane: "thread:m/s-1",
  startMs: a,
  endMs: b,
  status: "ok",
  threadId: "s-1",
  ...extra,
});

/** A one-row model straight from (start, end, category) triples. */
const row = (items: [number, number, Category][]): Model => {
  const kindOf: Record<Category, SpanKind> = {
    model: "model.output",
    tools: "tool.bash",
    machine: "runner.other",
    queue: "queue.slot",
    human: "wait.permission",
    pipeline: "change.review",
    idle: "idle",
  };
  return buildModel(
    items.map(([a, b, c], i) => span(i + 1, kindOf[c], a, b)),
    undefined,
    undefined,
    NO_NAMES,
    0,
  );
};

const none = () => false;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("bars", () => {
  it("merges spans narrower than a pixel into one bar per column, coloured by the category with the most time", () => {
    // 1000 ms across 100 px: 10 ms per px.
    const m = row([
      [0, 3, "model"],
      [3, 9, "tools"],
      [9, 10, "model"],
      [10, 500, "tools"],
      [500, 1000, "human"],
    ]);
    const b = bars(m, 0, 5, 0, 1000, 100, none);
    expect(b.map((x) => [x.n, x.cat, x.x0, x.x1])).toEqual([
      [3, CAT_CODE.tools, 0, 1],
      [1, CAT_CODE.tools, 1, 50],
      [1, CAT_CODE.human, 50, 100],
    ]);
  });

  it("draws only what is in view, and never more bars than pixels", () => {
    const items: [number, number, Category][] = [];
    for (let i = 0; i < 20_000; i += 1) items.push([i * 100, i * 100 + 100, i % 3 === 0 ? "model" : "tools"]);
    const m = row(items);
    const all = bars(m, 0, 20_000, 0, 2_000_000, 400, none);
    expect(all.length).toBeLessThanOrEqual(400);
    expect(all.every((b) => b.cat === CAT_CODE.tools)).toBe(true);
    const zoomed = bars(m, 0, 20_000, 50_000, 51_000, 1000, none);
    expect(zoomed).toHaveLength(10);
    expect(zoomed[0]?.first).toBe(500);
  });

  it("finds a span that started before the view and is still running across it", () => {
    // A tool call (0-60 s) with a permission wait inside it (10-21 s), then the next message.
    const m = row([
      [0, 60_000, "tools"],
      [10_000, 21_000, "human"],
      [60_000, 70_000, "model"],
    ]);
    const inner = bars(m, 0, 3, 12_000, 20_000, 800, none);
    expect(inner).toHaveLength(2);
    expect(hit(inner, 400)?.cat).toBe(CAT_CODE.human);
    const after = bars(m, 0, 3, 30_000, 40_000, 800, none);
    expect(after.map((b) => b.cat)).toEqual([CAT_CODE.tools]);
  });
});

describe("what is lit is what is listed", () => {
  it("lights a parallel call's group bar, and every lit id has a bar", () => {
    const { spans, path } = fixtureOrder();
    const m = buildModel(spans, path, undefined, fixtureNames(), 0);
    const tools = new Set(categoryKinds("tools"));
    const lit = barsFor(m, spans.filter((s) => tools.has(s.kind)).map((s) => s.id));
    const drawn = new Set(Array.from(m.itemSpan, (i) => m.spans[i]?.id));
    expect([...lit].every((id) => drawn.has(id))).toBe(true);
    const groups = spans.filter((s) => s.kind === "tools.parallel").map((s) => s.id);
    expect(groups.length).toBeGreaterThan(0);
    expect(groups.every((id) => lit.has(id))).toBe(true);
    // No parallel call is listed on its own: it shows (and lists) as its group.
    expect([...lit].some((id) => m.parallel.has(id))).toBe(false);
  });
});
