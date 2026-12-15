// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { VirtualList } from "./VirtualList";

// happy-dom has no layout. The scroller is 100 px tall; a row is 60 px when its text says "tall", else 20 px.
const heightOf = (el: Element) => {
  if (el.getAttribute("role") === "list") return 100;
  if (el instanceof HTMLElement && el.dataset["index"] !== undefined) return el.textContent.includes("tall") ? 60 : 20;
  return 0;
};
const proto = HTMLElement.prototype;
const realRect = proto.getBoundingClientRect.bind(proto);
let rectSpy: MockInstance;
beforeEach(() => {
  rectSpy = vi.spyOn(proto, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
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

it.each(["temporary width", "stale height on restore"])("keeps the newest message in view across a delivery change: %s", async (scenario) => {
  let wrapped = false;
  const heights = new Map<string | number, number>();
  const history = Array.from({ length: 40 }, (_, index) => `message ${String(index)}`);
  rectSpy.mockImplementation(function (this: HTMLElement) {
    const width = wrapped && scenario === "temporary width" ? 349 : 819;
    const viewport = this.parentElement?.parentElement;
    if (viewport?.getAttribute("role") === "list") {
      const top = parseFloat(this.style.transform.slice("translateY(".length)) - viewport.scrollTop;
      const height = Array.from(this.children).reduce((sum, row) => sum + row.getBoundingClientRect().height, 0);
      return new DOMRect(0, top, width, height);
    }
    const height = wrapped && this.textContent.startsWith("question") ? 220 : heightOf(this);
    return new DOMRect(0, 0, width, height);
  });
  vi.spyOn(proto, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.getBoundingClientRect().width;
  });
  vi.spyOn(proto, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return parseFloat((this.firstElementChild as HTMLElement).style.height);
  });
  const render = (delivery: string) => act(() => {
    root.render(
      <VirtualList
        items={[...history, `question (${delivery})`, "thinking"]}
        getKey={(_, index) => index}
        heights={heights}
        estimateSize={20}
        startAtEnd
        followOutput
        renderItem={(text) => <span>{text}</span>}
      />,
    );
  });
  render("queued");
  const scroller = host.querySelector<HTMLElement>("[role=list]");
  const sheet = scroller?.firstElementChild?.firstElementChild;
  if (!scroller || !sheet) throw new Error("Missing conversation");
  const bottom = (history.length + 2) * 20;
  expect(scroller.scrollTop + scroller.clientHeight).toBe(bottom);
  wrapped = true;
  render("sent");
  expect(sheet.getBoundingClientRect().width).toBe(scenario === "temporary width" ? 349 : 819);
  wrapped = false;
  render("sent");
  if (scenario === "stale height on restore") {
    expect(sheet.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(sheet.getBoundingClientRect().bottom).toBeLessThan(scroller.getBoundingClientRect().top);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise(requestAnimationFrame);
    });
  }
  expect(scroller.textContent).toContain("question (sent)");
  expect(sheet.getBoundingClientRect().width).toBe(819);
  expect(sheet.getBoundingClientRect().bottom).toBe(scroller.getBoundingClientRect().bottom);
  expect(scroller.scrollHeight).toBe(bottom);
  expect(scroller.scrollTop + scroller.clientHeight).toBe(bottom);
});
