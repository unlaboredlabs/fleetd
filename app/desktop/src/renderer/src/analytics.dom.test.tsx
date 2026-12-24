// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { click, domRoot, fakeHub, settle } from "../screens/dom.test-util";
import { AppAnalytics, useAnalytics } from "./analytics";
import type { HubView } from "./data/hubs";
import { createDataLayer } from "./data/queries";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const dom = domRoot();
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

function Choice({ hub }: { hub: HubView }) {
  const { available, on, choose } = useAnalytics(hub);
  return available ? <button onClick={() => choose(!on)}>{on ? "on" : "off"}</button> : null;
}

it("starts on only for cloud, writes only the off switch, and honours it across workspaces", async () => {
  const metrics = vi.fn();
  vi.stubGlobal("fleetd", { app: { metrics } });
  const { hub } = fakeHub(() => new Promise(() => undefined));
  const layer = createDataLayer(hub);
  const show = async (id: string, cloud: boolean) => {
    const view = { id, label: "Example", layer, ...(cloud ? { cloud: true as const } : {}) };
    act(() => {
      dom.root.render(<><AppAnalytics hub={view} route={{ id: "settings", tab: "general" }} /><Choice hub={view} /></>);
    });
    await settle();
  };
  vi.stubGlobal("requestAnimationFrame", undefined);
  const state = { phase: "live", hub: "https://workspace.example", protocol: 1 } as const;
  layer.store.setState({ hub: state });
  await show("one", true);
  expect(dom.host.textContent).toBe("");
  await show("one", false);
  act(() => {
    layer.store.setState({ hub: { ...state, analytics: {
      host: "https://eu.i.posthog.com", token: `phc_${"0".repeat(44)}`,
      distinctId: "10000000-0000-4000-8000-000000000001", workspaceId: "20000000-0000-4000-8000-000000000002",
    } } });
  });
  expect(dom.host.textContent).toBe("");
  expect(metrics).not.toHaveBeenCalled();
  await show("one", true);
  expect(dom.host.textContent).toBe("on");
  expect(metrics).toHaveBeenCalledWith("one", expect.objectContaining({ screen: "general" }));
  expect(localStorage.length).toBe(0);
  const toggle = dom.host.querySelector("button");
  if (!toggle) throw new Error("Missing usage switch");
  await click(toggle);
  expect(metrics).toHaveBeenLastCalledWith("one", null);
  expect(localStorage.length).toBe(1);
  expect(localStorage.getItem("fleetd.analytics.off")).toBe("1");
  metrics.mockClear();
  await show("two", true);
  expect(dom.host.textContent).toBe("off");
  expect(metrics).not.toHaveBeenCalled();
});
