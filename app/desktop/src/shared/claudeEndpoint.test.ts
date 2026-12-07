import { describe, expect, it } from "vitest";
import { ANTHROPIC_ENDPOINT, endpointToSave } from "./claudeEndpoint";

describe("the hub's Claude endpoint", () => {
  it("keeps nothing for Anthropic's own, as prefilled or emptied", () => {
    expect(endpointToSave(ANTHROPIC_ENDPOINT)).toBeUndefined();
    expect(endpointToSave("https://api.anthropic.com/ ")).toBeUndefined();
    expect(endpointToSave("HTTPS://API.ANTHROPIC.COM")).toBeUndefined();
    expect(endpointToSave("  ")).toBeUndefined();
    expect(endpointToSave("http://100.101.102.103:8317/")).toBe("http://100.101.102.103:8317");
  });
});
