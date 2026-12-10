// @vitest-environment happy-dom
// Truncate keeps the text element permanently mounted so arming a tooltip on Tab focus or opening/closing its
// popover never swaps the DOM node or drops keyboard focus to document.body.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../primitives/Tooltip";
import { Truncate } from "./Truncate";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const resizeObservers: Array<{ cb: ResizeObserverCallback; targets: Set<Element> }> = [];
const OrigResizeObserver = globalThis.ResizeObserver;

function stubCut(el: HTMLElement, cut: boolean) {
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: cut ? 500 : 100 });
  Object.defineProperty(el, "clientWidth", { configurable: true, value: 100 });
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: 20 });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: 20 });
}

function fireResize() {
  for (const { cb, targets } of resizeObservers) {
    const entries = [...targets].map((target) => ({ target }) as ResizeObserverEntry);
    if (entries.length > 0) cb(entries, {} as ResizeObserver);
  }
}

beforeAll(() => {
  globalThis.ResizeObserver = class FakeResizeObserver {
    private readonly record: { cb: ResizeObserverCallback; targets: Set<Element> };
    constructor(cb: ResizeObserverCallback) {
      this.record = { cb, targets: new Set() };
      resizeObservers.push(this.record);
    }
    observe(target: Element) {
      this.record.targets.add(target);
    }
    unobserve(target: Element) {
      this.record.targets.delete(target);
    }
    disconnect() {
      this.record.targets.clear();
    }
  };
});

afterAll(() => {
  globalThis.ResizeObserver = OrigResizeObserver;
});

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Truncate", () => {
  it("keeps focus and the same DOM node on a cut text when tabbed to, and opens/closes its popover cleanly", async () => {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <Truncate>A very long pull request title that overflows its cell</Truncate>
        </TooltipProvider>,
      );
      await Promise.resolve();
    });

    const el = host.querySelector<HTMLElement>("[data-text=truncate]");
    if (el === null) throw new Error("missing truncate element");
    stubCut(el, true);

    await act(async () => {
      fireResize();
      await Promise.resolve();
    });
    expect(el.tabIndex).toBe(0);
    expect(host.querySelector("[data-text=truncate]")).toBe(el);

    await act(async () => {
      el.focus();
      await Promise.resolve();
    });
    expect(host.querySelector("[data-text=truncate]")).toBe(el);
    expect(document.activeElement).toBe(el);
    expect(document.body.querySelector("[role=tooltip]")?.textContent).toContain("A very long pull request title");

    // Pressing Enter while focused opens the popover with the full text and Copy button.
    await act(async () => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(host.querySelector("[data-text=truncate]")).toBe(el);
    expect(document.body.querySelector("[data-text=wrap]")?.textContent).toContain("A very long pull request title");

    // Closing the popover with Escape keeps the exact same DOM node and returns keyboard focus to it.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.querySelector("[data-text=wrap]")).toBeNull();
    expect(host.querySelector("[data-text=truncate]")).toBe(el);
    expect(document.activeElement).toBe(el);
  });

  it("defers measuring expand='none' until pointer enter and shows its tooltip without remounting", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(
        <TooltipProvider>
          <Truncate expand="none">Long sidebar label that does not fit</Truncate>
        </TooltipProvider>,
      );
      await Promise.resolve();
    });

    const el = host.querySelector<HTMLElement>("[data-text=truncate]");
    if (el === null) throw new Error("missing truncate element");
    // No ResizeObserver targets registered eagerly for expand="none".
    expect(resizeObservers.reduce((n, r) => n + r.targets.size, 0)).toBe(0);
    expect(el.getAttribute("tabindex")).toBeNull();

    stubCut(el, true);
    await act(async () => {
      el.dispatchEvent(new PointerEvent("pointerover", { pointerType: "mouse", bubbles: true }));
      vi.advanceTimersByTime(600);
      await Promise.resolve();
    });
    expect(host.querySelector("[data-text=truncate]")).toBe(el);
    expect(document.body.querySelector("[role=tooltip]")?.textContent).toContain("Long sidebar label");

    await act(async () => {
      el.dispatchEvent(new PointerEvent("pointerout", { pointerType: "mouse", bubbles: true }));
      await Promise.resolve();
    });
    expect(document.body.querySelector("[role=tooltip]")).toBeNull();
    expect(host.querySelector("[data-text=truncate]")).toBe(el);
  });
});
