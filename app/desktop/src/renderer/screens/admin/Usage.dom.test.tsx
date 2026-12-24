// @vitest-environment happy-dom
// Usage & billing revalidates workspace_usage on remount so live usage.now counters never stay stale for 60s.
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

const usageFor = (days: number, running: number): WorkspaceUsageOutput => ({
  since: "2026-10-01T00:00:00.000Z",
  until: "2026-10-20T00:00:00.000Z",
  days: [
    { date: "2026-10-18", orders: days, merged: Math.floor(days / 2), failed: 0, agentMs: days * 600_000 },
    { date: "2026-10-19", orders: days + 1, merged: Math.floor(days / 2), failed: 0, agentMs: days * 600_000 },
  ],
  total: counts(days),
  previous: counts(Math.max(1, days - 2)),
  now: { running, queued: 0, waiting: 0 },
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

it("revalidates workspace_usage on remount so live usage.now counts update immediately", async () => {
  const usageCalls: number[] = [];
  let running = 1;
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "workspace_usage") {
        const days = (input as { days: number }).days;
        usageCalls.push(days);
        return Promise.resolve({ ok: true, output: usageFor(days, running) } as never);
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
  const renderUsage = () => {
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
  };
  renderUsage();
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await settle();
  await settle();

  // Only the active 30d window is fetched on mount (no sibling prefetch).
  expect(usageCalls).toEqual([30]);
  expect(host.textContent).toContain("1 agent running now");

  // Unmount, change live running count, and remount: workspace_usage must refetch immediately.
  act(() => root?.unmount());
  root = undefined;
  running = 0;
  renderUsage();
  await settle();
  await settle();

  expect(usageCalls).toEqual([30, 30]);
  expect(host.textContent).not.toContain("1 agent running now");
});

it("says Cost unknown for reviews whose endpoint gives no price or cost, and marks a total that leaves some out", async () => {
  const lane = (model: string, more: object) => ({ company: `@${model}`, companyName: "Acme", model, modelName: model, runs: 2, agentMs: 60_000, inputTokens: 100, outputTokens: 10, costUsd: 0, estimated: false, ...more });
  const shows = async (lanes: object[], costUsd: number) => {
    const usage = { ...usageFor(3, 0), review: { runs: 4, costUsd, estimated: false, lanes } } as unknown as WorkspaceUsageOutput;
    let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
    const layer = createDataLayer({
      call: (tool) => Promise.resolve(tool === "workspace_usage" ? { ok: true, output: usage } : { ok: false, error: { code: "not_found", message: tool } }) as never,
      subscribe: (cb) => ((send = cb), () => undefined),
      focus: () => Promise.resolve(),
      resync: () => Promise.resolve(),
      chat: () => Promise.resolve(),
    });
    root = createRoot(host);
    act(() =>
      root?.render(
        <DataProvider layer={layer}>
          <TooltipProvider>
            <Usage />
          </TooltipProvider>
        </DataProvider>,
      ),
    );
    act(() => {
      send(live());
      send(snapshot(1));
    });
    await settle();
    await settle();
    const section = host.querySelector("section[aria-label='Review']")?.textContent ?? "";
    act(() => root?.unmount());
    root = undefined;
    return section;
  };
  const free = await shows([lane("bare", { noPrice: true })], 0);
  expect(free.match(/Cost unknown/gu)).toHaveLength(2);
  expect(free).not.toContain("$");
  expect(await shows([lane("bare", { noPrice: true }), lane("priced", { costUsd: 1.5 })], 1.5)).toContain("$1.50+ · 4 runs");
  // One without a name shows its ID's last part, and the whole ID beside another that ends the same.
  const [ours, mine] = ["accounts/acme/models/kimi-k3", "accounts/me/models/kimi-k3"].map((id) => lane(`@a1b2c3d4/${id}`, { modelName: id }));
  const alone = await shows([ours ?? {}], 0);
  expect(alone).toContain("kimi-k3Acme");
  expect(alone).not.toContain("accounts/");
  expect(await shows([ours ?? {}, mine ?? {}], 0)).toMatch(/accounts\/acme\/models\/kimi-k3.*accounts\/me\/models\/kimi-k3/u);
});
