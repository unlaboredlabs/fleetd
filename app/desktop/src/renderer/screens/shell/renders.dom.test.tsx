// @vitest-environment happy-dom
// What one change draws again (the performance sweep): a line in another bot's chat draws that bot's sidebar row and
// nothing of the chat on screen or the panel beside it, and a tab in the panel draws the panel, not the chat or the
// sidebar's rows. Counted through React's DevTools hook, as the React profiler counts: a component counts when it ran.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import { createHubSet } from "../../src/data/hubs";
import { HubsProvider } from "../../src/data/react";
import { AT, live, snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import { navigate } from "./navigation";
import { panelRoute } from "./routes";
import { Shell } from "./Shell";
import { resetSidebarView } from "./sidebarLayout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The components that ran in the commits since `drawn.clear()`, by name. Installed before React DOM loads. */
const drawn = vi.hoisted(() => {
  interface Fiber {
    tag: number;
    flags: number;
    type: unknown;
    child: Fiber | null;
    sibling: Fiber | null;
    alternate: Fiber | null;
  }
  const counts = new Map<string, number>();
  const nameOf = (type: unknown): string => {
    const t = type as { displayName?: string; name?: string; render?: { name?: string }; type?: { name?: string } } | null;
    return t?.displayName ?? t?.name ?? t?.render?.name ?? t?.type?.name ?? "?";
  };
  // Function, class, forwardRef, memo and simple memo components; `flags & 1` is React's PerformedWork. A subtree whose
  // children are the ones it had (a bail-out) wasn't visited, so its old flags aren't read.
  const COMPONENT = new Set([0, 1, 11, 14, 15]);
  const walk = (first: Fiber | null) => {
    for (let f = first; f !== null; f = f.sibling) {
      if (COMPONENT.has(f.tag) && (f.alternate === null || (f.flags & 1) === 1)) counts.set(nameOf(f.type), (counts.get(nameOf(f.type)) ?? 0) + 1);
      if (f.child !== null && (f.alternate === null || f.child !== f.alternate.child)) walk(f.child);
    }
  };
  (globalThis as { __REACT_DEVTOOLS_GLOBAL_HOOK__?: object }).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject: () => 1,
    onCommitFiberRoot: (_id: number, root: { current: Fiber }) => walk(root.current.child),
    onCommitFiberUnmount: () => undefined,
    onPostCommitFiberRoot: () => undefined,
    checkDCE: () => undefined,
  };
  return { of: (name: string) => counts.get(name) ?? 0, clear: () => counts.clear(), all: () => Object.fromEntries(counts) };
});

const fake = vi.hoisted(() => {
  const listeners = new Set<(frame: unknown) => void>();
  const done = () => Promise.resolve();
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    vibrancy: false,
    softwareCompositing: false,
    version: "test",
    app: {
      onMenuCommand: () => () => undefined,
      onOpen: () => () => undefined,
      notify: () => Promise.resolve(true),
      setBadge: done,
      setMenuState: done,
      presence: () => Promise.resolve(true),
      linkHandler: () => Promise.resolve({ packaged: false, handler: false }),
      logError: done,
    },
    updates: { state: () => new Promise(() => undefined), subscribe: () => () => undefined },
    hubs: { list: () => Promise.resolve([]), subscribe: () => () => undefined, update: () => Promise.resolve({ ok: true }) },
    hub: {
      subscribe: (_id: string, listener: (frame: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      call: (_id: string, tool: string, input: { projectRef?: { machineId: string; projectId: string } }) => {
        if (tool === "orders_board") return Promise.resolve({ ok: true, output: { orders: [] } });
        // Each chat's one line, which its sidebar row shows, a minute apart: ada's the oldest.
        const projectRef = input.projectRef;
        if (tool === "chat_history" && projectRef !== undefined) {
          const minute = projectRef.projectId.charCodeAt(0) - "a".charCodeAt(0);
          const createdAt = new Date(Date.parse("2026-10-19T10:00:00.000Z") + minute * 60_000).toISOString();
          const message = { messageId: `${projectRef.projectId}-1`, projectRef, seq: 1, author: "lead", attachments: [], createdAt, text: `${projectRef.projectId} is idle` };
          const state = { projectRef, lastSeq: 1, lastMessageAt: createdAt, leadWorking: false, needsYou: false };
          return Promise.resolve({ ok: true, output: { messages: [message], moreBefore: false, moreAfter: false, state } });
        }
        return Promise.resolve({ ok: false, error: { code: "not_found", message: `${tool} isn't faked` } });
      },
      chat: done,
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
  return { send: (frame: unknown) => listeners.forEach((l) => l(frame)) };
});

const BOTS = ["ada", "babbage", "curie", "darwin", "euler", "faraday"];
const at = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();

/** Six bots on one machine, each chat with a line in it. */
const sixBots = (): HubFrame => {
  const frame = snapshot(1);
  if (frame.t !== "snapshot") throw new Error("not a snapshot");
  return {
    t: "snapshot",
    snapshot: {
      ...frame.snapshot,
      projects: BOTS.map((id, i) => ({ machineId: "devbox", projectId: id, title: id, workspaceRoot: `/srv/${id}`, lastActivityAt: at(i), threads: { running: 0, waiting: 0, idle: 0, failed: 0 } })),
      chats: BOTS.map((id) => ({ projectRef: { machineId: "devbox", projectId: id }, lastSeq: 1, needsYou: false, leadWorking: false })),
    },
  };
};

/** The lead's new line in `bot`'s chat, as the hub sends it to every window. */
const leadSays = (seq: number, bot: string, text: string): HubFrame => {
  const projectRef = { machineId: "devbox", projectId: bot };
  const message = { messageId: `m${String(seq)}`, projectRef, seq: 2, author: "lead", attachments: [], createdAt: at(10), text };
  return {
    t: "event",
    event: { seq, at: at(10), type: "chat.message", summary: "The lead in the chat", machineId: "devbox", projectId: bot, data: { projectRef, messageId: message.messageId, seq: 2, author: "lead", state: "done", message } },
  };
};

let host: HTMLDivElement;
let root: Root;

/** Settles until `done` holds, at most 2 s: the data layer hands the screens its answers on its next frame. */
const until = async (done: () => boolean) => {
  const end = performance.now() + 2000;
  while (!done() && performance.now() < end) await act(() => new Promise((r) => setTimeout(r, 5)));
};
/** Lets every frame and timer queued by now run, so what one change draws has all been drawn. */
const settle = async () => {
  for (let i = 0; i < 30; i++) await act(() => new Promise((r) => setTimeout(r, 5)));
};
const sidebar = () => host.querySelector("nav[aria-label='Sidebar']")?.textContent ?? "";

beforeAll(async () => {
  // Shell's lazy chunks (the first run, the chat, the panel) loaded once first, so none lands mid-count.
  await Promise.all([import("../setup/FirstRun"), import("../panel/ProjectPanel")]);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const mountOnAda = async () => {
  window.location.hash = "#/project/devbox/ada";
  window.localStorage.clear();
  resetSidebarView();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <HubsProvider hubs={createHubSet(window.fleetd, [{ id: "hub", label: "Personal" }])}>
        <UiProvider>
          <Shell />
        </UiProvider>
      </HubsProvider>,
    );
    await Promise.resolve();
  });
  act(() => {
    fake.send(live());
    fake.send(sixBots());
  });
  await until(() => BOTS.every((b) => sidebar().includes(`${b} is idle`)) && host.querySelector("#project-panel") !== null);
  await settle();
};

it("draws only the sidebar row of a bot whose chat has a new line, not the chat on screen or the panel", async () => {
  await mountOnAda();
  drawn.clear();
  act(() => fake.send(leadSays(10, "euler", "Merged the checkout split")));
  await until(() => sidebar().includes("Merged the checkout split"));
  await settle();

  expect(sidebar()).toContain("Merged the checkout split");
  expect(drawn.of("ChatRow"), JSON.stringify(drawn.all())).toBe(1);
  for (const away of ["ScreenHost", "ChatScreen", "PanelSlot", "ProjectPanel", "TopBar"]) expect(drawn.of(away), away).toBe(0);
});

it("draws the panel for a tab of its own, not the chat beside it or the sidebar's rows", async () => {
  await mountOnAda();
  drawn.clear();
  act(() => navigate(panelRoute({ machineId: "devbox", projectId: "ada" }, { tab: "checklist" })));
  await until(() => window.location.hash.includes("checklist"));
  await settle();

  expect(drawn.of("PanelSlot"), JSON.stringify(drawn.all())).toBeGreaterThan(0);
  for (const away of ["ScreenHost", "ChatScreen", "ChatRow", "TopBar"]) expect(drawn.of(away), away).toBe(0);
});
