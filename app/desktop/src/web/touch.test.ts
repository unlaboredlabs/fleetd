// What a finger and an on-screen keyboard change in the web app, as arithmetic; scripts/web-touch-check.ts opens it in
// Safari's engine at an iPhone's and an iPad's size.
import { afterEach, describe, expect, it, vi } from "vitest";
import { pointerHover } from "../../scripts/touchHover";
import { composerSendOn } from "../renderer/screens/chat/composerModel";
import { resized, sidebarHidden } from "../renderer/screens/shell/sidebarState";
import { PHONE, TOUCH } from "../renderer/ui/lib/touch";
import { sideX } from "../renderer/ui/primitives/ContextMenuPanel";
import { above, covered } from "./touch";

describe("the keyboard", () => {
  it("covers what shows less than the page is laid out for, and nothing while pinched larger", () => {
    expect(covered(714, { height: 384, scale: 1 })).toBe(330);
    expect(covered(714, { height: 714.4, scale: 1 })).toBe(0);
    expect(covered(714, { height: 357, scale: 2 })).toBe(0);
  });

  it("keeps the least height Safari gave while it is open, and starts over when the screen turns", () => {
    const first = above(null, { width: 402, height: 384 });
    const second = above(first, { width: 402, height: 484 });
    expect(second.height).toBe(384);
    expect(above(second, { width: 402, height: 340 }).height).toBe(340);
    expect(above(second, { width: 750, height: 120 }).height).toBe(120);
    expect(above({ width: 750, height: 120 }, { width: 402, height: 384 }).height).toBe(384);
  });
});

describe("Return", () => {
  afterEach(() => vi.unstubAllGlobals());
  const RETURN = { key: "Enter", shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, isComposing: false };
  const browser = (matching: readonly string[], keyboard = false) => {
    vi.stubGlobal("window", { matchMedia: (query: string) => ({ matches: matching.includes(query) }) });
    vi.stubGlobal("document", { documentElement: { hasAttribute: () => keyboard } });
  };

  it("sends at a computer, in a narrow window too, and with an iPad's own keyboard", () => {
    browser([]);
    expect(composerSendOn(RETURN, false)).toBe("chat");
    browser([PHONE]);
    expect(composerSendOn(RETURN, false)).toBe("chat");
    browser([TOUCH]);
    expect(composerSendOn(RETURN, false)).toBe("chat");
  });

  it("is a new line on a phone and on an iPad's on-screen keyboard, where the button sends", () => {
    browser([PHONE, TOUCH]);
    expect(composerSendOn(RETURN, false)).toBeUndefined();
    browser([TOUCH], true);
    expect(composerSendOn(RETURN, false)).toBeUndefined();
    expect(composerSendOn({ ...RETURN, metaKey: true }, true)).toBe("now");
  });
});

it("a tablet turned upright keeps the list, a computer's window made narrow hides it", () => {
  const wide = { narrow: false, hiddenWide: false, shownNarrow: false };
  expect(sidebarHidden(resized(wide, true, true))).toBe(false);
  expect(sidebarHidden(resized(wide, true))).toBe(true);
});

it("a hover's look is a pointer's alone, at the weight it had", () => {
  expect(pointerHover(".a:hover > .b")).toBe(".a:hover:where(html:not([data-touch]) *) > .b");
  expect(pointerHover(".a:focus, .hover")).toBe(".a:focus, .hover");
  expect(pointerHover("::-webkit-scrollbar-thumb:hover")).toBe("::-webkit-scrollbar-thumb:hover");
});

it("a menu held open mid-phone keeps to a side with room for it, and opens at the press anywhere else", () => {
  expect([20, 180, 220, 390].map((x) => sideX(x, 400, true))).toEqual([20, 100, 300, 390]);
  expect(sideX(200, 400, false)).toBe(200);
});
