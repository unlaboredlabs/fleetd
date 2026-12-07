// @vitest-environment happy-dom
// Routes and several hubs: a route names its hub as `?at=<id>`, one that doesn't stays on the
// hub of the screen before it, and a single-hub app's hashes never name one.
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentRoute, navigate, setRouteHubs } from "./navigation";

afterEach(() => {
  setRouteHubs(["hub"]);
  window.location.hash = "";
});

describe("routes on several hubs", () => {

  it("takes a hub since removed as the first", () => {
    setRouteHubs(["hub", "a1b2"]);
    window.location.hash = "#/factory?at=gone1";
    expect(currentRoute().at).toBe("hub");
  });
});

describe("a reload", () => {
  it("opens the team the window was on, not the first, when the address names none (Settings' own links don't)", async () => {
    setRouteHubs(["weishang", "qasweep"]);
    navigate({ id: "project", project: { machineId: "devbox", projectId: "chat" }, message: null, at: "qasweep" });
    window.location.hash = "#/settings/general";
    // The page loads again: a fresh module, the same window.
    vi.resetModules();
    const again = await import("./navigation");
    again.setRouteHubs(["weishang", "qasweep"]);
    expect(again.currentRoute().at).toBe("qasweep");
  });
});
