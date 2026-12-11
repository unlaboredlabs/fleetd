// @vitest-environment happy-dom
// A sidebar bot's right-click menu: open it or its settings, copy its path, or archive it with an Undo; and for an
// admin, last and set apart in red, Delete…, which opens the bot settings' own confirm (nothing to type).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { preloadContextMenu } from "../../ui/primitives/ContextMenu";
import { preloadDialog } from "../../ui/primitives/Dialog";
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
let send: Parameters<HubApi["subscribe"]>[0];
/** What hub_info says of this app's person. */
let role: "admin" | "member";

// The right-click menu and the toasts load on use: here, before a test opens one at once.
beforeAll(() => Promise.all([preloadContextMenu(), preloadToasts(), preloadDialog()]));

beforeEach(() => {
  copy.mockClear();
  went = [];
  calls = [];
  send = () => undefined;
  role = "admin";
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { admin: role === "admin", me: { personId: "p-bea", name: "Bea", role, createdAt: "2026-10-26T09:00:00.000Z" } } });
      if (tool === "project_settings_get")
        return Promise.resolve({ ok: true, output: { settings: { machineId: "devbox", projectId: "storefront", title: "storefront", workspaceRoot: "/home/dev/src/storefront", worktrees: { dir: "/w", worktrees: [] } } } });
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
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
const openMenu = () => {
  row().focus();
  act(() => {
    row().dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
  });
};
const items = () => [...document.querySelectorAll<HTMLElement>("[role='menuitem']")];
/** The hub answers who this app's person is, as a connected app hears once its snapshot lands. */
const connect = async () => {
  await act(async () => {
    send(live());
    send(snapshot(1));
    await Promise.resolve();
  });
  await act(() => Promise.resolve());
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

it("an admin's menu ends in a red Delete…, set apart, whose confirm deletes the bot with nothing to type", async () => {
  await connect();
  openMenu();
  const last = items().at(-1);
  expect(last?.textContent).toBe("Delete…");
  expect(last?.className).toMatch(/danger/u);
  expect(last?.previousElementSibling?.getAttribute("role")).toBe("separator");
  await choose("Delete…");
  const dialog = await appears(() => document.querySelector<HTMLElement>("[role='dialog']") ?? undefined);
  expect(dialog.textContent).toContain("Delete storefront?");
  expect(dialog.textContent).toContain("storefront's chats, agents and settings are deleted");
  expect(dialog.querySelector("input:not([type='checkbox'])")).toBeNull();
  const del = await appears(() => [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Delete" && !b.disabled));
  act(() => del.click());
  await appears(toastSaying("storefront deleted"));
  expect(calls.find((c) => c.tool === "project_remove")?.input).toEqual({ machineId: "devbox", projectId: "storefront", removeWorktrees: true });
  expect(went).toEqual([]);
});

it("a member's menu has no Delete", async () => {
  role = "member";
  await connect();
  openMenu();
  expect(items().map((i) => i.textContent)).toContain("Archive");
  expect(items().map((i) => i.textContent)).not.toContain("Delete…");
});
