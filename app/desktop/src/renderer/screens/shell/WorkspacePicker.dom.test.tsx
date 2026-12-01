// @vitest-environment happy-dom
// fleetd's own workspace picker after a cloud sign-in (WorkspacePicker.tsx): shown only when the sign-in connected more
// than one workspace, each row telling it apart, the one used last preselected and tagged; Open switches to the one
// chosen, and closing leaves the one the sign-in opened.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceChoice } from "../../../shared/cloud";
import { UiProvider } from "../../ui";
import { askWorkspace, WorkspacePicker } from "./WorkspacePicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const opened = vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
  return [] as string[];
});
vi.mock("./sidebarLayout", () => ({ openHub: (hub: string) => opened.push(hub) }));

const NOW = Date.now();
const MIN = 60_000;
let host: HTMLDivElement;
let root: Root;
let list: WorkspaceChoice[];
let reads: number;

beforeEach(() => {
  reads = 0;
  opened.length = 0;
  // In the pickers' order, as main answers it.
  list = [
    { hub: "h1", name: "weishang", address: "weishang.fleetd.dev", bots: 4, people: 1, usedMs: NOW - 10 * MIN, joinedMs: NOW - 30 * 1440 * MIN, made: true },
    { hub: "h2", name: "Weishang Lu's workspace", address: "weishang-lus-workspace.fleetd.dev", bots: 0, people: 1, joinedMs: NOW - 3 * 60 * MIN, made: true },
  ];
  vi.stubGlobal("fleetd", { platform: "linux", cloud: { workspaces: () => (reads++, Promise.resolve(list)) } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root.render(
      <UiProvider>
        <WorkspacePicker />
      </UiProvider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const rows = () => [...document.querySelectorAll<HTMLButtonElement>("[role=radio]")];
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);

it("a sign-in into one workspace asks nothing", async () => {
  act(() => askWorkspace({ email: "sam@acme.example", picked: "h1" }, 1));
  await settle();
  expect(reads).toBe(0);
  expect(document.querySelector("[data-screen='workspace-picker']")).toBeNull();
});

it("two workspaces: each told apart, the one used last chosen and tagged; Open switches to another", async () => {
  act(() => askWorkspace({ email: "sam@acme.example", picked: "h1" }, 2));
  await settle();
  expect(document.body.textContent).toContain("Pick a workspace");
  expect(document.body.textContent).toContain("Signed in as sam@acme.example");
  expect(rows().map((r) => r.textContent)).toEqual([
    "weishangLast usedweishang.fleetd.dev4 bots · Just you · Used 10 min ago",
    "Weishang Lu's workspaceweishang-lus-workspace.fleetd.devNew, empty · Just you · Made 3 hours ago",
  ]);
  expect(rows().map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "false"]);
  act(() => rows()[1]?.click());
  expect(rows().map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "true"]);
  act(() => button("Open")?.click());
  await settle();
  expect(document.querySelector("[data-screen='workspace-picker']")).toBeNull();
  expect(opened).toEqual(["h2"]);
});

it("preselects the sign-in's pick even when it isn't first, and one read as a single workspace closes", async () => {
  act(() => askWorkspace({ email: "sam@acme.example", picked: "h2" }, 2));
  await settle();
  expect(rows().map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "true"]);
  act(() => document.querySelector<HTMLButtonElement>("[aria-label='Close']")?.click());
  await settle();
  expect(document.querySelector("[data-screen='workspace-picker']")).toBeNull();
  // Closed, the one the sign-in opened stays: nothing else opens.
  expect(opened).toEqual([]);
  list = list.slice(0, 1);
  act(() => askWorkspace({ email: "sam@acme.example" }, 2));
  await settle();
  expect(reads).toBe(2);
  expect(document.querySelector("[data-screen='workspace-picker']")).toBeNull();
});
