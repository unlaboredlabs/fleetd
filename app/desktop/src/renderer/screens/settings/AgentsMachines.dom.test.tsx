// @vitest-environment happy-dom
// A machine's agents, on its page in Hub › Machines: how many at once (where that comes from in its hover, what runs now
// beside it), the slider that sets it and the way back to auto; the workspace's fleet cap beside them, an admin's alone, which a bot's slider
// goes up to and names at its top; and Settings → Projects → Agents' project slider past
// its machine's cap, which says the machine holds it, with the way to that machine's page for an owner or admin and
// nothing more for anyone else.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SlotState } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { AgentsSettings, MachineCap } from "./Agents";
import { FleetCap } from "./FleetCap";
import { WhatRunsWhere } from "./Places";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Settings search reads the platform when it loads, before any test runs.
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-26T10:00:00.000Z";
const storefront = { machineId: "devbox", projectId: "storefront" };
// devbox: 60 GB, whose memory term fits 22. builder: set to 40. storefront set to 30, under a fleet cap of 50.
const slots: SlotState = {
  cap: 50,
  fleetCap: 50,
  used: 22,
  queued: 8,
  perMachine: [
    { machineId: "devbox", cap: 22, auto: 22, running: 22, why: "memory 60 GB, about 2 GB an agent" },
    { machineId: "builder", cap: 40, maxAgents: 40, auto: 28, running: 0, why: "28 of 32 CPUs" },
  ],
  perProject: [{ projectRef: storefront, maxAgents: 30, own: true, running: 22, queued: 8 }],
};

const snapshot: HubFrame = {
  t: "snapshot",
  snapshot: {
    cursor: 1,
    attention: [],
    machines: [{ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [] }],
    projects: [
      {
        machineId: "devbox",
        projectId: "storefront",
        title: "storefront",
        workspaceRoot: "/home/w/src/storefront",
        threads: { running: 0, waiting: 0, idle: 0, failed: 0 },
        lastActivityAt: AT,
      },
    ],
    slots,
  },
};

/** The hub's slot state after a machine change, as cap_set answers it. */
function setMachine(now: SlotState, input: { machineId: string; maxAgents?: number; auto?: boolean }): SlotState {
  const perMachine = (now.perMachine ?? []).map((m) => {
    if (m.machineId !== input.machineId) return m;
    if (input.auto === true) return { machineId: m.machineId, cap: m.auto, auto: m.auto, running: m.running, why: m.why };
    const n = input.maxAgents ?? m.cap;
    return { ...m, cap: n, maxAgents: n };
  });
  return { ...now, perMachine };
}

let host: HTMLDivElement;
let root: Root;
/** The cap_set calls, in turn; the page's reads aside. */
let calls: { tool: string; input: unknown }[];

beforeEach(() => {
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
  calls = [];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** `page`: each machine's cap as its page shows it, or storefront's Settings → Projects › Agents. `admin`: what hub_info
 * says of the key. */
const render = async (page: "hub" | "settings" | "both" = "hub", admin?: boolean, start: SlotState = slots) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  let now = start;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "cap_set") {
        calls.push({ tool, input });
        const machine = (input as { machine?: { machineId: string; maxAgents?: number; auto?: boolean } }).machine;
        if (machine !== undefined) now = setMachine(now, machine);
        const cap = (input as { cap?: number }).cap;
        if (cap !== undefined) now = { ...now, cap, fleetCap: cap };
        return Promise.resolve({ ok: true, output: { slots: now } });
      }
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "0.0.0", protocol: 1, busy: [], ...(admin === undefined ? {} : { admin }) } });
      if (tool === "project_get") return Promise.resolve({ ok: true, output: { machineId: "devbox", projectId: "storefront", profiles: ["high"] } });
      // The rest of a project's Agents page (profiles, MCP servers, skills) finds a hub without them.
      return Promise.resolve({ ok: false, error: { code: "not_found", message: `${tool} isn't faked` } });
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
          {page === "both" ? (
            <>
              <FleetCap />
              <AgentsSettings route={{ tab: "agents", prompt: null, for: "devbox/storefront" }} />
            </>
          ) : page === "hub" ? (
            <>
              <FleetCap />
              <WhatRunsWhere />
              {["devbox", "builder"].map((id) => (
                <section key={id} aria-label={id}>
                  <MachineCap machineId={id} />
                </section>
              ))}
            </>
          ) : (
            <AgentsSettings route={{ tab: "agents", prompt: null, for: "devbox/storefront" }} />
          )}
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } });
    listener({ ...snapshot, snapshot: { ...snapshot.snapshot, slots: start } });
    await Promise.resolve();
  });
};

const section = (label: string) => {
  const el = host.querySelector<HTMLElement>(`section[aria-label='${label}']`);
  if (el === null) throw new Error(`no section ${label}`);
  return el;
};
const button = (within: HTMLElement, text: string) => {
  const b = [...within.querySelectorAll("button")].find((x) => x.textContent.trim() === text);
  if (b === undefined) throw new Error(`no button ${text}`);
  return b;
};
const click = (el: HTMLElement) =>
  act(async () => {
    el.click();
    await Promise.resolve();
  });

it("shows each machine's number, where it comes from, and a slider to change it", async () => {
  await render("hub", true);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  const devbox = section("devbox");
  expect(devbox.querySelector("[role='slider']")?.getAttribute("aria-valuenow")).toBe("22");
  expect(devbox.querySelector("[role='slider']")?.getAttribute("aria-valuemax")).toBe("50");
  // Where the number comes from is the row's hover; what runs now sits beside the number.
  expect(devbox.querySelector("[data-hint]")?.textContent).toBe("Auto: memory 60 GB, about 2 GB an agent.");
  expect(devbox.textContent).toContain("22 running22");
  expect([...devbox.querySelectorAll("button")].some((b) => b.textContent.trim() === "Use auto")).toBe(false);
  const builder = section("builder");
  expect(builder.querySelector("[role='slider']")?.getAttribute("aria-valuenow")).toBe("40");
  expect(builder.querySelector("[data-hint]")?.textContent).toBe("Set by you. Auto would be 28: 28 of 32 CPUs.");
  expect(builder.textContent).toContain("At once");
  // No whole-fleet slider; the fleet cap of 50, below the machines' 62, is said under its own field.
  expect(host.textContent).not.toContain("Whole fleet");
  expect(host.querySelector("[data-fleet-cap]")?.textContent).toContain("All bots together run at most 50 agents, below the 62 the machines fit.");

  await click(button(builder, "Use auto"));
  expect(calls).toEqual([{ tool: "cap_set", input: { machine: { machineId: "builder", auto: true } } }]);
  expect(section("builder").textContent).toContain("Auto: 28 of 32 CPUs.");
  expect(section("builder").textContent).toContain("builder, auto: 28, was 40.");
});

it("sets a machine with its slider, and Undo goes back to auto", async () => {
  vi.useFakeTimers();
  await render();
  const thumb = section("devbox").querySelector<HTMLElement>("[role='slider']");
  if (thumb === null) throw new Error("no slider");
  await act(async () => {
    thumb.focus();
    thumb.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(calls).toEqual([{ tool: "cap_set", input: { machine: { machineId: "devbox", maxAgents: 23 } } }]);
  expect(section("devbox").textContent).toContain("Set by you. Auto would be 22: memory 60 GB, about 2 GB an agent.");
  await click(button(section("devbox"), "Undo"));
  expect(calls[1]).toEqual({ tool: "cap_set", input: { machine: { machineId: "devbox", auto: true } } });
});

it("takes a bot's slider to the fleet cap and says when its machine holds it, with no machine control in Settings", async () => {
  await render("settings", false);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  const project = section("Max agents");
  const thumb = project.querySelector("[role='slider']");
  expect(thumb?.getAttribute("aria-valuenow")).toBe("30");
  expect(thumb?.getAttribute("aria-valuemax")).toBe("50");
  expect(project.textContent).toContain("devbox runs at most 22 agents at once, so this bot runs 22 until an admin raises devbox.");
  // A member sees the line only: no raise, no fleet or machine caps, nothing about admin keys.
  expect([...project.querySelectorAll("button")].map((b) => b.textContent.trim())).not.toContain("devbox's max in Workspace › Machines");
  expect(host.textContent).not.toContain("admin key");
  expect(calls).toEqual([]);
});

it("gives an owner or admin the way to the machine's own page, where its cap is", async () => {
  await render("settings", true);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  await click(button(section("Max agents"), "devbox's max in Workspace › Machines"));
  expect(window.location.hash).toBe("#/settings/hub/machines/devbox");
});

it("says a fleet cap below the machines' total under its field, and how high bots go without one", async () => {
  await render("hub", true, { ...slots, cap: 30, fleetCap: 30 });
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  expect(fleetField().value).toBe("30");
  expect(host.querySelector("[data-fleet-cap]")?.textContent).toContain("All bots together run at most 30 agents, below the 62 the machines fit.");
  act(() => root.unmount());
  root = createRoot(host);
  const { fleetCap: _, ...none } = slots;
  await render("hub", true, { ...none, cap: 62 });
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  expect(fleetField().value).toBe("64");
  expect(host.querySelector("[data-fleet-cap]")?.textContent).toContain("Not set: a bot's Max agents goes up to 64, and each machine runs what it fits.");
});

// The human's case: a fleet cap of 64, a machine that fits more, and a bot on the default at 64.
const at64: SlotState = {
  cap: 64,
  fleetCap: 64,
  used: 2,
  queued: 0,
  perMachine: [{ machineId: "devbox", cap: 80, auto: 80, running: 2, why: "80 of 96 CPUs" }],
  perProject: [{ projectRef: storefront, maxAgents: 64, own: false, running: 2, queued: 0 }],
};

const fleetField = () => {
  const el = host.querySelector<HTMLInputElement>("input[aria-label='Fleet cap']");
  if (el === null) throw new Error("no fleet cap field");
  return el;
};
const type = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
const botSlider = () => section("Max agents").querySelector("[role='slider']");

it("lets an admin raise the fleet cap past 64, and a bot's slider then goes up to it", async () => {
  await render("both", true, at64);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  expect(botSlider()?.getAttribute("aria-valuemax")).toBe("64");
  expect(botSlider()?.getAttribute("aria-valuenow")).toBe("64");
  // At its top, the bot's slider says where to raise it.
  expect(host.querySelector("[data-at-top]")?.textContent).toBe("To go past 64, raise the workspace's fleet cap in Workspace › Machines.");

  expect(fleetField().value).toBe("64");
  expect(button(section("Fleet cap"), "Save").disabled).toBe(true);
  await type(fleetField(), "2000");
  expect(section("Fleet cap").textContent).toContain("Type a whole number from 1 to 1000.");
  expect(button(section("Fleet cap"), "Save").disabled).toBe(true);
  await type(fleetField(), "200");
  await click(button(section("Fleet cap"), "Save"));
  expect(calls).toEqual([{ tool: "cap_set", input: { cap: 200 } }]);
  expect(section("Fleet cap").textContent).toContain("Fleet cap: 200, was 64.");
  expect(fleetField().value).toBe("200");
  // The bot follows its default, now its machine's 80, on a slider that goes to 200.
  expect(botSlider()?.getAttribute("aria-valuemax")).toBe("200");
  expect(botSlider()?.getAttribute("aria-valuenow")).toBe("80");
  expect(host.querySelector("[data-at-top]")).toBeNull();
});

it("takes an admin from a bot's slider top to the fleet cap", async () => {
  await render("settings", true, at64);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  await click(button(section("Max agents"), "Workspace › Machines"));
  expect(window.location.hash).toBe("#/settings/hub/machines");
});

it("shows a member no fleet cap, and only where an admin raises it at a bot's slider top", async () => {
  await render("both", false, at64);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  expect(host.querySelector("input[aria-label='Fleet cap']")).toBeNull();
  expect(host.querySelector("[data-fleet-cap]")).toBeNull();
  const top = host.querySelector("[data-at-top]");
  expect(top?.textContent).toBe("To go past 64, an admin raises the workspace's fleet cap in Workspace › Machines.");
  expect(top?.querySelector("button")).toBeNull();
});
