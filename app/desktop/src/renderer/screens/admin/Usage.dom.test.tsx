// @vitest-environment happy-dom
// Usage & billing prefetches sibling periods (7d / 30d / 90d) once the active range loads so switching ranges
// serves directly from cache with zero extra workspace_usage calls.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceUsageOutput } from "../../../shared/contracts";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { Usage } from "./Usage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const counts = (orders: number) => ({
  orders,
  agents: orders * 2,
  agentMs: orders * 3_600_000,
  merged: orders,
  failed: 0,
  messages: orders * 3,
  approvals: orders,
});

const usageFor = (days: number): WorkspaceUsageOutput => ({
  since: "2026-10-01T00:00:00.000Z",
  until: "2026-10-20T00:00:00.000Z",
  days: [
    { date: "2026-10-18", orders: days, merged: Math.floor(days / 2), failed: 0, agentMs: days * 600_000 },
    { date: "2026-10-19", orders: days + 1, merged: Math.floor(days / 2), failed: 0, agentMs: days * 600_000 },
  ],
  total: counts(days),
  previous: counts(Math.max(1, days - 2)),
  now: { running: 1, queued: 0, waiting: 0 },
  members: [],
  unattributed: counts(0),
  bots: [],
  keyFallbacks: [],
});

let host: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

it("prefetches sibling periods on load so switching 7d / 30d / 90d makes no extra hub calls", async () => {
  const usageCalls: number[] = [];
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "workspace_usage") {
        const days = (input as { days: number }).days;
        usageCalls.push(days);
        return Promise.resolve({ ok: true, output: usageFor(days) } as never);
      }
      if (tool === "timings_get") {
        return Promise.resolve({ ok: true, output: { since: "2026-10-19T00:00:00.000Z", budgetMs: 300, slowest: [] } } as never);
      }
      return Promise.resolve({ ok: true, output: {} } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  root = createRoot(host);
  act(() => {
    root?.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <Usage />
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await settle();
  await settle();

  // Default 30d loaded, and sibling periods 7d and 90d were prefetched once each.
  expect(usageCalls).toEqual([30, 7, 90]);

  const btn = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
  for (const label of ["7 days", "90 days", "30 days", "7 days"]) {
    const button = btn(label);
    expect(button).toBeDefined();
    act(() => button?.click());
    await settle();
  }

  // Switching across all three ranges hit the cache every time with zero additional hub calls.
  expect(usageCalls).toEqual([30, 7, 90]);
});
