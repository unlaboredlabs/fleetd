// A lead's table with a blank top-left corner header is a table (one with columns ["","Before","After"] was
// refused, and the person saw only a "couldn't show this" chip). A block that still breaks a rule doesn't show as a
// block, and the lead's next wake names the rule.
import { expect, test } from "bun:test";
import { block, parts, unshown } from "../src/hub/chat/parts.ts";
import { asksQuestion, needsYou } from "../src/hub/chat/rules.ts";
import type { ChatMessage } from "../src/shared/contracts.ts";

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

for (const [text, waiting] of [
  ["Should I apply this patch?\n\n```diff\n- a\n+ b\n```", true],
  ["Keep these columns?\n\n| a | b |\n|---|---|\n| 1 | 2 |", true],
  ["Is this the wording you want?\n\n> Ship faster, safer.", true],
  ["Can you confirm which domain to use?\n\nI need your answer before I can publish.", true],
  ["The dashboard answers these questions:\n\n1. Are we shipping faster?\n2. How much are we shipping?\n3. What’s slowing us down?\n\nThe trend chart and breakdown show all three.", false],
  ["1. I fixed the link to /report?period=week.\n2. I updated the chart.", false],
  ["I’ll redesign Factory around three questions: **Are we shipping faster? How much are we shipping? What’s slowing us down?**", false],
  ["Two decisions:\n\n1. Public or private?\n2. Ship now?", true],
  ["Please answer both before I publish:\n\n1. Should I use your name?\n2. Do you approve the release date?\n\nI will wait for your answers.", true],
  ["The dashboard answers this question: **Are we shipping faster?**\n\nThe trend chart shows the answer.", false],
  ["The dashboard answers this question: Are we shipping faster?\n\nThe trend chart shows the answer.", false],
  ["Are we shipping faster?\n\nYes. The Factory dashboard shows median time to merge fell from 4 days to 2.", false],
  ["I need two decisions from you: Should I use your name? Do you approve the release date?", true],
  ["Before I publish: should I use example.com? Or example.org?", true],
  ["Dos decisiones:\n\n1. ¿Público o privado?\n2. ¿Publicamos hoy?\n\nEspero la respuesta.", true],
  ["The dashboard answers this question: **Are we shipping faster?** Should I publish it?", true],
] as const) {
  test(`text-only and split readers ${waiting ? "wait" : "don't wait"} for ${text.split("\n")[0]}`, () => {
    const base = { projectRef: { machineId: "lab", projectId: "release" }, createdAt: "2026-01-02T03:04:05Z", state: "final" } as const;
    const message: ChatMessage = { ...base, messageId: "m1", seq: 1, author: "lead", text, parts: parts(text) };
    const reply: ChatMessage = { ...base, messageId: "m2", seq: 2, author: "human", text: "Yes" };
    expect([needsYou([message]), needsYou([message, reply])]).toEqual([waiting, false]);
    expect(asksQuestion(text)).toBe(waiting);
  });
}
