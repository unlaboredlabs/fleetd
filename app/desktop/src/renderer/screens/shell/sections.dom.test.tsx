// @vitest-environment happy-dom
import { act } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatSection, ProjectChatState, ProjectRef, ProjectSummary } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type DataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, useDataLayer } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { preloadContextMenu } from "../../ui/primitives/ContextMenu";
import { preloadToasts } from "../../ui/primitives/Toast";
import { domRoot } from "../dom.test-util";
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

let layer: DataLayer;
let listener: (frame: HubFrame) => void;
/** What the hub keeps: your pins and your sections. */
let pins: ProjectRef[];
let stored: ChatSection[];
/** Every list sent to the hub, in order. */
let sets: ChatSection[][];
/** What a row's menu asked of the hub: questions dismissed, chats marked. */
let asks: unknown[];
/** Why the hub refuses the next set, if it does. */
let refuse: { code: string; message: string } | undefined;
/** What the hub's read of your sections waits for before it answers, and why it fails, if it does. */
let reading: Promise<void>;
let unread: { code: string; message: string } | undefined;

// The right-click menu and the toasts load on use: here, before a test opens one at once.
beforeAll(() => Promise.all([preloadContextMenu(), preloadToasts()]));

const dom = domRoot({
  before: () => {
    window.localStorage.clear();
    resetSidebarView();
    resetFolded();
    pins = [];
    stored = [];
    sets = [];
    asks = [];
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
        if (tool === "chat_ask_dismiss" || tool === "chat_reads_set") {
          // A chat seen for the first time is marked read by itself.
          if (tool === "chat_ask_dismiss" || JSON.stringify(input).includes('"unread"')) asks.push(input);
          return Promise.resolve(refuse === undefined ? { ok: true, output: { ok: true, reads: [] } } : { ok: false, error: refuse });
        }
        if (tool === "requests_list") return Promise.resolve({ ok: true, output: { requests: [] } });
        if (tool === "chat_reads_get") return Promise.resolve({ ok: true, output: { reads: [] } });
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
  },
  after: () => {
    // A test's measured layout (getBoundingClientRect) goes with it, whether it passed or not.
    vi.restoreAllMocks();
  },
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

const mount = async (jumpHints = false, projects = PROJECTS, chats: ProjectChatState[] = [], features: string[] = []) => {
  act(() =>
    dom.root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <Bar jumpHints={jumpHints} />
        </DataProvider>
      </UiProvider>,
    ),
  );
  act(() => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects, chats } });
  });
  await settle();
};
const row = (title: string): HTMLElement => {
  const found = [...dom.host.querySelectorAll<HTMLElement>("[data-reorder-row] > button")].find((b) => b.querySelector("[class*=name], [class*=pinTitle]")?.textContent === title);
  if (found === undefined) throw new Error(`no chat ${title}`);
  return found;
};
/** The list under the pins, top to bottom: a chat's name, a label in brackets. */
const lines = () =>
  [...dom.host.querySelectorAll<HTMLElement>("[class*=rows] > [data-reorder-row]")].map((el) => {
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

it("offers a bot's path only where its folder is on a machine of one's own", async () => {
  await mount(false, [project("api"), { ...project("garden"), machineId: "hosted" }]);
  rightClick(row("api"));
  expect(menu().map((i) => i.textContent)).toContain("Copy path");
  act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await settle();
  rightClick(row("garden"));
  expect(menu().map((i) => i.textContent)).toContain("Open settings");
  expect(menu().map((i) => i.textContent)).not.toContain("Copy path");
});

it("dismisses a bot's questions and marks its chat from its row, where the hub can and only questions light its dot", async () => {
  const waits = (id: string, more: Partial<ProjectChatState> = {}): ProjectChatState => ({ projectRef: ref(id), lastSeq: 4, needsYou: true, leadWorking: false, ...more });
  const chats = [
    waits("api"),
    waits("web", { openItems: [{ messageId: "m1", kind: "command_approval" }] }),
    waits("garden", { needsYou: false }),
    waits("docs", { waitEndedNotice: { at: "2026-10-26T09:00:00.000Z", label: "Stopped.", tone: "danger", stop: { why: "credit", provider: "Claude", line: "Out of credit" } } }),
  ];
  const offers = async (title: string) => {
    rightClick(row(title));
    const now = menu().map((i) => i.textContent).slice(1, 3);
    act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    return now;
  };
  await mount(false, PROJECTS, chats);
  expect(await offers("api")).toEqual(["Pin to top", "Move to section"]);
  await mount(false, PROJECTS, chats, ["questions_dismiss", "chat_unread"]);
  expect(await offers("api")).toEqual(["Mark as unread", "Dismiss questions"]);
  for (const title of ["web", "garden", "docs"]) expect(await offers(title)).toEqual(["Mark as unread", "Pin to top"]);

  rightClick(row("garden"));
  await choose("Mark as unread");
  rightClick(row("api"));
  await choose("Dismiss questions");
  expect(asks).toEqual([{ reads: [{ projectRef: ref("garden"), seq: 4, unread: true }] }, { projectRef: ref("api"), through: 4 }]);
  refuse = { code: "invalid", message: "Open the chat to see it." };
  rightClick(row("api"));
  await choose("Dismiss questions");
  expect(document.body.textContent).toContain("Couldn’t dismiss its questionsOpen the chat to see it.");
});
