// @vitest-environment happy-dom
// A chat image opens large when clicked: the lead's image blocks and the images you send. The viewer shows the
// caption, closes with Esc, a click beside the image or the X, and steps through a message's images with ← and →, on
// into the chat's other pictures. A click zooms in and fits again, as + and 0 do; Copy copies it. A clip still plays
// where it is.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, project as PROJECT, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { BubbleActionsContext, type BubbleActions } from "./actions";
import { MessageView } from "./Bubble";
import { domRoot } from "../dom.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAF0lEQVR4nGPwqr3x4t0nhhfvPnnV3gAAPIAIz2Y7aggAAAAASUVORK5CYII=";
const FILES: Record<string, { name: string; mime: string }> = {
  F1: { name: "receipt.png", mime: "image/png" },
  F2: { name: "checkout.png", mime: "image/png" },
  F3: { name: "demo.mp4", mime: "video/mp4" },
  F4: { name: "cart.png", mime: "image/png" },
};

const actions: BubbleActions = { project: PROJECT, send: () => undefined, reply: () => undefined, show: () => undefined };

/** Whether an observed image is on screen: an image is read only once its row has been. */
let onScreen = true;
class FakeIntersectionObserver {
  constructor(private cb: IntersectionObserverCallback) {}
  observe(target: Element) {
    queueMicrotask(() => this.cb([{ target, isIntersecting: onScreen } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
  }
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  onScreen = true;
  reads.length = 0;
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
});
afterEach(() => {
  vi.unstubAllGlobals();
});
const dom = domRoot();

let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
const reads: string[] = [];
const HUB: HubApi = {
  call: (tool, input) => {
    const id = (input as { attachmentId?: string }).attachmentId ?? "";
    if (tool === "attachment_get") reads.push(id);
    const file = FILES[id];
    return Promise.resolve(tool === "attachment_get" && file !== undefined ? { ok: true, output: { attachmentId: id, bytes: 68, dataB64: PNG, ...file } } : { ok: true, output: {} });
  },
  subscribe: (l) => ((send = l), () => undefined),
  resync: () => Promise.resolve(),
  focus: () => Promise.resolve(),
  chat: () => Promise.resolve(),
};

const mount = async (i: ChatItem) => {
  act(() =>
    dom.root.render(
      <DataProvider layer={createDataLayer(HUB)}>
        <TooltipProvider>
          <BubbleActionsContext.Provider value={actions}>
            <MessageView row={{ kind: "message", key: i.id, item: i, run: true, end: true, head: false, history: false }} mineLatest={false} />
          </BubbleActionsContext.Provider>
        </TooltipProvider>
      </DataProvider>,
    ),
  );
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await settle();
};
const settle = async () => {
  for (let n = 0; n < 5; n++) await act(() => new Promise((done) => setTimeout(done, 0)));
};
/** Yours: two screenshots and a log. */
const mine: ChatItem = {
  id: "m2",
  author: "human",
  kind: "message",
  text: "Both pages, before and after.",
  at: "2026-10-30T09:01:00.000Z",
  attachments: [
    { attachmentId: "F2", name: "checkout.png", mime: "image/png", bytes: 68 },
    { attachmentId: "F5", name: "tests.log", mime: "text/plain", bytes: 120 },
    { attachmentId: "F4", name: "cart.png", mime: "image/png", bytes: 68 },
  ],
  state: "sent",
};

it("shows a fleetd-block fence in your own message as the code you wrote, never the chip", async () => {
  const text = 'try this:\n\n```fleetd-block\n{"v":1,"kind":"ask","question":"Ship?"}\n```';
  await mount({ ...mine, text, attachments: [] });
  expect(dom.host.querySelector("[data-unshown]")).toBeNull();
  expect(dom.host.textContent).toContain('"kind":"ask"');
});
