// @vitest-environment happy-dom
// The agents pill's marks (PixelStrip.tsx AgentMark) on the state glyph's cells and the app's one beat.
import { act, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { CELLS, GRAIN_BEATS, markOn } from "../../../shared/glyph";
import { BEAT_MS } from "../../ui/lib/beat";
import { domRoot } from "../dom.test-util";
import { AgentMark } from "./PixelStrip";

const beats = Array.from({ length: GRAIN_BEATS }, (_, b) => b);
const litCells = (state: "working" | "waiting", beat: number, phase = 0) => CELLS.filter((c) => markOn(state, phase, c, beat));
const litIn = (mark: Element | null) => [...(mark?.children ?? [])].flatMap((c, i) => (c.hasAttribute("data-lit") ? [i] : []));

const dom = domRoot({ before: () => void vi.useFakeTimers(), after: () => void vi.useRealTimers() });
const render = (el: ReactNode) => act(() => dom.root.render(el));

it("sweeps a band of light from the bottom-left cell to the top-right one, never dark, and loops without a jump", () => {
  expect(beats.slice(0, 6).map((b) => litCells("working", b))).toEqual([[6], [3, 6, 7], [0, 3, 4, 7, 8], [0, 1, 4, 5, 8], [1, 2, 5], [2]]);
  for (const b of beats) expect(litCells("working", b)).toEqual(litCells("working", b % 6));
});

it("holds waiting's two bars, dipping one row at a time and resting for most of the loop", () => {
  const bars = [0, 2, 3, 5, 6, 8];
  expect(beats.slice(0, 4).map((b) => litCells("waiting", b))).toEqual([[3, 5, 6, 8], [0, 2, 6, 8], [0, 2, 3, 5], bars]);
  expect(beats.filter((b) => litCells("waiting", b).length === bars.length)).toHaveLength(GRAIN_BEATS - 3);
});

it("keeps its elements and its place in the loop while the count beside it changes, and a mark that mounts joins it", () => {
  const pill = (n: number, second = false) => (
    <span>
      <AgentMark state="working" />
      <b>{n}</b>
      {second ? <AgentMark state="working" /> : null}
    </span>
  );
  render(pill(4));
  const marks = () => dom.host.querySelectorAll('[data-mark="working"]');
  const first = marks()[0] ?? null;
  act(() => void vi.advanceTimersByTime(2 * BEAT_MS));
  const before = litIn(first);
  render(pill(5, true));
  expect(marks()[0]).toBe(first);
  expect(litIn(first)).toEqual(before);
  expect(litIn(marks()[1] ?? null)).toEqual(before);
  act(() => void vi.advanceTimersByTime(BEAT_MS));
  expect(litIn(first)).not.toEqual(before);
});

it("holds still while the window is hidden", () => {
  render(<AgentMark state="working" />);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  const mark = dom.host.querySelector("[data-mark]");
  const before = litIn(mark);
  act(() => void vi.advanceTimersByTime(5 * BEAT_MS));
  expect(litIn(mark)).toEqual(before);
  expect(document.documentElement.dataset["beat"]).toBeUndefined();
  hidden.mockRestore();
});
