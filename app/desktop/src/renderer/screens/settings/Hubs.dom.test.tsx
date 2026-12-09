// @vitest-environment happy-dom
// Settings › You › Hubs & devices › Restart hub: an admin of the hub has the button on its row and a member has none; it asks
// first, saying what a restart does; confirmed, it calls hub_restart, the row says Restarting the hub… until the hub
// has been away and is back, then how many leads start again; a refusal shows with its fix; a hub that never goes away
// is said to be still up.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CallOutcome, HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { HubsSettings } from "./Hubs";
import { DetailHost } from "./ListDetail";
import { revealNext } from "./reveal";
import { resetServes } from "../admin/role";
import { chooseFromRow, menuItems, openRowMenu } from "./rowMenu.testing";
import { domRoot, settle } from "../dom.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const HUB = "http://devbox.tail1234.ts.net:4790";
const LIVE: HubFrame = { t: "state", state: { phase: "live", hub: HUB, protocol: 1 } };

let calls: string[];
let restart: () => Promise<CallOutcome>;
let send: (frame: HubFrame) => void;

beforeEach(() => {
  resetServes();
  calls = [];
  restart = () => Promise.resolve({ ok: true, output: { leads: 0, next: "The workspace restarts now." } });
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null, pair: { store: () => Promise.resolve({ kind: "os" }) } });
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const dom = domRoot();

/**
 * Settings › You › Hubs & devices on a connected hub; `admin`: what hub_info says of this app's person; `leftOut`: the
 * tools it doesn't serve, as fleetd cloud says (absent from a self-run hub).
 */
const render = async (admin: boolean, leftOut?: string[]) => {
  send = () => undefined;
  const hub: HubApi = {
    call: (tool) => {
      calls.push(tool);
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "0.0.0", protocol: 1, busy: [], admin, ...(leftOut === undefined ? {} : { leftOut }) } });
      if (tool === "hub_restart") return restart();
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <DetailHost>
            <HubsSettings />
          </DetailHost>
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    send(LIVE);
    send({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 3; i++) await settle();
};
const must = <T,>(found: T | null | undefined, what: string): T => {
  if (found === null || found === undefined) throw new Error(`no ${what}`);
  return found;
};
// The hub's row: the one with the hub's "…" menu (Name and colour, Restart hub, Disconnect).
const trigger = () => must(dom.host.querySelector<HTMLButtonElement>("section button[aria-label$=': more']"), "workspace menu");
const row = () => must(trigger().closest<HTMLElement>("section"), "workspace row");
/** What the hub's "…" menu offers, closed again after. */
const offered = () => {
  openRowMenu(trigger().getAttribute("aria-label")?.replace(/: more$/u, "") ?? "");
  const items = menuItems();
  act(() => {
    document.querySelector("[role='menu']")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  return items;
};

it("opens the workspace's name and color as its own page in the list's place, and Back finds the list again", async () => {
  await render(false);
  const name = trigger().getAttribute("aria-label")?.replace(/: more$/u, "") ?? "";
  await chooseFromRow(name, "Name and color…");
  const page = must(document.querySelector<HTMLElement>("[data-screen='settings.hubs.name']"), "name page");
  expect(page.querySelector("input")).not.toBeNull();
  expect(page.querySelector("[role='radiogroup'][aria-label='Color']")).not.toBeNull();
  expect(row().closest("[hidden]")).not.toBeNull();
  act(() => {
    must(document.querySelector<HTMLButtonElement>("button[aria-label='Back to Workspaces & devices']"), "back").click();
  });
  expect(document.querySelector("[data-screen='settings.hubs.name']")).toBeNull();
  expect(row().closest("[hidden]")).toBeNull();
});

it("closes an open item when a search result or a link lands on the page, and reveals it on the list", async () => {
  await render(false);
  const name = trigger().getAttribute("aria-label")?.replace(/: more$/u, "") ?? "";
  await chooseFromRow(name, "Name and color…");
  expect(document.querySelector("[data-screen='settings.hubs.name']")).not.toBeNull();
  act(() => revealNext("hubs.add"));
  await settle();
  expect(document.querySelector("[data-screen='settings.hubs.name']")).toBeNull();
  expect(row().closest("[hidden]")).toBeNull();
  const focused = document.activeElement;
  expect(focused === null || focused === document.body).toBe(false);
  expect(focused?.closest("[hidden]")).toBeNull();
  expect(focused?.closest("[data-part='hubs.add']")).not.toBeNull();
});

it("shows Restart hub to an admin of the hub, and nothing of it to a member", async () => {
  await render(false);
  expect(row().textContent).toContain("Connected");
  expect(offered()).not.toContain("Restart workspace…");
  dom.remount();
  await render(true);
  expect(offered()).toContain("Restart workspace…");
});
