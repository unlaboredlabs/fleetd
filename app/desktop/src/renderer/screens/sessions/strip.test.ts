// A phone screen's control strip (D652): only what the device takes, in its groups, and the words and values it sends.
import { describe, expect, it } from "vitest";
import { latLon } from "./strip";

describe("the strip's words and values", () => {
  it("reads a typed location as the hub takes it", () => {
    expect(latLon("51.5072, -0.1276")).toBe("51.5072,-0.1276");
    expect(latLon(" 35.6764 139.65 ")).toBe("35.6764,139.65");
    expect(latLon("91, 0")).toBeNull();
    expect(latLon("0, 181")).toBeNull();
    expect(latLon("London")).toBeNull();
    expect(latLon("")).toBeNull();
  });
});
