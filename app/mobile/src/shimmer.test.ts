import { expect, it } from "vitest";
import { workingLine } from "./desktop";
import { APART, BEAM, EVERY_MS, pass, SPEED, thickness, typed, typing, veil } from "./shimmer";

it("says only what the bot does in the working row, and no time before a long thought", () => {
  expect(workingLine({ phase: "thinking" }, undefined, 0)).toEqual({ words: "Thinking" });
  expect(workingLine({ phase: "working" }, "Editing `index.html`", 0)).toEqual({ words: "Editing `index.html`" });
  expect(workingLine({ phase: "writing", words: 120 }, "Editing `index.html`", 0)).toEqual({ words: "Writing… 120 words" });
});

it("keeps every light on one clock, so new words find it where it is", () => {
  const start = 7 * EVERY_MS;
  const at = pass(54, start + 500);
  expect(at).toEqual({ from: SPEED / 2, to: 54 + BEAM, ms: ((54 + BEAM - SPEED / 2) * 1000) / SPEED, next: EVERY_MS - 500 });
  // Longer words, the same light in the same place, with further to go.
  expect(pass(160, start + 500)).toMatchObject({ from: SPEED / 2, to: 160 + BEAM });
  // A line the next light comes to before the last has left hands over where they meet.
  expect(pass(400, start)).toMatchObject({ from: 0, to: APART });
});

it("rests once the light is past the words", () => {
  expect(pass(54, EVERY_MS - 100)).toEqual({ next: 100 });
  expect(pass(0, 500)).toEqual({ next: EVERY_MS - 500 });
});

it("starts no light while someone types", () => {
  expect(typing(10_000)).toBe(false);
  typed(10_000);
  expect(typing(11_000)).toBe(true);
  expect(typing(11_300)).toBe(false);
});

it("quiets the words to the row's grey between lights, and never past it", () => {
  // Black under a white veil half as thick is the grey half way.
  expect(thickness("#000000", "#808080", "#ffffff")).toBeCloseTo(128 / 255);
  const { colors, locations } = veil("#0B0D10", "#868B93", "#FFFFFF");
  const alphas = colors.map((c) => Number(c.slice(c.lastIndexOf(",") + 1, -1)));
  expect(alphas[0]).toBe(Math.max(...alphas));
  expect(alphas.at(-1)).toBe(alphas[0]);
  expect(Math.min(...alphas)).toBe(0);
  expect(locations).toHaveLength(colors.length);
  expect([...locations].sort((a, b) => a - b)).toEqual(locations);
});
