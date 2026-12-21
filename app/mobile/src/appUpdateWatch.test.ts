// Regression test for deferred resume update checks: away time must be measured at foreground return, not after the
// defer timer, so a stay just under AWAY_MS never triggers an unexpected mid-session reload.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AWAY_MS } from "./appUpdate";

const listeners = new Set<(state: string) => void>();
const appState = {
  currentState: "active",
  addEventListener: (_event: string, fn: (state: string) => void) => {
    listeners.add(fn);
    return { remove: () => void listeners.delete(fn) };
  },
};

const updates = {
  isEnabled: true,
  latestContext: { isUpdatePending: true },
  checkForUpdateAsync: vi.fn(async () => ({ isAvailable: false })),
  fetchUpdateAsync: vi.fn(async () => ({ isNew: false })),
  reloadAsync: vi.fn(async () => undefined),
};

vi.mock("react-native", () => ({ AppState: appState }));
vi.mock("expo-updates", () => updates);

const emitState = (next: string) => {
  appState.currentState = next;
  for (const fn of [...listeners]) fn(next);
};

describe("watchUpdates", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    appState.currentState = "active";
    listeners.clear();
    updates.isEnabled = true;
    updates.latestContext = { isUpdatePending: true };
    updates.checkForUpdateAsync.mockClear();
    updates.fetchUpdateAsync.mockClear();
    updates.reloadAsync.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("never reloads after the defer delay when the app was away for less than AWAY_MS", async () => {
    const { watchUpdates } = await import("./appUpdateWatch");
    const stop = watchUpdates();
    try {
      emitState("background");
      vi.advanceTimersByTime(AWAY_MS - 1_000);
      emitState("active");
      // Defer timer (2_500ms) pushes total wall time past AWAY_MS, but away time was AWAY_MS - 1_000.
      await vi.advanceTimersByTimeAsync(3_000);
      expect(updates.reloadAsync).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("reloads immediately when returning with a pending update after at least AWAY_MS away", async () => {
    const { watchUpdates } = await import("./appUpdateWatch");
    const stop = watchUpdates();
    try {
      emitState("background");
      vi.advanceTimersByTime(AWAY_MS);
      emitState("active");
      await vi.advanceTimersByTimeAsync(0);
      expect(updates.reloadAsync).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });
});
