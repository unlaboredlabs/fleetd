// @vitest-environment happy-dom
// The agents pill's mark (PixelStrip.tsx AgentMark) on the state glyph's cells and the app's one beat.
import { act, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { CELLS, GRAIN_BEATS, markOn } from "../../../shared/glyph";
import { BEAT_MS } from "../../ui/lib/beat";
import { domRoot } from "../dom.test-util";
import { Fleet } from "../chat/Island";
import { AgentMark, ScreenMark, markOpacity, screenOpacity } from "./PixelStrip";
import { stripOf } from "./strip";

const beats = Array.from({ length: GRAIN_BEATS }, (_, b) => b);
const litCells = (state: "working" | "waiting", beat: number, phase = 0) => CELLS.filter((c) => markOn(state, phase, c, beat));
const frames = new WeakMap<HTMLCanvasElement, number[]>();
const litIn = (mark: Element | null) => {
  const canvas = mark?.querySelector("canvas");
  return canvas ? frames.get(canvas) : undefined;
};

const dom = domRoot({
  before: () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      const ctx = {
        globalAlpha: 1,
        clearRect: () => frames.set(this, []),
        fillRect: () => frames.get(this)?.push(ctx.globalAlpha),
      };
      return ctx as unknown as CanvasRenderingContext2D;
    });
  },
  after: () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  },
});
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

it("eases the sweep and the dip continuously across every beat, including the wrap", () => {
  for (const state of ["working", "waiting"] as const) {
    for (const b of beats) {
      for (const i of CELLS) {
        if (state === "waiting" && i % 3 === 1) continue;
        expect(markOpacity(state, 0, i, b, 1)).toBeCloseTo(markOpacity(state, 0, i, b + 1, 0));
      }
    }
  }
  expect(beats.slice(0, 6).map((b) => Number(markOpacity("working", 0, 6, b, 0.5).toFixed(3)))).toEqual([0.59, 1, 0.795, 0.385, 0.18, 0.18]);
  expect(beats.slice(0, 3).map((b) => markOpacity("waiting", 0, 0, b, 0.5))).toEqual([0.9, 0.9, 1]);
});

it("draws the fade on one surface without restyling cells between or on beats", () => {
  render(<AgentMark state="working" />);
  const mark = dom.host.querySelector("[data-mark]");
  const before = litIn(mark);
  const html = mark?.innerHTML;
  act(() => void vi.advanceTimersByTime(BEAT_MS / 2));
  expect(litIn(mark)).toHaveLength(9);
  expect(litIn(mark)).not.toEqual(before);
  act(() => void vi.advanceTimersByTime(BEAT_MS));
  expect(mark?.innerHTML).toBe(html);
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

it("shows one total and keeps the working mark still only while all agents wait", () => {
  const agent = (laneId: string, status: "working" | "idle" | "waiting") => ({ laneId, title: laneId, role: "implementer", status }) as const;
  const waiting = [agent("b", "idle"), agent("c", "waiting")];
  const mark = () => dom.host.querySelector('[data-mark="working"]');
  render(<Fleet strip={stripOf([agent("a", "working"), ...waiting])} />);
  expect(dom.host.textContent).toBe("3 agents");
  expect(dom.host.querySelectorAll("[data-mark]")).toHaveLength(1);
  const first = mark();
  expect(litIn(first)).toHaveLength(9);

  render(<Fleet strip={stripOf([agent("a", "idle"), ...waiting])} />);
  expect(dom.host.textContent).toBe("3 agents");
  expect(mark()).toBe(first);
  expect(first?.querySelector("canvas")).toBeNull();

  render(<Fleet strip={stripOf([agent("a", "working")])} />);
  expect(dom.host.textContent).toBe("1 agent");
  expect(mark()).toBe(first);
  expect(litIn(first)).toHaveLength(9);
});

it("stops an in-flight fade while covered, then rejoins the beat", async () => {
  render(<AgentMark state="working" />);
  dom.host.setAttribute("inert", "");
  const mark = dom.host.querySelector("[data-mark]");
  const before = litIn(mark);
  await vi.advanceTimersByTimeAsync(3 * BEAT_MS);
  expect(litIn(mark)).toBe(before);
  dom.host.removeAttribute("inert");
  await vi.advanceTimersByTimeAsync(BEAT_MS);
  expect(litIn(mark)).not.toBe(before);
  expect(litIn(mark)).toHaveLength(9);
});

it("keeps the still mark until a canvas activated in a hidden tab has painted", () => {
  render(<AgentMark state="waiting" idle />);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  render(<AgentMark state="waiting" />);
  const mark = dom.host.querySelector("[data-mark]");
  const canvas = mark?.querySelector("canvas");
  hidden.mockRestore();
  document.dispatchEvent(new Event("visibilitychange"));
  expect(document.documentElement.hasAttribute("data-beat")).toBe(true);
  expect(canvas?.hasAttribute("data-painted")).toBe(false);
  expect(litIn(mark)).toBeUndefined();
  act(() => void vi.advanceTimersByTime(BEAT_MS));
  expect(litIn(mark)).toHaveLength(6);
  expect(canvas?.hasAttribute("data-painted")).toBe(true);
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

it("draws live screens as a held frame with one light crossing its empty picture, resting, and looping without a jump", () => {
  const picture = (beat: number) => [6, 7, 8].map((c) => Number(screenOpacity(c, beat, 1).toFixed(2)));
  expect(beats.slice(0, 12).map(picture)).toEqual([
    [1, 0, 0], [1, 0, 0], [0.5, 1, 0], [0, 1, 0], [0, 0.5, 1], [0, 0, 1], [0, 0, 0.5], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0],
  ]);
  for (const b of beats) {
    for (let c = 0; c < 15; c++) expect(screenOpacity(c, b, 1)).toBeCloseTo(screenOpacity(c, b + 1, 0));
    expect([0, 4, 5, 9, 10, 14].map((c) => screenOpacity(c, b, 0.5))).toEqual(Array.from({ length: 6 }, () => 0.59));
  }
});

it("moves the screen's picture on the beat, and holds still while the window is hidden or motion is reduced", () => {
  render(<ScreenMark />);
  const mark = dom.host.querySelector('[data-mark="screen"]');
  const first = litIn(mark);
  expect(first).toHaveLength(15);
  act(() => void vi.advanceTimersByTime(4 * BEAT_MS));
  expect(litIn(mark)).not.toEqual(first);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  const before = litIn(mark);
  act(() => void vi.advanceTimersByTime(5 * BEAT_MS));
  expect(litIn(mark)).toBe(before);
  hidden.mockRestore();
  render(null);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  render(<ScreenMark />);
  expect(document.documentElement.hasAttribute("data-beat")).toBe(false);
  expect(litIn(dom.host.querySelector('[data-mark="screen"]'))).toBeUndefined();
});
