import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeSpans, resumeAfter, topUp } from "./data";
import { DEFAULT_FILTERS, decodeFilters } from "./filters";
import type { Span } from "./types";

const span = (id: number, endMs?: number): Span => ({
  id,
  kind: "tool.bash",
  cat: "tools",
  lane: "thread:m/s",
  startMs: 0,
  status: "ok",
  ...(endMs === undefined ? {} : { endMs }),
});

describe("span pages", () => {
  it("merge by id, and a span sent again replaces its open copy", () => {
    const merged = mergeSpans([span(1, 5), span(3)], [span(2, 9), span(3, 12), span(4)]);
    expect(merged.map((s) => [s.id, s.endMs])).toEqual([
      [1, 5],
      [2, 9],
      [3, 12],
      [4, undefined],
    ]);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("filters", () => {
  it("survive a round trip and tolerate old or foreign files", () => {
    const f = { range: "month" as const, compare: true, project: { machineId: "devbox", projectId: "storefront" }, role: "reviewer" as const };
    expect(decodeFilters(JSON.parse(JSON.stringify(f)))).toEqual(f);
    expect(decodeFilters({})).toEqual(DEFAULT_FILTERS);
    expect(decodeFilters({ range: "decade", role: "boss", machine: 4 })).toEqual(DEFAULT_FILTERS);
  });
});

describe("updates after the pages", () => {
  it("resume from just before the oldest open span, else after the newest", () => {
    expect(resumeAfter([span(1, 5), span(3), span(7)])).toBe(2);
    expect(resumeAfter([span(1, 5), span(2, 6)])).toBe(2);
    expect(resumeAfter([])).toBeUndefined();
  });

  it("move the spans' read time on only for a whole read, never for one that failed or was cut short", () => {
    const read = topUp({ key: "q", spans: [] }, "q", [span(3)], true, 43_000);
    expect(read.readMs).toBe(43_000);
    // The task started and its refresh failed: the old open copy stays, and so does when it was last known open.
    const failed = topUp(read, "q", [], false, 73_000);
    expect([failed.readMs, failed.spans]).toEqual([43_000, [span(3)]]);
    expect(topUp(failed, "q", [span(3, 50_000)], true, 74_000)).toEqual({ key: "q", spans: [span(3, 50_000)], readMs: 74_000 });
    // Another query's spans and read time are not carried over.
    expect(topUp(read, "other", [], false, 80_000)).toEqual({ key: "other", spans: [] });
  });
});
