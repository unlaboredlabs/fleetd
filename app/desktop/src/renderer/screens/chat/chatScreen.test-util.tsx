// The chat screen of the fixtures' project in the window's frame over a fake hub, as the chat's DOM tests mount it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, vi } from "vitest";
import type { RawCall } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { live, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type Batch } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { AppFrame, TopBar } from "../../ui/layout/Layout";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { fakeHub } from "../dom.test-util";
import { ChatScreen } from "./ChatScreen";

// happy-dom has no layout: the list's scroller is 600 px tall and each row 50 px, so every row renders.
export const layout = () => {
  const heightOf = (el: Element) => (el.getAttribute("role") === "list" ? 600 : el instanceof HTMLElement && el.dataset["index"] !== undefined ? 50 : 0);
  const proto = HTMLElement.prototype;
  const realRect = proto.getBoundingClientRect.bind(proto);
  vi.spyOn(proto, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const h = heightOf(this);
    return h ? new DOMRect(0, 0, 400, h) : realRect.call(this);
  });
  vi.spyOn(proto, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return heightOf(this);
  });
};

/** Five turns of the event loop: the hub's answers land and the screen renders them. */
export const flush = async () => {
  for (let i = 0; i < 5; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};

type Mount = {
  /** What the hub answers each read with; `{}` for any other. */
  answers: Readonly<Record<string, unknown>>;
  /** Answers a call before `answers` does; undefined leaves it to them. */
  call?: (tool: string) => ReturnType<RawCall> | undefined;
  batch?: Batch;
  /** Sent after the snapshot, before the screen settles. */
  frames?: readonly HubFrame[];
};

/** The screen in `host`, mounted by `mount` and unmounted after each test, the spies on layout restored with it. */
export function chatScreen() {
  let root: Root | undefined;
  const host = document.createElement("div");
  afterEach(() => {
    unmount();
    vi.restoreAllMocks();
  });
  /** Opens the chat, renders it, sends the hub's live state, snapshot 1 and `frames`, and flushes; returns how to send more. */
  const mount = async ({ answers, call, batch, frames = [] }: Mount) => {
    const { hub, push } = fakeHub((tool) => call?.(tool) ?? Promise.resolve({ ok: true, output: answers[tool] ?? {} } as never));
    const layer = createDataLayer(hub, Date.now, undefined, batch);
    layer.chat.open(projectKey(project));
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <DataProvider layer={layer}>
          <TooltipProvider>
            {/* In the window's frame, as in the app: the screen's title and what needs you sit in its top bar. */}
            <AppFrame topBar={<TopBar />}>
              <ChatScreen project={project} />
            </AppFrame>
          </TooltipProvider>
        </DataProvider>,
      );
    });
    act(() => {
      push(live());
      push(snapshot(1));
      for (const frame of frames) push(frame);
    });
    await flush();
    return push;
  };
  /** Unmounts the screen, as leaving the chat does. */
  function unmount() {
    act(() => root?.unmount());
    root = undefined;
  }
  return { host, mount, unmount };
}
