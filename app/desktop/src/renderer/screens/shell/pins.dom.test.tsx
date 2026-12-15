// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectRef, ProjectSummary } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type DataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, hubKey, useDataLayer } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { preloadContextMenu } from "../../ui/primitives/ContextMenu";
import { preloadToasts } from "../../ui/primitives/Toast";
import { useSidebarProjects } from "./data";
import { Sidebar } from "./Sidebar";
import { resetSidebarView } from "./sidebarLayout";

vi.hoisted(() => {
  (window as unknown as { fleetd: object }).fleetd = {
    platform: "linux",
    fixture: null,
    copy: () => Promise.resolve(),
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = (title: string, at = "09:00"): ProjectSummary => ({
  machineId: "devbox",
  projectId: title,
  title,
  workspaceRoot: `/srv/${title}`,
  lastActivityAt: `2026-10-26T${at}:00.000Z`,
  threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
});
const ref = (id: string): ProjectRef => ({ machineId: "devbox", projectId: id });
const refs = (...ids: string[]) => ids.map(ref);

let host: HTMLDivElement;
let root: Root;
let layer: DataLayer;
let listener: (frame: HubFrame) => void;
/** What the hub keeps. */
let stored: ProjectRef[];
/** The sets on their way, each landing when the test says. */
let sets: { order: ProjectRef[]; land: () => void }[];
/** Hold reads of the order until the test lets them answer, with what the hub kept when they were asked. */
let holdReads: boolean;
let heldReads: (() => void)[];
/** Why the hub can't say what your pins are, if it can't. */
let unread: { code: string; message: string } | undefined;
/** The hub's API the layer talks to. */
let api: HubApi;

// The right-click menu and the toasts load on use: here, before a test opens one at once.
beforeAll(() => Promise.all([preloadContextMenu(), preloadToasts()]));

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem("fleetd.sidebarLayout", "hubs");
  resetSidebarView();
  unread = undefined;
  stored = [];
  sets = [];
  holdReads = false;
  heldReads = [];
  api = {
    call: (tool, input) => {
      // A row pressed reads its chat ahead (screens/chat/prefetch.ts): an empty chat, as a hub answers one.
      if (tool === "chat_history") {
        const { projectRef } = input as { projectRef: ProjectRef };
        return Promise.resolve({ ok: true, output: { messages: [], moreBefore: false, moreAfter: false, state: { projectRef, needsYou: false, leadWorking: false, lastSeq: 0 } } });
      }
      if (tool === "chat_pins_get") {
        const answer = unread === undefined ? { ok: true as const, output: { pins: stored, set: true } } : { ok: false as const, error: unread };
        if (!holdReads) return Promise.resolve(answer);
        return new Promise((done) => heldReads.push(() => done(answer)));
      }
      if (tool === "chat_pins_set") {
        const order = (input as { pins: ProjectRef[] }).pins;
        return new Promise((done) =>
          sets.push({
            order,
            land: () => {
              stored = order;
              done({ ok: true, output: { pins: order } });
            },
          }),
        );
      }
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  layer = createDataLayer(api);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};

/** The sidebar itself, its rows from the data layer as the frame gives them: keyed by hub, as Shell's placedRow keys them. */
function Bar() {
  const rows = useSidebarProjects(null);
  const { hub } = useDataLayer();
  return (
    <Sidebar
      projects={rows?.map((p) => ({ ...p, key: hubKey(hub, p.key), hub }))}
      screen={{ id: "home", at: hub }}
      jumpHints={false}
      factory={false}
      go={() => undefined}
    />
  );
}

const mountBar = async () => {
  act(() =>
    root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <Bar />
        </DataProvider>
      </UiProvider>,
    ),
  );
  act(() => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [project("a"), project("b"), project("c"), project("d")] } });
  });
  await settle();
};
const pinned = () => [...host.querySelectorAll("[class*=pinTitle]")].map((p) => p.textContent);
/** A row's menu, opened, and the item chosen. */
const choose = async (title: string, item: string) => {
  const row = [...host.querySelectorAll<HTMLElement>("[data-reorder-row] > button")].find((b) => b.querySelector("[class*=name], [class*=pinTitle]")?.textContent === title);
  if (row === undefined) throw new Error(`no chat ${title}`);
  act(() => void row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
  const found = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((i) => i.textContent === item);
  if (found === undefined) throw new Error(`no ${item} for ${title}`);
  act(() => found.click());
  await settle();
};

describe("a pin made before the hub has said what your pins are", () => {
  /** The pins last read on this computer, shown until the hub answers. */
  const keptFromBefore = (...ids: string[]) => window.localStorage.setItem("fleetd.sidebarPins", JSON.stringify({ [layer.hub]: ids.map((id) => `devbox/${id}`) }));
  it("waits for the hub's list and is made to it, so a chat pinned on another device stays", async () => {
    keptFromBefore("a");
    // b was pinned on your phone since.
    stored = refs("a", "b");
    holdReads = true;
    await mountBar();
    expect(pinned()).toEqual(["a"]);
    await choose("c", "Pin to top");
    await choose("d", "Pin to top");
    expect(sets).toEqual([]);

    holdReads = false;
    act(() => heldReads.splice(0).forEach((answer) => answer()));
    await settle();
    // Both pins, on top of the hub's list: one after the other, each the whole list.
    expect(sets.map((s) => s.order)).toEqual([refs("a", "b", "c")]);
    act(() => sets[0]?.land());
    await settle();
    expect(sets.map((s) => s.order)).toEqual([refs("a", "b", "c"), refs("a", "b", "c", "d")]);
    expect(pinned()).toEqual(["a", "b", "c", "d"]);
  });

  it("sends nothing when the hub can't say, and says why", async () => {
    keptFromBefore("a");
    stored = refs("a", "b");
    unread = { code: "forbidden", message: "This device is no longer signed in." };
    await mountBar();
    expect(pinned()).toEqual(["a"]);
    await choose("c", "Pin to top");
    expect(sets).toEqual([]);
    expect(pinned()).toEqual(["a"]);
    expect(document.body.textContent).toContain("Couldn’t save your pins");
    expect(document.body.textContent).toContain("This device is no longer signed in.");
    // Nor an unpin, or a move.
    await choose("a", "Unpin");
    expect(sets).toEqual([]);
    expect(pinned()).toEqual(["a"]);

    // Asked again at the next change: once it answers, the change is made to its list.
    unread = undefined;
    await choose("c", "Pin to top");
    expect(sets.map((s) => s.order)).toEqual([refs("a", "b", "c")]);
  });
});

describe("pins from a row's menu on another hub", () => {
  // Another hub's rows are keyed with its id ahead (hubKey), the hub's list by project: the two must still meet.
  beforeEach(() => {
    layer = createDataLayer(api, Date.now, "work");
  });

  it("pins a second chat beside the first, both kept", async () => {
    stored = refs("a");
    await mountBar();
    expect(pinned()).toEqual(["a"]);
    await choose("b", "Pin to top");
    expect(sets.map((s) => s.order)).toEqual([refs("a", "b")]);
    act(() => sets.at(-1)?.land());
    await settle();
    expect(pinned()).toEqual(["a", "b"]);
  });
});
