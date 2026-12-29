// The sidebar folds before the chat gets narrow: a wide panel beside it, as a narrow window, and its toggle still shows it.
import { expect, it, vi } from "vitest";
import { crowds, readWidths, shownWidth, widthBounds } from "./panelWidth";
import { besideHidden, besideToggled, crowding, type SidebarState } from "./sidebarState";

const WIDE: SidebarState = { narrow: false, hiddenWide: false, shownNarrow: false };

it("folds the list of bots for a page opened at 1280, not for the panel's lists, nor in a wide window", () => {
  expect(crowds(null, "wide", 1280, 256)).toBe(true);
  expect(crowds(null, "normal", 1280, 256)).toBe(false);
  expect(crowds(null, "normal", 1000, 256)).toBe(false);
  expect(crowds(null, "wide", 1920, 256)).toBe(false);
  // A panel dragged wide takes the list's room, too.
  expect(crowds(700, "normal", 1280, 256)).toBe(true);
});

it("comes back as the page closes, and shows beside it when asked", () => {
  expect(besideHidden(WIDE, true)).toBe(true);
  expect(besideHidden(WIDE, false)).toBe(false);
  const asked = besideToggled(WIDE, true);
  expect(besideHidden(asked, true)).toBe(false);
  // The page closes, and the next one folds it again.
  const closed = crowding(asked, false);
  expect(besideHidden(closed, false)).toBe(false);
  expect(besideHidden(crowding(closed, true), true)).toBe(true);
});

it("leaves a sidebar you hid hidden, and one you showed in a narrow window shown once the panel goes", () => {
  expect(besideHidden({ ...WIDE, hiddenWide: true }, false)).toBe(true);
  const shown = { ...WIDE, narrow: true, shownNarrow: true };
  expect(besideHidden(crowding(shown, false), false)).toBe(false);
  expect(besideHidden(crowding(shown, true), true)).toBe(true);
});

it("halves half a laptop screen between a page and the chat, however wide the page was set", () => {
  expect(640 - shownWidth(null, widthBounds("wide", 640, 0))).toBe(320);
  expect(640 - shownWidth(900, widthBounds("wide", 640, 0))).toBe(320);
  // With room for both, a page keeps its own least width.
  expect(widthBounds("wide", 1000, 0).min).toBe(480);
});

it("opens a simple bot's page at 320 px in any common window, and as wide as you drag it from there", () => {
  for (const px of [1024, 1280, 1400, 1920, 2560]) expect(shownWidth(null, widthBounds("simple", px, 256))).toBe(320);
  const bounds = widthBounds("simple", 1400, 256);
  expect(shownWidth(440, bounds)).toBe(440);
  expect(shownWidth(9_000, bounds)).toBe(560);
  // Any other bot's panel follows the window, as it did.
  expect([1024, 1400, 1920].map((px) => shownWidth(null, widthBounds("normal", px, 256)))).toEqual([320, 420, 520]);
});

it("keeps a simple bot's width apart from the others', and reads what an earlier version saved", () => {
  vi.stubGlobal("window", { localStorage: { getItem: () => '{"normal":500,"wide":900}' } });
  expect(readWidths()).toEqual({ simple: null, normal: 500, wide: 900 });
  vi.stubGlobal("window", { localStorage: { getItem: () => '{"simple":360,"normal":500,"wide":null}' } });
  expect(readWidths()).toEqual({ simple: 360, normal: 500, wide: null });
  vi.unstubAllGlobals();
});
