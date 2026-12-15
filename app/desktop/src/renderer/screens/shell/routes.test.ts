import { describe, expect, it } from "vitest";
import { HOME, listView, panelPresentation, panelRoute, parseHash, toHash, type Screen } from "./routes";

const storefront = { machineId: "devbox", projectId: "storefront" };

describe("routes", () => {
  it("replaces even a remembered engineering tab in Simple, without losing a requested screen", () => {
    for (const tab of ["agents", "prs", "train", "checklist", "activity", "decisions", "asked"] as const) {
      expect(panelPresentation(listView(tab), true)).toBe("simple");
      expect(panelPresentation(listView(tab), false)).toBe("tabs");
    }
    expect(panelPresentation({ tab: "sessions", session: "checkout" }, true)).toBe("detail");
    expect(panelPresentation({ tab: "prs", pr: { repo: null, number: 123 } }, true)).toBe("simple");
  });

  it("round-trips every screen", () => {
    const screens: Array<Screen> = [
      HOME,
      { id: "project", project: storefront, message: null },
      { id: "project", project: storefront, message: "m-42" },
      panelRoute(storefront, { tab: "prs", pr: null }),
      panelRoute(storefront, { tab: "prs", pr: { repo: null, number: 11 } }),
      panelRoute(storefront, { tab: "prs", pr: { repo: "acme/storefront", number: 11 } }),
      panelRoute(storefront, { tab: "agents", agent: null }),
      panelRoute(storefront, { tab: "agents", agent: "lead:devbox/storefront" }),
      panelRoute(storefront, { tab: "sessions", session: null }),
      panelRoute(storefront, { tab: "sessions", session: "bs-checkout" }),
      { id: "session", project: storefront, session: "bs-checkout" },
      panelRoute(storefront, { tab: "checklist" }),
      panelRoute(storefront, { tab: "activity" }),
      panelRoute(storefront, { tab: "activity", dms: true }),
      panelRoute(storefront, { tab: "artifacts", artifact: null }),
      panelRoute(storefront, { tab: "artifacts", artifact: "dependency-sweep" }),
      panelRoute(storefront, { tab: "artifacts", artifact: "dependency-sweep", version: 2 }),
      panelRoute(storefront, { tab: "artifacts", artifact: null, file: "F12" }),
      { id: "project", project: storefront, message: "m-42", panel: { tab: "agents", agent: "T1" } },
      { id: "factory", project: null },
      { id: "factory", project: storefront },
      { id: "factory", project: { machineId: "dev box", projectId: "a/b" } },
      { id: "time", orderId: null },
      { id: "time", orderId: "W14" },
      { id: "projects.add" },
      { id: "settings", tab: "prompts" },
      { id: "settings", tab: "accounts" },
      { id: "settings", tab: "hubs" },
      { id: "settings", tab: "your-memory" },
      { id: "settings", tab: "prompts", prompt: "lead.start", for: "devbox/storefront" },
      { id: "settings", tab: "hub.people" },
      { id: "settings", tab: "hub.machines" },
      { id: "settings", tab: "hub.machines", machine: "laptop" },
      { id: "settings", tab: "hub.profiles" },
      { id: "settings", tab: "hub.tools" },
      { id: "settings", tab: "hub.instructions" },
      { id: "settings", tab: "hub.prompts" },
      { id: "settings", tab: "hub.prompts", prompt: "lead.start" },
      { id: "settings", tab: "hub.accounts" },
      { id: "settings", tab: "hub.setup" },
      { id: "onboarding", hub: "http://100.64.0.1:4790", code: "ABCD-2345" },
      { id: "onboarding", hub: null, code: null },
      { id: "start", sample: null },
      // Get started opened again from Settings' Setup guide: it stays once every step is done.
      { id: "start", sample: null, again: true },
    ];
    for (const screen of screens) expect(parseHash(toHash(screen))).toEqual(screen);
  });

  it("sends the removed surfaces, unknown and malformed hashes home", () => {
    for (const hash of ["", "#/board", "#/board/devbox/storefront", "#/order/W14?inbox&ask=A1", "#/inbox", "#/project/devbox", "#/prs", "#/prs/devbox/storefront", "#/status", "#/status/project/devbox/storefront", "#/agents", "#/agents/devbox/storefront/T1", "#/time", "#/admin/people", "#/x", "#/project/%E0%A4%A/b"]) {
      expect(parseHash(hash)).toEqual(HOME);
    }
    expect(parseHash("#/settings/nope")).toEqual({ id: "settings", tab: "general" });
    // A PR path that isn't one opens the project's list; an unknown panel, the chat alone.
    for (const tail of ["/0", "/x", "/acme/11", "/acme/storefront/x/11", ""]) {
      expect(parseHash(`#/project/devbox/storefront/prs${tail}`)).toEqual(panelRoute(storefront, { tab: "prs", pr: null }));
    }
    expect(parseHash("#/project/devbox/storefront/agents/T1/x")).toEqual(panelRoute(storefront, { tab: "agents", agent: null }));
    expect(parseHash("#/project/devbox/storefront/nope")).toEqual({ id: "project", project: storefront, message: null });
    // A tab without items ignores what follows its name.
    expect(parseHash("#/project/devbox/storefront/checklist/x")).toEqual(panelRoute(storefront, { tab: "checklist" }));
    for (const tab of ["train", "activity", "decisions"] as const) {
      expect(parseHash(`#/project/devbox/storefront/${tab}`)).toEqual(panelRoute(storefront, { tab }));
      expect(parseHash(`#/project/devbox/storefront/${tab}/12`)).toEqual(panelRoute(storefront, { tab }));
      expect(toHash(panelRoute(storefront, { tab }))).toBe(`#/project/devbox/storefront/${tab}`);
    }
  });
});
