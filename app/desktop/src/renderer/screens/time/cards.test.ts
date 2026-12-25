// What the timeline's cards say: what a click does, and whose time it was, never a name that may be wrong.
import { expect, it } from "vitest";
import { barCard, pathCard } from "./cards";
import { NO_NAMES, WHY, fmtDur } from "./format";
import { buildModel, type Bar } from "./model";
import type { CriticalPath, Span } from "./types";

const span = (id: number, startMs: number, over: Partial<Span>): Span => ({ id, kind: "tool.bash", cat: "tools", lane: "thread:devbox/t", status: "ok", startMs, endMs: startMs + 10_000, ...over });

const spans = [
  span(1, 0, { threadId: "t", itemId: "i" }),
  span(2, 10_000, { kind: "ci.check", cat: "pipeline", lane: "check:build", extra: { check: "build", url: "https://github.com/acme/storefront/runs/1" } }),
  span(3, 20_000, { kind: "queue.slot", cat: "queue" }),
];
const path: CriticalPath = {
  startMs: 0,
  endMs: 50_000,
  segments: [
    ...spans.map((s) => ({ spanId: s.id, lane: s.lane, kind: s.kind, cat: s.cat, startMs: s.startMs, endMs: s.endMs ?? 0 })),
    { spanId: 99, lane: "thread:devbox/t", kind: "tool.bash", cat: "tools", startMs: 30_000, endMs: 40_000 },
  ],
  segmentsTruncated: false,
  totals: [],
  nothingRunningMs: 10_000,
  offPathMs: 0,
};

it("says what a click on the critical path does for that step", () => {
  const m = buildModel(spans, path, undefined, NO_NAMES, 50_000);
  const at = (ms: number) => pathCard(m, m.path.findIndex((s) => s.start <= ms && ms < s.end));
  expect(at(5_000).hint).toBe("Click to open the transcript.");
  expect(at(15_000).hint).toBe("Click to open the check on GitHub.");
  expect(at(25_000).hint).toBe("Click to zoom to it.");
  // A step whose page isn't read yet ran all the same.
  expect(at(35_000).title).not.toBe("Nothing running");
  expect(at(35_000).hint).toBe("Click to zoom to it.");
});

it("names no agent or CI host it can't know", () => {
  const s = span(1, 0, { kind: "wait.retry.api", cat: "model", extra: { httpStatus: 529, statedDelayMs: 30_000 } });
  const m = buildModel([s], undefined, undefined, NO_NAMES, 50_000);
  const bar: Bar = { first: 0, n: 1, start: s.startMs, end: s.endMs ?? 0, x0: 0, x1: 10, onPath: false } as never;
  const said = JSON.stringify(barCard(m, 0, bar, NO_NAMES, 50_000)) + JSON.stringify(WHY);
  expect(said).toContain("told to wait 30s");
  expect(said).not.toMatch(/claude|github/iu);
});

it("never shows ten seconds as 10.0s", () => {
  expect([9_940, 9_960, 10_000].map(fmtDur)).toEqual(["9.9s", "10s", "10s"]);
});
