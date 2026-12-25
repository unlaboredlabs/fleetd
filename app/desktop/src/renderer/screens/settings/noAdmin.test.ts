// Members find nothing of the Hub group in Settings' search: the machine caps, machine roles, task profiles
// and the hub's accounts are its pages, which only owners and admins see (D211).
import { describe, expect, it, vi } from "vitest";
import { isHubTab } from "../shell/routes";
import { optionsFor, searchSettings } from "./search";

vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

describe("Settings' search for a member", () => {
  it("finds the usage switch by 'collect' only where it is available", () => {
    const found = (available: boolean) => searchSettings("collect", optionsFor(false, true, false, true, false, false, false, available)).map((o) => o.key);
    expect(found(true)).toContain("general.analytics");
    expect(found(false)).not.toContain("general.analytics");
    expect(optionsFor(false).some((o) => o.key === "general.analytics" || o.key === "general.replays")).toBe(false);
    expect(searchSettings("recording", optionsFor(false, true, false, true, false, false, false, true)).map((o) => o.key)).toContain("general.replays");
  });

  it("offers no Hub page or option", () => {
    expect(optionsFor(false).some((o) => isHubTab(o.tab))).toBe(false);
    for (const q of ["machine cap", "max agents", "machine roles", "people", "invite", "github app", "workspace accounts", "claude api key", "setup"]) {
      expect(searchSettings(q, optionsFor(false)).filter((o) => isHubTab(o.tab)), q).toEqual([]);
    }
  });
});

describe("Settings' search for the recommended setups", () => {
  it("finds them only where the section shows", () => {
    const found = (setups: boolean) => searchSettings("recommended setup", optionsFor(true, true, false, false, false, setups)).some((o) => o.key === "ai.setup");
    expect(found(true)).toBe(true);
    expect(found(false)).toBe(false);
  });
});

describe("Settings' search for providers and their models", () => {
  it("finds Providers where a workspace takes endpoints, and Available models where it doesn't", () => {
    const found = (endpoints: boolean) => searchSettings("available models", optionsFor(true, true, false, false, false, false, endpoints)).map((o) => o.key);
    expect(found(false)).toContain("ai.models");
    expect(found(false)).not.toContain("ai.providers");
    expect(found(true)).toContain("ai.providers");
    expect(found(true)).not.toContain("ai.models");
    expect(searchSettings("endpoint", optionsFor(true)).some((o) => o.key === "ai.providers")).toBe(false);
  });
});
