// @vitest-environment happy-dom
// A bot's delete confirm: it names the bot and what goes, with a red Delete and Cancel and no name to type. Opened
// from the sidebar (no worktrees given) it reads the bot's worktrees first, names any with uncommitted work, and keeps
// Delete off while they can't be listed; opened from its settings (worktrees given) it reads nothing.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { preloadDialog } from "../../ui/primitives/Dialog";
import { RemoveProjectDialog, type RemoveTarget } from "./RemoveProjectDialog";

vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ tool: string; input: unknown }>;

// Radix's dialog loads on use: here, before a test opens one at once.
beforeAll(preloadDialog);

beforeEach(() => {
  calls = [];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const STOREFRONT = { machineId: "devbox", projectId: "storefront", title: "storefront", path: "/srv/storefront" };

/** Its settings as the machine lists them: `worktrees` absent is a machine that can't list them now. */
const settingsWith = (worktrees?: Array<{ path: string; branch?: string; uncommitted: boolean }>) => ({
  settings: {
    ...STOREFRONT,
    workspaceRoot: STOREFRONT.path,
    ...(worktrees === undefined ? { worktreesUnknown: "devbox is offline." } : { worktrees: { dir: "/w", worktrees: worktrees.map((w, i) => ({ ...w, sessionId: `s${String(i)}` })) } }),
  },
});

async function open(target: RemoveTarget, settings: unknown = settingsWith([])) {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => (calls.push({ tool, input }), Promise.resolve({ ok: true, output: tool === "project_settings_get" ? settings : { ok: true } })),
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  act(() => {
    root.render(
      <DataProvider layer={createDataLayer(hub)}>
        <RemoveProjectDialog project={target} onClose={() => undefined} />
      </DataProvider>,
    );
  });
  // The hub's snapshot lists devbox alone.
  await act(async () => {
    send(live());
    send(snapshot(1));
    await Promise.resolve();
  });
  await act(() => Promise.resolve());
}

/** The calls the dialog makes: the snapshot's own reads (the board, hub_info) aside. */
const asked = () => calls.filter((c) => c.tool.startsWith("project_"));
const dialog = () => document.querySelector("[role='dialog']");
const button = (label: string) => [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((b) => b.textContent === label);

it("names the bot and what goes, and deletes it with one red Delete, nothing to type", async () => {
  await open(STOREFRONT);
  expect(dialog()?.textContent).toContain("Delete storefront?");
  expect(dialog()?.textContent).toContain("storefront's chats, agents and settings are deleted");
  expect(dialog()?.textContent).toContain("This can't be undone.");
  expect(dialog()?.querySelector("input:not([type='checkbox'])")).toBeNull();
  expect(button("Cancel")).toBeDefined();
  const del = button("Delete");
  expect(del?.disabled).toBe(false);
  expect(del?.className).toMatch(/danger/u);
  await act(async () => {
    del?.click();
    await Promise.resolve();
  });
  expect(asked().map((c) => c.tool)).toEqual(["project_settings_get", "project_remove"]);
  expect(asked()[1]?.input).toEqual({ machineId: "devbox", projectId: "storefront", removeWorktrees: true });
});

it("read from the sidebar, it names a working copy with uncommitted work before Delete", async () => {
  await open(STOREFRONT, settingsWith([{ path: "/w/a", branch: "fleetd/T1-fix", uncommitted: true }, { path: "/w/b", uncommitted: false }]));
  expect(dialog()?.textContent).toContain("This working copy has changes that were never committed");
  expect(dialog()?.textContent).toContain("fleetd/T1-fix");
  expect(button("Delete")?.disabled).toBe(false);
});

it("keeps Delete off while the bot's machine can't list its working copies, saying why", async () => {
  await open(STOREFRONT, settingsWith(undefined));
  expect(dialog()?.textContent).toContain("can't be checked for unsaved work right now: devbox is offline.");
  expect(button("Delete")?.disabled).toBe(true);
});

it("opened with its working copies already read (its settings), it reads nothing more", async () => {
  await open({ ...STOREFRONT, deleting: { unsaved: [{ path: "/w/a", branch: "fleetd/T2-wip" }], plain: false } });
  expect(dialog()?.textContent).toContain("fleetd/T2-wip");
  expect(button("Delete")?.disabled).toBe(false);
  expect(asked()).toEqual([]);
});

it("opened again on the same bot, waits for a fresh read of its worktrees before Delete is on", async () => {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  // The second read is held until `answer`, as while its machine lists them.
  let reads = 0;
  let answer: ((out: unknown) => void) | undefined;
  const hub: HubApi = {
    call: (tool) => {
      if (tool !== "project_settings_get") return Promise.resolve({ ok: true, output: { ok: true } });
      reads += 1;
      if (reads === 1) return Promise.resolve({ ok: true, output: settingsWith([]) });
      return new Promise((done) => (answer = (output) => done({ ok: true, output })));
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  const show = (target: RemoveTarget | null) =>
    act(() => {
      root.render(
        <DataProvider layer={layer}>
          <RemoveProjectDialog project={target} onClose={() => undefined} />
        </DataProvider>,
      );
    });
  show(STOREFRONT);
  await act(async () => {
    send(live());
    send(snapshot(1));
    await Promise.resolve();
  });
  await act(() => Promise.resolve());
  expect(button("Delete")?.disabled).toBe(false);
  // Cancelled, then opened again on it.
  show(null);
  show({ ...STOREFRONT });
  await act(() => Promise.resolve());
  expect(reads).toBe(2);
  expect(dialog()?.textContent).toContain("Checking its working copies for unsaved work");
  expect(button("Delete")?.disabled).toBe(true);
  // A worktree took on uncommitted work since: it is named before Delete is on.
  await act(async () => {
    answer?.(settingsWith([{ path: "/w/s0", branch: "fix-cart", uncommitted: true }]));
    await Promise.resolve();
  });
  expect(dialog()?.querySelector("[role='alert']")?.textContent).toContain("fix-cart");
  expect(button("Delete")?.disabled).toBe(false);
});
