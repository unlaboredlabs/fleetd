// The sidebar's swipe between hubs, as a gesture: one axis a gesture, a scroll never a swipe and never swallowed, a
// glide never moving the list, the next touch a new gesture at once; where a touch begins told by the platform (Chromium
// on a Mac: its first event the only cancelable one) or by the deltas alone (Linux, Safari, Firefox), on the same Mac
// trackpad sequences. And the spring that settles it never passing its target.
import { describe, expect, it } from "vitest";
import { IDLE, wheel, type Gesture, type Step } from "./hubSwipe";
import { FINGERS, fingers, MOMENTUM, momentum, scrollDown, swipe, swipeFingers, type Scroll } from "./hubSwipe.samples";

/**
 * Plays the wheel events a page gets of a trackpad's scrolls through a gesture from rest: with `touches`, each saying
 * whether it begins a touch, as Chromium on a Mac does (the fingers' began), and with `lifts` whether it is the glide's
 * too (WheelEvent.momentum). Each one's step, in order.
 */
const play = (scrolls: readonly Scroll[], touches: boolean, from: Gesture = IDLE, pause = 16, lifts = false) => {
  let g = from;
  // On from the gesture given, `pause` ms after its last event.
  let t = Number.isFinite(from.at) ? from.at + pause : 1000;
  const steps: Step[] = [];
  let releases = 0;
  for (const s of scrolls) {
    if (s.dx !== 0 || s.dy !== 0) {
      const step = wheel(g, { dx: s.dx, dy: s.dy, at: t, ...(touches ? { began: s.phase === FINGERS.began } : {}), ...(lifts ? { momentum: s.momentum !== MOMENTUM.none } : {}) });
      g = step.g;
      steps.push(step);
      if (step.release) releases++;
    }
    t += s.wait;
  }
  return { g, steps, releases, claimed: steps.filter((s) => s.claim).length };
};

describe.each([
  ["the platform's word on where a touch begins", true],
  ["the deltas alone", false],
])("wheel, told by %s", (_, touches) => {
  it("takes a swipe as one: it lets go once, and its glide is swallowed", () => {
    const { g, steps, releases } = play(swipe(1), touches);
    expect(releases).toBe(1);
    expect(g.phase).toBe("glide");
    expect(g.swiped).toBe(true);
    // From the event that picks the axis on, every one is the swipe's, its glide's included.
    const first = steps.findIndex((s) => s.claim);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(4);
    expect(steps.slice(first).every((s) => s.claim)).toBe(true);
  });

  it("never lets a glide go a second time, however long", () => {
    // A flick's glide, long and strong: two seconds of it.
    const flick = play([...swipeFingers(1), ...momentum([30, 0], { decay: 0.97 })], touches);
    expect(flick.releases).toBe(1);
    expect(flick.steps.length).toBeGreaterThan(100);
  });

  it("never takes a scroll up or down the list, or across it, for a swipe, and never swallows it", () => {
    const diagonal = [...fingers([[2, 2], [5, 4], [9, 8], [12, 11], [10, 10], [6, 6]]), ...momentum([5, 5])];
    for (const scroll of [scrollDown(), diagonal]) {
      const { claimed, releases } = play(scroll, touches);
      expect(claimed).toBe(0);
      expect(releases).toBe(0);
    }
  });
});

describe("wheel, told by the platform where a touch begins and where its fingers lift (W813)", () => {
  const mac = (scrolls: readonly Scroll[], from: Gesture = IDLE, pause = 16) => play(scrolls, true, from, pause, true);

  it("goes on to the next touch at once, and one touch never lets go twice", () => {
    const first = mac(swipe(1, 8));
    const back = mac(swipe(-1), first.g);
    expect(first.releases + back.releases).toBe(2);
    expect(Math.sign(back.g.x)).toBe(-1);
    expect(mac([...swipeFingers(1), ...momentum([30, 0], { decay: 0.97 })]).releases).toBe(1);
  });
});
