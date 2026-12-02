import { describe, expect, it } from "vitest";
import { guideScreen } from "./reopen";

describe("the setup guide, opened again", () => {
  it("is the first run's steps on a self-hosted workspace, and Get started on a fleetd cloud team", () => {
    expect(guideScreen({ id: "devbox" })).toEqual({ id: "setup", view: null, at: "devbox" });
    expect(guideScreen({ id: "acme", cloud: false })).toEqual({ id: "setup", view: null, at: "acme" });
    expect(guideScreen({ id: "acme", cloud: true })).toEqual({ id: "start", sample: null, at: "acme" });
  });
});
