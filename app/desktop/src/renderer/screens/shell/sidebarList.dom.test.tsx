// @vitest-environment happy-dom
// The sidebar's one list of chats (W530): every project in the order it is given (activity's, pins on top), no label,
// each row its picture, name, time and newest line, numbered while ⌘ is held; nothing yet says so with New; a
// project's right-click menu pins it, renames it (after a small dialog) or archives it at once, with Undo.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectSummary } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { PROJECT_TOOLS } from "../projects/model";
import type { SidebarProject } from "./model";
import type { Screen } from "./routes";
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

const row = (title: string, extra: Partial<ProjectSummary> = {}): SidebarProject => ({
  key: `devbox/${title.toLowerCase()}`,
  project: {
    machineId: "devbox",
    projectId: title.toLowerCase(),
    title,
    workspaceRoot: `/home/dev/projects/${title.toLowerCase()}`,
    lastActivityAt: "2026-10-26T09:00:00.000Z",
    threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
    ...extra,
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
});

const ADA = row("Ada");
const HOME = { ...row("Home"), lastSeq: 0 };
// Not read yet: its line is blank (model.ts says "No messages yet" only for a chat known to hold none).
const STOREFRONT = { ...row("storefront"), say: { text: "" } };

let host: HTMLDivElement;
let root: Root;
let went: Screen[];
let calls: { tool: string; input: unknown }[];

const mount = (projects: SidebarProject[], jumpHints = false) => {
  // The hub's pins are the rows': the Shell takes the rows' from the hub (pins.ts), and a change is made to the hub's.
  let pins: unknown = projects.filter((p) => p.pinned).map((p) => ({ machineId: p.project.machineId, projectId: p.project.projectId }));
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "chat_pins_set") pins = (input as { pins: unknown }).pins;
      return Promise.resolve({ ok: true, output: tool === "chat_pins_get" || tool === "chat_pins_set" ? { pins, set: true } : {} });
    },
    subscribe: () => () => undefined,
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  act(() =>
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <Sidebar
            projects={projects.map((p) => ({ ...p, hub: "hub" }))}
            screen={{ id: "home", at: "hub" }}
            jumpHints={jumpHints}
            factory={false}
            go={(s) => went.push(s)}
          />
        </DataProvider>
      </UiProvider>,
    ),
  );
};

beforeEach(() => {
  // These cover the Hubs layout's sections, pins and order; List, the default, has its own (sidebarLayout.test.ts).
  window.localStorage.setItem("fleetd.sidebarLayout", "hubs");
  resetSidebarView();
  went = [];
  calls = [];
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
const button = (starts: string): HTMLElement => {
  const found = [...host.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent.startsWith(starts));
  if (found === undefined) throw new Error(`no ${starts} in: ${host.textContent}`);
  return found;
};
const items = () => [...document.querySelectorAll("[role='menuitem']")].map((i) => i.textContent);
const choose = async (label: string) => {
  const found = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((i) => i.textContent === label);
  if (found === undefined) throw new Error(`no ${label} in ${items().join(", ")}`);
  act(() => found.click());
  await settle();
};
const rightClick = (el: HTMLElement) =>
  act(() => {
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  });

describe("one list", () => {
  it("has every bot in one unlabelled list, in its order, each row its name, time and line, numbered while ⌘ is held", () => {
    mount([{ ...ADA, line: "You: ship it", say: { text: "You: ship it" } }, HOME, STOREFRONT]);
    expect(host.querySelector("[class*=sidebarSectionHead]")).toBeNull();
    expect(host.textContent).not.toMatch(/Projects/u);
    const names = [...host.querySelectorAll("[data-reorder-row] [class*=name]")].map((n) => n.textContent);
    expect(names).toEqual(["Ada", "Home", "storefront"]);
    expect(button("Ada").querySelector("[class*=line]")?.textContent).toBe("You: ship it");
    // A chat known to hold nothing yet says so, with no time; one not read yet (offline, the first moment) says nothing.
    expect(button("Home").querySelector("[class*=line]")?.textContent).toBe("No messages yet");
    expect(button("Home").querySelector("[class*=when]")?.textContent).toBe("");
    expect(button("storefront").querySelector("[class*=line]")?.textContent).toBe("");
    expect(button("storefront").querySelector("[class*=when]")?.textContent).toBe("");
    expect(button("Ada").querySelector("[class*=when]")?.textContent).not.toBe("");
    act(() => button("Ada").click());
    expect(went).toEqual([{ id: "project", project: { machineId: "devbox", projectId: "ada" }, message: null }]);

    mount([ADA, HOME, STOREFRONT], true);
    expect([...host.querySelectorAll("[class*=jump]")].map((j) => j.textContent)).toEqual(["1", "2", "3"]);
  });

  it("numbers the pins first while ⌘ is held, each in its dot's place before its name, then the list on from them", () => {
    const want = { word: "approve" as const, count: 1, waiting: { kind: "approve" as const, count: 1 } };
    mount([{ ...ADA, pinned: true, want }, { ...HOME, pinned: true }, STOREFRONT], true);
    const pins = [...host.querySelectorAll<HTMLElement>("[class*=pinCell]")];
    expect(pins.map((c) => [c.querySelector("[class*=jump]")?.textContent, c.querySelector("[class*=pinTitle]")?.textContent])).toEqual([
      ["1", "Ada"],
      ["2", "Home"],
    ]);
    // The number stands in for the dot while ⌘ is held.
    expect(pins[0]?.querySelector("[class*=dot]")).toBeNull();
    expect(button("storefront").querySelector("[class*=jump]")?.textContent).toBe("3");

    mount([{ ...ADA, pinned: true, want }, { ...HOME, pinned: true }, STOREFRONT]);
    expect(host.querySelector("[class*=jump]")).toBeNull();
    expect(host.querySelector("[class*=pinCell] [class*=dot]")).not.toBeNull();
  });

  it("shows a working pin's glyph in its dot's place only when its picture is its own, the dot first", () => {
    const pictured = row("Home", { avatar: "a1b2c3d4e5f60718" });
    mount([
      { ...ADA, pinned: true, working: true },
      { ...pictured, pinned: true, running: 2 },
    ]);
    const glyph = (title: string) => button(title).querySelector("[class*=pinName] [data-state]");
    // A bot says it works itself; a picture can't, so the name has the row's working glyph beside it.
    expect(glyph("Ada")).toBeNull();
    expect(glyph("Home")?.getAttribute("data-state")).toBe("thinking");

    mount([{ ...pictured, pinned: true, running: 2, unread: true }]);
    expect(glyph("Home")).toBeNull();
    expect(button("Home").querySelector("[class*=pinName] [class*=dot]")).not.toBeNull();
  });

  it("shows a pinned name whole in a tooltip only when it is cut short", async () => {
    // happy-dom has no layout: a pinned name's text is as wide as its letters here, in a place 88 px wide.
    const width = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.className.includes("pinTitle") ? this.textContent.length * 8 : 0;
    });
    const box = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.className.includes("pinTitle") ? 72 : 0;
    });
    try {
      const long = row("Rewrite the pricing page headline");
      mount([{ ...long, pinned: true }, { ...ADA, pinned: true }, STOREFRONT]);
      const tip = () => document.querySelector("[role='tooltip']")?.textContent;
      const rest = (on: HTMLElement) => act(() => void on.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" })));

      act(() => button("Ada").focus());
      await settle();
      expect(tip()).toBeUndefined();
      // A name that fits starts no tooltip at all: one started and never shown would leave every tooltip after it
      // without its delay. The next still waits its half second.
      rest(button("Ada"));
      await settle();
      act(() => button("Ada").blur());
      rest(button("Rewrite"));
      await settle();
      expect(tip()).toBeUndefined();
      await act(() => new Promise((done) => setTimeout(done, 600)));
      expect(tip()).toBe("Rewrite the pricing page headline");
    } finally {
      width.mockRestore();
      box.mockRestore();
    }
  });

  it("keeps the keyboard on a pin whose name comes to be cut", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.className.includes("pinTitle") ? this.textContent.length * 4 : 0;
    });
    const box = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.className.includes("pinTitle") ? 72 : 0;
    });
    try {
      mount([{ ...STOREFRONT, pinned: true }, ADA]);
      act(() => button("storefront").focus());
      const before = button("storefront");
      // Renamed to more than its place holds: the pin is a new node, inside its tooltip, and still has the keyboard.
      mount([{ ...STOREFRONT, project: { ...STOREFRONT.project, title: "storefront for the spring sale" }, pinned: true }, ADA]);
      await settle();
      expect(button("storefront")).not.toBe(before);
      expect(document.activeElement).toBe(button("storefront"));
    } finally {
      width.mockRestore();
      box.mockRestore();
    }
  });

  it("says in its line what a chat wants of you in the same grey as any line, the dot in the warning's colour, and marks a new message with the dot alone", () => {
    const want = { word: "approve" as const, count: 2, waiting: { kind: "approve" as const, count: 2, what: "Run the stock migration" } };
    mount([
      { ...ADA, want, line: "Ship it?", say: { lead: "2 to approve:", text: "Run the stock migration", tone: "want" } },
      { ...HOME, unread: true },
      { ...STOREFRONT, running: 3, working: true, leadWorking: true, say: { text: "Working…", tone: "working" } },
    ]);
    const line = button("Ada").querySelector("[class*=line]");
    expect(line?.textContent).toBe("2 to approve: Run the stock migration");
    // In the same quiet grey as every other row's line: nothing on it for a colour of its own to hang on.
    expect(line?.hasAttribute("data-tone")).toBe(false);
    expect(line?.className).toBe(button("Home").querySelector("[class*=line]")?.className);
    // What wants you shows as the dot alone.
    expect(button("Ada").querySelector("[class*=dot]")?.getAttribute("data-want")).toBe("you");
    expect(button("Ada").getAttribute("aria-description")).toBe("Needs you");
    expect(button("Ada").querySelector("[class*=mark]")?.textContent).toBe("");
    expect(button("Home").querySelector("[class*=dot]")?.hasAttribute("data-want")).toBe(false);
    expect(button("Home").getAttribute("aria-description")).toBe("New message from the lead");
    // A working bot says so in its line; its agents aren't counted on the row.
    expect(button("storefront").querySelector("[class*=line]")?.textContent).toBe("Working…");
    expect(button("storefront").querySelector("[class*=mark]")).toBeNull();
  });

  it("leaves the list empty with no bots, its one empty state and Add a bot in the main area, and nothing while they load", () => {
    mount([]);
    expect(host.querySelector("[data-no-bots]")).not.toBeNull();
    expect(host.querySelector("[data-no-bots]")?.textContent).toBe("");
    expect(host.querySelector("[data-no-bots] button")).toBeNull();
    const quiet: HubApi = { call: () => Promise.resolve({ ok: true, output: {} }), subscribe: () => () => undefined, resync: () => Promise.resolve(), focus: () => Promise.resolve(), chat: () => Promise.resolve() };
    act(() =>
      root.render(
        <UiProvider>
          <DataProvider layer={createDataLayer(quiet)}>
            <Sidebar projects={undefined} screen={{ id: "home", at: "hub" }} jumpHints={false} factory={false} go={() => undefined} />
          </DataProvider>
        </UiProvider>,
      ),
    );
    expect(host.querySelector("[aria-label='Loading bots']")).not.toBeNull();
    expect(host.querySelector("[data-no-bots]")).toBeNull();
  });

  it("pins a chat from its menu, and unpins a pinned one", async () => {
    mount([ADA, { ...HOME, pinned: true }, STOREFRONT]);
    rightClick(button("storefront"));
    await choose("Pin to top");
    expect(calls).toContainEqual({ tool: "chat_pins_set", input: { pins: [{ machineId: "devbox", projectId: "home" }, { machineId: "devbox", projectId: "storefront" }] } });
    // The hub's list without it: the chat just pinned stays.
    rightClick(button("Home"));
    await choose("Unpin");
    expect(calls.filter((c) => c.tool === "chat_pins_set").at(-1)).toEqual({ tool: "chat_pins_set", input: { pins: [{ machineId: "devbox", projectId: "storefront" }] } });
  });

  it("a bot's menu renames it after asking for the name, and archives it at once with Undo", async () => {
    mount([ADA, HOME, STOREFRONT]);
    rightClick(button("storefront"));
    expect(items()).toEqual(["Open", "Pin to top", "Move to section", "Rename…", "Open settings", "Copy path", "Archive"]);
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    rightClick(button("Ada"));
    await choose("Rename…");
    const dialog = document.querySelector("[role='dialog']");
    expect(dialog?.textContent).toContain("Rename Ada");
    const input = dialog?.querySelector("input");
    if (!input) throw new Error("no name box");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Ada Lovelace");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const rename = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((b) => b.textContent === "Rename");
    act(() => rename?.click());
    await settle();
    expect(calls).toContainEqual({ tool: "project_settings_set", input: { machineId: "devbox", projectId: "ada", title: "Ada Lovelace" } });

    rightClick(button("Home"));
    await choose("Archive");
    expect(calls).toContainEqual({ tool: PROJECT_TOOLS.archive, input: { machineId: "devbox", projectId: "home", archived: true } });
    expect(document.body.textContent).toContain("Home archived");
    const undo = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo");
    act(() => undo?.click());
    await settle();
    expect(calls).toContainEqual({ tool: PROJECT_TOOLS.archive, input: { machineId: "devbox", projectId: "home", archived: false } });
  });
});

describe("each row's avatar", () => {
  it("is a circle of its bot, its picture once it has one, read once for that row alone", async () => {
    const pictured = row("Home", { avatar: "a1b2c3d4e5f60718" });
    let listener: (frame: HubFrame) => void = () => undefined;
    const hub: HubApi = {
      call: (tool, input) => {
        calls.push({ tool, input });
        const output = tool === "project_avatar_get" ? { avatar: "a1b2c3d4e5f60718", mime: "image/jpeg", dataB64: "/9j/AA==" } : {};
        return Promise.resolve({ ok: true, output });
      },
      subscribe: (l) => ((listener = l), () => undefined),
      resync: () => Promise.resolve(),
      focus: () => Promise.resolve(),
      chat: () => Promise.resolve(),
    };
    act(() =>
      root.render(
        <UiProvider>
          <DataProvider layer={createDataLayer(hub)}>
            <Sidebar
              projects={[ADA, pictured, STOREFRONT].map((p) => ({ ...p, hub: "hub" }))}
              screen={{ id: "home", at: "hub" }}
              jumpHints={false}
              factory={false}
              go={(s) => went.push(s)}
            />
          </DataProvider>
        </UiProvider>,
      ),
    );
    act(() => {
      listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } });
      listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [ADA.project, pictured.project, STOREFRONT.project] } });
    });
    await settle();
    const avatars = [...host.querySelectorAll<HTMLElement>("[data-reorder-row] [data-avatar]")];
    expect(avatars.map((a) => [a.dataset.avatar, a.dataset.letters])).toEqual([
      ["bot", ""],
      ["picture", "H"],
      ["bot", ""],
    ]);
    // The avatar adds no text: the row's text starts with its name.
    expect(button("Ada").querySelector("[class*=name]")?.textContent).toBe("Ada");
    expect(avatars[1]?.querySelector("img")?.getAttribute("src")).toBe("data:image/jpeg;base64,/9j/AA==");
    expect(calls.filter((c) => c.tool === "project_avatar_get").map((c) => c.input)).toEqual([{ machineId: "devbox", projectId: "home" }]);
  });
});
