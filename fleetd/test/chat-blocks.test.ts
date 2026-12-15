// A lead's table with a blank top-left corner header is a table (one with columns ["","Before","After"] was
// refused, and the person saw only a "couldn't show this" chip). A block that still breaks a rule doesn't show as a
// block, and the lead's next wake names the rule.
import { expect, test } from "bun:test";
import { questionParts } from "../../app/desktop/src/shared/chatQuestions.ts";
import { block, parts, unshown } from "../src/hub/chat/parts.ts";
import { asksQuestion, needsYou } from "../src/hub/chat/rules.ts";
import { switchOf } from "../src/hub/push/payload.ts";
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

test("a lead's ask fence with one choice per line makes one question with buttons", () => {
  const options = ["Register and retry (recommended)", "Leave unchanged"];
  const fence = "```ask\n" + options.join("\n") + "\n```";
  const text = `[reply:ask] Shall I register both?\n\n${fence}`;
  const bubbles = parts(text);
  expect(bubbles?.[1]?.block).toEqual({ v: 1, kind: "ask", question: "Choose an option", options });
  expect(questionParts(text, bubbles)).toEqual([{ part: 1, count: 1 }]);
  expect(asksQuestion(fence)).toBe(true);
  expect(unshown(text)).toContain("rendered your ```ask fence as a block");
});

test("incomplete or unsafe ask options and other code fences stay code", () => {
  for (const body of ["One", "One\n\nTwo", "1\n2\n3\n4\n5\n6\n7", "One\nhttps://example.org", "One\n<b>Two</b>", `One\n${"a".repeat(81)}`]) {
    expect(parts("```ask\n" + body + "\n```")).toBeUndefined();
  }
  expect(parts("```ask\nOne\nTwo")).toBeUndefined();
  expect(parts("```text\nOne\nTwo\n```")).toBeUndefined();
});

const topics = ["Are we shipping faster?", "How much are we shipping?", "What’s slowing us down?"];
test("an explicit choice is the only target beside quoted examples", () => {
  const text = `> ${topics.join(" ")}\n\n${fence({ v: 1, kind: "ask", question: "Pick a range", options: ["Week", "Month"] })}`;
  expect(questionParts(text, parts(text))).toEqual([{ part: 2, count: 1 }]);
  expect(asksQuestion(text)).toBe(true);
});

const formats = [
  ` ${topics.join(" ")}`,
  ` **${topics.join(" ")}**`,
  ` ${topics.map((topic) => `**${topic}**`).join(" ")}`,
  `\n\n${topics.map((topic, index) => `${index + 1}. ${topic}`).join("\n")}`,
  `\n${topics.map((topic, index) => `${index + 1}. **${topic}**`).join("\n")}`,
];
const dashboard = [
  "I’ll redesign Factory around three questions:",
  "The dashboard will answer three questions:",
  "The dashboard answers three questions:",
  "The new charts will show:",
  "Factory will track three questions:",
  "The new view focuses on three questions:",
  "The dashboard covers three questions:",
].flatMap(
  (intro) => formats.map((format) => [`${intro}${format}\n\nEach gets a chart.`, false] as const),
);

for (const [text, waiting, unmarked = true] of [
  ...dashboard,
  [`The dashboard answers: ${topics.join(" ")}`, false],
  ["Dashboard settings: Public or private?", true],
  ["I’ll redesign Factory around three questions: **How many PRs did we merge? What blocked us? Which teams shipped?**\n\n- Merge counts\n- Blockers\n- Team activity", false],
  ["For the dashboard, two questions:\n\n1. Public or private?\n2. Ship now?\n\nPick one for each before I publish.", true],
  ["For the dashboard, two questions:\n\n1. Public or private?\n2. Ship now?", true],
  ["Which format for the revised report?\n\n- Condensed\n- Expanded", true],
  ["Which format for the revised report?\n\n- Condensed summary\n- Expanded detail", true],
  [`I’ll update Factory to answer three questions: ${topics.join(" ")}`, false],
  ["The dashboard answers these questions:\n- Are we shipping faster? Yes, by two days.\n- How much are we shipping? Twelve changes per week.", false],
  ["Still need answers on:\n\n1. Do we ship Friday?\n2. Should we keep the old API?", true],
  ["Two answers needed before release:\n\n1. Do we ship Friday?\n2. Should we keep the old API?", true],
  ["The test run shows two open questions:\n\n1. Do we ship Friday?\n2. Should we keep the old API?", true],
  ["We need answers to two questions:\n\n1. Public or private?\n2. Ship now?", true],
  ["Dashboard questions:\n\n1. Public or private?\n2. Ship now?", true],
  ["What name works best?\n\n- fleet\n- armada", true],
  ["What time works for the launch?\n\n- Monday 9am\n- Tuesday 2pm", true],
  ["How do we roll this out?\n\n1. Everyone today\n2. Pilot first", true],
  ["What format works best?\n\n- Short summary\n- Full changelog\n\nPick one before I publish.", true],
  ["Which metrics does the dashboard show?\n\n- Throughput\n- Time in review", false],
  ["Which metrics should the dashboard show?\n\n- Throughput\n- Time in review", true],
  ["Which metrics does the dashboard show?\n\n- Throughput\n- Time in review\n\nPick one before I publish.", true],
  ["Quick questions:\n\n1. Do we support Safari?\n2. Do we need dark mode?", true],
  ["Open questions:\n\n1. Should we keep the old API?\n2. Do we ship Friday?", true],
  ["I need answers to two questions:\n\n1. Public or private?\n2. Should we ship now?", true],
  ["Decisions:\n\n1. Should we keep the old API?\n2. Should we ship today?\n\nBoth block the release.", true],
  ["Quick question: should we ship today?", true],
  ["Two questions:\n\n1. Public or private?\n2. Should we ship now?", true],
  ["The dashboard answers these questions:\n\n1. How many releases shipped?\n2. Which builds failed?", false],
  ["Which rollout should we use?\n\n1. Release to everyone today.\n2. Start with a pilot.\n\nPlease pick one before I publish.", true],
  ["What rollout works best?\n\n1. Release to everyone today.\n2. Start with a pilot.\nPlease pick one before I publish.", true],
  ["What changed?\n\n1. Added the trend chart\n2. Moved details into the drilldown", false],
  ["Before I publish:\n- Which domain do you want?", true],
  ["I need your decision:\n- Should we ship now?\n- Should we wait until Monday?", true],
  [`> ${topics.join(" ")}`, false, false],
  [`I’ll redesign Factory around three questions: ${topics.join(" ")}\n\n- Order-to-merge trend.\n- Throughput.\n- Time in review.`, false],
  [`**The dashboard will answer three questions:** ${topics.join(" ")}`, false],
  ["What slowed us down?\n\n- CI took two hours longer.\n- Review time doubled.", false],
  ["Why does this matter?\n- Builds finish earlier.\n- Reviewers spend less time waiting.", false],
  ["Which option do you want?\n\n- Public link\n- Image only", true],
  ["Which option do you want?\n- Public link\n- Image only", true],
  ["Which format?\n\n1. Short summary\n2. Full changelog", true],
  ["Formats:\n- Short summary\n- Full changelog\nWhich should I use?", true],
  ["Two questions:\n\n1. Public or private?\n2. Ship now?", true],
  ["Please answer these questions:\n\n1. Are we ready?\n2. Do we ship today?\n\nRelease is tomorrow.", true],
  ["Should I publish?\n\n- The build passed.\n- Review is complete.", true],
  ["Should I apply this patch?\n\n```diff\n- a\n+ b\n```", true],
  ["Keep these columns?\n\n| a | b |\n|---|---|\n| 1 | 2 |", true],
  ["Is this the wording you want?\n\n> Ship faster, safer.", true],
  ["Can you confirm which domain to use?\n\nI need your answer before I can publish.", true],
  ["The dashboard answers these questions:\n\n1. Are we shipping faster?\n2. How much are we shipping?\n3. What’s slowing us down?\n\nThe trend chart and breakdown show all three.", false],
  ["1. I fixed the link to /report?period=week.\n2. I updated the chart.", false, false],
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
  test(`readers compare unmarked text and supplied ${waiting ? "ask" : "info"}: ${text.replaceAll("\n", " ")}`, () => {
    const base = { projectRef: { machineId: "lab", projectId: "release" }, createdAt: "2026-01-02T03:04:05Z", state: "final" } as const;
    const message: ChatMessage = { ...base, messageId: "m1", seq: 1, author: "lead", text, parts: parts(text) };
    const reply: ChatMessage = { ...base, messageId: "m2", seq: 2, author: "human", text: "Yes" };
    expect(asksQuestion(text)).toBe(unmarked);
    expect(questionParts(text).length > 0).toBe(unmarked);
    const event = { type: "chat.message", at: base.createdAt, seq: 1, summary: "Lead reply" } as const;
    const marked: ChatMessage = { ...message, parts: (message.parts ?? [{ start: 0, end: text.length }]).map((part) => ({
      ...part, reply: waiting && text.slice(part.start, part.end).includes("?") ? "ask" : "info",
    })) };
    for (const [input, asks] of [[message, unmarked], [marked, waiting]] as const) {
      expect([needsYou([input]), needsYou([input, reply])]).toEqual([asks, false]);
      expect(questionParts(text, input.parts).length > 0).toBe(asks);
      expect(switchOf(event, { kind: "message", project: base.projectRef }, input)).toBe(asks ? "needsMe" : "finished");
    }
  });
}
