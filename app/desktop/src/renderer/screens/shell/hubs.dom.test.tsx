// @vitest-environment happy-dom
// The app paired with two hubs: one sidebar with every hub's bots in List, one hub's at a time in Hubs, each hub's
// connection on its own row (one offline never blocks the other), the Dock badge over both, and a project opening on
// its own hub, whose calls go to that hub only.
import { act } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatHistoryInput } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import type { HubEntry } from "../../../shared/hubs";
import { createHubSet } from "../../src/data/hubs";
import { HubsProvider } from "../../src/data/react";
import { AT, event, live, snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import { domRoot, settle } from "../dom.test-util";
import { closeConnections } from "../connections/state";
import { closeAddProject } from "../projects/store";
import { forgetSkips } from "../start/kept";
import { currentRoute, navigate } from "./navigation";
import { Shell } from "./Shell";
import { resetHubSwipe } from "./hubSwipe";
import { resetFolded, resetSidebarView, showHub } from "./sidebarLayout";


interface FakeHub {
  send: (frame: HubFrame) => void;
  calls: Array<{ tool: string; input: unknown }>;
}

const fake = vi.hoisted(() => {
  // `discover`, `add`, `sections`, `reads` and `status`: what project_discover, project_add, chat_sections_get, chat_reads_get, requests_list and status_get answer, when a test sets them; `answers`: any other tool's, by its name (a promise: the whole outcome, once it settles).
  const hubs = new Map<string, { listeners: Set<(frame: unknown) => void>; calls: Array<{ tool: string; input: unknown }>; discover?: unknown; add?: unknown; sections?: unknown; reads?: unknown; requests?: unknown; status?: unknown; answers?: Record<string, unknown>; history?: (input: ChatHistoryInput) => unknown }>();
  const badge: number[] = [];
  // The chat each hub streams, as the page last asked (hub.chat): a project, or null for none.
  const chats: Array<[string, unknown]> = [];
  // What a clicked notification or a fleetd:// link hands the window (main's opener).
  const opened = new Set<(target: unknown) => void>();
  const of = (id: string) => {
    const held = hubs.get(id) ?? { listeners: new Set(), calls: [] };
    hubs.set(id, held);
    return held;
  };
  const done = () => Promise.resolve();
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    vibrancy: false,
    hours24: null,
    softwareCompositing: () => Promise.resolve(false),
    version: "test",
    app: {
      onMenuCommand: () => () => undefined,
      onOpen: (listener: (target: unknown) => void) => (opened.add(listener), () => opened.delete(listener)),
      notify: () => Promise.resolve(true),
      setBadge: (n: number) => (badge.push(n), done()),
      setMenuState: done,
      presence: () => Promise.resolve(true),
      linkHandler: () => Promise.resolve({ packaged: false, handler: false }),
      logError: done,
    },
    updates: { state: () => new Promise(() => undefined), subscribe: () => () => undefined },
    hubs: { list: () => Promise.resolve([]), subscribe: () => () => undefined, update: () => Promise.resolve({ ok: true }) },
    hub: {
      subscribe: (id: string, listener: (frame: unknown) => void) => {
        of(id).listeners.add(listener);
        return () => of(id).listeners.delete(listener);
      },
      call: (id: string, tool: string, input: unknown) => {
        of(id).calls.push({ tool, input });
        // The board, which the sidebar's counts read, and New bot's discover when a test gives one; nothing else.
        if (tool === "orders_board") return Promise.resolve({ ok: true, output: { orders: [] } });
        const discover = of(id).discover;
        if (tool === "project_discover" && discover !== undefined) return Promise.resolve({ ok: true, output: discover });
        const add = of(id).add;
        if (tool === "project_add" && add !== undefined) return Promise.resolve({ ok: true, output: add });
        const status = of(id).status;
        if (tool === "status_get" && status !== undefined) return Promise.resolve({ ok: true, output: status });
        const answer = of(id).answers?.[tool];
        if (answer instanceof Promise) return answer;
        if (answer !== undefined) return Promise.resolve({ ok: true, output: answer });
        const sections = of(id).sections;
        if (tool === "chat_sections_get" && sections !== undefined) return Promise.resolve({ ok: true, output: { sections } });
        const requests = of(id).requests;
        if (tool === "requests_list" && requests !== undefined) return Promise.resolve({ ok: true, output: { requests } });
        const reads = of(id).reads;
        if (tool === "chat_reads_get" && reads !== undefined) return Promise.resolve({ ok: true, output: { reads } });
        if (tool === "chat_reads_set" && reads !== undefined) return Promise.resolve({ ok: true, output: { reads: (input as { reads: unknown }).reads } });
        const history = of(id).history;
        if (tool === "chat_history" && history !== undefined) return Promise.resolve({ ok: true, output: history(input as ChatHistoryInput) });
        return Promise.resolve({ ok: false, error: { code: "not_found", message: `${tool} isn't faked` } });
      },
      chat: (id: string, project: unknown) => (chats.push([id, project]), done()),
      focus: done,
      watch: done,
      input: done,
      resync: done,
      retryNow: done,
      cache: { read: () => Promise.resolve(null), write: done },
      forget: done,
    },
    pair: { store: () => Promise.resolve(null), probe: (hub: string) => Promise.resolve({ answers: false, hub }), start: () => new Promise(() => undefined) },
    system: { hostName: () => Promise.resolve("devbox") },
  });
  return { hubs, of, badge, opened, chats };
});

const hub = (id: string): FakeHub => ({
  send: (frame) => {
    for (const l of fake.of(id).listeners) l(frame);
  },
  calls: fake.of(id).calls,
});

/** `machine`: what its machine says of itself, over a plain online one. */
const project = (machineId: string, projectId: string, machine: Record<string, unknown> = {}): HubFrame => {
  const frame = snapshot(1);
  if (frame.t !== "snapshot") throw new Error("not a snapshot");
  return {
    t: "snapshot",
    snapshot: {
      ...frame.snapshot,
      machines: [{ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [], ...machine }],
      projects: [{ machineId, projectId, title: projectId, workspaceRoot: `/srv/${projectId}`, lastActivityAt: AT, threads: { running: 0, waiting: 0, idle: 0, failed: 0 } }],
      chats: [{ projectRef: { machineId, projectId }, lastSeq: 1, needsYou: true, leadWorking: false }],
    },
  };
};

/** A hub with two projects, the second one newer. */
const withTwo = (machineId: string, projectId: string, own: string): HubFrame => {
  const frame = project(machineId, projectId);
  if (frame.t !== "snapshot") throw new Error("not a snapshot");
  const mine = { machineId, projectId: own, title: own, workspaceRoot: `/srv/${own}`, lastActivityAt: new Date(Date.parse(AT) + 60_000).toISOString(), threads: { running: 0, waiting: 0, idle: 0, failed: 0 } };
  return { t: "snapshot", snapshot: { ...frame.snapshot, projects: [...frame.snapshot.projects, mine] } };
};

/** A hub with no bot and no machine yet, as a new fleetd cloud team's. */
const empty: HubFrame = (() => {
  const frame = snapshot(1);
  if (frame.t !== "snapshot") throw new Error("not a snapshot");
  return { t: "snapshot", snapshot: { ...frame.snapshot, machines: [], projects: [], chats: [] } };
})();

/** A hub with a machine and no bot yet. */
const machineOnly = (machineId: string, machine: Record<string, unknown> = {}): HubFrame => {
  const frame = project(machineId, "unused", machine);
  if (frame.t !== "snapshot") throw new Error("not a snapshot");
  return { t: "snapshot", snapshot: { ...frame.snapshot, projects: [], chats: [] } };
};

const dom = domRoot({
  before: () => {
    window.location.hash = "#/";
    window.localStorage.clear();
    fake.hubs.clear();
    fake.badge.length = 0;
    fake.chats.length = 0;
    resetSidebarView();
    resetFolded();
    resetHubSwipe();
    forgetSkips();
  },
  after: () => {
    // New bot's state outlives the window, as it does the dialog: the next test opens a fresh one.
    act(() => closeAddProject());
  },
});

const mount = async (entries: HubEntry[]) => {
  const set = createHubSet(window.fleetd, entries);
  await act(async () => {
    dom.root.render(
      <HubsProvider hubs={set}>
        <UiProvider>
          <Shell />
        </UiProvider>
      </HubsProvider>,
    );
    await Promise.resolve();
  });
};

/**
 * Settles until `done` holds, at most `ms`: for what the hub's answers decide, which the data layer hands the screens on
 * its next frame (queries.ts nextFrame, a frame or its 100 ms fallback), so no fixed number of ticks covers it on a busy
 * machine. The assertions after it say what was expected.
 */
const until = async (done: () => boolean, ms = 2000) => {
  const end = performance.now() + ms;
  while (!done() && performance.now() < end) await act(() => new Promise((r) => setTimeout(r, 5)));
};
// The shell loads the first run and Get started as chunks of their own (Shell.tsx's lazy FirstRun, screens.tsx's
// StartScreen): loaded once here first, so no test depends on how long their cold compile takes (22 ms on an idle
// devbox, seconds on a busy one, against settle's ticks of about 1 ms), and none lands late in the test after it.
beforeAll(async () => {
  await import("../setup/FirstRun");
  await import("../start/StartScreen");
});
const rowNamed = (name: string) => [...dom.host.querySelectorAll<HTMLButtonElement>("nav button, aside button, button")].find((b) => b.textContent.startsWith(name));

// The file's first test loads the whole app: 3 to 4 s of the usual 5 on an idle machine, so it gets longer.
it("opens a bot on its own hub, and that hub alone gets its calls", async () => {
  await mount([
    { id: "hub", label: "Personal" },
    { id: "a1b2", label: "Acme" },
  ]);
  act(() => {
    hub("hub").send(live());
    hub("hub").send(project("devbox", "storefront"));
    hub("a1b2").send(live());
    hub("a1b2").send(project("laptop", "billing"));
  });
  await settle();
  // On Personal's project first, so what stays on screen across the switch (the panel) must move to Acme too.
  act(() => {
    window.location.hash = "#/project/devbox/storefront/agents?at=hub";
  });
  // The panel loads in a chunk of its own, and its tabs' lists in another.
  await act(() => import("../panel/ProjectPanel"));
  await act(() => import("../panel/panes"));
  await settle();
  await settle();
  expect(dom.host.querySelector('[data-screen="agents"]')).not.toBeNull();
  const before = hub("hub").calls.length;
  const acmeBefore = hub("a1b2").calls.length;
  act(() => showHub("a1b2"));
  await settle();
  act(() => rowNamed("billing")?.click());
  await settle();
  await settle();
  expect(window.location.hash).toBe("#/project/laptop/billing?at=a1b2");
  const about = (calls: FakeHub["calls"]) => calls.filter((c) => JSON.stringify(c.input).includes("billing"));
  expect(about(hub("a1b2").calls).length).toBeGreaterThan(0);
  expect(about(hub("hub").calls.slice(before))).toEqual([]);
  // The panel's whole-fleet reads after the switch are Acme's, never Personal's.
  const fleetReads = (calls: FakeHub["calls"]) => calls.filter((c) => c.tool === "agents_list").length;
  expect(fleetReads(hub("hub").calls.slice(before))).toBe(0);
  expect(fleetReads(hub("a1b2").calls.slice(acmeBefore))).toBeGreaterThan(0);
  // A link the screen builds without a hub stays on the hub it is on.
  act(() => {
    window.location.hash = "#/factory";
  });
  await settle();
  expect(currentRoute()).toMatchObject({ id: "factory", at: "a1b2" });
}, 20_000);

it("the Dock badge adds up both hubs' chats with something new, and is gone once each is read, its questions unanswered", async () => {
  for (const [id, bot] of [
    ["hub", "devbox/storefront"],
    ["a1b2", "laptop/billing"],
  ] as const) {
    const [machineId = "", projectId = ""] = bot.split("/");
    fake.of(id).reads = [{ projectRef: { machineId, projectId }, seq: 1 }];
  }
  await mount([
    { id: "hub", label: "Personal" },
    { id: "a1b2", label: "Acme" },
  ]);
  act(() => {
    hub("hub").send(live());
    hub("hub").send(withTwo("devbox", "storefront", "garden"));
    hub("a1b2").send(live());
    hub("a1b2").send(withTwo("laptop", "billing", "ledger"));
  });
  await until(() => fake.badge.length > 0);
  // Every lead's last question was read long ago and never answered.
  expect(fake.badge).toEqual([0]);
  const asks = (at: string, machineId: string, projectId: string, lastSeq: number) => {
    const frame = event(lastSeq + 1, "chat.waiting", { projectRef: { machineId, projectId }, lastSeq, needsYou: true, leadWorking: false });
    act(() => hub(at).send(frame));
  };
  asks("hub", "devbox", "storefront", 2);
  asks("a1b2", "laptop", "billing", 2);
  await until(() => fake.badge.at(-1) === 2);
  expect(fake.badge.at(-1)).toBe(2);
  // As the clicks that open them would, each is read once someone is at the window.
  act(() => void window.dispatchEvent(new Event("pointerdown")));
  await open("#/project/devbox/storefront?at=hub");
  await until(() => fake.badge.at(-1) === 1);
  expect(fake.badge.at(-1)).toBe(1);
  await open("#/project/laptop/billing?at=a1b2");
  await until(() => fake.badge.at(-1) === 0);
  expect(fake.badge.at(-1)).toBe(0);
});

/** The chats streaming, as `<hub>:<bot>`: what each hub was last asked for, the one on screen; none, one hub left. */
const streaming = () => {
  const last = new Map(fake.chats);
  const on = [...last].flatMap(([at, p]) => (p === null || p === undefined ? [] : [`${at}:${(p as { projectId: string }).projectId}`]));
  return on.length === 1 ? on[0] : on.length === 0 ? null : on.join(" + ");
};
const open = async (hash: string) => {
  act(() => {
    window.location.hash = hash;
  });
  await settle();
};

describe("a bot the workspace doesn't list (W890)", () => {
  const screenOf = () => dom.host.querySelector<HTMLElement>("[data-screen^='chat'], [data-screen='home.empty'], [data-screen^='start.']")?.dataset["screen"] ?? null;

  it("never opens a workspace on a last chat kept on another workspace", async () => {
    // The last chat opened anywhere was Acme's billing; Studio has kept none of its own.
    window.localStorage.setItem("fleetd.lastProject", "a1b2:laptop/billing");
    window.localStorage.setItem("fleetd.lastChats", JSON.stringify({ a1b2: "a1b2:laptop/billing" }));
    await mount([
      { id: "a1b2", label: "Acme" },
      { id: "c3d4", label: "Studio" },
    ]);
    act(() => {
      hub("a1b2").send(live());
      hub("a1b2").send(withTwo("laptop", "billing", "ledger"));
      hub("c3d4").send(live());
      hub("c3d4").send(empty);
    });
    await settle();
    await open("#/?at=c3d4");
    await settle();
    await until(() => currentRoute().id === "start");
    expect(currentRoute()).toMatchObject({ id: "start", at: "c3d4" });
    expect(screenOf() ?? "").not.toMatch(/^chat/u);
    expect(streaming()).toBeNull();
  });
});

/**
 * New bot opened on Personal, whose last bot is the one opened, a name typed, then Acme (sent `acme`) picked in its
 * Adds to. Returns what was on screen before the pick, to compare with after.
 */
const pickAcme = async (acme: HubFrame) => {
  // The last bot opened is on Personal: going to Acme's home must not open it, which took the dialog back.
  window.localStorage.setItem("fleetd.lastProject", "devbox/storefront");
  await mount([
    { id: "hub", label: "Personal" },
    { id: "a1b2", label: "Acme" },
  ]);
  act(() => {
    hub("hub").send(live());
    hub("hub").send(project("devbox", "storefront"));
    hub("a1b2").send(live());
    hub("a1b2").send(acme);
  });
  await settle();
  act(() => {
    window.location.hash = "#/projects/add";
  });
  await act(() => import("../projects/AddProjectScreen"));
  await settle();
  await settle();
  expect(hubPicker()?.textContent).toContain("Personal");
  await type("Name", "Garden notes");
  const before = { dialog: dialog(), backdrop: dialog()?.previousElementSibling, field: nameField(), screen: dom.host.querySelector("[data-screen='shell']") };
  // What leaves the page from here: a node the dialog, its backdrop or the app is made of, taken out to be made again.
  const removed: Node[] = [];
  const watch = new MutationObserver((records) => removed.push(...records.flatMap((r) => [...r.removedNodes])));
  watch.observe(document.body, { childList: true, subtree: true });
  await act(async () => {
    hubPicker()?.focus();
    hubPicker()?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await settle();
  const option = [...document.querySelectorAll<HTMLElement>("[role='option']")].find((o) => o.textContent === "Acme");
  await act(async () => {
    option?.click();
    await Promise.resolve();
  });
  await settle();
  await settle();
  await settle();
  watch.disconnect();
  return { before, removed };
};

const hubPicker = () => document.querySelector<HTMLElement>("[role='combobox'][aria-label='Workspace']");
const dialog = () => document.querySelector<HTMLElement>("[data-screen='projects.add']");
const nameField = () => document.querySelector<HTMLInputElement>("input[aria-label='Name']");
const type = async (label: string, text: string) => {
  const el = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (el === null) throw new Error(`no field ${label}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};

it("makes the bot on the hub picked in Adds to, and opens its chat there once that hub lists it", async () => {
  fake.of("a1b2").discover = { machines: [{ machineId: "laptop", online: true, cloneRoot: "/home/l/src", projectsRoot: "/home/l/fleetd/projects", repos: [] }], github: { owners: [], repos: [] }, best: "laptop" };
  fake.of("a1b2").add = { machineId: "laptop", path: "/home/l/fleetd/projects/notes", projectId: "notes", created: true, inspect: { ci: { workflows: [], requiredChecks: [] }, merge: { protected: false, rulesets: [] }, leadNeeds: "a plain folder with no git", notes: [] } };
  await pickAcme(machineOnly("laptop"));
  expect(document.body.textContent).not.toContain("On laptop");
  const press = async (button: HTMLElement | null | undefined) => {
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    await settle();
  };
  await type("Name", "Notes");
  await press([...document.querySelectorAll<HTMLButtonElement>("[data-screen='projects.add'] button")].find((b) => b.textContent === "Create"));
  expect(hub("a1b2").calls.filter((c) => c.tool === "project_add").map((c) => c.input)).toEqual([expect.objectContaining({ title: "Notes" })]);
  expect(hub("hub").calls.filter((c) => c.tool === "project_add")).toEqual([]);
  // Made with no repo: the dialog is done at once and lets go of Acme, the screen still on Personal's chat. The chat
  // opens once Acme's snapshot lists the bot, on Acme.
  expect(dialog()).toBeNull();
  expect(window.location.hash).toBe("#/project/devbox/storefront?at=hub");
  act(() => hub("a1b2").send(project("laptop", "notes")));
  await settle();
  expect(window.location.hash).toBe("#/project/laptop/notes?at=a1b2");
});

it("gives way to the new bot's chat while its repo still comes in, and asks who merges only once there is a repo", async () => {
  fake.of("a1b2").discover = { machines: [{ machineId: "laptop", online: true, cloneRoot: "/home/l/src", projectsRoot: "/home/l/fleetd/projects", repos: [] }], github: { owners: [], repos: [] }, best: "laptop" };
  fake.of("a1b2").add = { machineId: "laptop", path: "/home/l/fleetd/projects/shop", projectId: "shop", created: true, inspect: { ci: { workflows: [], requiredChecks: [] }, merge: { protected: false, rulesets: [] }, leadNeeds: "a plain folder with no git", notes: [] } };
  await pickAcme(machineOnly("laptop"));
  const press = async (name: string) => {
    act(() => [...document.querySelectorAll("button")].find((b) => b.textContent === name || b.getAttribute("aria-label") === name)?.click());
    await settle();
  };
  await type("Name", "Shop");
  expect(dialog()?.querySelector("[data-merges]")).toBeNull();
  await press("Add a repo");
  await type("Repo to add", "acme/shop");
  expect(dialog()?.querySelector("[data-merges]")).not.toBeNull();
  await press("Create");
  await settle();
  expect(dialog()).toBeNull();
  act(() => hub("a1b2").send(project("laptop", "shop")));
  await settle();
  expect(window.location.hash).toBe("#/project/laptop/shop?at=a1b2");
  // The fake refuses the repo: a toast says so, and Show brings back why. Nothing says the bot is ready.
  await until(() => document.body.textContent.includes("Couldn't add shop to Shop"));
  expect(document.body.textContent).toContain("Couldn't add shop to Shop");
  expect(document.body.textContent).not.toContain("is ready");
  await press("Show");
  expect(dialog()?.textContent).toContain("isn't faked");
});

it("keeps a bot with no model quiet in the sidebar: its chat asks for one", async () => {
  const row = { projectRef: { machineId: "devbox", projectId: "storefront" }, title: "storefront", asOf: AT, agentsRunning: 0, state: "blocked", blockedReason: "devbox is offline" };
  const shown = async (blockedFix?: string) => {
    fake.of("hub").status = { rows: [{ ...row, ...(blockedFix === undefined ? {} : { blockedFix }) }] };
    await mount([{ id: "hub", label: "Personal" }]);
    act(() => {
      hub("hub").send(live());
      hub("hub").send(project("devbox", "storefront"));
      // Nothing of yours to answer, which would come before a blocked bot's word.
      hub("hub").send(event(2, "chat.waiting", { projectRef: row.projectRef, lastSeq: 1, needsYou: false, leadWorking: false }));
    });
    await settle();
    return dom.host.innerHTML;
  };
  expect(await shown()).toMatch(/Blocked/);
  dom.remount();
  expect(await shown("connect_model")).not.toMatch(/Blocked/);
});

const emptyHistory = ({ projectRef }: ChatHistoryInput) => ({ messages: [], moreBefore: false, moreAfter: false, state: { projectRef, lastSeq: 0, needsYou: false, leadWorking: false } });

it.each(["latest", "linked", "other hub", "answer newer"])("hides only the dismissed question’s sidebar dot until a new question arrives (%s)", async (page) => {
  const projectRef = { machineId: "devbox", projectId: "storefront" };
  const linked = page === "linked";
  const lastSeq = linked ? 160 : 30;
  const state = { projectRef, lastSeq, needsYou: true, leadWorking: false };
  const line = (seq: number, text: string) => ({ projectRef, messageId: `m${seq}`, seq, author: "lead", state: "final", text, createdAt: AT });
  const history = (start: number) => Array.from({ length: 50 }, (_, index) => {
    const seq = start + index;
    if (seq === 129) return line(seq, "Send an email?");
    if (seq === 130) return { ...line(seq, "Yes, please."), author: "human", replyTo: { messageId: "m129", part: 0 } };
    return line(seq, seq === 30 ? "Ship today?" : "Still working.");
  });
  fake.of("hub").history = (input) => {
    if (input.projectRef.projectId === "billing") return emptyHistory(input);
    if (input.around !== undefined) return { messages: history(6), moreBefore: true, moreAfter: true, state };
    return { messages: linked ? history(111) : [line(30, "Ship today?")], moreBefore: linked, moreAfter: false, state };
  };
  window.location.hash = linked ? "#/project/devbox/storefront?message=m30" : "#/project/devbox/storefront";
  await mount([{ id: "hub", label: "Personal" }, ...(page === "other hub" ? [{ id: "a1b2", label: "Acme" }] : [])]);
  act(() => {
    hub("hub").send(live());
    hub("hub").send(linked ? withTwo("devbox", "storefront", "billing") : project("devbox", "storefront"));
  });
  const hide = () => dom.host.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]');
  const dot = () => dom.host.querySelector('[data-want="you"]');
  await until(() => !!hide());
  expect(hide()).not.toBeNull();
  expect(dot()).not.toBeNull();
  act(() => hide()?.click());
  expect(hide()).toBeNull();
  expect(dot()).toBeNull();
  if (!linked) expect(dom.host.querySelector('[data-screen="chat"]')?.textContent).toContain("Ship today?");
  if (page === "other hub") {
    const messages = history(2).map((message) => ({ ...message, messageId: `other-${message.seq}`, text: "Acme progress." }));
    fake.of("a1b2").history = () => ({ messages, moreBefore: true, moreAfter: false, state: { ...state, lastSeq: 51 } });
    act(() => {
      hub("a1b2").send(live());
      hub("a1b2").send(project("devbox", "storefront"));
      showHub("a1b2");
    });
    await open("#/project/devbox/storefront?at=a1b2");
    const loaded = () => dom.host.querySelector('[data-screen="chat"]')?.textContent.includes("Acme progress.") === true;
    await until(loaded);
    expect(loaded()).toBe(true);
    expect(dot()).not.toBeNull();
    return;
  }
  const updates = linked ? 51 : 1;
  act(() => {
    for (let index = 1; index <= updates; index++) {
      const update = line(lastSeq + index, `Progress ${lastSeq + index}.`);
      hub("hub").send(event(index + 1, "chat.message", { ...update, message: update }));
    }
  });
  if (linked) {
    await until(() => rowNamed("storefront")?.textContent.includes("Progress 211.") === true);
    expect(rowNamed("storefront")?.textContent).toContain("Progress 211.");
    await open("#/project/devbox/billing?at=hub");
    await until(() => streaming() === "hub:billing");
    expect(streaming()).toBe("hub:billing");
  }
  expect(dot()).toBeNull();
  const message = line(lastSeq + updates + 1, "What about tomorrow?");
  act(() => hub("hub").send(event(updates + 2, "chat.message", { ...message, message })));
  await until(() => !!dot());
  expect(dot()).not.toBeNull();
  if (linked) return;
  expect(hide()).not.toBeNull();
  const answerNewer = page === "answer newer";
  const reply = { ...line(33, "Yes."), author: "human", replyTo: { messageId: answerNewer ? "m32" : "m30", part: 0 } };
  act(() => {
    hub("hub").send(event(4, "chat.message", { ...reply, message: reply }));
    hub("hub").send(event(5, "chat.waiting", { ...state, lastSeq: 33 }));
  });
  await settle();
  expect(!!dot()).toBe(!answerNewer);
  expect(!!hide()).toBe(!answerNewer);
});

it("closes Settings with Escape while Find suggestions are inert behind the sheet", async () => {
  const { runCommand, commandFor } = await import("../palette");
  fake.of("hub").history = emptyHistory;
  window.location.hash = "#/project/devbox/storefront";
  await mount([{ id: "hub", label: "Personal" }]);
  act(() => {
    hub("hub").send(live(["chat_find_pins"]));
    hub("hub").send(project("devbox", "storefront"));
  });
  await until(() => !!commandFor("chat.find"));
  act(() => { expect(runCommand("chat.find")).toBe(true); });
  await until(() => !!document.querySelector("#find-results"));
  act(() => navigate({ id: "settings", tab: "general" }));
  const close = () => document.querySelector("[aria-label='Close settings']");
  await until(() => !!close());
  act(() => navigate({ id: "settings", tab: "projects" }));
  await settle();
  act(() => navigate({ id: "settings", tab: "bot-memory", for: "devbox/storefront" }));
  await settle();
  expect(document.querySelector("[inert] #find-results")).not.toBeNull();
  act(() => {
    close()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  expect(window.location.hash).toBe("#/project/devbox/storefront");
});

it.each(["×", "Escape"])("opens Settings on another hub over the original chat and closes back to it with %s after changing pages", async (close) => {
  await mount([
    { id: "hub", label: "Personal" },
    { id: "a1b2", label: "Acme" },
  ]);
  act(() => {
    hub("hub").send(live());
    hub("hub").send(project("devbox", "storefront"));
    hub("a1b2").send(live());
    hub("a1b2").send(project("laptop", "billing"));
  });
  act(() => {
    window.location.hash = "#/project/devbox/storefront?at=hub";
  });
  await settle();
  await settle();
  const last = window.localStorage.getItem("fleetd.lastProject");
  expect(last).not.toBeNull();
  // Acme's settings, while Personal's chat is on screen.
  act(() => {
    window.location.hash = "#/settings/general?at=a1b2";
  });
  await settle();
  // The sheet is Settings' own chunk: it shows once that has loaded.
  await vi.waitFor(async () => {
    await settle();
    expect(document.querySelector("[aria-label='Close settings']")).not.toBeNull();
  });
  // Under the sheet: Acme's own chat, streamed by Acme; Personal's storefront is never asked of Acme, and stays the
  // one `#/` opens.
  expect(fake.chats.filter(([id, p]) => id === "a1b2" && (p as { projectId?: string } | null)?.projectId === "storefront")).toEqual([]);
  expect(window.localStorage.getItem("fleetd.lastProject")).toBe(last);
  act(() => navigate({ id: "settings", tab: "projects" }));
  await settle();
  act(() => navigate({ id: "settings", tab: "projects", for: "laptop/billing" }));
  await settle();
  expect(currentRoute()).toMatchObject({ id: "settings", for: "laptop/billing" });
  act(() => {
    if (close === "×") document.querySelector<HTMLButtonElement>("[aria-label='Close settings']")?.click();
    else window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  await settle();
  expect(window.location.hash).toBe("#/project/devbox/storefront?at=hub");
  expect(window.localStorage.getItem("fleetd.lastProject")).toBe(last);
});

it("opens Connections in one click from the sidebar's foot, lit while it is up, and not from the menu under your picture", async () => {
  await mount([{ id: "hub", label: "Personal" }]);
  act(() => {
    hub("hub").send(live());
    hub("hub").send(project("devbox", "storefront"));
  });
  await settle();
  const button = dom.host.querySelector<HTMLButtonElement>("nav [data-opens='connections']");
  expect(button?.textContent).toBe("Connections");
  expect(button?.getAttribute("aria-expanded")).toBe("false");
  const you = dom.host.querySelector<HTMLButtonElement>("nav [data-opens='you']");
  await act(async () => {
    you?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  const items = [...document.querySelectorAll("[role='menuitem']")].map((i) => i.textContent);
  expect(items.some((i) => i.startsWith("Factory"))).toBe(true);
  expect(items.filter((i) => i.startsWith("Connections"))).toEqual([]);
  act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await act(() => import("../connections/ConnectionsSheet"));
  act(() => button?.click());
  await vi.waitFor(async () => {
    await settle();
    expect(document.querySelector("[role='dialog'] h2")?.textContent).toBe("Connections");
  });
  expect(button?.getAttribute("aria-expanded")).toBe("true");
  act(() => closeConnections());
  await settle();
  expect(button?.getAttribute("aria-expanded")).toBe("false");
});

it("has one line to add a workspace while none is a cloud one, and it opens the page with both ways in", async () => {
  await mount([{ id: "hub", label: "Personal" }]);
  act(() => {
    hub("hub").send(live());
    hub("hub").send(project("devbox", "storefront"));
  });
  await settle();
  await act(async () => {
    dom.host.querySelector("[data-opens='hubs']")?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  const items = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].filter((i) => /workspace/iu.test(i.textContent));
  expect(items.map((i) => i.textContent)).toEqual(["Add a workspace…"]);
  act(() => items[0]?.click());
  expect(window.location.hash).toBe("#/onboarding?add");
});

it("lists each workspace as one row, with what is off with the one on show under them all", async () => {
  const machines = (id: string): HubFrame => project(id, `${id}-bot`, { status: "offline", lastSeenAt: "2026-07-01T00:00:00.000Z" });
  await mount([
    { id: "hub", label: "Personal" },
    { id: "acme", label: "Acme" },
    { id: "north", label: "Northwind" },
  ]);
  act(() => {
    for (const id of ["hub", "acme", "north"]) {
      hub(id).send(live());
      hub(id).send(machines(id));
    }
  });
  await settle();
  await act(async () => {
    dom.host.querySelector("[data-opens='hubs']")?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await until(() => document.querySelector("[data-line]") !== null);
  const rows = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")];
  // The three names, each after its mark's letter, then the shown one's own notice, and nothing between them.
  expect(rows.slice(0, 3).map((r) => r.textContent)).toEqual(["PPersonal", "AAcme", "NNorthwind"]);
  // (Its setup line comes under it once that has loaded.)
  expect(rows.filter((r) => r.dataset["line"] === "machines")).toHaveLength(1);
  expect(rows.findIndex((r) => r.dataset["line"] === "machines")).toBe(3);
  // Another's says so as a dot at its row's end.
  expect(rows[1]?.querySelector("[role='img']")?.getAttribute("aria-label")).toContain("Acme");
});

it("dismisses the questions of another hub's bot from its row, and marks it unread, on that hub", async () => {
  fake.of("a1b2").requests = [];
  await mount([
    { id: "hub", label: "Personal" },
    { id: "a1b2", label: "Acme" },
  ]);
  act(() => {
    hub("hub").send(live());
    hub("hub").send(project("devbox", "storefront"));
    hub("a1b2").send(live(["questions_dismiss", "chat_unread"]));
    hub("a1b2").send(project("laptop", "billing"));
  });
  await act(() => import("./BotMenu"));
  await until(() => rowNamed("billing") !== undefined);
  const item = (text: string) => [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((i) => i.textContent === text);
  const asked = (id: string) => hub(id).calls.filter((c) => c.tool === "chat_ask_dismiss" || (c.tool === "chat_reads_set" && JSON.stringify(c.input).includes("unread"))).map((c) => c.input);
  const wanted = ["Mark as unread", "Dismiss questions"];
  for (const [n, text] of wanted.entries()) {
    act(() => void rowNamed("billing")?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
    await until(() => item(text) !== undefined);
    act(() => item(text)?.click());
    await until(() => item(text) === undefined && asked("a1b2").length > n);
  }
  const projectRef = { machineId: "laptop", projectId: "billing" };
  expect(asked("a1b2")).toEqual([{ reads: [{ projectRef, seq: 1, unread: true }] }, { projectRef, through: 1 }]);
  expect(asked("hub")).toEqual([]);
});

/** A machine with no model connected, as `fleetd init` leaves it, and what its workspace says of a bot on it. */
const LOGGED_OUT = { status: "degraded", claudeLogin: "logged_out", degradedReason: "claude is not logged in" };
const noModel = () => {
  const projectRef = { machineId: "devbox", projectId: "storefront" };
  fake.of("hub").requests = [];
  const person = { personId: "p_aaaaaaaa", name: "Sam" };
  const accounts = { leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, me: { person, mayUseHubApi: false, runsOn: { kind: "machine_login" } } };
  fake.of("hub").answers = {
    hub_info: { version: "0.9.0", protocol: 1, busy: [], admin: true, me: { ...person, role: "owner", createdAt: AT } },
    claude_accounts_get: { ...accounts, people: [] },
    model_accounts_get: accounts,
    antigravity_status: { machines: [], keyIn: [] },
    openai_status: { keyIn: [] },
    xai_status: { keyIn: [] },
    ai_chip_catalog: { models: [] },
    profiles_list: { profiles: [] },
    setup_list: { steps: [], requiredLeft: 0 },
  };
  fake.of("hub").status = { rows: [{ projectRef, title: "storefront", asOf: AT, agentsRunning: 0, state: "blocked", blockedReason: "No model connected", blockedFix: "connect_model" }] };
};
const skip = () => [...dom.host.querySelectorAll("button")].find((b) => b.textContent === "Skip for now");
/** The frame hidden while it asks whether Get started opens (shell.module.css data-asking). */
const hidden = () => dom.host.querySelector("[data-screen='shell'][data-asking]") !== null;
const say = async (...frames: HubFrame[]) => {
  act(() => frames.forEach((f) => hub("hub").send(f)));
  await settle();
};

it.each(["before", "after"])("shows the bot's chat once Get started is skipped, the bot made %s it opened", async (made) => {
  noModel();
  const bot = project("devbox", "storefront", LOGGED_OUT);
  await mount([{ id: "hub", label: "Personal" }]);
  await say(live(), made === "before" ? bot : machineOnly("devbox", LOGGED_OUT));
  await until(() => skip() !== undefined && window.location.hash === "#/start");
  // Made by `fleetd init` or another window while Get started is open.
  if (made === "after") await say(bot);
  expect(skip()).toBeDefined();
  act(() => skip()?.click());
  await until(() => window.location.hash === "#/project/devbox/storefront" && !hidden());
  // Whatever still asks has had its say.
  for (let i = 0; i < 5; i++) await settle();
  expect(window.location.hash).toBe("#/project/devbox/storefront");
  expect(hidden()).toBe(false);
});

it("keeps Get started, and says the workspace is out of reach, while its link is down", async () => {
  noModel();
  await mount([{ id: "hub", label: "Personal" }]);
  await say(live(), machineOnly("devbox", LOGGED_OUT));
  await until(() => skip() !== undefined);
  await say({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "The workspace isn't answering", retryAt: Date.now() + 5000 } });
  expect(dom.host.querySelector("[data-banner='reconnecting']")?.textContent).toContain("Retry now");
  expect(skip()).toBeDefined();
  act(() => skip()?.click());
  await until(() => window.location.hash === "#/");
  await settle();
  expect(dom.host.querySelector("[data-banner='reconnecting']")).not.toBeNull();
  expect(dom.host.querySelector("aside, nav")).not.toBeNull();
});

it("says the workspace is slow to answer, with a way to try again, when Get started has nothing to show", async () => {
  const logged = vi.spyOn(window.fleetd.app, "logError");
  noModel();
  await mount([{ id: "hub", label: "Personal" }]);
  await say(live(), empty);
  await until(() => skip() !== undefined);
  act(() => skip()?.click());
  await until(() => window.location.hash === "#/" && dom.host.querySelector("aside, nav") !== null);
  // The app closed and opened again: a workspace with no computer opens on Get started, and one of its reads never answers.
  dom.remount();
  forgetSkips();
  fake.hubs.clear();
  window.location.hash = "#/";
  noModel();
  fake.of("hub").answers = { ...fake.of("hub").answers, ai_chip_catalog: new Promise(() => undefined) };
  await mount([{ id: "hub", label: "Personal" }]);
  await say(live(), empty);
  const again = () => [...dom.host.querySelectorAll("button")].find((b) => b.textContent === "Try again");
  await until(() => again() !== undefined, 6000);
  expect(window.location.hash).toBe("#/start");
  expect(dom.host.textContent).toContain("The workspace is slow to answer");
  expect(skip()).toBeDefined();
  expect(logged).toHaveBeenCalledTimes(1);
  expect(logged.mock.calls[0]?.[0].message).toContain("ai_chip_catalog");
  // Asked again, it answers.
  noModel();
  act(() => again()?.click());
  await until(() => dom.host.querySelector("[data-screen^='start.']") !== null);
  expect(dom.host.querySelector("[data-screen^='start.']")).not.toBeNull();
  expect(dom.host.textContent).not.toContain("slow to answer");
}, 15_000);
