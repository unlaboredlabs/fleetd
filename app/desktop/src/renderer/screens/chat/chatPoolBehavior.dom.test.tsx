// @vitest-environment happy-dom
// Pooled ChatScreen / ChatList lifecycle checks: returning to a warm pooled chat refreshes the unread "New" divider,
// re-honors jump-to-message after sends, keeps hidden chats out of the palette command registry, never clears unread
// nudges off-screen, and disconnects Top's IntersectionObserver while hidden so trimmed history is not re-fetched.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AT, live, project as baseProject, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, hubKey } from "../../src/data/react";
import { markSeen } from "../../src/data/seen";
import { heldOnReload } from "../../src/held";
import { placesNow } from "./keptPlace";
import { projectKey } from "../../src/data/store";
import { AppFrame, TopBar } from "../../ui/layout/Layout";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { commandFor } from "../palette/registry";
import { ChatList } from "./ChatList";
import { ChatScreen } from "./ChatScreen";
import { LOOK_MS } from "./looked";
import type { Row } from "./model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

let autoIntersect = false;

class ControllableIntersectionObserver {
  private readonly cb: IntersectionObserverCallback;
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb;
  }
  observe(target: Element) {
    if (!autoIntersect) return;
    this.cb(
      [
        {
          target,
          isIntersecting: true,
          intersectionRatio: 1,
          intersectionRect: new DOMRect(0, 0, 300, 100),
          rootBounds: new DOMRect(0, 0, 300, 600),
          boundingClientRect: new DOMRect(0, 0, 300, 100),
          time: 0,
        },
      ],
      this as unknown as IntersectionObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

class SilentResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const proto = HTMLElement.prototype;
const realRect = proto.getBoundingClientRect.bind(proto);

let host: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  autoIntersect = false;
  window.localStorage.clear();
  vi.stubGlobal("IntersectionObserver", ControllableIntersectionObserver);
  vi.stubGlobal("ResizeObserver", SilentResizeObserver);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(proto, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute("role") === "list") return new DOMRect(0, 0, 400, 500);
    if (this.dataset["index"] !== undefined) return new DOMRect(0, 0, 400, 40);
    return realRect.call(this);
  });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => 500 });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 400 });
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.stubGlobal("fleetd", { platform: "darwin", fixture: null });
});

const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};

const botA = { machineId: baseProject.machineId, projectId: baseProject.projectId };
const botB = { machineId: baseProject.machineId, projectId: "20000000-0000-4000-8000-000000000002" };

const msg = (p: { machineId: string; projectId: string }, seq: number, text: string, author: "human" | "lead" = "lead", createdAt = AT) => ({
  messageId: `${p.projectId}-m${String(seq)}`,
  projectRef: p,
  seq,
  author,
  state: "final",
  text,
  createdAt,
});

it("refreshes the unread New divider on warm return and clears a stale divider once marked seen", async () => {
  const keyA = projectKey(botA);
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool) => {
      if (tool === "status_get") {
        return Promise.resolve({
          ok: true,
          output: { rows: [{ projectRef: botA, title: "alpha", asOf: AT, agentsRunning: 0, state: "idle" }] },
        } as never);
      }
      if (tool === "chat_history") {
        return Promise.resolve({
          ok: true,
          output: {
            messages: [msg(botA, 1, "first"), msg(botA, 2, "second")],
            moreBefore: false,
            moreAfter: false,
            state: { projectRef: botA, needsYou: false, leadWorking: false, lastSeq: 2 },
          },
        } as never);
      }
      return Promise.resolve({ ok: true, output: {} } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  markSeen({ [hubKey(layer.hub, keyA)]: 2 });
  layer.chat.open(keyA);

  root = createRoot(host);
  const render = (active: boolean) =>
    act(() => {
      root?.render(
        <DataProvider layer={layer}>
          <TooltipProvider>
            <AppFrame topBar={<TopBar />}>
              <ChatScreen project={botA} active={active} />
            </AppFrame>
          </TooltipProvider>
        </DataProvider>,
      );
    });

  render(true);
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await flush();
  // Fully read on first visit: no New divider.
  expect([...host.querySelectorAll("[role=separator]")].some((el) => el.textContent.trim() === "New")).toBe(false);

  // Switch away, let the lead post seq 3 while away, then switch back.
  render(false);
  await flush(2);
  act(() => {
    const m = msg(botA, 3, "arrived while away");
    send({
      t: "event",
      event: { seq: 10, at: AT, type: "chat.message", summary: "", data: { projectRef: botA, messageId: m.messageId, seq: m.seq, author: m.author, state: m.state, message: m } },
    } as never);
  });
  await flush(2);

  render(true);
  await flush(2);
  expect([...host.querySelectorAll("[role=separator]")].some((el) => el.textContent.trim() === "New")).toBe(true);

  // Sidebar marks seq 3 seen; leaving and coming back clears the stale New divider.
  markSeen({ [hubKey(layer.hub, keyA)]: 3 });
  render(false);
  await flush(2);
  render(true);
  await flush(2);
  expect([...host.querySelectorAll("[role=separator]")].some((el) => el.textContent.trim() === "New")).toBe(false);
});

it("honors a jump-to-message route on warm return even after the user previously sent a message in that chat", async () => {
  const keyA = projectKey(botA);
  const calls: Array<[string, unknown]> = [];
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push([tool, input]);
      if (tool === "status_get") {
        return Promise.resolve({
          ok: true,
          output: { rows: [{ projectRef: botA, title: "alpha", asOf: AT, agentsRunning: 0, state: "idle" }] },
        } as never);
      }
      if (tool === "chat_history") {
        const req = input as { around?: string };
        return Promise.resolve({
          ok: true,
          output: {
            messages: req.around === "m-ancient" ? [msg(botA, 1, "ancient target")] : [msg(botA, 10, "recent")],
            moreBefore: req.around === undefined,
            moreAfter: false,
            state: { projectRef: botA, needsYou: false, leadWorking: false, lastSeq: 10 },
          },
        } as never);
      }
      if (tool === "chat_send") {
        return Promise.resolve({ ok: true, output: { message: msg(botA, 11, "hello", "human") } } as never);
      }
      return Promise.resolve({ ok: true, output: {} } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  layer.chat.open(keyA);

  root = createRoot(host);
  const render = (active: boolean, message?: string) =>
    act(() => {
      root?.render(
        <DataProvider layer={layer}>
          <TooltipProvider>
            <AppFrame topBar={<TopBar />}>
              <ChatScreen project={botA} active={active} {...(message !== undefined ? { message } : {})} />
            </AppFrame>
          </TooltipProvider>
        </DataProvider>,
      );
    });

  render(true);
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await flush();

  // Send a message so ChatScreen's local `sent` counter increments above 0.
  const box = host.querySelector<HTMLTextAreaElement>("[data-composer] textarea");
  if (box === null) throw new Error("missing composer");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, "hello");
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  await act(async () => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush(3);
  expect(calls.some(([t]) => t === "chat_send")).toBe(true);

  // Switch away, then return targeting an older message not in the latest page.
  calls.length = 0;
  render(false);
  await flush(2);
  render(true, "m-ancient");
  await flush(3);

  expect(calls.some(([t, input]) => t === "chat_history" && (input as { around?: string }).around === "m-ancient")).toBe(true);
});

it("keeps hidden pooled chats out of AttentionLine commands and prevents off-screen chat_nudge_clear", async () => {
  autoIntersect = true;
  const nowIso = new Date().toISOString();
  const keyA = projectKey(botA);
  const keyB = projectKey(botB);
  const calls: Array<[string, unknown]> = [];
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const nudgeA = { messageId: `${botA.projectId}-m1`, reason: "Check alpha result", at: nowIso };
  const nudgeB = { messageId: `${botB.projectId}-m1`, reason: "Check beta result", at: nowIso };
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push([tool, input]);
      if (tool === "status_get") {
        return Promise.resolve({
          ok: true,
          output: {
            rows: [
              { projectRef: botA, title: "alpha", asOf: nowIso, agentsRunning: 0, state: "idle" },
              { projectRef: botB, title: "beta", asOf: nowIso, agentsRunning: 0, state: "idle" },
            ],
          },
        } as never);
      }
      if (tool === "chat_history") {
        const ref = (input as { projectRef: { machineId: string; projectId: string } }).projectRef;
        const isA = ref.projectId === botA.projectId;
        return Promise.resolve({
          ok: true,
          output: {
            messages: [msg(ref, 1, isA ? "alpha nudge body" : "beta nudge body", "lead", nowIso)],
            moreBefore: false,
            moreAfter: false,
            state: { projectRef: ref, needsYou: false, leadWorking: false, lastSeq: 1, nudges: [isA ? nudgeA : nudgeB] },
          },
        } as never);
      }
      return Promise.resolve({ ok: true, output: {} } as never);
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);

  const snap = snapshot(1);
  if (snap.t === "snapshot") {
    const firstProject = snap.snapshot.projects[0];
    if (firstProject !== undefined) {
      snap.snapshot.projects = [...snap.snapshot.projects, { ...firstProject, ...botB, title: "beta" }];
    }
  }

  vi.useFakeTimers();
  root = createRoot(host);
  // Bot A is active; Bot B is mounted later as a hidden pooled chat.
  act(() => {
    root?.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <AppFrame topBar={<TopBar />}>
            <ChatScreen project={botA} active />
            <ChatScreen project={botB} active={false} />
          </AppFrame>
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    send(live());
    send(snap);
    layer.chat.open(keyA);
    layer.chat.open(keyB);
  });
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      vi.advanceTimersByTime(10);
      await Promise.resolve();
    });
  }

  // Palette's chat.showLook command must run against active Bot A (NOT hidden Bot B mounted later).
  const cmd = commandFor("chat.showLook");
  expect(cmd?.enabled?.()).toBe(true);
  await act(async () => {
    cmd?.run();
    await Promise.resolve();
  });
  expect(calls.filter(([t]) => t === "chat_nudge_clear").map(([, i]) => (i as { messageId: string }).messageId)).toEqual([nudgeA.messageId]);

  // Advancing past LOOK_MS must NOT dismiss hidden Bot B's nudge even though IO reported it intersecting.
  calls.length = 0;
  await act(async () => {
    vi.advanceTimersByTime(LOOK_MS + 100);
    await Promise.resolve();
  });
  const clearedIds = calls.filter(([t]) => t === "chat_nudge_clear").map(([, i]) => (i as { messageId: string }).messageId);
  expect(clearedIds).not.toContain(nudgeB.messageId);
});

it("does not trigger Top's IntersectionObserver to load older history while ChatList is inactive", async () => {
  autoIntersect = true;
  const onLoadOlder = vi.fn();
  const rows: readonly Row[] = [
    { kind: "top", key: "top", state: "more" },
    {
      kind: "message",
      key: "m1",
      item: {
        id: "m1",
        author: "lead",
        kind: "message",
        state: "sent",
        text: "hello",
        at: AT,
        attachments: [],
      },
      run: false,
      end: true,
      head: true,
      history: false,
    },
  ];

  const layer = createDataLayer({
    call: () => Promise.resolve({ ok: true, output: {} } as never),
    subscribe: () => () => undefined,
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  });

  root = createRoot(host);
  const render = (active: boolean) =>
    act(() => {
      root?.render(
        <DataProvider layer={layer}>
          <TooltipProvider>
            <ChatList rows={rows} project={botA} onLoadOlder={onLoadOlder} active={active} />
          </TooltipProvider>
        </DataProvider>,
      );
    });

  render(false);
  await flush(2);
  expect(onLoadOlder).not.toHaveBeenCalled();

  render(true);
  await flush(2);
  expect(onLoadOlder).toHaveBeenCalledTimes(1);
});

it("doesn't hold a reload for a chat open far back, and keeps its place for the page that comes back instead", async () => {
  const rows: readonly Row[] = [
    {
      kind: "message",
      key: "m1",
      item: { id: "m1", author: "lead", kind: "message", state: "sent", text: "hello", at: AT, attachments: [] },
      run: false,
      end: true,
      head: true,
      history: false,
    },
  ];
  const layer = createDataLayer({
    call: () => Promise.resolve({ ok: true, output: {} } as never),
    subscribe: () => () => undefined,
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  });
  const back = { onLoadNewer: () => undefined, onLatest: () => undefined };
  root = createRoot(host);
  const render = (window: typeof back | undefined, active = true) =>
    act(() => {
      root?.render(
        <DataProvider layer={layer}>
          <TooltipProvider>
            <ChatList rows={rows} project={botA} onLoadOlder={() => undefined} window={window} active={active} />
          </TooltipProvider>
        </DataProvider>,
      );
    });

  render(undefined);
  await flush(2);
  expect(heldOnReload()).toBe(false);
  expect(placesNow().size).toBe(0);
  render(back);
  await flush(2);
  // An update goes in at once: what the page keeps is the reader's place, the message at the view's top.
  expect(heldOnReload()).toBe(false);
  expect(placesNow()).toEqual(new Map([[projectKey(botA), { id: "m1", top: 0 }]]));
  // Back at the end (Latest): nothing to keep, the chat opens at its end.
  render(undefined);
  await flush(2);
  expect(placesNow().size).toBe(0);
  // A pooled chat that isn't shown keeps no place, nor one gone from the page.
  render(back, false);
  await flush(2);
  expect(placesNow().size).toBe(0);
  render(back);
  await flush(2);
  act(() => root?.unmount());
  root = undefined;
  expect(placesNow().size).toBe(0);
});
