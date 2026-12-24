// @vitest-environment happy-dom
// The Checklist tab against a hub that keeps the list in memory: a person deletes an item (its hover button or its
// right-click menu) and clears the done ones, each gone at once with Undo, and the hub hears only once Undo is gone:
// never while the pointer is on the toast, and at the next launch if the app quit first.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChecklistRemoveInput, ProjectAsk, TodoItem } from "../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { AT, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import { ChecklistPane } from "./ChecklistPane";
import { flush, sendKept } from "./removal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

const todo = (id: number, state: TodoItem["state"], text: string): TodoItem => ({ id, text, state, updatedAt: AT });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  window.localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(() => (vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(0) : new Promise((done) => setTimeout(done, 0))));
};

/** A hub with `items` on storefront's list; checklist_remove takes them off and is kept. Unconnected with `offline`. */
async function mount(items: TodoItem[], { asks = [], at, offline = false, truncated = false, launch }: { asks?: ProjectAsk[]; at?: "asked"; offline?: boolean; truncated?: boolean; launch?: (layer: ReturnType<typeof createDataLayer>) => void } = {}) {
  const hub = { items, removes: [] as ChecklistRemoveInput[] };
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const api: HubApi = {
    call: (tool, input) => {
      if (tool === "checklist_get") return Promise.resolve({ ok: true, output: { projectRef: project, items: hub.items, updatedAt: AT, truncated } });
      if (tool === "checklist_remove") {
        const remove = input as ChecklistRemoveInput;
        hub.removes.push(remove);
        hub.items = hub.items.filter((i) => !remove.ids.includes(i.id));
        return Promise.resolve({ ok: true, output: { projectRef: project, items: hub.items, updatedAt: AT } });
      }
      if (tool === "project_asks") return Promise.resolve({ ok: true, output: { project, asks } });
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(api);
  launch?.(layer);
  const show = (open: boolean) => act(() => {
    root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          {open && <ChecklistPane project={project} at={at ?? null} />}
        </DataProvider>
      </UiProvider>,
    );
  });
  show(true);
  const connect = async () => {
    act(() => {
      send(live());
      send(snapshot(1));
    });
    await settle();
  };
  if (offline) return { hub, connect, show, send: (f: Parameters<typeof send>[0]) => act(() => send(f)) };
  await connect();
  // Done unfolded, so its rows are on screen.
  const fold = [...host.querySelectorAll("button")].find((b) => b.textContent.startsWith("Done"));
  if (fold?.getAttribute("aria-expanded") === "false") act(() => fold.click());
  return { hub, connect, show, send: (f: Parameters<typeof send>[0]) => act(() => send(f)) };
}

const rows = () => [...host.querySelectorAll<HTMLElement>("[data-item]")].map((r) => r.dataset["item"]);
const button = (name: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === name || b.getAttribute("aria-label") === name);
const click = async (name: string) => {
  const b = button(name);
  if (b === undefined) throw new Error(`no button ${name} in: ${document.body.textContent}`);
  act(() => b.click());
  await settle();
};
/** The Undo window ends, as its timer would. */
const undoGone = async () => {
  act(() => flush());
  await settle();
};

const LIST = [todo(1, "done", "Receipts"), todo(2, "doing", "Dark mode"), todo(3, "todo", "Release notes"), todo(4, "done", "Gift cards")];

it("rechecks a cached doing item on reopen when a closed order's Monitor expires without a checklist event", async () => {
  const link = { workstreamId: "W1" };
  const { hub, show } = await mount([{ ...todo(1, "doing", "Report"), link }]);
  expect(host.textContent).toContain("Doing");
  show(false);
  show(true);
  await settle();
  expect(host.textContent).toContain("Doing");
  show(false);
  hub.items = [{ ...todo(1, "todo", "Verify: Report"), link }];
  show(true);
  await settle();
  expect(host.textContent).toContain("Verify: Report");
  expect(hub.removes).toEqual([]);
});

it("marks a partial history instead of counting it as the whole plan and clears only the done items shown", async () => {
  const { hub } = await mount(LIST, { truncated: true });
  expect(host.textContent).toContain("Older completions are kept");
  expect(host.querySelector('[role="progressbar"]')).toBeNull();
  await click("Clear shown done items");
  await undoGone();
  expect(hub.removes).toEqual([{ projectRef: project, ids: [1, 4] }]);
});

it("keeps a removal until the hub has it, so one the app quit within its Undo goes at the next launch", async () => {
  const stored = () => JSON.parse(window.localStorage.getItem("fleetd.checklistRemovals") ?? "[]") as unknown;
  const first = await mount(LIST);
  await click("Delete “Release notes”");
  expect(stored()).toEqual([{ projectRef: project, ids: [3] }]);
  // Undone: nothing kept. Sent: kept until the hub answers.
  await click("Undo");
  expect(stored()).toEqual([]);
  await click("Clear done");
  expect(stored()).toEqual([{ projectRef: project, ids: [1, 4] }]);
  await undoGone();
  expect(first.hub.removes).toEqual([{ projectRef: project, ids: [1, 4] }]);
  expect(stored()).toEqual([]);

  // The app quits within a removal's Undo, as an earlier run left it: the next launch sends it once connected.
  window.localStorage.setItem("fleetd.checklistRemovals", JSON.stringify([{ projectRef: project, ids: [3] }]));
  act(() => root.unmount());
  root = createRoot(host);
  const next = await mount(LIST, { offline: true, launch: (layer) => sendKept(() => layer) });
  await settle();
  expect(next.hub.removes).toEqual([]);
  await next.connect();
  expect(next.hub.removes).toEqual([{ projectRef: project, ids: [3] }]);
  expect(stored()).toEqual([]);
  expect(rows()).toEqual(["2", "1", "4"]);
});

it("a session's window never sends a removal the app's window is still waiting out the Undo of", async () => {
  const { hub } = await mount(LIST);
  await click("Delete “Release notes”");
  // A session's window opens meanwhile: the same storage, its own layer and connection.
  const calls: string[] = [];
  const other: HubApi = {
    call: (tool) => {
      calls.push(tool);
      return Promise.resolve({ ok: true, output: { projectRef: project, items: [], updatedAt: AT } });
    },
    subscribe: (l) => {
      l(live());
      l(snapshot(1));
      return () => undefined;
    },
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(other);
  const stop = layer.start();
  expect(layer.store.getState().fresh).toBe(true);
  sendKept(() => layer, "#/session/devbox/storefront/B1");
  await settle();
  expect(calls).toEqual([]);
  // The app's window sends it, as at the next launch.
  sendKept(() => layer, "#/project/devbox/storefront");
  await settle();
  expect(calls).toEqual(["checklist_remove"]);
  stop();

  // Undo in the app's window: back on its list, and its own hub never heard.
  await click("Undo");
  expect(rows()).toEqual(["2", "3", "1", "4"]);
  await undoGone();
  expect(hub.removes).toEqual([]);
});

// Six asks as a day's work leaves them: answered in the chat, done, stopped, and one order still open for two of them.
const NOTE = "Heads-up from Storefront: once your export lands please ping back, my order waits on it.";
const asked = (n: number, orders: ProjectAsk["orders"]): ProjectAsk => ({ at: `2026-12-24T0${String(n)}:00:00.000Z`, handle: `A${String(n)}`, orders, text: NOTE, to: { machineId: project.machineId, projectId: "books" }, toTitle: "Bookkeeping" });
const order = (workstreamId: string, state: "open" | "done" | "stopped", title: string) => ({ workstreamId, state, title });
const OPEN = order("W9", "open", "Export the November orders");
const OVER = [asked(6, []), asked(5, [order("W5", "done", "Match the refunds")]), asked(4, []), asked(1, [order("W1", "stopped", "Old report")])];
const section = () => host.querySelector('section[aria-label="Asked of other bots"]');

it("lists what other bots still have open, once each and by its order's title, never the lead's note", async () => {
  await mount(LIST, { asks: [asked(7, [OPEN]), ...OVER.slice(0, 3), asked(3, [OPEN]), ...OVER.slice(3)] });
  const links = [...(section()?.querySelectorAll("a") ?? [])];
  expect(links.map((a) => a.querySelector("span")?.textContent)).toEqual(["Export the November orders"]);
  expect(links[0]?.getAttribute("href")).toContain("W9");
  expect(section()?.textContent).toContain("Bookkeeping");
  expect(section()?.textContent).not.toContain("Heads-up");
  expect(section()?.textContent).not.toContain("Waiting");
});

it("has no section for other bots when nothing there is open, at its own link too", async () => {
  await mount(LIST, { asks: OVER });
  expect(section()).toBeNull();
  act(() => root.unmount());
  root = createRoot(host);
  await mount(LIST, { asks: OVER, at: "asked" });
  expect(section()).toBeNull();
  expect(rows()).toHaveLength(4);
});

it("fills its bar by what is done alone, so one item just started leaves it empty", async () => {
  await mount([todo(1, "doing", "Report")]);
  const bar = host.querySelector("[role='progressbar']");
  expect(bar?.getAttribute("aria-valuetext")).toBe("0 of 1 done");
  expect([...(bar?.children ?? [])].map((x) => (x as HTMLElement).style.width)).toEqual(["0%"]);
});
