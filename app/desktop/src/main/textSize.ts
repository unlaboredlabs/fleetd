// The View menu's Zoom In, Zoom Out and Actual Size (⌘+, ⌘− and ⌘0): the size of everything in the app's windows, its
// text first. Chromium keeps the size with the app's other data, one for every window of the app's page, and has it on
// at the next launch; this steps it and keeps what is the window's own in step: how narrow it goes and where the
// traffic lights stand. No electron import, so it is unit-tested with fake windows.
import { TOP_BAR, TRAFFIC_LIGHTS } from "../shared/frame";

/** From where the traffic lights still clear the top row's first button, to where a window still fits a laptop's screen. */
export const TEXT_SIZES = [0.9, 1, 1.1, 1.25, 1.5] as const;

/** The parts of a BrowserWindow this uses. */
export interface SizedWindow {
  readonly webContents: { getZoomFactor(): number; setZoomFactor(factor: number): void };
  getMinimumSize(): number[];
  setMinimumSize(width: number, height: number): void;
  getSize(): number[];
  setSize(width: number, height: number): void;
  getWindowButtonPosition(): { x: number; y: number } | null;
  setWindowButtonPosition(at: { x: number; y: number }): void;
}

/** The size a step away from `now`, or the plain one for 0; the last one either way stays. */
export const stepped = (now: number, step: -1 | 0 | 1): number => {
  if (step === 0) return 1;
  // The nearest, as Chromium gives 1.1 back as 1.0999999999999999.
  const at = TEXT_SIZES.reduce((best, size, i) => (Math.abs(size - now) < Math.abs((TEXT_SIZES[best] ?? 1) - now) ? i : best), 0);
  return TEXT_SIZES[Math.min(Math.max(at + step, 0), TEXT_SIZES.length - 1)] ?? 1;
};

const narrowest = new WeakMap<SizedWindow, number>();

/**
 * Fits `win` to the size its page is at: never so narrow that the page would take the phone's layout, as at the plain
 * size, and on a Mac the traffic lights in the middle of the top row, which grows with the page.
 */
export const fitWindow = (win: SizedWindow, mac: boolean): void => {
  const size = win.webContents.getZoomFactor();
  const [minWidth = 0, minHeight = 0] = win.getMinimumSize();
  const plain = narrowest.get(win) ?? minWidth;
  narrowest.set(win, plain);
  const least = Math.round(plain * size);
  if (least !== minWidth) win.setMinimumSize(least, minHeight);
  const [width = 0, height = 0] = win.getSize();
  if (width < least) win.setSize(least, height);
  if (mac && win.getWindowButtonPosition() !== null) win.setWindowButtonPosition({ x: TRAFFIC_LIGHTS.x, y: Math.round(TRAFFIC_LIGHTS.y + (TOP_BAR * (size - 1)) / 2) });
};

/** One step of the size, for every window. */
export const stepTextSize = (windows: readonly SizedWindow[], step: -1 | 0 | 1, mac: boolean): void => {
  const first = windows[0];
  if (first === undefined) return;
  const size = stepped(first.webContents.getZoomFactor(), step);
  for (const win of windows) win.webContents.setZoomFactor(size);
  for (const win of windows) fitWindow(win, mac);
};
