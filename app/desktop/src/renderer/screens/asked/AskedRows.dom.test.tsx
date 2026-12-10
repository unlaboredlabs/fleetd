// @vitest-environment happy-dom
// useAskedWork refreshes project_asks on remount whenever orders_board updated while the Plan tab was unmounted,
// without triggering a redundant refetch when orders_board has not moved since the last read.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectAsksOutput } from "../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { AT, event, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { useAskedWork } from "./AskedRows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = async (ms = 0) => {
  if (ms > 0) await act(() => vi.advanceTimersByTimeAsync(ms));
  for (let i = 0; i < 6; i++) await act(() => vi.advanceTimersByTimeAsync(0));
};

function Probe() {
  const q = useAskedWork(project);
  const state = q.data?.asks[0]?.orders[0]?.state ?? "none";
  return <div data-asked-state={state}>{state}</div>;
}

it("refetches project_asks on remount when orders_board updated while away, and skips refetch when unchanged", async () => {
  vi.useFakeTimers();
  let askCalls = 0;
  let boardCalls = 0;
  let orderState: "open" | "done" = "open";
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;

  const asksOutput = (): ProjectAsksOutput => ({
    project,
    asks: [
      {
        handle: "ask-1",
        to: { machineId: project.machineId, projectId: "api" },
        toTitle: "API",
        at: AT,
        text: "Please add the endpoint",
        orders: [{ workstreamId: "W1", title: "Add endpoint", state: orderState }],
      },
    ],
  });

  const api: HubApi = {
    call: (tool) => {
      if (tool === "project_asks") {
        askCalls++;
        return Promise.resolve({ ok: true, output: asksOutput() });
      }
      if (tool === "orders_board") {
        boardCalls++;
        return Promise.resolve({ ok: true, output: { orders: [], updatedAt: AT } });
      }
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };

  const layer = createDataLayer(api);
  const render = (showPlan: boolean) =>
    act(() => {
      root.render(<DataProvider layer={layer}>{showPlan ? <Probe /> : <div data-other />}</DataProvider>);
    });

  render(true);
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await settle(250);
  expect(host.querySelector("[data-asked-state]")?.textContent).toBe("open");
  const callsAfterFirstMount = askCalls;
  const boardAfterFirstMount = boardCalls;

  // Unmount Plan tab and remount with NO orders_board update in between: should reuse cached asks.
  render(false);
  await settle(50);
  render(true);
  await settle(50);
  expect(askCalls).toBe(callsAfterFirstMount);
  expect(host.querySelector("[data-asked-state]")?.textContent).toBe("open");

  // Unmount Plan tab, let an order event refresh orders_board while away, then remount Plan.
  render(false);
  await settle(50);
  orderState = "done";
  act(() => {
    send(event(2, "workstream.closed", { workstreamId: "W1" }));
  });
  await settle(250);
  expect(boardCalls).toBeGreaterThan(boardAfterFirstMount);

  render(true);
  await settle(50);
  expect(askCalls).toBeGreaterThan(callsAfterFirstMount);
  expect(host.querySelector("[data-asked-state]")?.textContent).toBe("done");
});
