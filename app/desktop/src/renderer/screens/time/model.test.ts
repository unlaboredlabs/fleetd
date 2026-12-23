// Calls that ran side by side: the overlap is one bar, what each ran alone is its own, and a part lights only the time
// it counts.
import { expect, it } from "vitest";
import { partKinds, partLabel, type TimePart } from "../../../shared/timeParts";
import { NO_NAMES } from "./format";
import { barsFor, buildModel } from "./model";
import type { Span, SpanKind } from "./types";

const span = (id: number, kind: SpanKind, startMs: number, endMs: number, exclMs: number, parent?: number): Span =>
  ({ id, kind, startMs, endMs, exclMs, ...(parent === undefined ? {} : { parent }), lane: "thread:devbox/t", cat: "tools", status: "ok" });

const bars = (spans: Span[], part: TimePart) => {
  const m = buildModel(spans, undefined, undefined, NO_NAMES, 60_000);
  const lit = barsFor(m, spans.filter((s) => partKinds(part).includes(s.kind)).map((s) => s.id));
  return [...m.itemSpan].flatMap((i, at) => (lit.has(spans[i]?.id ?? -1) ? [[spans[i]?.id, m.itemStart[at], m.itemEnd[at]]] : []));
};

it("keeps what a command ran alone when another overlapped it", () => {
  // The first command outlasts the second, which ran wholly inside the overlap.
  const spans = [span(1, "tool.bash", 0, 60_000, 30_000, 3), span(2, "tool.bash", 0, 30_000, 0, 3), span(3, "tools.parallel", 0, 30_000, 30_000)];
  expect(bars(spans, "commands")).toEqual([[1, 30_000, 60_000]]);
  expect(bars(spans, "files")).toEqual([[3, 0, 30_000]]);
  const m = buildModel(spans, undefined, undefined, NO_NAMES, 60_000);
  expect(m.rows[0]?.agentMs).toBe(60_000);
  // A finding about the second command still lights the overlap it ran in.
  expect([...barsFor(m, [2], false)]).toEqual([3]);
});

it("draws each stretch a command ran alone between overlaps, its own time counted once", () => {
  const spans = [
    span(1, "tool.bash", 0, 50_000, 30_000, 5),
    span(2, "tool.read", 10_000, 20_000, 0, 3),
    span(3, "tools.parallel", 10_000, 20_000, 10_000),
    span(4, "tool.read", 30_000, 40_000, 0, 5),
    span(5, "tools.parallel", 30_000, 40_000, 10_000),
  ];
  expect(bars(spans, "commands")).toEqual([
    [1, 0, 10_000],
    [1, 20_000, 30_000],
    [1, 40_000, 50_000],
  ]);
  expect(buildModel(spans, undefined, undefined, NO_NAMES, 60_000).rows[0]?.agentMs).toBe(50_000);
});

it("names time several tools shared without saying which they were", () => {
  expect(partKinds("files")).toContain("tools.parallel");
  expect(partLabel("files")).toBe("Other and parallel tools");
});
