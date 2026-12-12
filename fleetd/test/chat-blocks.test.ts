// A lead's table with a blank top-left corner header is a table (one with columns ["","Before","After"] was
// refused, and the person saw only a "couldn't show this" chip). A block that still breaks a rule doesn't show as a
// block, and the lead's next wake names the rule.
import { expect, test } from "bun:test";
import { block, parts, unshown } from "../src/hub/chat/parts.ts";
import { asksQuestion } from "../src/hub/chat/rules.ts";

const CORNER = {
  v: 1,
  kind: "table",
  title: "Test purge",
  columns: ["", "Before", "After"],
  rows: [
    ["Tests", "4,120", "3,870"],
    ["Runtime", "9m 40s", "8m 05s"],
    ["Flaky", "14", "2"],
  ],
};

const fence = (json: unknown) => `Results:\n\n\`\`\`fleetd-block\n${JSON.stringify(json)}\n\`\`\``;

test("a table with a blank corner header is a block, and the lead hears nothing", () => {
  expect(block(JSON.stringify(CORNER))).toEqual({ block: CORNER as never });
  const text = fence(CORNER);
  expect(parts(text)?.[1]?.block).toEqual(CORNER as never);
  expect(unshown(text)).toBeUndefined();
});

test("a table breaking another rule isn't a block, and the lead hears the rule", () => {
  const short = { ...CORNER, rows: [["Tests", "4,120"]] };
  expect(block(JSON.stringify(short))).toEqual({ why: "each row has one cell per column" });
  const text = fence(short);
  expect(parts(text)?.[1]?.block).toBeUndefined();
  expect(unshown(text)).toContain("block 1 didn't show: each row has one cell per column");
});

test("the text-only waiting list and a split message agree on questions beside blocks", () => {
  const table = fence(CORNER).slice("Results:\n\n".length);
  for (const text of [`${table}\n\nKeep these columns?`, `Keep these columns?\n\n${table}`]) {
    expect(asksQuestion(text)).toBe(true);
    expect(asksQuestion(text, parts(text))).toBe(true);
  }
  expect(asksQuestion("Examples:\n\n```text\n1. Keep these columns?\n```")).toBe(false);
});
