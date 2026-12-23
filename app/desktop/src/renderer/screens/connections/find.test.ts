import { expect, it } from "vitest";
import { found } from "./find";

const items = ["Google sam@example.com Gmail Calendar", "Linear", "GitHub", "Postman", "Stripe", "notion-work", "Confluence"].map((w) => ({ words: [w, undefined] }));
const names = (query: string) => found(items, query).map((i) => i.words[0]);

it("finds by the start of any word, and by letters inside one only when no word starts with them", () => {
  expect(names("")).toHaveLength(7);
  expect(names("li")).toEqual(["Linear"]);
  expect(names("ST")).toEqual(["Stripe"]);
  expect(names("sam")).toEqual(["Google sam@example.com Gmail Calendar"]);
  expect(names("no wo")).toEqual(["notion-work"]);
  expect(names("hub")).toEqual(["GitHub"]);
  // An address's ending isn't a word.
  expect(names("co")).toEqual(["Confluence"]);
  expect(names("zz")).toEqual([]);
});
