// @vitest-environment happy-dom
// Pooled ChatScreen / ChatList lifecycle checks: returning to a warm pooled chat refreshes the unread "New" divider,
// re-honors jump-to-message after sends, keeps hidden chats out of the palette command registry, never clears unread
// nudges off-screen, and disconnects Top's IntersectionObserver while hidden so trimmed history is not re-fetched.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { AT, live, project as baseProject, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { AppFrame, TopBar } from "../../ui/layout/Layout";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { domRoot } from "../dom.test-util";
import { commandFor } from "../palette/registry";
import { Inbox } from "../inbox/inbox";
import { ChatScreen } from "./ChatScreen";
import { placesNow } from "./keptPlace";
import { LOOK_MS } from "./looked";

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

const dom = domRoot({
  before: () => {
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
  },
  after: () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.stubGlobal("fleetd", { platform: "darwin", fixture: null });
  },
});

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
  // Bot A is active; Bot B is mounted later as a hidden pooled chat.
  act(() => {
    dom.root.render(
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

  // The active chat, too, is hidden while reading an inbox question.
  const inbox = new Inbox(layer, keyA, botA);
  inbox.feed([{ id: "q", kind: "question", text: "Which?", at: nowIso }], 1);
  act(() => inbox.toggle());
  expect(commandFor("chat.showLook")?.enabled?.()).not.toBe(true);
  act(() => { vi.advanceTimersByTime(LOOK_MS + 100); });
  expect(calls.some(([t]) => t === "chat_nudge_clear")).toBe(false);
  act(() => inbox.close());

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

it("keeps a reading place the reader scrolled to, never one a resize left the chat at", async () => {
  let view = 500;
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => view });
  vi.spyOn(proto, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? "0");
  });
  const messages = Array.from({ length: 40 }, (_, i) => msg(botA, i + 1, `line ${String(i + 1)}`));
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const layer = createDataLayer({
    call: (tool) =>
      Promise.resolve({
        ok: true,
        output: tool === "chat_history" ? { messages, moreBefore: false, moreAfter: false, state: { projectRef: botA, needsYou: false, leadWorking: false, lastSeq: 40 } } : {},
      } as never),
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  });
  act(() => {
    dom.root.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <AppFrame topBar={<TopBar />}>
            <ChatScreen project={botA} active />
          </AppFrame>
        </TooltipProvider>
      </DataProvider>,
    );
  });
  await act(async () => {
    send(live());
    send(snapshot(1));
    layer.chat.open(projectKey(botA));
    await new Promise((r) => setTimeout(r, 30));
  });
  const list = dom.host.querySelector<HTMLElement>('[aria-label="Conversation with the bot"]');
  if (!list) throw new Error("no conversation");
  expect(list.scrollHeight - list.scrollTop - view).toBe(0);
  const scrollTo = (top: number) =>
    act(() => {
      list.scrollTop = top;
      list.dispatchEvent(new Event("scroll"));
    });

  // A press anywhere in the chat lets go of its end; then the window is made small, which took the list to its top.
  act(() => void list.firstElementChild?.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  view = 452;
  scrollTo(0);
  expect(placesNow().size).toBe(0);

  view = 500;
  act(() => void list.dispatchEvent(new Event("wheel")));
  scrollTo(300);
  expect(placesNow().get(projectKey(botA))).toBeDefined();
});
