// @vitest-environment happy-dom
import type { Virtualizer } from "@tanstack/react-virtual";
import { act, useRef } from "react";
import { expect, it, vi } from "vitest";
import { VirtualList } from "../../ui/list/VirtualList";
import { domRoot } from "../dom.test-util";
import { useGlide } from "./glide";
import type { Row } from "./model";
import s from "./view.module.css";

const root = domRoot({
  before: () => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true),
  after: () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  },
});

function Conversation({ count, overscan = 5 }: { count: number; overscan?: number }) {
  const list = useRef<Virtualizer<HTMLDivElement, Element>>(null);
  const rows = Array.from({ length: count }, (_, index): Row => ({ kind: "time", key: String(index), label: `Update ${String(index)}` }));
  useGlide(list, rows);
  return (
    <VirtualList
      items={rows}
      getKey={(row) => row.key}
      renderItem={(row) => <span className={s.enter}>{row.key}</span>}
      virtualizerRef={list}
      startAtEnd
      followOutput
      overscan={overscan}
      estimateSize={100}
    />
  );
}

async function openConversation(overscan = 5) {
  const observers = new Map<Element, () => void>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: (entries: ResizeObserverEntry[]) => void) {}
    observe(target: Element) { observers.set(target, () => this.callback([])); }
    unobserve(target: Element) { observers.delete(target); }
    disconnect() {}
  });
  const proto = HTMLElement.prototype;
  vi.spyOn(proto, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(proto, "clientWidth", "get").mockReturnValue(400);
  vi.spyOn(proto, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 100));
  vi.spyOn(proto, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return parseFloat((this.firstElementChild as HTMLElement).style.height);
  });
  await root.render(<Conversation count={50} overscan={overscan} />);
  const scroller = root.host.querySelector<HTMLDivElement>("[role=list]");
  const inner = scroller?.firstElementChild;
  const sheet = inner?.firstElementChild;
  const resize = inner && observers.get(inner);
  if (!scroller || !sheet || !resize) throw new Error("Missing observed list");
  const animate = vi.spyOn(sheet, "animate").mockImplementation(() => new Animation());
  let top = scroller.scrollTop;
  Object.defineProperty(scroller, "scrollTop", {
    get: () => top,
    set: (offset: number) => { top = Math.min(offset, scroller.scrollHeight - scroller.clientHeight); },
  });
  act(() => resize());
  expect(scroller.scrollTop).toBe(4400);
  return { scroller, sheet, animate, resize };
}

it("keeps messages in view when following a burst replaces the entire mounted range", async () => {
  const { scroller, sheet, animate, resize } = await openConversation();
  await root.render(<Conversation count={80} />);
  expect(scroller.scrollTop).toBe(7400);
  expect.soft(sheet.querySelector('[data-index="79"]')).not.toBeNull();
  act(() => { scroller.dispatchEvent(new Event("scroll")); });
  const newest = sheet.querySelector('[data-index="79"] span');
  if (!newest) throw new Error("The list scrolled past all mounted rows");
  const fade = new Animation();
  const finish = vi.spyOn(fade, "finish");
  vi.spyOn(newest, "getAnimations").mockReturnValue([fade]);
  act(() => resize());
  expect(animate).not.toHaveBeenCalled();
  expect(finish).toHaveBeenCalledOnce();

  await root.render(<Conversation count={81} />);
  act(() => resize());
  expect(animate).toHaveBeenCalledOnce();
});

it("keeps the viewport covered when two smaller bursts arrive before the first glide advances", async () => {
  const { scroller, sheet, animate, resize } = await openConversation(2);
  const append = async (count: number) => {
    await root.render(<Conversation count={count} overscan={2} />);
    act(() => { scroller.dispatchEvent(new Event("scroll")); });
    act(() => resize());
  };
  const first = new Animation();
  animate.mockReturnValueOnce(first);
  const cancel = vi.spyOn(first, "cancel");
  await append(55);
  await append(60);
  expect(scroller.scrollTop).toBe(5400);
  expect(sheet.firstElementChild?.getAttribute("data-index")).toBe("52");
  expect.soft(cancel).toHaveBeenCalledOnce();
  expect(animate.mock.calls[1]?.[0]).toEqual([{ translate: "0 200px" }, { translate: "0 0" }]);
});
