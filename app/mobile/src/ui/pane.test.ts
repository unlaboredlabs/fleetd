import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { afterEach, expect, test, vi } from "vitest";

const state = {
  window: { width: 951, height: 669, scale: 3, fontScale: 1 },
  dimListeners: [] as Array<(e: { window: { width: number; height: number; scale: number; fontScale: number } }) => void>,
  appListeners: [] as Array<(next: string) => void>,
};

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Dimensions: {
    get: () => state.window,
    addEventListener: (_event: string, fn: (e: { window: { width: number; height: number; scale: number; fontScale: number } }) => void) => {
      state.dimListeners.push(fn);
      return { remove: () => undefined };
    },
  },
  AppState: {
    addEventListener: (_event: string, fn: (next: string) => void) => {
      state.appListeners.push(fn);
      return { remove: () => undefined };
    },
  },
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

afterEach(() => {
  vi.resetModules();
  state.window = { width: 951, height: 669, scale: 3, fontScale: 1 };
  state.dimListeners = [];
  state.appListeners = [];
});

test("useWindowWidth picks up a fold that happened before the first subscriber mounted", async () => {
  // Module loads while the iPhone Duo is unfolded (951 pt), e.g. on the pairing screen.
  const { useWindowWidth } = await import("./pane");
  // Duo folds closed (466 pt) before any component using useWindowWidth mounts.
  state.window = { width: 466, height: 678, scale: 3, fontScale: 1 };

  let seen = 0;
  function Probe() {
    seen = useWindowWidth();
    return null;
  }
  act(() => {
    create(createElement(Probe));
  });
  expect(seen).toBe(466);
});

test("useWindowWidth resyncs if the window folded while the app was backgrounded", async () => {
  const { useWindowWidth } = await import("./pane");
  let seen = 0;
  function Probe() {
    seen = useWindowWidth();
    return null;
  }
  act(() => {
    create(createElement(Probe));
  });
  expect(seen).toBe(951);

  // Fold happens while backgrounded without delivering a Dimensions change event.
  state.window = { width: 466, height: 678, scale: 3, fontScale: 1 };
  act(() => {
    for (const fn of state.appListeners) fn("active");
  });
  expect(seen).toBe(466);
});
