// @vitest-environment happy-dom
// The hosted sandbox provider in Hub › Machines' Providers (boat.dev), saying what it runs; Connect opens a sealed key
// field whose key goes to main only, never shown again; once connected, the limit and a menu with Test and Disconnect.
// Its dot and line are its real state: Starting…, Ready with how many run, Needs a Claude account (Connect), Couldn't
// start with why and its fix (Try again), a refused key (Test again). What runs where is two rows: Linux machine, a pick once
// there is more than one place, and Mac machine. A hub too old for sandbox_get shows no provider.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Machine, SandboxProviderState, SandboxState, SlotState } from "../../../shared/contracts";
import type { HubError, HubFrame } from "../../../shared/hub";
import type { SandboxKeyRequest } from "../../../shared/ipc";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { ProvidersGroup, WhatRunsWhere } from "./Places";
import { domRoot, settle } from "../dom.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-11-17T10:00:00.000Z";
const BOX = `${"A".repeat(43)}=`;
const KEY = "boat_0123456789abcdef";

const offRow = (provider: string): SandboxProviderState => ({ provider, connected: false, limit: 0 });
const off: SandboxState = { boxPubKey: BOX, placing: false, providers: [offRow("boat")] };
const withRow = (s: SandboxState, row: SandboxProviderState): SandboxState => ({ ...s, providers: s.providers.map((p) => (p.provider === row.provider ? row : p)) });
const boatOn = withRow(off, { provider: "boat", connected: true, limit: 5, check: { ok: true, at: AT } });

let calls: Array<{ tool: string; input: unknown }>;
let sealed: SandboxKeyRequest[];
let state: SandboxState | HubError;
let testAnswer: SandboxState;

beforeEach(() => {
  calls = [];
  sealed = [];
  state = off;
  snap = { machines: [], slots: { cap: 12, used: 0, queued: 0, perProject: [] } };
  testAnswer = boatOn;
  (globalThis as { fleetd?: unknown }).fleetd = {
    platform: "linux",
    secret: {
      sandboxKey: (_hub: string, request: SandboxKeyRequest) => {
        sealed.push(request);
        state = withRow(off, { provider: request.provider, connected: true, limit: 5, check: { ok: true, at: AT } });
        return Promise.resolve({ ok: true, output: state });
      },
    },
  };
});
afterEach(() => {
  document.body.innerHTML = "";
});
const dom = domRoot();

/** The hub's machines and slot board in its snapshot: its runner, and the live count and trouble. */
let snap: { machines: Machine[]; slots: SlotState } = { machines: [], slots: { cap: 12, used: 0, queued: 0, perProject: [] } };

const render = async () => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "1", protocol: 1, busy: [], admin: true, me: { personId: "p_aaaaaaaa", name: "Sam", role: "owner" } } });
      if (tool === "sandbox_get") return Promise.resolve("code" in state ? { ok: false, error: state } : { ok: true, output: state });
      if (tool === "sandbox_test") {
        state = testAnswer;
        return Promise.resolve({ ok: true, output: testAnswer });
      }
      if (tool === "sandbox_set" && "providers" in state) {
        const { provider, limit } = input as { provider: string; limit: number };
        state = { ...state, providers: state.providers.map((p) => (p.provider === provider ? { ...p, limit } : p)) };
        return Promise.resolve({ ok: true, output: state });
      }
      if (tool === "sandbox_disconnect") {
        state = off;
        return Promise.resolve({ ok: true, output: off });
      }
      return Promise.resolve({ ok: true, output: {} });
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
          <ProvidersGroup />
          <WhatRunsWhere />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: snap.machines, projects: [], slots: snap.slots } });
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
};

const row = (p: string) => dom.host.querySelector<HTMLElement>(`[data-sandbox="${p}"]`);
const within = (el: HTMLElement | null): ParentNode => el ?? dom.host;
const button = (name: string, where: ParentNode = dom.host) => [...where.querySelectorAll("button")].find((b) => b.textContent === name);
const click = async (b: HTMLElement | undefined) => {
  if (b === undefined) throw new Error("no such button");
  await act(async () => {
    b.click();
    await Promise.resolve();
  });
  await settle();
  await settle();
};
const typeInto = async (label: string, text: string) => {
  const input = dom.host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (input === null) throw new Error(`no field ${label}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};

it("connects boat.dev through a sealed field whose key goes to main only, then says it is ready", async () => {
  await render();
  await click(button("Connect", within(row("boat"))));
  expect(dom.host.querySelector("input[aria-label=\"fleetd's computers API key\"]")?.hasAttribute("data-secret")).toBe(true);
  expect(dom.host.querySelector("input[aria-label*='domain']")).toBeNull();
  expect(button("Connect", within(row("boat")))?.disabled).toBe(true);
  await typeInto("fleetd's computers API key", `  ${KEY}\n`);
  await click(button("Connect", within(row("boat"))));
  expect(sealed).toEqual([{ boxPubKey: BOX, provider: "boat", key: KEY }]);
  expect(JSON.stringify(calls)).not.toContain(KEY);
  expect(dom.host.textContent).not.toContain(KEY);
  expect(row("boat")?.getAttribute("data-sandbox-state")).toBe("connected");
  expect(words()).toBe("Ready · 0 of 5 running");
  expect(row("boat")?.querySelector("[data-mark='ready']")).not.toBeNull();
  expect(row("boat")?.querySelector("button[aria-haspopup='menu']")).not.toBeNull();
});
/** The row's line, without the button at its end. */
const words = () => row("boat")?.querySelector("[data-line]")?.textContent;
