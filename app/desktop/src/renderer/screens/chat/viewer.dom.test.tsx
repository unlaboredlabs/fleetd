// @vitest-environment happy-dom
// A chat image opens large when clicked: the lead's image blocks and the images you send. The viewer shows the
// caption, closes with Esc, a click beside the image or the X, and steps through a message's images with ← and →, on
// into the chat's other pictures. A click zooms in and fits again, as + and 0 do; Copy copies it. A clip still plays
// where it is. A lead's block shows as itself (a table with a blank corner header too), one that broke a rule as its
// words, and only one whose JSON doesn't parse as the "couldn't show this" chip.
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

/** The lead's: a message whose one part is `text`, with `block` where the hub made one. */
const lead = (text: string, block?: unknown): ChatItem => ({
  id: "m3",
  author: "lead",
  kind: "message",
  text,
  at: "2026-10-30T09:02:00.000Z",
  attachments: [],
  state: "sent",
  message: { parts: [{ start: 0, end: text.length, ...(block === undefined ? {} : { block }) }] } as ChatItem["message"],
});

it("shows a lead's table with a blank corner header as a table", async () => {
  const table = { v: 1, kind: "table", columns: ["", "Before", "After"], rows: [["Tests", "4,120", "3,870"]] };
  await mount(lead(`\`\`\`fleetd-block\n${JSON.stringify(table)}\n\`\`\``, table));
  expect([...dom.host.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["", "Before", "After"]);
  expect([...dom.host.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["Tests", "4,120", "3,870"]);
});

it("shows a lead's block that broke a rule as its words, not the chip", async () => {
  const short = { v: 1, kind: "table", columns: ["", "Before", "After"], rows: [["Tests", "4,120"]] };
  await mount(lead(`\`\`\`fleetd-block\n${JSON.stringify(short)}\n\`\`\``));
  expect(dom.host.querySelector("[data-unshown]")).toBeNull();
  expect(dom.host.querySelector("[data-block-text]")?.textContent).toBe("Before · After\nTests · 4,120");
  expect(dom.host.textContent).not.toContain('"kind"');
});

it("shows the chip for a lead's block whose JSON doesn't parse", async () => {
  await mount(lead('```fleetd-block\n{"v":1,"kind":\n```'));
  expect(dom.host.querySelector("[data-unshown]")?.textContent).toBe("Couldn't show this");
});

const shot = (n: number) => ({ attachmentId: `S${String(n)}`, name: `shot-${String(n)}.png`, mime: "image/png", bytes: 68 });
for (let n = 1; n <= 7; n++) FILES[`S${String(n)}`] = { name: `shot-${String(n)}.png`, mime: "image/png" };
const viewer = () => document.querySelector<HTMLElement>("[data-viewer]");
/** Waits for `find` to find something: the strip's and the viewer's code load on first use. */
const loaded = async <T,>(find: () => T | null | undefined) => {
  for (let n = 0; n < 50 && (find() ?? null) === null; n++) await act(() => new Promise((done) => setTimeout(done, 20)));
  return find();
};
const opened = () => loaded(viewer);
const tiles = async () => {
  await loaded(() => dom.host.querySelector("[data-strip] button"));
  return [...dom.host.querySelectorAll<HTMLButtonElement>("[data-strip] button")];
};

it("folds seven sent pictures into one strip of four, the last saying +3, whose viewer steps through the seven", async () => {
  await mount({ ...mine, attachments: [...[1, 2, 3, 4, 5, 6, 7].map(shot), { attachmentId: "F5", name: "tests.log", mime: "text/plain", bytes: 120 }] });
  const shown = await tiles();
  expect(shown.map((t) => t.getAttribute("aria-label"))).toEqual(["Open shot-1.png", "Open shot-2.png", "Open shot-3.png", "Open shot-4.png, and 3 more"]);
  expect(shown[3]?.textContent).toBe("+3");
  // The log is still its card, beside the strip.
  expect(dom.host.textContent).toContain("tests.log");
  act(() => shown[1]?.click());
  expect((await opened())?.textContent).toContain("2 of 7");
  act(() => {
    viewer()?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  await settle();
  expect(viewer()?.textContent).toContain("3 of 7");
});

it("folds a lead's run of image blocks into one strip, their captions in the viewer", async () => {
  const blocks = [1, 2, 3].map((n) => ({ v: 1, kind: "image", attachmentId: `S${String(n)}`, caption: `Step ${String(n)}` }));
  const fences = blocks.map((b) => `\`\`\`fleetd-block\n${JSON.stringify(b)}\n\`\`\``);
  let at = 0;
  const parts = fences.map((f, n) => {
    const part = { start: at, end: at + f.length, block: blocks[n] };
    at += f.length + 2;
    return part;
  });
  await mount({ ...lead(fences.join("\n\n")), message: { parts } as ChatItem["message"] });
  const shown = await tiles();
  expect(dom.host.querySelectorAll("[data-strip]")).toHaveLength(1);
  expect(shown).toHaveLength(3);
  act(() => shown[2]?.click());
  expect((await opened())?.textContent).toContain("Step 3");
  expect(viewer()?.textContent).toContain("3 of 3");
});

it("keeps the pictures it opened on: from a picture on its own, ← into a strip and → back out again", async () => {
  // Before 1 and 2 as a strip, a word, then After alone: opened on After, the viewer steps through all three.
  const chunks = [1, 2].map((n) => ({ v: 1, kind: "image", attachmentId: `S${String(n)}`, caption: `Before ${String(n)}` }));
  const after = { v: 1, kind: "image", attachmentId: "S3", caption: "After" };
  const texts = [...chunks.map((b) => `\`\`\`fleetd-block\n${JSON.stringify(b)}\n\`\`\``), "And after:", `\`\`\`fleetd-block\n${JSON.stringify(after)}\n\`\`\``];
  const blocks = [chunks[0], chunks[1], undefined, after];
  let at = 0;
  const parts = texts.map((t, n) => {
    const part = { start: at, end: at + t.length, ...(blocks[n] === undefined ? {} : { block: blocks[n] }) };
    at += t.length + 2;
    return part;
  });
  await mount({ ...lead(texts.join("\n\n")), message: { parts } as ChatItem["message"] });
  expect(await tiles()).toHaveLength(2);
  act(() => dom.host.querySelector<HTMLButtonElement>('[data-block="image"] button')?.click());
  expect((await opened())?.textContent).toContain("3 of 3");
  const key = (k: string) => {
    act(() => {
      viewer()?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    });
  };
  key("ArrowLeft");
  await settle();
  expect(viewer()?.textContent).toContain("2 of 3");
  key("ArrowRight");
  await settle();
  expect(viewer()?.textContent).toContain("3 of 3");
});
