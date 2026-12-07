// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VirtualList } from "./VirtualList";

// happy-dom has no layout. The scroller is 100 px tall; a row is 60 px when its text says "tall", else 20 px.
const heightOf = (el: Element) => {
  if (el.getAttribute("role") === "list") return 100;
  if (el instanceof HTMLElement && el.dataset["index"] !== undefined) return el.textContent.includes("tall") ? 60 : 20;
  return 0;
};
const proto = HTMLElement.prototype;
const realRect = proto.getBoundingClientRect.bind(proto);
beforeEach(() => {
  vi.spyOn(proto, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const h = heightOf(this);
    return h ? new DOMRect(0, 0, 300, h) : realRect.call(this);
  });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: function (this: HTMLElement) { return heightOf(this); } });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 300 });
});

// The observer never reports: the race the fix closes is a row painted before the observer's report arrives.
class SilentResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", SilentResizeObserver);
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("settles when two rows share a key, rather than resizing one row forever until React stops the pane", async () => {
  // The chat's rows when a screen was listed twice: React keeps an element it no longer tracks, still marked with an
  // index a row of another height now has, and the two took turns setting that row's size (maximum update depth).
  type Row = { key: string; text: string };
  const show = async (items: Row[]) =>
    act(async () => {
      root.render(<VirtualList items={items} getKey={(r) => r.key} estimateSize={20} renderItem={(r) => <span>{r.text}</span>} />);
      await Promise.resolve();
    });
  const phone = { key: "screen:phone", text: "phone tall" };
  await show([{ key: "a", text: "a" }, { key: "web", text: "web" }, phone, phone]);
  await show([{ key: "a", text: "a" }, { key: "web", text: "web" }, phone, phone, { key: "merged", text: "merged" }]);
  await show([{ key: "a", text: "a" }, { key: "m0", text: "m0" }, { key: "web", text: "web" }, phone, phone, { key: "merged", text: "merged" }]);
  expect(host.querySelector("[role=list]")).not.toBeNull();
});
