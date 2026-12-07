import { Virtualizer, type VirtualizerOptions } from "@tanstack/react-virtual";
import { describe, expect, it } from "vitest";
import { followOptions, keepsPlace } from "./VirtualList";

// A virtualizer over a fake 100 px viewport: TanStack's core with the DOM hooks replaced, so the pinning logic
// that VirtualList configures runs for real without a browser.
function list(count: number, follow: boolean, away = false) {
  let offset = 0;
  let onOffset: ((offset: number, scrolling: boolean) => void) | undefined;
  // A window whose frames never come: a follow's scroll lands at once, and its check a frame later never runs.
  const win = Object.assign(Object.create(globalThis) as object, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
  // Its scroll range is the list's (TanStack reads the element's to tell how far the end is).
  const fakeEl = {
    scrollTop: 0,
    clientHeight: 100,
    get scrollHeight() {
      return v.getTotalSize();
    },
    ownerDocument: { defaultView: win },
  } as unknown as HTMLDivElement;
  const options: VirtualizerOptions<HTMLDivElement, Element> = {
    count,
    getScrollElement: () => fakeEl,
    estimateSize: () => 20,
    getItemKey: (i) => i,
    initialRect: { width: 300, height: 100 },
    observeElementRect: (_v, cb) => cb({ width: 300, height: 100 }),
    observeElementOffset: (_v, cb) => {
      onOffset = cb;
      cb(offset, false);
    },
    scrollToFn: (to, { adjustments = 0 }) => {
      offset = to + adjustments;
      onOffset?.(offset, false);
    },
    ...followOptions(follow, away),
  };
  const v = new Virtualizer(options);
  // As VirtualList sets it, with how far what sits at the view's top moved within its row given by the test.
  const top: { moved: number | undefined } = { moved: undefined };
  v.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, inst) => keepsPlace(item, delta, inst.scrollOffset ?? 0, top.moved);
  v._didMount();
  v._willUpdate();
  const scrollTo = (to: number) => {
    offset = to;
    onOffset?.(offset, false);
  };
  /** The reader scrolling there, by the wheel: TanStack takes the way they go from it. */
  const wheelTo = (to: number) => {
    offset = to;
    onOffset?.(offset, true);
  };
  const bottom = () => v.getTotalSize() - 100;
  /** `more` rows appended, as a new render hands TanStack its options. */
  const append = (more: number) => {
    options.count += more;
    v.setOptions(options);
    v._willUpdate();
  };
  return { v, top, scrollTo, wheelTo, bottom, append, offset: () => offset };
}

describe("VirtualList followOutput", () => {
  it("stays at the bottom while the last row grows in place (a streaming message)", () => {
    const { v, scrollTo, bottom, offset } = list(50, true);
    scrollTo(bottom());
    expect(offset()).toBe(bottom());
    v.resizeItem(49, 120);
    v.resizeItem(49, 400);
    expect(offset()).toBe(bottom());
  });

  it("leaves the view alone when the reader has scrolled up", () => {
    const { v, scrollTo, offset } = list(50, true);
    scrollTo(200);
    v.resizeItem(49, 400);
    expect(offset()).toBe(200);
  });
});

describe("VirtualList: a row above the view changing size", () => {
  it("moves the view with a row the view's top cuts through when the change came above what sits at that top (a picture loading)", () => {
    const { v, top, scrollTo, wheelTo, offset } = list(50, true, true);
    scrollTo(500);
    // Row 24 (480 to 500) measured once, above the view: the view moves with it.
    v.resizeItem(24, 30);
    expect(offset()).toBe(510);
    // Scrolling up, the view's top now cuts through it; its picture loads, 200 px more, all of it above what sits at
    // the view's top. What is on screen stays.
    wheelTo(495);
    top.moved = 200;
    v.resizeItem(24, 230);
    expect(offset()).toBe(695);
  });
});
