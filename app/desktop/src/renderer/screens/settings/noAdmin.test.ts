// Members find nothing of the Hub group in Settings' search: the machine caps, machine roles, task profiles
// and the hub's accounts are its pages, which only owners and admins see (D211).
import { describe, expect, it, vi } from "vitest";
import { isHubTab } from "../shell/routes";
import { optionsFor, searchSettings } from "./search";

vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

describe("Settings' search for a member", () => {
  it("offers no Hub page or option", () => {
    expect(optionsFor(false).some((o) => isHubTab(o.tab))).toBe(false);
    for (const q of ["machine cap", "max agents", "machine roles", "people", "invite", "github app", "workspace accounts", "claude api key", "setup"]) {
      expect(searchSettings(q, optionsFor(false)).filter((o) => isHubTab(o.tab)), q).toEqual([]);
    }
  });
});
