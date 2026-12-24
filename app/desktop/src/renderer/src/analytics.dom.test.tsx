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

it("keeps the active grant through a root render error and still stops on refusal from another tab", async () => {
  const metrics = vi.fn();
  const logError = vi.fn();
  vi.stubGlobal("fleetd", { platform: "linux", app: { metrics, logError } });
  vi.stubGlobal("requestAnimationFrame", undefined);
  const { Boundary } = await import("./Boundary");
  const layer = createDataLayer(fakeHub(() => new Promise(() => undefined)).hub);
  layer.store.setState({ hub: { phase: "live", hub: "https://workspace.example", protocol: 1, analytics: {
    host: "https://eu.i.posthog.com", token: `phc_${"0".repeat(44)}`,
    distinctId: "10000000-0000-4000-8000-000000000001", workspaceId: "20000000-0000-4000-8000-000000000002",
  } } });
  const view = { id: "one", label: "Example", cloud: true, layer } as const;
  function Crash(): never { throw new Error("render failed"); }
  const render = (crash: boolean) => act(() => {
    dom.root.render(<Boundary part="the app" root>
      <AppAnalytics hub={view} route={{ id: "settings", tab: "general" }} />
      {crash && <Crash />}
    </Boundary>);
  });
  render(false);
  await settle();
  expect(metrics).toHaveBeenLastCalledWith("one", expect.objectContaining({ screen: "general" }));
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try { render(true); } finally { logged.mockRestore(); }
  expect(logError).toHaveBeenCalledWith(expect.objectContaining({ what: "the app hit an error" }));
  expect(metrics).not.toHaveBeenCalledWith("one", null);
  localStorage.setItem("fleetd.analytics.off", "1");
  window.dispatchEvent(new Event("storage"));
  expect(metrics).toHaveBeenLastCalledWith("one", null);
});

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
