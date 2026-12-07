// @vitest-environment happy-dom
// A machine's agents, on its page in Hub › Machines: how many at once (where that comes from in its hover, what runs now
// beside it), the slider that sets it and the way back to auto; the workspace's fleet cap beside them, an admin's alone, which a bot's slider
// goes up to and names at its top; and Settings → Projects → Agents' project slider past
// its machine's cap, which says the machine holds it, with the way to that machine's page for an owner or admin and
// nothing more for anyone else.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SlotState } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { AgentsSettings, MachineCap } from "./Agents";
import { FleetCap } from "./FleetCap";
import { WhatRunsWhere } from "./Places";
import { domRoot } from "../dom.test-util";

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

/** The cap_set calls, in turn; the page's reads aside. */
let calls: { tool: string; input: unknown }[];

beforeEach(() => {
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
  calls = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const dom = domRoot();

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
    dom.root.render(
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

// The human's case: a fleet cap of 64, a machine that fits more, and a bot on the default at 64.
const at64: SlotState = {
  cap: 64,
  fleetCap: 64,
  used: 2,
  queued: 0,
  perMachine: [{ machineId: "devbox", cap: 80, auto: 80, running: 2, why: "80 of 96 CPUs" }],
  perProject: [{ projectRef: storefront, maxAgents: 64, own: false, running: 2, queued: 0 }],
};

it("shows a member no fleet cap, and only where an admin raises it at a bot's slider top", async () => {
  await render("both", false, at64);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  expect(dom.host.querySelector("input[aria-label='Fleet cap']")).toBeNull();
  expect(dom.host.querySelector("[data-fleet-cap]")).toBeNull();
  const top = dom.host.querySelector("[data-at-top]");
  expect(top?.textContent).toBe("To go past 64, an admin raises the workspace's fleet cap in Workspace › Machines.");
  expect(top?.querySelector("button")).toBeNull();
});
