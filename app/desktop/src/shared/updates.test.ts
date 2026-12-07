import { describe, expect, it } from "vitest";
import { knownVersion } from "./updates";

describe("versions", () => {
  it("knows a released version, and not a local build's 0.0.0 or something that doesn't parse", () => {
    expect(knownVersion("0.6.0-edge.202610221030+abc1234")).toBe(true);
    expect(knownVersion("0.0.0")).toBe(false);
    expect(knownVersion("0.0.0+abc1234")).toBe(false);
    expect(knownVersion("0.0.0-edge.202610221030+abc1234")).toBe(true);
    expect(knownVersion("devel")).toBe(false);
    expect(knownVersion(undefined)).toBe(false);
  });
});
