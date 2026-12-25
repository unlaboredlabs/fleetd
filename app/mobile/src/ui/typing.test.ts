import { expect, it, vi } from "vitest";
import { oneWait } from "./typing";

it("scrolls to a card typed in once: the keyboard's wait takes the tap's place, and leaving the field ends it", () => {
  vi.useFakeTimers();
  try {
    const show = vi.fn();
    const wait = oneWait();
    wait.after(400, show);
    vi.advanceTimersByTime(250);
    wait.after(100, show);
    vi.advanceTimersByTime(1000);
    expect(show).toHaveBeenCalledTimes(1);
    wait.after(400, show);
    wait.clear();
    vi.advanceTimersByTime(1000);
    expect(show).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
