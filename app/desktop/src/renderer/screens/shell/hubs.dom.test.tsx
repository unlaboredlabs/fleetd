// @vitest-environment happy-dom
// The app paired with two hubs: one sidebar with every hub's bots in List, one hub's at a time in Hubs, each hub's
// connection on its own row (one offline never blocks the other), the Dock badge over both, and a project opening on
// its own hub, whose calls go to that hub only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import type { HubEntry } from "../../../shared/hubs";
import { createHubSet } from "../../src/data/hubs";
import { HubsProvider } from "../../src/data/react";
import { AT, live, snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import { closeAddProject } from "../projects/store";
import { onItsHub } from "./effects";
import { currentRoute } from "./navigation";
import { Shell } from "./Shell";
import { resetHubSwipe } from "./hubSwipe";
import { resetFolded, resetSidebarView, showHub } from "./sidebarLayout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface FakeHub {
  send: (frame: HubFrame) => void;
  calls: Array<{ tool: string; input: unknown }>;
}

const fake = vi.hoisted(() => {
  // `discover`, `add`, `sections` and `status`: what project_discover, project_add, chat_sections_get and status_get answer, when a test sets them;
  // `answers`: any other tool's answer, by its name.
  const hubs = new Map<string, { listeners: Set<(frame: unknown) => void>; calls: Array<{ tool: string; input: unknown }>; discover?: unknown; add?: unknown; sections?: unknown; status?: unknown; answers?: Record<string, unknown> }>();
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
    softwareCompositing: false,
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
        const sections = of(id).sections;
        if (tool === "chat_sections_get" && sections !== undefined) return Promise.resolve({ ok: true, output: { sections } });
        const answer = of(id).answers?.[tool];
        if (answer !== undefined) return Promise.resolve({ ok: true, output: answer });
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
const machineOnly = (machineId: string): HubFrame => {
  const frame = project(machineId, "unused");
  if (frame.t !== "snapshot") throw new Error("not a snapshot");
  return { t: "snapshot", snapshot: { ...frame.snapshot, projects: [], chats: [] } };
};

let host: HTMLDivElement;
let root: Root;

const mount = async (entries: HubEntry[]) => {
  const set = createHubSet(window.fleetd, entries);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <HubsProvider hubs={set}>
        <UiProvider>
          <Shell />
        </UiProvider>
      </HubsProvider>,
    );
    await Promise.resolve();
  });
};

const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));
/**
 * Settles until `done` holds, at most 2 s: for what the hub's answers decide, which the data layer hands the screens on
 * its next frame (queries.ts nextFrame, a frame or its 100 ms fallback), so no fixed number of ticks covers it on a busy
 * machine. The assertions after it say what was expected.
 */
const until = async (done: () => boolean) => {
  const end = performance.now() + 2000;
  while (!done() && performance.now() < end) await act(() => new Promise((r) => setTimeout(r, 5)));
};
// The shell loads the first run and Get started as chunks of their own (Shell.tsx's lazy FirstRun, screens.tsx's
// StartScreen): loaded once here first, so no test depends on how long their cold compile takes (22 ms on an idle
// devbox, seconds on a busy one, against settle's ticks of about 1 ms), and none lands late in the test after it.
beforeAll(async () => {
  await import("../setup/FirstRun");
  await import("../start/StartScreen");
});
const rowNamed = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("nav button, aside button, button")].find((b) => b.textContent.startsWith(name));

beforeEach(() => {
  window.location.hash = "#/";
  window.localStorage.clear();
  fake.hubs.clear();
  fake.badge.length = 0;
  fake.chats.length = 0;
  resetSidebarView();
  resetFolded();
  resetHubSwipe();
});
afterEach(() => {
  // New bot's state outlives the window, as it does the dialog: the next test opens a fresh one.
  act(() => closeAddProject());
  act(() => root.unmount());
  host.remove();
});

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
  expect(host.querySelector('[data-screen="agents"]')).not.toBeNull();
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
});

/** The chats streaming, as `<hub>:<bot>`: what each hub was last asked for, the one on screen; none, one hub left. */
const streaming = () => {
  const last = new Map(fake.chats);
  const on = [...last].flatMap(([at, p]) => (p === null || p === undefined ? [] : [`${at}:${(p as { projectId: string }).projectId}`]));
  return on.length === 1 ? on[0] : on.length === 0 ? null : on.join(" + ");
};
/** Two hubs of two bots each: Personal's storefront and Ada (newer), Acme's billing and ledger (newer). */
const twoByTwo = () =>
  act(() => {
    hub("hub").send(live());
    hub("hub").send(withTwo("devbox", "storefront", "Ada"));
    hub("a1b2").send(live());
    hub("a1b2").send(withTwo("laptop", "billing", "ledger"));
  });
const open = async (hash: string) => {
  act(() => {
    window.location.hash = hash;
  });
  await settle();
};

describe("a bot the workspace doesn't list (W890)", () => {
  const OTHER = "#/project/hosted/9e95bb40-7023-4211-b29d-e790a41455c8";
  const screenOf = () => host.querySelector<HTMLElement>("[data-screen^='chat'], [data-screen='home.empty'], [data-screen^='start.']")?.dataset["screen"] ?? null;

  it("opens a new, empty workspace on Get started, never another workspace's bot kept in the address", async () => {
    window.location.hash = OTHER;
    await mount([{ id: "hub", label: "wsl-hq8" }]);
    act(() => {
      hub("hub").send(live());
      hub("hub").send(empty);
    });
    await settle();
    await until(() => window.location.hash !== OTHER && window.location.hash !== "#/");
    // A self-hosted workspace's owner with no bot yet: Get started (screens/start).
    expect(window.location.hash).toBe("#/start");
    expect(screenOf() ?? "").not.toMatch(/^chat/u);
    expect(host.textContent).not.toContain("removed");
    // Its chat, asked for before the workspace's list came, is closed, and it was never kept as the workspace's last.
    expect(streaming()).toBeNull();
    expect(window.localStorage.getItem("fleetd.lastChats")).toBeNull();
  });

  it("opens the workspace's own home bot instead of a bot it doesn't list", async () => {
    window.location.hash = OTHER;
    await mount([{ id: "hub", label: "devbox" }]);
    act(() => {
      hub("hub").send(live());
      hub("hub").send(project("devbox", "storefront"));
    });
    await settle();
    await settle();
    expect(window.location.hash).toBe("#/project/devbox/storefront");
    expect(streaming()).toBe("hub:storefront");
    expect(host.querySelector("[data-screen='chat.missing']")).toBeNull();
  });

  it("opens a workspace `fleetd init` made with no model connected on Get started, once; its chat after that", async () => {
    window.location.hash = "#/";
    fake.of("hub").status = { rows: [{ projectRef: { machineId: "devbox", projectId: "storefront" }, title: "storefront", asOf: AT, agentsRunning: 0, state: "blocked", blockedReason: "Connect a model to start", blockedFix: "connect_model" }] };
    // No company connected, as `fleetd init` leaves it: Get started's model step is left. The rest as any hub answers
    // them (left failing, all three at once, Get started's reads fetch again on every render).
    const nobody = { leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, people: [] };
    fake.of("hub").answers = {
      claude_accounts_get: nobody,
      model_accounts_get: nobody,
      antigravity_status: { machines: [], keyIn: [] },
      openai_status: { keyIn: [] },
      hub_info: { version: "0.0.0", protocol: 1, busy: [] },
      profiles_list: { profiles: [{ name: "medium", default: true }], models: [] },
      project_discover: { machines: [], github: { repos: [] } },
    };
    // Its machine is online, its claude not logged in, as the hub says it.
    const loggedOut = { status: "degraded", degradedReason: "claude is not logged in", degradedCause: "claude_login" };
    await mount([{ id: "hub", label: "devbox" }]);
    act(() => {
      hub("hub").send(live());
      hub("hub").send(project("devbox", "storefront", loggedOut));
    });
    await settle();
    await until(() => window.location.hash.startsWith("#/start"));
    expect(window.location.hash).toBe("#/start");
    expect(streaming()).toBeNull();
    // Opened again (Get started done, or skipped by going elsewhere), the home is its chat.
    act(() => root.unmount());
    host.remove();
    fake.chats.length = 0;
    window.location.hash = "#/";
    await mount([{ id: "hub", label: "devbox" }]);
    act(() => {
      hub("hub").send(live());
      hub("hub").send(project("devbox", "storefront", loggedOut));
    });
    await until(() => window.location.hash !== "#/");
    expect(window.location.hash).toBe("#/project/devbox/storefront");
    expect(streaming()).toBe("hub:storefront");
  });

  it("goes to a workspace's own home, not another workspace's bot named on it", async () => {
    await mount([
      { id: "hub", label: "Personal" },
      { id: "a1b2", label: "Acme" },
      { id: "c3d4", label: "Studio" },
    ]);
    twoByTwo();
    act(() => {
      hub("c3d4").send(live());
      hub("c3d4").send(empty);
    });
    await settle();
    // Acme's billing, on Personal: Personal's home.
    await open("#/project/laptop/billing?at=hub");
    await settle();
    expect(window.location.hash).toBe("#/project/devbox/Ada?at=hub");
    expect(streaming()).toBe("hub:Ada");
    // On Studio, which has no bot: Get started.
    await open("#/project/laptop/billing?at=c3d4");
    await settle();
    await until(() => currentRoute().id === "start");
    expect(currentRoute()).toMatchObject({ id: "start", at: "c3d4" });
    expect(screenOf() ?? "").not.toMatch(/^chat/u);
    expect(streaming()).toBeNull();
  });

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

it("opens a first-hub notification on the first hub, even while another hub is on screen", async () => {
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
  act(() => showHub("a1b2"));
  await settle();
  act(() => rowNamed("billing")?.click());
  await settle();
  // Every hub's notification names its hub, the first's too.
  const target = onItsHub({ kind: "chat", machineId: "devbox", projectId: "storefront" }, "hub");
  expect(target).toEqual({ kind: "chat", machineId: "devbox", projectId: "storefront", at: "hub" });
  expect(onItsHub({ kind: "notifications" }, "a1b2")).toEqual({ kind: "notifications" });
  act(() => {
    for (const open of fake.opened) open(target);
  });
  await settle();
  expect(window.location.hash).toBe("#/project/devbox/storefront?at=hub");
  // One posted before there were several hubs names none: it is the first's. The removed Status page's opens home.
  act(() => rowNamed("billing")?.click());
  act(() => {
    for (const open of fake.opened) open({ kind: "status" });
  });
  await settle();
  expect(window.location.hash).toBe("#/project/devbox/storefront?at=hub");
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
  const before = { dialog: dialog(), backdrop: dialog()?.previousElementSibling, field: nameField(), screen: host.querySelector("[data-screen='shell']") };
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

it("opens Settings on another hub over the chat you were in, never that chat in the other hub's frame, and closes back to it", async () => {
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
  act(() => document.querySelector<HTMLButtonElement>("[aria-label='Close settings']")?.click());
  await settle();
  expect(window.location.hash).toBe("#/project/devbox/storefront?at=hub");
  expect(window.localStorage.getItem("fleetd.lastProject")).toBe(last);
});
