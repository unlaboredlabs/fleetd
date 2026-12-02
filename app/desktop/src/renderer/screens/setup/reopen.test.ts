import { describe, expect, it } from "vitest";
import { guideBadge, guideScreen } from "./reopen";

describe("the setup guide, opened again", () => {
  it("is the first run's steps on a self-hosted workspace, and Get started on a fleetd cloud team", () => {
    expect(guideScreen({ id: "devbox" })).toEqual({ id: "setup", view: null, at: "devbox" });
    expect(guideScreen({ id: "acme", cloud: false })).toEqual({ id: "setup", view: null, at: "acme" });
    // Opened again, so it stays once every step is done, where Get started otherwise goes home.
    expect(guideScreen({ id: "acme", cloud: true })).toEqual({ id: "start", sample: null, again: true, at: "acme" });
  });

  it("says how many steps are left, Done once none is, and nothing until that's known", () => {
    expect(guideBadge(2)).toBe("2 left");
    expect(guideBadge(0)).toBe("Done");
    expect(guideBadge(null)).toBeUndefined();
  });
});
