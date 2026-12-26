// @vitest-environment happy-dom
// The list of bots under a finger: on a tablet held upright it and the panel take turns, so a panel that leaves it no
// room never folds it for good; held sideways the panel's width decides, as in any window.
import { act, useLayoutEffect } from "react";
import { expect, it, vi } from "vitest";
import { TOUCH } from "../../ui/lib/touch";
import { domRoot } from "../dom.test-util";
import { NARROW_PX, useSidebar, useSidebarBeside } from "./sidebarState";


let touch = true;
let narrow = true;
let turned: Set<() => void>;
let shown: ReturnType<typeof useSidebarBeside>;

function Beside({ noRoom }: { noRoom: boolean }) {
  const beside = useSidebarBeside(useSidebar(), noRoom);
  useLayoutEffect(() => {
    shown = beside;
  });
  return null;
}
const dom = domRoot({
  before: () => {
    touch = true;
    narrow = true;
    turned = new Set();
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        return query === TOUCH ? touch : query === `(max-width: ${String(NARROW_PX - 1)}px)` && narrow;
      },
      addEventListener: (_: string, change: () => void) => turned.add(change),
      removeEventListener: (_: string, change: () => void) => turned.delete(change),
    }));
  },
  after: () => {
    vi.unstubAllGlobals();
  },
});
const render = (noRoom: boolean) => act(() => dom.root.render(<Beside noRoom={noRoom} />));
const turn = (upright: boolean) =>
  act(() => {
    narrow = upright;
    for (const each of turned) each();
  });

it("starts shown on an upright tablet, takes turns with the panel, and is back as the panel closes", () => {
  render(false);
  expect(shown).toMatchObject({ hidden: false, alone: true });
  render(true);
  expect(shown).toMatchObject({ hidden: false, alone: true });
  render(false);
  expect(shown).toMatchObject({ hidden: false, alone: true });
});

it("folds for a page that leaves it no room once the tablet is turned sideways, and shows again upright", () => {
  render(false);
  turn(false);
  expect(shown).toMatchObject({ hidden: false, alone: false });
  render(true);
  expect(shown.hidden).toBe(true);
  act(() => shown.toggle());
  expect(shown.hidden).toBe(false);
  turn(true);
  expect(shown).toMatchObject({ hidden: false, alone: true });
});

it("starts folded in a narrow window with a pointer", () => {
  touch = false;
  render(false);
  expect(shown).toMatchObject({ hidden: true, alone: false });
});
