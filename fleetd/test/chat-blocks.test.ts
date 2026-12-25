// A lead's table with a blank top-left corner header is a table (one with columns ["","Before","After"] was
// refused, and the person saw only a "couldn't show this" chip). A block that still breaks a rule doesn't show as a
// block, and the lead is told the rule.
import { expect, test } from "bun:test";
import { blockText } from "../../app/desktop/src/shared/blockText.ts";
import { block, parts, unshown } from "../src/hub/chat/parts.ts";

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

// A customer's bot named a preview itself ("team-page"): the person saw the block's bare fields, and the bot heard only
// when something else woke it.
const PREVIEW = { v: 1, kind: "preview", name: "team-page", port: 3122, label: "Directory and team page" };

test("a card that can't be shown never prints its fields, and one with words of its own still reads", () => {
  expect(parts(fence(PREVIEW))?.[1]?.block).toBeUndefined();
  for (const card of [PREVIEW, { v: 1, kind: "pr", repo: "a b", number: 7 }, { v: 1, kind: "image", attachmentId: "x" }, { v: 1, kind: "nope", note: "raw" }]) {
    expect(blockText(JSON.stringify(card))).toBeUndefined();
  }
  expect(blockText(JSON.stringify({ v: 1, kind: "ask", question: "Which plan?", options: ["Lean", "Full"], at: "x" }))).toBe("Which plan?\n• Lean\n• Full");
  expect(blockText(JSON.stringify({ ...CORNER, rows: [["Tests"]] }))).toBe("Test purge\nBefore · After\nTests");
});

test("the bot is told which card didn't show and to fix it", () => {
  expect(unshown(fence(PREVIEW))).toEqual({ failed: true, line: expect.stringMatching(/^- in your last message, block 1 didn't show: .*name.*send it again now, fixed/) });
  // One that showed otherwise than written is only a note.
  expect(unshown(`\`\`\`json\n${JSON.stringify(CORNER)}\n\`\`\``)?.failed).toBe(false);
});
