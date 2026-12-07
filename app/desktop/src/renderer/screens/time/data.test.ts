import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeSpans, resumeAfter } from "./data";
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
});
