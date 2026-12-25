import { expect, it } from "vitest";
import { TRAFFIC_LIGHTS } from "../shared/frame";
import { fitWindow, stepped, stepTextSize, type SizedWindow } from "./textSize";

/** A window whose page is at `size`; Chromium gives one size to every window of the app's page. */
const windows = (...widths: number[]) => {
  let size = 1;
  return widths.map((width) => {
    const w = { min: [720, 600], now: [width, 600], lights: { x: TRAFFIC_LIGHTS.x, y: TRAFFIC_LIGHTS.y } as { x: number; y: number } };
    const win: SizedWindow = {
      webContents: { getZoomFactor: () => size, setZoomFactor: (to) => void (size = to) },
      getMinimumSize: () => w.min,
      setMinimumSize: (a, b) => void (w.min = [a, b]),
      getSize: () => w.now,
      setSize: (a, b) => void (w.now = [a, b]),
      getWindowButtonPosition: () => w.lights,
      setWindowButtonPosition: (at) => void (w.lights = at),
    };
    return { win, w, size: () => size };
  });
};

it("steps the size up and down to its ends, and back to the plain one", () => {
  expect([stepped(1, 1), stepped(1.0999999999999999, 1), stepped(1.5, 1), stepped(1, -1), stepped(0.9, -1), stepped(1.25, 0)]).toEqual([1.1, 1.25, 1.5, 0.9, 0.9, 1]);
});

it("gives every window the size, and keeps each wide enough for the desktop's layout with its lights in the top row", () => {
  const [a, b] = windows(720, 1400);
  if (a === undefined || b === undefined) throw new Error("no windows");
  for (let i = 0; i < 2; i++) stepTextSize([a.win, b.win], 1, true);
  expect(a.size()).toBe(1.25);
  // 720 wide at 1.25 would leave the page 576 px: a phone's.
  expect([a.w.min[0], a.w.now[0], b.w.now[0]]).toEqual([900, 900, 1400]);
  expect(a.w.lights).toEqual({ x: TRAFFIC_LIGHTS.x, y: 22 });
  stepTextSize([a.win, b.win], 0, true);
  expect([a.w.min[0], a.w.now[0], a.w.lights]).toEqual([720, 900, { ...TRAFFIC_LIGHTS }]);
});

it("fits a window opened again at the size kept from last time", () => {
  const [a] = windows(720);
  if (a === undefined) throw new Error("no window");
  a.win.webContents.setZoomFactor(1.5);
  fitWindow(a.win, false);
  fitWindow(a.win, false);
  expect([a.w.min[0], a.w.now[0]]).toEqual([1080, 1080]);
  expect(a.w.lights).toEqual({ ...TRAFFIC_LIGHTS });
});
