// @vitest-environment happy-dom
// A picture in the chat takes its box before its preview comes, when the hub says its size: the image sent with a
// message and the lead's image block both hold the place they will fill, so nothing below them moves as it loads.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, project as PROJECT, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { BubbleActionsContext, type BubbleActions } from "./actions";
import { MessageView } from "./Bubble";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAF0lEQVR4nGPwqr3x4t0nhhfvPnnV3gAAPIAIz2Y7aggAAAAASUVORK5CYII=";

let host: HTMLDivElement;
let root: Root;
const actions: BubbleActions = { project: PROJECT, send: () => undefined, reply: () => undefined, show: () => undefined };

class FakeIntersectionObserver {
  constructor(private cb: IntersectionObserverCallback) {}
  observe(target: Element) {
    queueMicrotask(() => this.cb([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
  }
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null, files: {} });
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

/** The previews asked for, each answered when the test says. */
const asked: { id: string; answer: () => void }[] = [];
let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
const HUB: HubApi = {
  call: (tool, input) => {
    if (tool !== "attachment_get") return Promise.resolve({ ok: true, output: {} });
    const id = (input as { attachmentId: string }).attachmentId;
    return new Promise((resolve) => {
      asked.push({ id, answer: () => resolve({ ok: true, output: { attachmentId: id, name: `${id}.png`, mime: "image/png", bytes: 900_000, dataB64: PNG, preview: true } }) });
    });
  },
  subscribe: (l) => ((send = l), () => undefined),
  resync: () => Promise.resolve(),
  focus: () => Promise.resolve(),
  chat: () => Promise.resolve(),
};

const settle = async () => {
  for (let n = 0; n < 5; n++) await act(() => new Promise((done) => setTimeout(done, 0)));
};
const mount = async (i: ChatItem) => {
  asked.length = 0;
  act(() =>
    root.render(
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

const AT = "2026-10-30T09:00:00.000Z";

it("an image you sent holds its box, at the size it will show, before its preview comes and as it does", async () => {
  await mount({
    id: "m2",
    author: "human",
    kind: "message",
    text: "The page now.",
    at: AT,
    attachments: [
      { attachmentId: "F2", name: "checkout.png", mime: "image/png", bytes: 900_000, width: 2880, height: 1800 },
      { attachmentId: "F4", name: "old.png", mime: "image/png", bytes: 900_000 },
    ],
    state: "sent",
  });
  expect(asked.map((a) => a.id)).toEqual(["F2", "F4"]);
  const wait = host.querySelector<HTMLElement>('[data-picture-wait][aria-label="Loading checkout.png"]');
  expect([wait?.style.width, wait?.style.height]).toEqual(["360px", "225px"]);
  // A file sent before the hub kept sizes is its chip until its preview comes, as before.
  expect(host.textContent).toContain("old.png");
  for (const a of asked) act(() => a.answer());
  await settle();
  const img = host.querySelector<HTMLImageElement>('img[alt="checkout.png"]');
  expect([img?.style.width, img?.style.height]).toEqual(["360px", "225px"]);
  expect(host.querySelector("[data-picture-wait]")).toBeNull();
});

it("a lead's image block holds the picture's shape while its preview comes", async () => {
  const text = "[image]";
  await mount({
    id: "m1",
    author: "lead",
    kind: "message",
    text,
    at: AT,
    attachments: [],
    state: "sent",
    message: {
      messageId: "m1",
      projectRef: PROJECT,
      seq: 1,
      author: "lead",
      state: "final",
      text,
      createdAt: AT,
      parts: [{ start: 0, end: 7, block: { v: 1, kind: "image", attachmentId: "F1", name: "tall.png", width: 1000, height: 3000 } }],
    },
  });
  const wait = host.querySelector<HTMLElement>('[data-block="image"] [aria-busy="true"]');
  expect(wait?.style.width).toBe("107px");
  expect(wait?.style.aspectRatio.replace(/\s/g, "")).toBe("107/320");
});
