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

function Conversation({ count }: { count: number }) {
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
      overscan={5}
      estimateSize={100}
    />
  );
}

it("keeps messages in view when following a burst replaces the entire mounted range", async () => {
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
  await root.render(<Conversation count={50} />);
  const scroller = root.host.querySelector<HTMLDivElement>("[role=list]");
  const inner = scroller?.firstElementChild;
  const sheet = inner?.firstElementChild;
  const resize = inner && observers.get(inner);
  if (!scroller || !sheet || !resize) throw new Error("Missing observed list");
  const animate = vi.spyOn(sheet, "animate").mockReturnValue(new Animation());
  let top = scroller.scrollTop;
  Object.defineProperty(scroller, "scrollTop", {
    get: () => top,
    set: (offset: number) => { top = Math.min(offset, scroller.scrollHeight - scroller.clientHeight); },
  });
  act(() => resize());
  expect(scroller.scrollTop).toBe(4400);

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
