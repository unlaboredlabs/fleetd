// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { readBilling } from "../../../shared/billing";
import { BILLING_SAMPLES } from "../../../shared/billing.samples";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope, useDataLayer } from "../../src/data/react";
import { AppFrame, TopBar, UiProvider } from "../../ui";
import { SETTINGS_TABS } from "../shell/routes";
import { preloadAllSettings } from "./SettingsScreen";
import { SettingsSheet } from "./SettingsSheet";
import { domRoot, settle } from "../dom.test-util";
import { SETTINGS } from "./projectPage.test-util";
import { sectionRead } from "./projectReads.test-util";

beforeAll(() => preloadAllSettings());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-19T10:00:00.000Z";
const project = (projectId: string, title: string) => ({
  machineId: "devbox",
  projectId,
  title,
  workspaceRoot: `/home/w/src/${projectId}`,
  threads: { running: 0, waiting: 0, idle: 0, failed: 0 },
  lastActivityAt: AT,
});

const snapshot: HubFrame = {
  t: "snapshot",
  snapshot: {
    cursor: 1,
    attention: [],
    machines: [{ machineId: "devbox", name: "devbox", status: "online", nodeVersion: "0.9.0", lastSeenAt: AT }],
    projects: [project("storefront", "storefront"), project("docs", "docs")],
  },
} as unknown as HubFrame;

let calls: Array<{ tool: string; input: Record<string, unknown> }>;
/** An admin's role, when it isn't the owner's. */
let adminRole: "owner" | "admin" = "owner";

beforeEach(() => {
  calls = [];
  adminRole = "owner";
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    app: { presence: () => Promise.resolve(true), notify: () => Promise.resolve(true) },
    pair: { store: () => new Promise(() => undefined) },
    system: { hostName: () => Promise.resolve("devbox") },
    // Add machine, on Hub › Machines: this computer isn't one of the hub's, and nothing is joining.
    machines: { thisComputer: () => new Promise(() => undefined), joinHereState: () => new Promise(() => undefined), onJoinHere: () => () => undefined },
    updates: {
      subscribe: () => () => undefined,
      state: () => Promise.resolve({ current: "0.9.0", app: { kind: "idle" }, release: null }),
      check: () => Promise.resolve(),
    },
  });
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  window.location.hash = "";
});
const dom = domRoot();

/** The sheet on a fleetd cloud team, as the web app and a signed-in desktop app have it. */
function OnCloud() {
  const layer = useDataLayer();
  return (
    <HubScope hub={{ id: layer.hub, label: "acme", layer, cloud: true }}>
      <SettingsSheet onClose={() => undefined} />
    </HubScope>
  );
}

const render = async (hash: string, admin: boolean, live = true, features: ReadonlyArray<string> = [], cloud = false) => {
  window.location.hash = hash;
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input: input as Record<string, unknown> });
      const output =
        tool === "hub_info"
          ? { version: "0.9.0", protocol: 1, busy: [], admin, me: { personId: "p_aaaaaaaa", name: "Sam", role: admin ? adminRole : "member", createdAt: AT } }
          : tool === "people_list"
            ? { people: [{ personId: "p_bbbbbbbb", name: "Ana", role: "owner", createdAt: AT }], devices: [], invites: [] }
            : tool === "setup_list"
              ? { steps: [], requiredLeft: 0 }
              : // A bot's page, so a link to a part of it (its Agents tab once) finds that part.
                tool === "project_settings_get"
                ? { settings: { ...SETTINGS, projectId: "docs", title: "docs" } }
                : (sectionRead(tool)?.output ?? undefined);
      return Promise.resolve(output === undefined ? { ok: false, error: { code: "not_found", message: `${tool} isn't faked` } } : { ok: true, output });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <AppFrame topBar={<TopBar />}>
            {cloud ? <OnCloud /> : <SettingsSheet onClose={() => undefined} />}
          </AppFrame>
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    if (!live) return;
    listener({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1, version: "0.9.0", features } });
    listener(snapshot);
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
};

const nav = () => dom.host.querySelector<HTMLElement>("nav[aria-label='Settings']");
const rows = () => [...(nav()?.querySelectorAll("button") ?? [])].map((b) => b.textContent.trim()).filter((t) => t !== "");
const button = (text: string, within: ParentNode = document) => {
  const b = [...within.querySelectorAll("button")].find((x) => x.textContent.trim() === text);
  if (b === undefined) throw new Error(`no button ${text} in ${[...within.querySelectorAll("button")].map((x) => x.textContent.trim()).join(" | ")}`);
  return b;
};
const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
  for (let i = 0; i < 3; i++) await settle();
};
const screen = () => dom.host.querySelector("[data-screen]")?.getAttribute("data-screen");

const current = () => [...(nav()?.querySelectorAll("button[aria-current='page']") ?? [])].map((b) => b.textContent.trim());

it("puts a fleetd cloud team's Delete workspace at the foot of Usage & billing, its owner's: one confirm, the name typed, the team's refusal shown", async () => {
  const deleteTeam = vi.fn((_hub: string, _name: string) =>
    Promise.resolve(
      deleteTeam.mock.calls.length === 1
        ? { ok: false, failure: { code: "running", message: "An agent is running in this workspace.", fix: "Stop them, then delete the workspace." } }
        : { ok: true },
    ),
  );
  (window.fleetd as unknown as { cloud: unknown }).cloud = { deleteTeam, billing: () => new Promise(() => undefined) };
  await render("#/settings/hub/usage", true, true, [], true);
  // The sidebar ends with the Workspace group's pages: no row that deletes.
  expect(rows().at(-1)).toBe("Audit log");
  expect(rows()).not.toContain("Delete workspace");
  await click(button("Delete…", dom.host.querySelector("[data-delete-workspace]") as HTMLElement));
  // The confirm opens over the sheet, itself a dialog.
  const dialog = () => [...document.querySelectorAll<HTMLElement>("[role='dialog']")].find((d) => d.textContent.includes("Type acme to confirm")) ?? null;
  expect(dialog()?.textContent).toContain("Delete acme?");
  const go = () => button("Delete workspace", dialog() as HTMLElement);
  // Nothing is asked of the team until a name is typed; the team, not this app, says whether it is its name.
  expect(go().disabled).toBe(true);
  const type = async (text: string) => {
    const input = dialog()?.querySelector("input") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
  };
  await type("  ");
  expect(go().disabled).toBe(true);
  // Its name for everyone, which this computer's own label (acme) needn't be.
  await type(" Acme Inc ");
  expect(go().disabled).toBe(false);
  await click(go());
  // The team's refusal, in its words, and the dialog stays.
  expect(dialog()?.querySelector("[role='alert']")?.textContent).toBe("An agent is running in this workspace.Stop them, then delete the workspace.");
  await click(go());
  expect(deleteTeam.mock.calls.map((c) => c[1])).toEqual([" Acme Inc ", " Acme Inc "]);
  expect(dialog()).toBeNull();
});

it("has no Delete workspace for an admin who isn't the owner, nor on a self-hosted workspace", async () => {
  adminRole = "admin";
  await render("#/settings/hub/usage", true, true, [], true);
  expect(screen()).toBe("settings.hub.usage");
  expect(dom.host.querySelector("[data-delete-workspace]")).toBeNull();
  dom.remount();
  adminRole = "owner";
  await render("#/settings/hub/usage", true);
  expect(screen()).toBe("settings.hub.usage");
  expect(dom.host.querySelector("[data-delete-workspace]")).toBeNull();
});

// Every link Settings ever had (the palette's, a chat's, a notification's, a bookmark): the page it opens, the part of
// that page it lands on when its own page is gone, and the sidebar row shown as current.
const OLD_LINKS: ReadonlyArray<readonly [hash: string, page: string, part: string | null, row: string]> = [
  ["#/settings", "settings.general", null, "General"],
  ["#/settings/general", "settings.general", null, "General"],
  ["#/settings/accounts", "settings.accounts", null, "Account"],
  ["#/settings/ai", "settings.ai", null, "AI & models"],
  ["#/settings/vault", "settings.vault", null, "Vault"],
  ["#/settings/your-memory", "settings.your-memory", null, "Memory"],
  ["#/settings/devices", "settings.accounts", "settings.devices", "Account"],
  ["#/settings/hubs", "settings.accounts", "settings.hubs", "Account"],
  ["#/settings/projects", "settings.projects.list", null, "Bots"],
  ["#/settings/agents?for=devbox/docs", "settings.projects", "settings.agents", "General"],
  ["#/settings/agents", "settings.projects", "settings.agents", "General"],
  ["#/settings/instructions?for=devbox/docs", "settings.instructions", null, "Instructions & memory"],
  ["#/settings/rules?for=devbox/docs", "settings.projects", null, "Rules & access"],
  ["#/settings/automations?for=devbox/docs", "settings.automations", null, "Automations"],
  ["#/settings/project-vault?for=devbox/docs", "settings.project-vault", null, "General"],
  ["#/settings/prompts?for=devbox/docs", "settings.prompts", null, "Instructions & memory"],
  ["#/settings/hub/people", "settings.hub.people", null, "People"],
  ["#/settings/hub/usage", "settings.hub.usage", null, "Usage"],
  ["#/settings/hub/machines", "settings.hub.machines", null, "Machines"],
  ["#/settings/hub/providers", "settings.ai", null, "AI & models"],
  ["#/settings/hub/audit", "settings.hub.audit", null, "Audit log"],
  ["#/settings/hub/share", "settings.hub.machines", "settings.hub.share", "Machines"],
  ["#/settings/hub/updates", "settings.hub.machines", "settings.hub.updates", "Machines"],
  ["#/settings/hub/profiles", "settings.ai", null, "AI & models"],
  ["#/settings/hub/agents", "settings.projects.list", "settings.hub.agents", "Bots"],
  ["#/settings/hub/tools", "settings.projects.list", "settings.hub.tools", "Bots"],
  ["#/settings/hub/instructions", "settings.projects.list", "settings.hub.instructions", "Bots"],
  ["#/settings/hub/vault", "settings.vault", null, "Vault"],
  ["#/settings/hub/prompts", "settings.hub.prompts", null, "Bots"],
  ["#/settings/hub/github", "settings.hub.github", null, "Connections"],
  ["#/settings/hub/accounts", "settings.hub.github", null, "Connections"],
];

/** Links to what is a fleetd cloud workspace's alone, opened there. */
const CLOUD_LINKS: ReadonlyArray<readonly [hash: string, page: string, part: string | null, row: string]> = [
  ["#/settings/hub/billing", "settings.hub.usage", null, "Usage"],
  ["#/settings/hub/signin", "settings.hub.people", "settings.hub.signin", "People"],
];

it("opens every old link on the page that holds it now, at its part, with that page's row current", async () => {
  for (const [links, cloud] of [
    [OLD_LINKS, false],
    [CLOUD_LINKS, true],
  ] as const) {
    for (const [hash, page, part, row] of links) {
      await render(hash, true, true, ["vault"], cloud);
      expect(screen(), hash).toBe(page);
      if (part !== null) expect(dom.host.querySelector(`[data-screen='${part}']`), `${hash}: ${part}`).not.toBeNull();
      expect(current(), hash).toEqual([row]);
      expect(dom.host.querySelector('[role="tablist"]'), hash).toBeNull();
      dom.remount();
    }
  }
});

it("covers every tab the routes know with a link that still opens", () => {
  const path = (tab: string) => `#/settings/${tab.startsWith("hub.") ? `hub/${tab.slice(4)}` : tab}`;
  const covered = new Set([...OLD_LINKS.map(([hash]) => hash.split("?")[0]), "#/settings/hub/billing", "#/settings/hub/signin", "#/settings/hub/browser", "#/settings/hub/setup"]);
  expect(SETTINGS_TABS.map(path).filter((h) => !covered.has(h))).toEqual([]);
});

it("opens shared defaults from the old links only for admins, separately from the directory", async () => {
  for (const admin of [true, false]) {
    calls = [];
    for (const hash of ["#/settings/hub/agents", "#/settings/hub/tools", "#/settings/hub/instructions", "#/settings/projects"]) {
      await render(hash, admin);
      const defaults = admin && hash !== "#/settings/projects";
      expect(window.location.hash, hash).toBe(hash);
      expect(screen(), hash).toBe("settings.projects.list");
      expect(current(), hash).toEqual(["Bots"]);
      expect(rows(), hash).not.toContain("Every bot");
      expect(dom.host.querySelector("h1")?.textContent).toBe(defaults ? "Bot defaults" : "Bots");
      expect(dom.host.querySelector("[data-screen='settings.hub.instructions']") !== null, `${hash}, admin ${admin}`).toBe(defaults);
      expect(dom.host.querySelector("[data-screen='settings.hub.tools']") !== null, `${hash}, admin ${admin}`).toBe(defaults);
      dom.remount();
    }
    // The workspace-wide texts and skills (no bot named): an admin's page reads them, a member's never.
    const wide = calls.filter((c) => (c.tool === "prompt_get" || c.tool === "skills_list") && c.input.projectRef === undefined);
    expect(wide.length > 0, `admin ${admin}`).toBe(admin);
  }
});

it("keeps a member out of every Hub link, whichever page holds it now", async () => {
  // Providers and its profiles were the Workspace group's: AI, which holds them now, is everyone's. So is Vault, which
  // holds the vault key (an admin's alone, at its foot).
  for (const [hash] of OLD_LINKS.filter(([h, page]) => h.startsWith("#/settings/hub/") && !["settings.ai", "settings.vault", "settings.projects.list"].includes(page))) {
    await render(hash, false);
    expect(screen(), hash).toBe("settings.hub.denied");
    expect(current(), hash).toEqual([]);
    dom.remount();
  }
});

it("keeps Vault reachable for members without offering admin tabs or defaults", async () => {
  await render("#/settings/projects", false, true, ["vault"]);
  expect(rows()).toEqual(["General", "Account", "Memory", "Bots", "AI & models", "Vault"]);
  expect(dom.host.textContent).not.toContain("Bot defaults");
  await click(button("Vault"));
  expect(screen()).toBe("settings.vault");
  expect(current()).toEqual(["Vault"]);
  expect(dom.host.querySelector('[role="tablist"]')).toBeNull();
});

it("includes Billing when served and opens the first search result from the compact index", async () => {
  (window.fleetd as unknown as { cloud: unknown }).cloud = { billing: () => Promise.resolve({ ok: true, billing: readBilling(BILLING_SAMPLES.warned) }) };
  await render("#/settings/general", true, true, [], true);
  const admin = nav()?.querySelector('[aria-label="Administration"]');
  expect([...(admin?.querySelectorAll("button") ?? [])].map((row) => row.textContent)).toEqual(["Usage", "Billing", "Audit log"]);
  const toggle = dom.host.querySelector<HTMLButtonElement>('button[aria-label="Settings pages"]');
  const search = nav()?.querySelector<HTMLInputElement>('input[type="search"]');
  if (!toggle || !search) throw new Error("missing index controls");
  await click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "AI & models");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => {
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle();
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(current()).toEqual(["AI & models"]);
  expect(search.value).toBe("");
});

it("keeps bots out of the index and restores the directory after visiting a bot's pages", async () => {
  await render("#/settings/projects", true, true, ["vault"]);
  expect(rows()).toEqual(["General", "Account", "Memory", "Bots", "AI & models", "People", "Connections", "Machines", "Vault", "Usage", "Audit log"]);
  const search = () => dom.host.querySelector<HTMLInputElement>('input[aria-label="Search bots"]');
  const list = () => dom.host.querySelector<HTMLElement>('[data-screen="settings.projects.list"]');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search(), "doc");
    search()?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(list()?.textContent).not.toContain("storefront");
  const directory = list();
  if (!directory) throw new Error("Missing directory");
  directory.scrollTop = 73;
  directory.dispatchEvent(new Event("scroll"));
  await click(button("docs"));
  expect(rows()).toEqual(["All bots", "General", "Instructions & memory", "Automations", "Rules & access"]);
  expect(screen()).toBe("settings.projects");
  expect(list()).toBeNull();
  await click(button("Rules & access"));
  expect(current()).toEqual(["Rules & access"]);
  expect(dom.host.querySelector('section[aria-label="Rules"]')).not.toBeNull();
  expect(dom.host.querySelector('section[aria-label="Name"]')).toBeNull();
  await click(button("All bots"));
  expect(search()?.value).toBe("doc");
  expect(list()?.scrollTop).toBe(73);
  expect(document.activeElement).toBe(button("docs"));
  await click(button("Bot defaults"));
  expect(search()).toBeNull();
  const back = dom.host.querySelector<HTMLButtonElement>('[aria-label="Back to Bots"]');
  if (!back) throw new Error("Missing way back to Bots");
  await click(back);
  expect(search()?.value).toBe("doc");
  expect(list()?.scrollTop).toBe(73);
  await click(button("People"));
  expect(screen()).toBe("settings.hub.people");
  expect(dom.host.querySelector('[role="tablist"]')).toBeNull();
  expect([...(nav()?.querySelectorAll('[role="group"]') ?? [])].map((group) => group.getAttribute("aria-label"))).toEqual(["Personal", "Bots & AI", "Workspace", "Administration"]);
  await click(button("Machines"));
  expect(screen()).toBe("settings.hub.machines");
});
