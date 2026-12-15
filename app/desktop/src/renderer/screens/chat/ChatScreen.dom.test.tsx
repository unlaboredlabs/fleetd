// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MachineStatus, ProjectStatusRow } from "../../../shared/contracts";
import { parseHash } from "../shell/routes";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { AT, event, live, project, snapshot, type liveLane } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { AppFrame, TopBar } from "../../ui/layout/Layout";
import { projectKey } from "../../src/data/store";
import { selectChat } from "../../src/data/selectors";
import { ChatScreen } from "./ChatScreen";
import { writePlaces } from "./keptPlace";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Settings, which the chat's controls link to, reads the platform as it loads.
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

let host: HTMLDivElement;
let root: Root | undefined;
const calls: [string, unknown][] = [];

beforeEach(() => {
  calls.length = 0;
  window.localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  vi.restoreAllMocks();
});

/**
 * The chat on a live hub whose Status row for the project is `row`, its lead's lane `lead` when given. `working`: the
 * hub's chat state says the lead works (by default, when it has a lane); `messages`: the chat's, oldest first; `open`:
 * the shell opened the chat (by default, while the lead works).
 */
const mount = async (
  row: Partial<ProjectStatusRow>,
  lead?: ReturnType<typeof liveLane>,
  at: { working?: boolean; open?: boolean; messages?: readonly unknown[]; machine?: MachineStatus; hubInfo?: unknown; features?: readonly string[]; dms?: number; screens?: readonly unknown[] } = {},
) => {
  const working = at.working ?? lead !== undefined;
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const answers: Readonly<Record<string, unknown>> = {
    status_get: { rows: [{ projectRef: project, title: "storefront", asOf: AT, agentsRunning: 0, state: "idle", ...row }] },
    orders_board: { orders: [] },
    claude_accounts_get: { leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, people: [] },
    openai_status: { keyIn: [] },
    usage_status: { machines: [] },
    antigravity_status: { machines: [] },
    ...(at.hubInfo === undefined ? {} : { hub_info: at.hubInfo }),
    ...(at.dms === undefined ? {} : { agent_messages: { messages: [], total: at.dms, more: false } }),
    ...(at.screens === undefined ? {} : { browser_sessions: { sessions: at.screens, retention: { retentionDays: 30, maxGbPerProject: 20 } }, agents_list: { at: AT, agents: [] } }),
    chat_stop: { stopped: true, message: { messageId: "m90", projectRef: project, seq: 90, author: "system", state: "final", text: "Stopped the lead.", createdAt: AT } },
    usage_resume: { resumed: 2, status: { machineId: project.machineId, breaker: { state: "closed" } } },
    chat_history: {
      messages: at.messages ?? [{ messageId: "m1", projectRef: project, seq: 1, author: "human", state: "final", text: "Add dark mode", createdAt: AT }],
      moreBefore: false,
      moreAfter: false,
      state: { projectRef: project, needsYou: false, leadWorking: working, lastSeq: at.messages?.length ?? 1 },
    },
  };
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push([tool, input]);
      return Promise.resolve({ ok: true, output: answers[tool] ?? {} } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  // The shell opens the chat it shows; the lead's lines show only in a loaded one.
  if (at.open ?? working) layer.chat.open(projectKey(project));
  root = createRoot(host);
  act(() => {
    root?.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          {/* The frame's top row, where the chat's title and what needs you show. */}
          <AppFrame topBar={<TopBar />}>
            <ChatScreen project={project} />
          </AppFrame>
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    send(live(at.features));
    const snap = snapshot(1);
    if (at.machine !== undefined && snap.t === "snapshot") snap.snapshot.machines = snap.snapshot.machines.map((m) => ({ ...m, status: at.machine as MachineStatus }));
    send(snap);
    if (lead !== undefined) send({ t: "live", frame: { at: AT, full: true, lanes: [lead] } });
  });
  for (let i = 0; i < 5; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
  // What the hub says next.
  return (frame: Parameters<typeof send>[0]) => act(() => send(frame));
};

const line = () => host.querySelector("[data-attention]")?.textContent ?? null;

it.each([false, true])("only offers Dismiss for a live ask (imported history: %s)", async (history) => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 500));
  const block = { v: 1, kind: "ask", question: "How big?", options: ["Lean", "Full"] };
  const text = `\`\`\`fleetd-block\n${JSON.stringify(block)}\n\`\`\``;
  const part = { start: 0, end: text.length, block };
  const ask = { messageId: "m1", projectRef: project, seq: 1, author: "lead", state: "final", text, createdAt: AT, parts: [part] };
  const push = await mount({}, undefined, { messages: [history ? { ...ask, history: "lead_message" } : ask], open: true });
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('[data-block="ask"] button')];
  if (history) {
    expect(host.querySelector('[data-block="ask"]')?.textContent).toContain(block.question);
    expect(buttons().map((button) => button.textContent)).not.toContain("Dismiss");
    return;
  }
  expect(buttons().map((button) => button.textContent)).toEqual(["Lean", "Full", "Dismiss"]);
  await act(async () => {
    buttons()[2]?.click();
    await Promise.resolve();
  });
  expect(calls.filter(([tool]) => tool === "chat_ask_dismiss" || tool === "chat_send")).toEqual([
    ["chat_ask_dismiss", { projectRef: project, messageId: "m1", part: 0 }],
  ]);
  const message = { ...ask, updatedAt: new Date(Date.parse(AT) + 1).toISOString(), parts: [{ ...part, dismissed: true }] };
  push(event(10, "chat.message", {
    projectRef: project, messageId: ask.messageId, seq: ask.seq, author: ask.author, state: ask.state, message,
  }));
  expect(host.querySelector('[data-block="ask"]')?.textContent).toContain("Dismissed");
  expect(buttons()).toHaveLength(0);
});

it("offers Resume on the blocked line when its machine's usage pause is why, and Resume calls usage_resume", async () => {
  await mount({ state: "blocked", blockedReason: "rate-limited by your proxy on devbox, checking again shortly", usagePausedOn: project.machineId });
  expect(line()).toBe("Blocked: rate-limited by your proxy on devbox, checking again shortly" + "Resume");
  const resume = host.querySelector<HTMLButtonElement>("[data-attention] button");
  await act(async () => {
    resume?.click();
    await new Promise((done) => setTimeout(done, 0));
  });
  expect(calls.filter(([tool]) => tool === "usage_resume")).toEqual([["usage_resume", { machineId: project.machineId }]]);
  // Another reason offers none.
  act(() => root?.unmount());
  await mount({ state: "blocked", blockedReason: "devbox is offline" });
  expect(host.querySelector("[data-attention] button")).toBeNull();
});

it("opens the machine from the blocked pill while its machine is offline, for an admin; a member gets the words alone", async () => {
  window.location.hash = "";
  await mount({ state: "blocked", blockedReason: "devbox is offline" }, undefined, { machine: "offline" });
  expect(line()).toBe("Blocked: devbox is offline" + "Open machine");
  // The words themselves open it: the pill is what people press.
  act(() => host.querySelector<HTMLElement>("[data-attention] span")?.click());
  expect(parseHash(window.location.hash)).toEqual({ id: "settings", tab: "hub.machines", machine: "devbox" });
  window.location.hash = "";
  act(() => host.querySelector<HTMLButtonElement>("[data-attention] button")?.click());
  expect(parseHash(window.location.hash)).toEqual({ id: "settings", tab: "hub.machines", machine: "devbox" });
  act(() => root?.unmount());
  await mount({ state: "blocked", blockedReason: "devbox is offline" }, undefined, { machine: "offline", hubInfo: { admin: false } });
  expect(line()).toBe("Blocked: devbox is offline");
  expect(host.querySelector("[data-attention] button")).toBeNull();
});

it("says Connect a model, with Connect, when no model is what blocks it: never Open machine for a machine that is fine", async () => {
  window.location.hash = "#/project/devbox/storefront";
  const send = await mount({ state: "blocked", blockedReason: "Connect a model to start", blockedFix: "connect_model" }, undefined, { machine: "degraded", open: true, hubInfo: { admin: true } });
  expect(line()).toBe("Blocked: Connect a model to start" + "Connect");
  for (let i = 0; i < 5; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
  await act(async () => {
    host.querySelector<HTMLButtonElement>("[data-attention] button")?.click();
    await vi.dynamicImportSettled();
  });
  expect(window.location.hash).toBe("#/project/devbox/storefront");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Claude");
  send(event(2, "chat.waiting", { projectRef: project, needsYou: false, lastSeq: 1, leadWorking: true }));
  expect(line()).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(calls.some(([tool]) => tool === "chat_send")).toBe(false);
  // A bot that has said nothing yet says it on its card, Connect under it, and no starters to send into the block.
  act(() => root?.unmount());
  await mount({ state: "blocked", blockedReason: "Connect a model to start", blockedFix: "connect_model" }, undefined, { machine: "degraded", messages: [], open: true });
  const card = host.querySelector("[data-entry=empty]");
  expect(card?.querySelector("h2")?.textContent).toMatch(/^Connect a model (and I’ll start|to start)$/u);
  expect(card?.querySelector("button")?.textContent).toBe("Connect");
});

it("takes a chat's place kept across a restart only from the live chat, not the cached page shown while the hub connects", async () => {
  const key = projectKey(project);
  writePlaces(window.localStorage, new Set([key]), new Map([[key, { id: "m3", top: 7 }]]), Date.now());
  const kept = () => window.localStorage.getItem("fleetd.chatPlaces.v1");
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const message = (seq: number) => ({ messageId: `m${String(seq)}`, projectRef: project, seq, author: "human", state: "final", text: `message ${String(seq)}`, createdAt: AT });
  const cached = {
    version: 1,
    hub: "devbox:4710",
    asOf: AT,
    projects: [{ ...project, title: "storefront", workspaceRoot: "/srv/storefront", lastActivityAt: AT, threads: { running: 0, waiting: 0, idle: 0, failed: 0 } }],
    chatStates: [{ projectRef: project, lastSeq: 60, leadWorking: false, needsYou: false }],
    // hub-cache.json keeps the newest page only: the kept message, far back, isn't in it.
    chats: [{ key, messages: [message(59), message(60)], hasOlder: true }],
    sends: {},
  };
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push([tool, input]);
      const output =
        tool === "chat_history"
          ? {
              // Around the kept message for the jump; else the newest page.
              ...((input as { around?: string }).around === undefined
                ? { messages: [message(59), message(60)], moreBefore: true, moreAfter: false }
                : { messages: [message(3), message(4)], moreBefore: true, moreAfter: true }),
              state: { projectRef: project, needsYou: false, leadWorking: false, lastSeq: 60 },
            }
          : {};
      return Promise.resolve({ ok: true, output } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
    cache: { read: () => Promise.resolve(JSON.stringify(cached)), write: () => Promise.resolve() },
  };
  const layer = createDataLayer(hub, () => Date.parse(AT));
  layer.start();
  layer.chat.open(key);
  root = createRoot(host);
  act(() => {
    root?.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <AppFrame topBar={<TopBar />}>
            <ChatScreen project={project} />
          </AppFrame>
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } }));
  for (let i = 0; i < 5; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
  // The cached page shows, and the place waits for the live chat.
  expect(selectChat(key)(layer.store.getState())).toMatchObject({ held: true });
  expect(kept()).not.toBeNull();
  act(() => {
    send(live());
    send(snapshot(1));
  });
  for (let i = 0; i < 5; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
  expect(kept()).toBeNull();
  expect(calls.filter(([tool]) => tool === "chat_history").map(([, input]) => (input as { around?: string }).around)).toContain("m3");
});
