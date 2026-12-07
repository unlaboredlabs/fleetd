import { describe, expect, it } from "vitest";
import { noPrefs, parsePrefs } from "./prefs";


describe("parsePrefs", () => {
  it("keeps what has the right shape and drops the rest", () => {
    expect(parsePrefs({ pins: { h: ["a", 3] }, pinsPending: "h", legacyPinned: [1], muted: "x", read: { a: 4, b: "5" }, unread: ["c"], told: { h: "Updated|hub|r1|t", g: 2 }, newBuild: 3 })).toEqual({
      pins: { h: ["a"] },
      pinsPending: [],
      legacyPinned: [],
      sections: {},
      sectionsPending: [],
      folded: [],
      muted: [],
      read: { a: 4 },
      unread: ["c"],
      told: { h: "Updated|hub|r1|t" },
      newBuild: "",
    });
    expect(parsePrefs(null)).toEqual(noPrefs);
    expect(parsePrefs({ newBuild: "9937" }).newBuild).toBe("9937");
  });
});
