import { describe, expect, it } from "vitest";
import { fixtureRequest } from "./fixture";

describe("fixtureRequest", () => {

  it("ignores FLEETD_FIXTURE in a release build", () => {
    expect(fixtureRequest({ FLEETD_FIXTURE: "board-busy" }, true).kind).toBe("ignored");
  });
});
