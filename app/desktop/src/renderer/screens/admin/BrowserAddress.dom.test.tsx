// @vitest-environment happy-dom
// Settings › Workspace › Browser address on a fleetd cloud workspace: off by default with the computers' own address,
// Through my computer with a machine picked (an offline one says so, and the state's problem shows), My own proxy with
// a URL checked before it's sealed and sent by main (never through the workspace call itself), Off again; a workspace
// without the tools says so; a self-hosted workspace has no such page.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserEgressSetInput, BrowserEgressState } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope, useDataLayer } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { BrowserAddress } from "./BrowserAddress";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const me = { personId: "p_aaaaaaaa", name: "Sam Rivera", role: "owner" as const, createdAt: "2026-09-01T08:00:00.000Z" };

let host: HTMLDivElement;
let root: Root;
let state: BrowserEgressState;
let sets: BrowserEgressSetInput[];
let sealed: { hub: string; boxPubKey: string; url: string }[];
let missing: boolean;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  state = {
    mode: "off",
    address: "203.0.113.7",
    hubBoxKey: "box-key",
    machines: [
      { machineId: "studio", name: "Studio Mac", online: true },
      { machineId: "laptop", name: "Laptop", online: false },
    ],
  };
  sets = [];
  sealed = [];
  missing = false;
  (globalThis as { fleetd?: unknown }).fleetd = {
    platform: "linux",
    secret: {
      browserProxy: (hub: string, request: { boxPubKey: string; url: string }) => {
        sealed.push({ hub, ...request });
        state = { ...state, mode: "proxy", proxy: { scheme: "http", host: "proxy.example.com", port: 8080 }, address: "198.51.100.4" };
        return Promise.resolve({ ok: true, output: state });
      },
    },
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  window.location.hash = "";
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

function Scoped({ cloud, children }: { cloud: boolean; children: ReactNode }) {
  const layer = useDataLayer();
  return <HubScope hub={{ id: layer.hub, label: "acme", layer, ...(cloud ? { cloud: true as const } : {}) }}>{children}</HubScope>;
}

const render = async (cloud = true) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "1", protocol: 1, busy: [], admin: true, me } });
      if (missing && tool.startsWith("browser_egress")) return Promise.resolve({ ok: false, error: { code: "not_found", message: `no tool ${tool}` } });
      if (tool === "browser_egress_get") return Promise.resolve({ ok: true, output: state });
      if (tool === "browser_egress_set") {
        const set = input as BrowserEgressSetInput;
        sets.push(set);
        const machine = state.machines.find((m) => m.machineId === set.machineId);
        state =
          set.mode === "machine" && machine !== undefined
            ? {
                ...state,
                mode: "machine",
                machineId: machine.machineId,
                machineName: machine.name,
                machineOnline: machine.online,
                ...(machine.online ? { address: "192.0.2.50" } : { problem: `${machine.name} is offline: browser sessions can't start until it's back.` }),
              }
            : { mode: "off", address: "203.0.113.7", hubBoxKey: state.hubBoxKey, machines: state.machines };
        return Promise.resolve({ ok: true, output: state });
      }
      return Promise.resolve({ ok: true, output: {} });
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
          <Scoped cloud={cloud}>
            <BrowserAddress />
          </Scoped>
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "acme.fleetd.dev", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [], chats: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  await settle();
};

const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
  await settle();
  await settle();
};

const button = (name: string) => {
  const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent.trim() === name);
  if (found === undefined) throw new Error(`no button ${name}`);
  return found;
};

const pick = async (label: string, option: string) => {
  const trigger = host.querySelector<HTMLElement>(`[role='combobox'][aria-label='${label}']`);
  if (trigger === null) throw new Error(`no picker ${label}`);
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await settle();
  const found = [...document.querySelectorAll<HTMLElement>("[role='option']")].find((o) => o.textContent === option);
  if (found === undefined) throw new Error(`no option ${option}: ${[...document.querySelectorAll("[role='option']")].map((o) => o.textContent).join(", ")}`);
  await click(found);
};

const type = async (input: HTMLInputElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};

const mode = () => host.querySelector("[data-egress-mode]")?.getAttribute("data-egress-mode");
const address = () => host.querySelector("[data-egress-address]")?.textContent;

it("is off by default, showing the computers' own address", async () => {
  await render();
  expect(host.querySelector("[data-screen='settings.hub.browser']")).not.toBeNull();
  expect(mode()).toBe("off");
  expect(address()).toBe("203.0.113.7");
  expect(host.textContent).toContain("Browsers go out from fleetd's computers' own addresses.");
  expect(host.textContent).toContain("Only browsers go through it.");
  expect(host.querySelector("[aria-label='Computer browsers go out through']")).toBeNull();
});

it("goes out through a computer the admin picks, and says so plainly while it's offline", async () => {
  await render();
  await pick("Where browsers go out", "Through my computer");
  // Nothing changes until Save.
  expect(sets).toEqual([]);
  await click(button("Save"));
  expect(sets).toEqual([{ mode: "machine", machineId: "studio" }]);
  expect(mode()).toBe("machine");
  expect(address()).toBe("192.0.2.50");
  expect(host.textContent).toContain("Browsers go out through Studio Mac.");
  await pick("Computer browsers go out through", "Laptop (offline)");
  await click(button("Save"));
  expect(sets.at(-1)).toEqual({ mode: "machine", machineId: "laptop" });
  expect(host.textContent).toContain("Laptop is offline: browser sessions can't start until it's back.");
  // Off right away, from the picker.
  await pick("Where browsers go out", "Off");
  expect(sets.at(-1)).toEqual({ mode: "off" });
  expect(mode()).toBe("off");
});

it("seals a pasted proxy URL in main, after checking it, and never sends it through the workspace call", async () => {
  await render();
  await pick("Where browsers go out", "My own proxy");
  const input = host.querySelector<HTMLInputElement>("input[aria-label='Proxy URL']");
  if (input === null) throw new Error("no proxy field");
  await type(input, "ftp://u:hunter2@proxy.example.com:21");
  expect(host.textContent).toContain("starts with http://");
  expect(host.textContent).not.toContain("hunter2");
  expect(button("Save").disabled).toBe(true);
  await type(input, "http://u:hunter2@proxy.example.com:8080");
  await click(button("Save"));
  expect(sealed).toEqual([{ hub: "hub", boxPubKey: "box-key", url: "http://u:hunter2@proxy.example.com:8080" }]);
  expect(sets).toEqual([]);
  expect(mode()).toBe("proxy");
  expect(address()).toBe("198.51.100.4");
  expect(host.textContent).toContain("Browsers go out through your proxy at proxy.example.com:8080.");
  expect(host.textContent).not.toContain("hunter2");
  expect(host.querySelector<HTMLInputElement>("input[aria-label='Proxy URL']")?.value).toBe("");
});

it("shows a kept proxy at an IPv6 address in brackets, so its port doesn't read as part of the address", async () => {
  // The workspace sends the host bare, as the contract has it.
  state = { ...state, mode: "proxy", proxy: { scheme: "http", host: "2a02:a46c:fae8:0:3a05:25ff:fe3a:f7bd", port: 28473 } };
  await render();
  expect(host.textContent).toContain("Now http://[2a02:a46c:fae8:0:3a05:25ff:fe3a:f7bd]:28473. Paste a new URL to change it.");
  expect(host.textContent).toContain("Browsers go out through your proxy at [2a02:a46c:fae8:0:3a05:25ff:fe3a:f7bd]:28473.");
});

it("says so on a workspace without the tools yet", async () => {
  missing = true;
  await render();
  expect(host.textContent).toContain("This workspace can't send its browsers out through another address yet.");
});

it("has no page on a self-hosted workspace", async () => {
  await render(false);
  expect(host.querySelector("[data-screen='settings.hub.browser']")).toBeNull();
});
