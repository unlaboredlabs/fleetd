import { describe, expect, it } from "vitest";
import type { BrowserInput, BrowserSession } from "./desktop";
import {
  cardOf,
  characters,
  chatScreens,
  KeyField,
  pixelsPerPoint,
  toFrame,
} from "./screen";



// A phone's 390 × 600 box showing a 1280 × 800 page: it fits the width, 0.3046875 points a pixel, 243.75 points tall.
const box = { width: 390, height: 600 };
const frame = { width: 1280, height: 800 };
const rest = { zoom: 1, x: 0, y: 0 };

describe("where a touch lands on the page", () => {
  it("is the frame's own pixel under the finger, through the zoom and the pan", () => {
    expect(toFrame({ x: 195, y: 300 }, box, frame, rest)).toEqual({ x: 640, y: 400 });
    expect(toFrame({ x: 0, y: 300 - 243.75 / 2 }, box, frame, rest)).toEqual({ x: 0, y: 0 });
    // Zoomed in twice about the centre and moved right by 100 points: the centre of the box is 164 pixels left of the page's.
    expect(toFrame({ x: 195, y: 300 }, box, frame, { zoom: 2, x: 100, y: 0 })).toEqual({ x: 476, y: 400 });
    // The bars above and below the page aren't on it.
    expect(toFrame({ x: 195, y: 10 }, box, frame, rest)).toBeNull();
    expect(pixelsPerPoint(box, frame, { zoom: 2, x: 0, y: 0 })).toBeCloseTo(1280 / 390 / 2);
  });
});



describe("typing on the page", () => {
  // The page's text field: text goes in at its end, a delete takes the character before it.
  const page = (inputs: readonly BrowserInput[], text = ""): string => {
    for (const i of inputs) {
      if (i.kind === "text") text += i.text;
      else if (i.kind === "key" && i.key === "Backspace" && i.action === "down") text = characters(text).slice(0, -1).join("");
    }
    return text;
  };
  // The keyboard into the hidden field as iOS does it: each key press, then the field's whole text after it.
  const type = (field: KeyField, steps: readonly (readonly [key: string, text: string])[]): BrowserInput[] =>
    steps.flatMap(([key, text]) => [...field.pressed(key), ...field.changed(text)]);

  it("sends a word typed one key at a time once, not each key with all before it", () => {
    const field = new KeyField();
    const sent = type(field, [["h", "h"], ["e", "he"], ["l", "hel"], ["l", "hell"], ["o", "hello"]]);
    expect(sent).toEqual(["h", "e", "l", "l", "o"].map((text) => ({ kind: "text", text })));
    expect(page(sent)).toBe("hello");
  });
});

describe("a screen's card in its chat", () => {
  const screen = (more: Partial<BrowserSession>): BrowserSession => ({
    sessionId: "s1",
    projectRef: { machineId: "devbox", projectId: "grokdemo" },
    threadId: "t1",
    purpose: "sign in",
    state: "live",
    control: "agent",
    startedAt: "2026-12-08T09:00:00.000Z",
    ...more,
  });

  it("stays, with Ask Again and no Take Over, for one that ended before the person took it over, until they ask again", () => {
    const asked = { reason: "a captcha", at: "2026-12-08T09:05:00.000Z" };
    const gone = screen({ state: "lost", asked, endedAsking: { at: "2026-12-08T09:10:00.000Z" } });
    expect(chatScreens([gone])).toEqual([{ id: "s1", at: asked.at }]);
    expect(cardOf(gone)).toMatchObject({ ended: true, endedAsking: { askedAgain: false } });
    expect(cardOf(gone).reason).toBeUndefined();

    const again = screen({ state: "lost", asked, endedAsking: { at: "2026-12-08T09:10:00.000Z", askedAgain: "2026-12-08T09:11:00.000Z" } });
    expect(chatScreens([again])).toEqual([]);
    // One that ended otherwise has no card, as before.
    expect(chatScreens([screen({ state: "ended", asked })])).toEqual([]);
  });
});
