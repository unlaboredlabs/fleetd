// @vitest-environment happy-dom
// Settings › You › Hubs & devices, at Your devices (its old link opens there): only your own devices; Open on your phone
// is the same dialog as your menu's, on a cloud workspace with its one-time link and never a pairing code. Each device but
// this one signs out once confirmed (device_revoke), and leaves the list; the confirm says how many hub links made on it
// go with it.
import { act } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type { AgentKeyInfo, PeopleListOutput, Person } from "../../../shared/contracts";
import type { CallOutcome, HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import type { HubSet } from "../../src/data/hubs";
import { HubScope, HubsProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { preloadSettingsTab, SettingsScreen } from "./SettingsScreen";
import { click, domRoot, settle } from "../dom.test-util";

beforeAll(() => preloadSettingsTab("hubs"));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-19T10:00:00.000Z";
const person = (personId: string, name: string): Person => ({ personId, name, role: "owner", createdAt: AT });
const sam = person("p_aaaaaaaa", "Sam Rivera");
const alice = person("p_bbbbbbbb", "Alice Chen");
const device = (keyId: string, name: string, p: Person): AgentKeyInfo => ({
  keyId,
  name,
  prefix: keyId,
  kind: "human",
  grants: [{ role: "admin", machines: "*" }],
  createdAt: AT,
  person: { personId: p.personId, name: p.name },
});
const LINK = "fleetd://pair?hub=http%3A%2F%2Fdevbox.tail1234.ts.net%3A4790&code=ABCD-2345";

let calls: Array<{ tool: string; input: unknown }>;
let people: PeopleListOutput;
let pairCode: () => CallOutcome;
let send: (frame: HubFrame) => void;

beforeEach(() => {
  calls = [];
  people = { people: [sam, alice], devices: [device("k1", "MacBook", sam), device("k2", "ThinkPad", alice)], invites: [], me: sam.personId };
  pairCode = () => ({
    ok: true,
    output: { code: "ABCD-2345", link: LINK, hubUrl: "http://devbox.tail1234.ts.net:4790", expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() },
  });
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
    pair: { store: () => new Promise(() => undefined) },
    cloud: { phoneLink: () => Promise.resolve({ ok: true, link: `https://fleetd.sh/phone#fp_${"Q".repeat(43)}`, expiresAt: new Date(Date.now() + 2 * 60_000).toISOString() }) },
  });
  window.location.hash = "#/settings/devices";
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  window.location.hash = "";
});
const dom = domRoot();

/** Settings › Hubs & devices, connected to a hub this app reaches at `appUrl`. */
const render = async (appUrl = "http://devbox.tail1234.ts.net:4790", cloud = false) => {
  send = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "people_list") return Promise.resolve({ ok: true, output: people });
      if (tool === "pair_code_create") return Promise.resolve(pairCode());
      if (tool === "device_revoke") {
        const keyId = (input as { keyId: string }).keyId;
        const gone = people.devices.find((d) => d.keyId === keyId);
        if (gone === undefined) return Promise.resolve({ ok: false, error: { code: "not_found", message: `No device ${keyId}.` } });
        people = { ...people, devices: people.devices.filter((d) => d !== gone) };
        return Promise.resolve({ ok: true, output: { device: { ...gone, revokedAt: AT } } });
      }
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "0.0.0", protocol: 1, busy: [], me: sam, admin: true } });
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  const acme = { id: layer.hub, label: "acme", layer, ...(cloud ? { cloud: true as const } : {}) };
  const set = Object.assign(createStore<HubSet>()(() => ({ hubs: [acme] })), { start: () => layer.start() });
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <HubsProvider hubs={set}>
          <HubScope hub={acme}>
            <SettingsScreen />
          </HubScope>
        </HubsProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    send({ t: "state", state: { phase: "live", hub: appUrl, protocol: 1 } });
    send({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
};

const button = (text: string, within: ParentNode = dom.host) => {
  // By its words, or by its name for a button that is only an icon (a plus).
  const b = [...within.querySelectorAll("button")].find((x) => x.textContent.trim() === text || x.getAttribute("aria-label") === text);
  if (b === undefined) throw new Error(`no button ${text}`);
  return b;
};
const rows = () => [...dom.host.querySelectorAll("[role='list'][aria-label='Your devices'] [role='listitem']")].map((r) => r.getAttribute("aria-label"));
const row = (name: string) => {
  const el = dom.host.querySelector<HTMLElement>(`[role='listitem'][aria-label='${name}']`);
  if (el === null) throw new Error(`no row ${name}`);
  return el;
};
const sent = (tool: string) => calls.filter((c) => c.tool === tool).map((c) => c.input);

it("signs out another device once confirmed, never this one", async () => {
  people = { ...people, devices: [...people.devices, device("k3", "iPhone", sam)], thisDevice: "k1" };
  await render();
  expect(rows()).toEqual(["MacBook", "iPhone"]);
  expect(row("MacBook").textContent).toContain("this computer");
  expect(() => button("Sign out", row("MacBook"))).toThrow();

  // Cancel sends nothing.
  await click(button("Sign out", row("iPhone")));
  expect(document.body.textContent).toContain("It stops working on this workspace at once. To use it again, pair it again.");
  await click(button("Cancel", document));
  expect(sent("device_revoke")).toEqual([]);
  expect(rows()).toEqual(["MacBook", "iPhone"]);

  await click(button("Sign out", row("iPhone")));
  await click(button("Sign out iPhone", document));
  expect(sent("device_revoke")).toEqual([{ keyId: "k3" }]);
  for (let i = 0; i < 3; i++) await settle();
  expect(rows()).toEqual(["MacBook"]);
});

it("on a cloud workspace, opens the phone with the one-time link, never a pairing code", async () => {
  await render("https://acme.fleetd.dev", true);
  await click(button("Open on your phone"));
  for (let i = 0; i < 3; i++) await settle();
  expect(document.body.querySelector("svg[aria-label='QR code to open fleetd on your phone']")).not.toBeNull();
  expect(sent("pair_code_create")).toEqual([]);
  expect(document.body.textContent).not.toContain("ABCD-2345");
});

it("on a workspace of your own, shows its pairing code with the address and code to type", async () => {
  await render();
  await click(button("Open on your phone"));
  for (let i = 0; i < 3; i++) await settle();
  expect(sent("pair_code_create")).toEqual([{ hubUrl: "http://devbox.tail1234.ts.net:4790" }]);
  expect(document.body.textContent).toContain("ABCD-2345");
});
