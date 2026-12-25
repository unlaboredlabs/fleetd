// @vitest-environment happy-dom
// A found line, on a row that is cut at its end: the word searched for is in view, and its time reads as the app's do.
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { clock } from "../../../../shared/clock";
import { whenOf } from "../pins/pins";
import { marked } from "./marked";

const drawn = (text: string, word: string) => {
  const at = text.indexOf(word);
  return renderToStaticMarkup(<>{marked(text, [[at, at + word.length]])}</>);
};

it("leaves a line whole when its word is near the start", () => {
  expect(drawn("Ask the landlord about the boiler", "landlord")).toBe("Ask the <mark>landlord</mark> about the boiler");
});

it("begins a line a word or two before one the row would have cut off", () => {
  expect(drawn("The slides for Thursday are ready, and the page about the landlord is the third", "landlord")).toBe("…page about the <mark>landlord</mark> is the third");
  expect(drawn("https://club.example.com/a/very/long/address/landlord/page", "landlord")).toBe("…<mark>landlord</mark>/page");
});

it("says a time today as the rest of the app does", () => {
  const at = new Date(2026, 9, 14, 8, 53);
  expect(whenOf(at.toISOString(), new Date(2026, 9, 14, 12).getTime())).toBe(clock(at));
});
