// @vitest-environment happy-dom
// A sidebar bot's right-click menu: open it or its settings, copy its path, or archive it with an Undo. Delete isn't
// in it: it is only in the bot's settings.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { preloadContextMenu } from "../../ui/primitives/ContextMenu";
import { preloadToasts, Toaster } from "../../ui/primitives/Toast";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import type { SidebarProject } from "./model";
import type { Screen } from "./routes";
import { Sidebar } from "./Sidebar";

const copy = vi.hoisted(() => {
  const c = vi.fn((_text: string) => Promise.resolve());
  (window as unknown as { fleetd: object }).fleetd = {
    platform: "linux",
    fixture: null,
    copy: c,
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
  };
  return c;
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT: SidebarProject = {
  key: "devbox/storefront",
  project: {
    machineId: "devbox",
    projectId: "storefront",
    title: "storefront",
    workspaceRoot: "/home/dev/src/storefront",
    lastActivityAt: "2026-10-26T09:00:00.000Z",
    threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
  },
  needsYou: false,
  state: "idle",
  working: false,
  leadWorking: false,
  running: 0,
  want: undefined,
  unread: false,
  line: "",
  say: { text: "No messages yet" },
  at: "2026-10-26T09:00:00.000Z",
  pinned: false,
};

let host: HTMLDivElement;
let root: Root;
let went: Screen[];
let calls: Array<{ tool: string; input: unknown }>;

// The right-click menu and the toasts load on use: here, before a test opens one at once.
beforeAll(() => Promise.all([preloadContextMenu(), preloadToasts()]));

beforeEach(() => {
  copy.mockClear();
  went = [];
  calls = [];
  const hub: HubApi = {
    call: (tool, input) => (calls.push({ tool, input }), Promise.resolve({ ok: true, output: {} })),
    subscribe: () => () => undefined,
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root.render(
      <DataProvider layer={createDataLayer(hub)}>
        <TooltipProvider>
          <Toaster>
          <Sidebar
            projects={[{ ...PROJECT, hub: "hub" }]}
            screen={{ id: "home", at: "hub" }}
            jumpHints={false}
            factory={false}
            go={(s) => went.push(s)}
          />
          </Toaster>
        </TooltipProvider>
      </DataProvider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const row = (): HTMLElement => {
  const found = [...host.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent.startsWith("storefront"));
  if (found === undefined) throw new Error("no bot row");
  return found;
};
const choose = async (label: string) => {
  const found = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((i) => i.textContent === label);
  if (found === undefined) throw new Error(`no ${label}`);
  act(() => found.click());
  await act(() => Promise.resolve());
};

// Resolves with what `find` finds once it is in the page, stepping on each change to the page, not on a clock. Archive
// loads its action on use (projects/actions), so its call and toast land a module load after the click, however many
// ticks that takes. Each wait is its own act(): React draws what one change queued (the toast's viewport, then its
// rows) when that act() ends, so one act() held open across the whole wait would never see the rows.
const nextChange = (): Promise<void> =>
  new Promise((resolve) => {
    const watch = new MutationObserver(() => {
      watch.disconnect();
      resolve();
    });
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
  });
const appears = async <T,>(find: () => T | undefined): Promise<T> => {
  for (;;) {
    const found = find();
    if (found !== undefined) return found;
    await act(nextChange);
  }
};
const toastButton = (label: string) => () =>
  [...document.querySelectorAll<HTMLElement>("ol > li button")].find((b) => b.textContent === label);
const toastSaying = (title: string) => () =>
  [...document.querySelectorAll<HTMLElement>("ol > li")].find((li) => li.textContent.includes(title));

it("Archive archives it at once, and the toast's Undo brings it back", async () => {
  row().focus();
  act(() => {
    row().dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
  });
  await choose("Archive");
  const undo = await appears(toastButton("Undo"));
  const ref = { machineId: "devbox", projectId: "storefront" };
  expect(calls).toEqual([{ tool: "project_archive", input: { ...ref, archived: true } }]);
  act(() => undo.click());
  await appears(toastSaying("storefront is back"));
  expect(calls.at(-1)).toEqual({ tool: "project_archive", input: { ...ref, archived: false } });
  expect(calls.map((c) => c.tool)).not.toContain("project_remove");
  expect(went).toEqual([]);
});
