// @vitest-environment happy-dom
// Settings in one window (D211), its sidebar one flat list: You (General, Your accounts, Your memory, Hubs & devices) and Projects (the list
// of projects, each opening its Project, Agents, Instructions & memory and Automations under tabs, all of that one
// project, and its built-in prompts from the foot of its Instructions) for everyone; the Hub group for owners and admins only (admin/Admin.dom.test.tsx). Old links land on the
// page that has their option now: a page that became a part of another (route.ts) opens that page at the part. General's Version & updates says which fleetd this app,
// the hub and each machine run, with Check for updates for everyone and Hub › Machines › Updates for an owner or admin only.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope, useDataLayer } from "../../src/data/react";
import { AppFrame, TopBar, UiProvider } from "../../ui";
import { SETTINGS_TABS } from "../shell/routes";
import { SettingsSheet } from "./SettingsSheet";
import { domRoot, settle } from "../dom.test-util";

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
              : undefined;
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

it("ends a fleetd cloud team's Team group with its owner's Delete team: one confirm, the name typed, the team's refusal shown", async () => {
  const deleteTeam = vi.fn((_hub: string, _name: string) =>
    Promise.resolve(
      deleteTeam.mock.calls.length === 1
        ? { ok: false, failure: { code: "running", message: "An agent is running in this workspace.", fix: "Stop them, then delete the workspace." } }
        : { ok: true },
    ),
  );
  (window.fleetd as unknown as { cloud: unknown }).cloud = { deleteTeam, billing: () => new Promise(() => undefined) };
  await render("#/settings/general", true, true, [], true);
  expect(rows().slice(-2)).toEqual(["Bot defaults", "Delete workspace"]);
  await click(button("Delete workspace", nav() as HTMLElement));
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

it("has no Delete team for an admin who isn't the owner, nor on a self-hosted hub", async () => {
  adminRole = "admin";
  await render("#/settings/general", true, true, [], true);
  expect(rows()).not.toContain("Delete workspace");
  dom.remount();
  adminRole = "owner";
  await render("#/settings/general", true);
  expect(rows()).not.toContain("Delete workspace");
});

// Every link Settings ever had (the palette's, a chat's, a notification's, a bookmark): the page it opens, the part of
// that page it lands on when its own page is gone, and the sidebar row shown as current.
const OLD_LINKS: ReadonlyArray<readonly [hash: string, page: string, part: string | null, row: string]> = [
  ["#/settings", "settings.general", null, "General"],
  ["#/settings/general", "settings.general", null, "General"],
  ["#/settings/accounts", "settings.accounts", null, "Accounts"],
  ["#/settings/ai", "settings.ai", null, "AI"],
  ["#/settings/vault", "settings.vault", null, "Vault"],
  ["#/settings/your-memory", "settings.your-memory", null, "Memory"],
  ["#/settings/devices", "settings.hubs", "settings.devices", "Workspaces & devices"],
  ["#/settings/hubs", "settings.hubs", null, "Workspaces & devices"],
  ["#/settings/projects", "settings.projects.list", null, "All bots"],
  ["#/settings/agents?for=devbox/docs", "settings.agents", null, "docs"],
  ["#/settings/instructions?for=devbox/docs", "settings.instructions", null, "docs"],
  ["#/settings/automations?for=devbox/docs", "settings.automations", null, "docs"],
  ["#/settings/project-vault?for=devbox/docs", "settings.project-vault", null, "docs"],
  ["#/settings/prompts?for=devbox/docs", "settings.prompts", null, "docs"],
  ["#/settings/hub/people", "settings.hub.people", null, "People"],
  ["#/settings/hub/usage", "settings.hub.usage", null, "Usage"],
  ["#/settings/hub/machines", "settings.hub.machines", null, "Machines"],
  ["#/settings/hub/providers", "settings.ai", null, "AI"],
  ["#/settings/hub/audit", "settings.hub.audit", null, "Audit log"],
  ["#/settings/hub/share", "settings.hub.share", null, "Share links"],
  ["#/settings/hub/updates", "settings.hub.machines", "settings.hub.updates", "Machines"],
  ["#/settings/hub/profiles", "settings.ai", null, "AI"],
  ["#/settings/hub/agents", "settings.hub.agents", null, "Bot defaults"],
  ["#/settings/hub/tools", "settings.hub.agents", "settings.hub.tools", "Bot defaults"],
  ["#/settings/hub/instructions", "settings.hub.instructions", null, "Bot defaults"],
  ["#/settings/hub/vault", "settings.hub.vault", null, "Bot defaults"],
  ["#/settings/hub/prompts", "settings.hub.prompts", null, "Bot defaults"],
  ["#/settings/hub/github", "settings.hub.github", null, "GitHub"],
  ["#/settings/hub/accounts", "settings.hub.github", null, "GitHub"],
];

it("covers every tab the routes know with a link that still opens", () => {
  const path = (tab: string) => `#/settings/${tab.startsWith("hub.") ? `hub/${tab.slice(4)}` : tab}`;
  const covered = new Set([...OLD_LINKS.map(([hash]) => hash.split("?")[0]), "#/settings/hub/billing", "#/settings/hub/signin", "#/settings/hub/browser", "#/settings/hub/setup"]);
  expect(SETTINGS_TABS.map(path).filter((h) => !covered.has(h))).toEqual([]);
});

it("keeps a member out of every Hub link, whichever page holds it now", async () => {
  // Providers and its profiles were the Workspace group's: AI, which holds them now, is everyone's.
  for (const [hash] of OLD_LINKS.filter(([h, page]) => h.startsWith("#/settings/hub/") && page !== "settings.ai")) {
    await render(hash, false);
    expect(screen(), hash).toBe("settings.hub.denied");
    expect(current(), hash).toEqual([]);
    dom.remount();
  }
});
