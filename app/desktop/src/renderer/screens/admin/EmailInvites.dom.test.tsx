// @vitest-environment happy-dom
// People on a fleetd cloud team: an owner or admin invites by email (the plus), a sent invite says the person gets an
// email and signs in with it, a refusal is one line by the field in the team's words, and who is invited is listed with
// Revoke. A member reaches no People page, and the team is never asked. A self-hosted hub's People is today's: the
// invite link, nothing of email, and the cloud never asked. The page's calls go to main as the preload sends them
// (window.fleetd.cloud); main's side against the stand-in team is src/main/cloud/invites.test.ts.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { InviteRequest } from "../../../shared/cloud";
import type { AccountsInvite, HubInfoOutput, PeopleListOutput, Person } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import type { PairFailure } from "../../../shared/pairing";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope, useDataLayer } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { preloadSettingsTab, SettingsScreen } from "../settings/SettingsScreen";

beforeAll(() => preloadSettingsTab("hub.people"));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-19T10:00:00.000Z";
const person = (personId: string, name: string, role: Person["role"]): Person => ({ personId, name, role, createdAt: AT });
const sam = person("p_aaaaaaaa", "Sam Rivera", "owner");
const alice = person("p_bbbbbbbb", "Alice Chen", "admin");
const bob = person("p_cccccccc", "Bob Okafor", "member");
const people: PeopleListOutput = { people: [sam, alice, bob], devices: [], invites: [], me: sam.personId };
const dayAhead = () => new Date(Date.now() + 6.5 * 86_400_000).toISOString();

let host: HTMLDivElement;
let root: Root;
/** What the page asked main for, in order. */
let asked: string[];
/** The team's open invites, as the stand-in keeps them. */
let invites: AccountsInvite[];
/** The team's answer to the next invite instead of making one. */
let refuse: PairFailure | null;
/** The team's answer to the next revoke: the invite was used or gone meanwhile. */
let gone: boolean;

beforeEach(() => {
  asked = [];
  invites = [{ inviteId: "inv_aaaaaaaaaa", email: "dana@example.com", role: "member", createdAt: AT, expiresAt: dayAhead() }];
  refuse = null;
  gone = false;
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    copy: () => Promise.resolve(),
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
    cloud: {
      invites: (hub: string) => {
        asked.push(`invites ${hub}`);
        return Promise.resolve({ ok: true, invites: [...invites] });
      },
      invite: (hub: string, request: InviteRequest) => {
        asked.push(`invite ${hub} ${request.email} ${request.role}`);
        if (refuse !== null) return Promise.resolve({ ok: false, failure: refuse });
        const invite = { inviteId: "inv_bbbbbbbbbb", email: request.email.toLowerCase(), role: request.role, createdAt: AT, expiresAt: dayAhead() };
        invites = [invite, ...invites];
        return Promise.resolve({ ok: true, invite });
      },
      revokeInvite: (hub: string, inviteId: string) => {
        asked.push(`revoke ${hub} ${inviteId}`);
        invites = invites.filter((i) => i.inviteId !== inviteId);
        if (gone) return Promise.resolve({ ok: false, failure: { code: "not_found", message: `No open invite ${inviteId}.`, fix: "List the open invites to see which are left." } });
        return Promise.resolve({ ok: true });
      },
    },
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  window.location.hash = "#/settings/hub/people";
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

/** The one hub, a cloud team's (`cloud`) or a self-hosted one, as `me`. */
function Team({ cloud }: { cloud: boolean }) {
  const layer = useDataLayer();
  return (
    <HubScope hub={{ id: layer.hub, label: "acme", layer, ...(cloud ? { cloud: true as const } : {}) }}>
      <SettingsScreen />
    </HubScope>
  );
}

const render = async (me: Person, cloud: boolean, list: () => PeopleListOutput = () => people) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const info: Partial<HubInfoOutput> = { me, admin: me.role !== "member" };
  const hub: HubApi = {
    call: (tool) =>
      Promise.resolve({
        ok: true,
        output:
          tool === "hub_info"
            ? { version: "0.0.0", protocol: 1, busy: [], ...info }
            : tool === "people_list"
              ? list()
              : tool === "workspace_usage"
                ? { members: [] }
              : tool === "setup_list"
                ? { steps: [], requiredLeft: 0 }
                : {},
      }),
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <Team cloud={cloud} />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "https://acme.fleetd.dev", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 4; i++) await settle();
};
const has = (text: string) => [...host.querySelectorAll("button")].some((x) => x.textContent.trim() === text || x.getAttribute("aria-label") === text);
const row = (name: string) => host.querySelector<HTMLElement>(`[role='listitem'][aria-label='${name}']`);

it("shows a member of a cloud team neither the field nor the invites, and never asks the team", async () => {
  await render(bob, true);
  expect(host.querySelector("[data-screen='settings.hub.members']")).not.toBeNull();
  expect(has("Invite by email")).toBe(false);
  expect(row("dana@example.com")).toBeNull();
  expect(asked).toEqual([]);
});
