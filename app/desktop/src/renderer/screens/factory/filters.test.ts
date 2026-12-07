
import { describe, expect, it } from "vitest";
import { DEFAULT_FILTERS, decodeFilters } from "./filters";

describe("filters", () => {
  it("read back what was saved, and drop what this app doesn't understand", () => {
    expect(decodeFilters({ range: "quarter", compare: true })).toEqual({ range: "quarter", compare: true });
    expect(decodeFilters({ range: "decade" })).toEqual(DEFAULT_FILTERS);
    expect(decodeFilters({ range: "custom", custom: { since: 5, until: 9 } })).toEqual({ range: "custom", compare: false, custom: { since: 5, until: 9 } });
    // A custom range with no start is not one.
    expect(decodeFilters({ range: "custom", compare: true })).toEqual({ ...DEFAULT_FILTERS, compare: true });
    expect(decodeFilters(null)).toEqual(DEFAULT_FILTERS);
  });
});
