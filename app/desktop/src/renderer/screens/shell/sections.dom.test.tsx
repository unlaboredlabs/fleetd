// @vitest-environment happy-dom
// Your sections in the sidebar, through the data layer (W580): the chats in none on top with no label, then each
// section under its own, a pinned chat among the pins only. A row's menu moves it to a section, out of them or into a
// new one you name; a label's click folds its section (kept on this computer, its chats without a ⌘ number), its menu
// renames it, moves it or removes it, and dragged, it lifts with its chats and takes the place the others slide aside to
// open; a chat dragged onto a label or a chat in a section joins it. Each change shows at
// once and goes to the hub as the whole list; one the hub refuses is taken back, with why; another device's arrives
// live.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSection, ProjectRef, ProjectSummary } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type DataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, useDataLayer } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { preloadContextMenu } from "../../ui/primitives/ContextMenu";
import { preloadToasts } from "../../ui/primitives/Toast";
import { useSidebarProjects } from "./data";
import { Sidebar } from "./Sidebar";
import { resetFolded, resetSidebarView } from "./sidebarLayout";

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
const section = (id: string, name: string, ...chats: string[]): ChatSection => ({ id, name, chats: chats.map(ref) });
const said = (sections: readonly ChatSection[]) => sections.map((s) => `${s.name}: ${s.chats.map((c) => c.projectId).join(" ")}`);

let host: HTMLDivElement;
let root: Root;
let layer: DataLayer;
let listener: (frame: HubFrame) => void;
/** What the hub keeps: your pins and your sections. */
let pins: ProjectRef[];
let stored: ChatSection[];
/** Every list sent to the hub, in order. */
let sets: ChatSection[][];
/** Why the hub refuses the next set, if it does. */
let refuse: { code: string; message: string } | undefined;
/** What the hub's read of your sections waits for before it answers, and why it fails, if it does. */
let reading: Promise<void>;
let unread: { code: string; message: string } | undefined;

// The right-click menu and the toasts load on use: here, before a test opens one at once.
beforeAll(() => Promise.all([preloadContextMenu(), preloadToasts()]));

beforeEach(() => {
  window.localStorage.clear();
  // These cover the Hubs layout's sections, pins and order; List, the default, has its own (sidebarLayout.test.ts).
  resetSidebarView();
  resetFolded();
  pins = [];
  stored = [];
  sets = [];
  refuse = undefined;
  reading = Promise.resolve();
  unread = undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      // A row pressed reads its chat ahead (screens/chat/prefetch.ts): an empty chat, as a hub answers one.
      if (tool === "chat_history") {
        const { projectRef } = input as { projectRef: ProjectRef };
        return Promise.resolve({ ok: true, output: { messages: [], moreBefore: false, moreAfter: false, state: { projectRef, needsYou: false, leadWorking: false, lastSeq: 0 } } });
      }
      if (tool === "chat_pins_get") return Promise.resolve({ ok: true, output: { pins, set: true } });
      if (tool === "chat_sections_get") return reading.then(() => (unread === undefined ? { ok: true, output: { sections: stored } } : { ok: false, error: unread }));
      if (tool === "chat_sections_set") {
        const { sections } = input as { sections: ChatSection[] };
        sets.push(sections);
        if (refuse !== undefined) return Promise.resolve({ ok: false, error: refuse });
        stored = sections;
        return Promise.resolve({ ok: true, output: { sections } });
      }
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  layer = createDataLayer(hub);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  // A test's measured layout (getBoundingClientRect) goes with it, whether it passed or not.
  vi.restoreAllMocks();
});

const settle = async (ms = 0) => {
  await act(() => new Promise((done) => setTimeout(done, ms)));
  for (let i = 0; i < 4; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};

/** The sidebar as the frame draws it: its rows from the data layer. */
function Bar({ jumpHints }: { jumpHints: boolean }) {
  const rows = useSidebarProjects(null);
  const { hub } = useDataLayer();
  return (
    <Sidebar
      projects={rows?.map((p) => ({ ...p, hub }))}
      screen={{ id: "home", at: hub }}
      jumpHints={jumpHints}
      factory={false}
      go={() => undefined}
    />
  );
}

// Newest first: new, docs, garden, web, api; old last.
const PROJECTS = [project("api", "09:01"), project("web", "09:02"), project("garden", "09:03"), project("docs", "09:04"), project("new", "09:05"), project("old", "08:00")];

const mount = async (jumpHints = false) => {
  act(() =>
    root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <Bar jumpHints={jumpHints} />
        </DataProvider>
      </UiProvider>,
    ),
  );
  act(() => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: PROJECTS } });
  });
  await settle();
};
const row = (title: string): HTMLElement => {
  const found = [...host.querySelectorAll<HTMLElement>("[data-reorder-row] > button")].find((b) => b.querySelector("[class*=name], [class*=pinTitle]")?.textContent === title);
  if (found === undefined) throw new Error(`no chat ${title}`);
  return found;
};
/** The list under the pins, top to bottom: a chat's name, a label in brackets. */
const lines = () =>
  [...host.querySelectorAll<HTMLElement>("[class*=rows] > [data-reorder-row]")].map((el) => {
    const head = el.querySelector("[data-section-label]");
    return head === null ? (el.querySelector("[class*=name]")?.textContent ?? "") : `[${head.textContent}]`;
  });

const rightClick = (el: HTMLElement) => act(() => void el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
const menu = () => [...document.querySelectorAll<HTMLElement>("[role='menuitem'], [role='menuitemradio']")];
const choose = async (text: string) => {
  const found = menu().find((i) => i.textContent === text);
  if (found === undefined) throw new Error(`no ${text} in ${menu().map((i) => i.textContent).join(", ")}`);
  act(() => found.click());
  await settle();
};
/** A chat's Move to section, opened: its choices, the ticked one starred. */
const moveTo = async (title: string) => {
  rightClick(row(title));
  await choose("Move to section");
  // The submenu is a menu of its own, after the row's.
  const sub = [...document.querySelectorAll("[role='menu']")].at(-1);
  return [...(sub?.querySelectorAll("[role='menuitem'], [role='menuitemradio']") ?? [])].map((i) => `${i.textContent}${i.getAttribute("aria-checked") === "true" ? "*" : ""}`);
};

describe("your sections in the sidebar", () => {

  it("lifts a section by its label with its chats, slides the next aside, and lets go there, gap or not", async () => {
    stored = [section("s1", "Work", "api"), section("s2", "Home", "garden")];
    await mount();
    expect(lines()).toEqual(["[Bots]", "new", "docs", "web", "old", "[Work]", "api", "[Home]", "garden"]);
    // The list as the sidebar lays it out: 24 px labels, 30 px chats, 2 px between rows and 12 px over a label. So
    // Work's block (its label and api) is 164 to 220, Home's 232 to 288, its middle at 260.
    const list = host.querySelector<HTMLElement>("[class*=rows]");
    const box = (y: number, h: number) => ({ x: 0, y, top: y, bottom: y + h, left: 0, right: 200, width: 200, height: h, toJSON: () => ({}) }) as DOMRect;
    const laid = () => {
      let y = 0;
      return [...(list?.children ?? [])].map((el, i) => {
        const label = el.querySelector("[data-section-label], [data-section-bots]") !== null || el.hasAttribute("data-section-bots");
        y += i === 0 ? 0 : label ? 12 : 2;
        const at = box(y, label ? 24 : 30);
        y += at.height;
        return [el, at] as const;
      });
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const rows = laid();
      if (this === list) return box(0, rows.at(-1)?.[1].bottom ?? 0);
      const at = rows.find(([el]) => el === this)?.[1];
      // As a browser measures it: moved by its transform.
      const moved = Number(/translateY\((-?[\d.]+)px\)/u.exec(this.style.transform)?.[1] ?? 0);
      return at === undefined ? box(0, 0) : box(at.top + moved, at.height);
    });
    const slot = (name: string) => [...(list?.children ?? [])].find((el) => (el.querySelector("[data-section-label]")?.textContent ?? el.querySelector("[class*=name]")?.textContent) === name) as HTMLElement | undefined;
    const press = (type: string, y: number, target: EventTarget = window) =>
      act(() => void target.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: 20, clientY: y })));
    press("pointerdown", 170, slot("Work")?.querySelector("[data-section-label]") ?? window);
    // Lifted, Work carries api with it; Home stays while Work's bottom is short of Home's middle.
    press("pointermove", 180);
    expect(slot("Work")?.hasAttribute("data-lifted")).toBe(true);
    expect(slot("api")?.hasAttribute("data-carried")).toBe(true);
    expect([slot("api")?.style.transform, slot("Home")?.style.transform]).toEqual(["translateY(10px)", ""]);
    // Past it, with the pointer in the gap over Home's label: Home and garden slide up into Work's place.
    press("pointermove", 227);
    expect([slot("Work")?.style.transform, slot("api")?.style.transform]).toEqual(["translateY(57px)", "translateY(57px)"]);
    expect([slot("Home")?.style.transform, slot("garden")?.style.transform]).toEqual(["translateY(-68px)", "translateY(-68px)"]);
    // Let go there, it takes that place, and the hub keeps the order.
    press("pointerup", 227);
    await settle(400);
    expect(said(sets.at(-1) ?? [])).toEqual(["Home: garden", "Work: api"]);
    expect(lines()).toEqual(["[Bots]", "new", "docs", "web", "old", "[Home]", "garden", "[Work]", "api"]);
    // A drag isn't a click: Work didn't fold.
    expect(slot("Work")?.querySelector("[data-section-label]")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("takes back a change the hub refuses, and says why", async () => {
    stored = [section("s1", "Work", "api")];
    await mount();
    refuse = { code: "invalid", message: "A section's name is up to 40 characters." };
    await moveTo("docs");
    await choose("Work");
    await settle();
    expect(lines()).toEqual(["[Bots]", "new", "docs", "garden", "web", "old", "[Work]", "api"]);
    expect(document.body.textContent).toContain("Couldn’t save your sections");
    expect(document.body.textContent).toContain("A section's name is up to 40 characters.");

    // A hub from before sections has no such tool: said in plain words.
    refuse = { code: "not_found", message: "unknown tool chat_sections_set" };
    await moveTo("docs");
    await choose("Work");
    await settle();
    expect(lines()).toEqual(["[Bots]", "new", "docs", "garden", "web", "old", "[Work]", "api"]);
    expect(document.body.textContent).toContain("This workspace doesn’t keep sections yet. Update it to use them.");
    expect(document.body.textContent).not.toContain("unknown tool");
  });
});

describe("a change made before the hub has said what your sections are", () => {
  /** The sections last read on this computer, shown until the hub answers. */
  const keptFromBefore = (...sections: ChatSection[]) => window.localStorage.setItem("fleetd.sidebarSections", JSON.stringify({ [layer.hub]: sections }));

  it("waits for the hub's list and is made to it, so a section made on another device stays", async () => {
    keptFromBefore(section("s1", "Work", "api"));
    // Home was made on your phone since.
    stored = [section("s1", "Work", "api"), section("s2", "Home", "garden")];
    let answer: () => void = () => undefined;
    reading = new Promise((done) => (answer = done));
    await mount();
    expect(lines()).toEqual(["[Bots]", "new", "docs", "garden", "web", "old", "[Work]", "api"]);
    await moveTo("docs");
    await choose("Work");
    await moveTo("web");
    await choose("Work");
    expect(sets).toEqual([]);

    await act(async () => {
      answer();
      await reading;
    });
    await settle();
    // Both changes, on top of the hub's list: one after the other, each the whole list.
    expect(sets.map(said)).toEqual([
      ["Work: api docs", "Home: garden"],
      ["Work: api docs web", "Home: garden"],
    ]);
    expect(lines()).toEqual(["[Bots]", "new", "old", "[Work]", "docs", "web", "api", "[Home]", "garden"]);
  });

  it("sends nothing when the hub can't say, and says why", async () => {
    keptFromBefore(section("s1", "Work", "api"));
    stored = [section("s1", "Work", "api"), section("s2", "Home", "garden")];
    unread = { code: "forbidden", message: "This device is no longer signed in." };
    await mount();
    expect(lines()).toEqual(["[Bots]", "new", "docs", "garden", "web", "old", "[Work]", "api"]);
    await moveTo("docs");
    await choose("Work");
    await settle();
    expect(sets).toEqual([]);
    expect(lines()).toEqual(["[Bots]", "new", "docs", "garden", "web", "old", "[Work]", "api"]);
    expect(document.body.textContent).toContain("Couldn’t save your sections");
    expect(document.body.textContent).toContain("This device is no longer signed in.");

    // Asked again at the next change: once it answers, the change is made to its list.
    unread = undefined;
    await moveTo("docs");
    await choose("Work");
    await settle();
    expect(sets.map(said)).toEqual([["Work: api docs", "Home: garden"]]);
  });
});
