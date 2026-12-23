import { expect, it } from "vitest";
import { splitRefs } from "./refs";

it("keeps short ids in names, including joined words and capitals outside ASCII", () => {
  const text = "T3 Code, W22 Studio, D5 Édition, F1 TV, T3Code, T3-Code, T3Édition";
  expect(splitRefs(text)).toEqual([text]);
});

it("still recognizes consecutive ids, ids at line ends and longer ids before capitals", () => {
  expect(splitRefs("T3 W2\nNext: T123 CI")).toEqual([
    { kind: "agent", id: "T3" }, " ", { kind: "order", id: "W2" }, "\nNext: ", { kind: "agent", id: "T123" }, " CI",
  ]);
});
