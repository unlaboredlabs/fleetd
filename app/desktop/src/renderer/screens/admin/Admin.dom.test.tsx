// @vitest-environment happy-dom
// Settings' Hub group (D211): hidden from members (no Hub group in Settings' sidebar, and a Hub page says it is for
// owners and admins); Settings' entry saying how much setup is left; an invite created with a name and role, its link
// copied once, and an open one revoked; a role changed and a person removed, each the call the hub expects.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { HubInfoOutput, PeopleListOutput, Person } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { Sidebar } from "../shell/Sidebar";
import { preloadAllSettings, SettingsScreen } from "../settings/SettingsScreen";
import { SettingsSheet } from "../settings/SettingsSheet";

beforeAll(() => preloadAllSettings());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-19T10:00:00.000Z";
const person = (personId: string, name: string, role: Person["role"]): Person => ({ personId, name, role, createdAt: AT });
const sam = person("p_aaaaaaaa", "Sam Rivera", "owner");
const alice = person("p_bbbbbbbb", "Alice Chen", "admin");
const bob = person("p_cccccccc", "Bob Okafor", "member");
const ref = (p: Person) => ({ personId: p.personId, name: p.name });
const device = (keyId: string, name: string, p: Person) => ({
  keyId,
  name,
  prefix: keyId,
  kind: "human" as const,
  grants: [{ role: "admin" as const, machines: "*" as const }],
  createdAt: AT,
  person: ref(p),
});
const people: PeopleListOutput = {
  people: [sam, alice, bob],
  devices: [device("k1", "MacBook", sam), device("k2", "ThinkPad", alice), device("k3", "iMac", bob)],
  invites: [{ inviteId: "inv_aaaaaaaa", person: { personId: "p_dddddddd", name: "Dana Ito" }, state: "open", createdAt: AT, expiresAt: new Date(Date.now() + 6.5 * 86_400_000).toISOString(), createdBy: ref(sam) }],
  me: sam.personId,
};
/** What the workspace tells a member of its usage: their own row alone. */
const counts = { agents: 1, agentMs: 60_000, approvals: 0, failed: 0, merged: 1, messages: 3, orders: 1, tokens: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 1000, outputTokens: 200, valueUsd: 4.2 } };
const ownUsage = { bots: [], days: [], members: [{ person: ref(bob), role: "member", counts }], total: counts };
const LINK = "fleetd://pair?hub=http%3A%2F%2Fdevbox%3A4790&code=ABCD-2345";

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ tool: string; input: unknown }>;
let copied: string[];
/** Required setup steps the hub says are left. */
let setupLeft: number;

beforeEach(() => {
  calls = [];
  copied = [];
  setupLeft = 0;
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    copy: (text: string) => (copied.push(text), Promise.resolve()),
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
    // The sheet opens on General, whose presence switch main keeps.
    app: { presence: () => Promise.resolve(false) },
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

function Entry() {
  return (
    <TooltipProvider>
      <Sidebar projects={[]} screen={{ id: "home", at: "hub" }} jumpHints={false} factory={false} go={() => undefined} />
    </TooltipProvider>
  );
}

/**
 * `old`: a hub from before people, which has none of the people tools; `info: null`, not even hub_info. `what`: the
 * Settings page the route names, the main sidebar, or Settings' own sidebar.
 */
const render = async (info: Partial<HubInfoOutput> | null, what: "page" | "sidebar" | "settings" = "page", old = false, down = false) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if ((old && tool !== "hub_info") || (info === null && tool === "hub_info")) return Promise.resolve({ ok: false, error: { code: "not_found", message: `No tool ${tool}.` } });
      if (down) return Promise.resolve({ ok: false, error: { code: "offline", message: "Not connected to the workspace.", fix: "Wait for the connection to come back." } });
      const output =
        tool === "hub_info"
          ? { version: "0.0.0", protocol: 1, busy: [], ...info }
          : tool === "people_list"
            ? people
            : tool === "workspace_usage"
            ? ownUsage
            : tool === "invite_create"
              ? {
                  invite: { inviteId: "inv_bbbbbbbb", person: { personId: "p_eeeeeeee", name: "Eve Park" }, state: "open", createdAt: AT, expiresAt: "2026-10-26T10:00:00.000Z" },
                  code: "ABCD-2345",
                  link: LINK,
                  hubUrl: "http://devbox:4790",
                }
              : tool === "invite_revoke"
                ? { invite: { ...people.invites[0], state: "revoked" } }
                : tool === "person_set"
                  ? { person: { ...bob, role: "admin" } }
                  : tool === "person_remove"
                    ? { person: { ...bob, removedAt: AT }, revoked: 1 }
                    : tool === "project_remove"
                    ? { ok: true }
                    : tool === "setup_list"
                      ? { steps: [], requiredLeft: setupLeft }
                      : {};
      return Promise.resolve({ ok: true, output });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          {what === "page" ? (
            <SettingsScreen />
          ) : what === "sidebar" ? (
            <Entry />
          ) : (
            <TooltipProvider>
              <SettingsSheet onClose={() => undefined} />
            </TooltipProvider>
          )}
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } });
    await new Promise((r) => setTimeout(r, 0));
    if (down) listener({ t: "state", state: { phase: "retrying", hub: "devbox:4790", reason: "Nothing is listening at 127.0.0.1:4790.", retryAt: Date.now() + 7000 } });
  });
  // hub_info first, then the page's own reads.
  for (let i = 0; i < 3; i++) await settle();
};
const sent = (tool: string) => calls.filter((c) => c.tool === tool).map((c) => c.input);

it("tells a member who follows a link to a Hub page that it isn't theirs, and reads nothing of it", async () => {
  for (const hash of ["#/settings/hub/usage", "#/settings/hub/accounts", "#/settings/hub/setup", "#/settings/hub/prompts"]) {
    window.location.hash = hash;
    await render({ me: bob, admin: false });
    expect(host.querySelector("[data-screen='settings.hub.denied']"), hash).not.toBeNull();
    expect(host.textContent).toContain("This page is for the workspace's owners and admins.");
    act(() => root.unmount());
    root = createRoot(host);
  }
  expect(sent("people_list")).toEqual([]);
  expect(sent("claude_settings_get")).toEqual([]);
});

it("shows a member everyone's name and role, read only, and their own spending", async () => {
  window.location.hash = "#/settings/hub/people";
  await render({ me: bob, admin: false });
  const row = (name: string) => host.querySelector<HTMLElement>(`[role='listitem'][aria-label='${name}']`);
  expect(row("Sam Rivera")?.textContent).toContain("Owner");
  expect(row("Alice Chen")?.textContent).toContain("Admin");
  expect(row("Bob Okafor")?.textContent).toMatch(/You.*Member/u);
  // Nothing to press, and nobody's devices, accounts or invites.
  expect(host.querySelectorAll("[data-screen='settings.hub.members'] button, [data-screen='settings.hub.members'] [role='combobox']").length).toBe(0);
  expect(host.textContent).not.toMatch(/ThinkPad|device|Dana Ito|Invite someone/u);
  for (const tool of ["claude_accounts_get", "github_app_get", "usage_status"]) expect(sent(tool), tool).toEqual([]);
  expect(host.querySelector("[aria-label='Your spending']")?.textContent).toContain("$4.20 in the last 30 days");
});
