// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { MetricsGetInput, MetricsGetOutput, ProjectRef } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { FactoryScreen } from "./FactoryScreen";
import { metricsAnswer } from "./fixture";
import { columnsOf, inDays, sortMerges } from "./model";
import { bounds, type Timing } from "./trend";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => { (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" }; });
const projects = [{ machineId: "devbox", projectId: "storefront", title: "Shop" }];
const now = "2026-10-19T13:00:00.000Z";
const fixture = { now, projects, days: 90, compare: true };
let root: Root;
let host: HTMLDivElement;

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function mount(answer: (input: MetricsGetInput) => Promise<MetricsGetOutput>) {
  const calls: MetricsGetInput[] = [];
  let send: (f: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: async (tool, input) => {
      if (tool !== "metrics_get") return { ok: false, error: { code: "not_found", message: "not faked" } } as never;
      calls.push(input as MetricsGetInput);
      return { ok: true, output: await answer(input as MetricsGetInput) } as never;
    },
    subscribe: (l) => ((send = l), () => undefined),
    chat: () => Promise.resolve(), focus: () => Promise.resolve(), resync: () => Promise.resolve(),
  };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const layer = createDataLayer(hub);
  const render = (project: ProjectRef | null) => act(() => root.render(
    <UiProvider><DataProvider layer={layer}>
      <FactoryScreen project={project} now={Date.parse(now)} initialFilters={{ range: "quarter", compare: true }} />
    </DataProvider></UiProvider>,
  ));
  render(null);
  act(() => { send(live()); send(snapshot(1)); });
  await settle();
  return { calls, render };
}
const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};
const intervals = () => Array.from(host.querySelectorAll<HTMLButtonElement>('section[aria-labelledby="factory-lead"] button[aria-pressed]'));

it("selects and changes a week without extra reads or leaving the previous week's figures behind", async () => {
  const data = metricsAnswer(fixture);
  const { calls } = await mount(() => Promise.resolve(data));
  const buttons = intervals();
  expect(buttons).toHaveLength(13);
  const lead: Timing = data.tiles.orderToMerged;
  expect(host.textContent).toContain(`${lead.previousN ?? -1} timed`);
  const [first, second] = buttons;
  if (!first || !second) throw new Error("Missing weeks");
  act(() => first.click());
  act(() => { first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(document.activeElement).toBe(buttons[1]);
  act(() => second.click());
  const column = columnsOf(data.days)[1];
  if (!column) throw new Error("Missing week");
  const rows = inDays(data.merges, column.from, column.to);
  const slowest = sortMerges(rows, { key: "toMerged", desc: true })[0];
  if (!slowest?.title) throw new Error("Missing change");
  expect(host.querySelectorAll("#factory-slow")).toHaveLength(1);
  expect(host.querySelector("#factory-slow")?.textContent).toContain(column.label);
  expect(host.querySelector("#factory-list")?.textContent).toContain(column.label);
  expect(host.querySelector("details[open]")?.textContent).toContain(slowest.title);
  expect(host.querySelector("details[open] dt")?.textContent).toBe("Before PR opened");
  expect(buttons.at(-1)?.getAttribute("aria-label")).toContain("partial");
  expect(host.querySelector("#factory-profile")?.parentElement?.textContent).toContain("Queue & rebases");
  act(() => { second.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(host.querySelector("#factory-list")?.textContent).toBe("Every merge");
  expect(calls).toHaveLength(1);
});

it("reads only the missing interval on demand and never shows the last bot's answer under changed filters", async () => {
  const data = metricsAnswer(fixture);
  const first = columnsOf(data.days)[0];
  if (!first) throw new Error("Missing week");
  const { since, until } = bounds(first, data);
  const merges = inDays(data.merges, first.from, first.to);
  const { calls, render } = await mount(async (input) => {
    if (input.projectRef) return new Promise(() => undefined);
    if (input.until) return { ...data, merges, mergesTotal: merges.length };
    return { ...data, truncated: true, merges: data.merges.slice(0, 1) };
  });
  act(() => intervals()[0]?.click());
  await settle();
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ since, until, compare: false });
  expect(host.querySelector("#factory-list")?.textContent).toContain(first.label);
  render({ machineId: "devbox", projectId: "storefront" });
  expect(host.querySelector("#factory-list")).toBeNull();
  expect(host.querySelector('[aria-label="Loading the figures"]')).not.toBeNull();
});

it("keeps volume selectable without drawing an unknown duration or comparing against missing history", async () => {
  const data = metricsAnswer({ ...fixture, days: 7 });
  data.tiles.orderToMerged = { fromOpened: 0, n: 0, noOrder: 0, spark: [] };
  delete data.tiles.merged.previousPerDay;
  for (const merge of data.merges) delete merge.orderToMergedMs;
  await mount(() => Promise.resolve(data));
  const chart = host.querySelector('section[aria-labelledby="factory-lead"]');
  expect(chart?.querySelectorAll("circle")).toHaveLength(0);
  expect(chart?.textContent).toContain("Showing merge volume only");
  expect(chart?.textContent).toContain("Not enough history");
  expect(intervals()).toHaveLength(7);
  expect(intervals()[0]?.getAttribute("aria-label")).toContain("No recorded order times");
});
