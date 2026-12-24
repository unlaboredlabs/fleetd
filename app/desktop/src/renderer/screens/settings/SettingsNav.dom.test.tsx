// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope, useDataLayer } from "../../src/data/react";
import { AppFrame, TopBar, UiProvider } from "../../ui";
import { PHONE } from "../../ui/lib/touch";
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

it("opens on the list of pages on a phone, whichever workspace it is on, and on the page a link names", async () => {
  const listed = () => dom.host.querySelector("[data-index-open]") !== null;
  await render("#/settings/general?at=acme", true);
  expect(listed()).toBe(false);
  await act(async () => dom.root.render(null));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE, addEventListener: () => undefined, removeEventListener: () => undefined }));
  for (const [hash, list] of [["#/settings/general", true], ["#/settings/general?at=acme", true], ["#/settings/devices?at=acme", false]] as const) {
    await render(hash, true);
    expect(listed(), hash).toBe(list);
    await act(async () => dom.root.render(null));
  }
});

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
