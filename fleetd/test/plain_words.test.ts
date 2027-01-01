// What a change makes different, in its writer's own words: read from its description, said first in the chat when it is
// a person's to merge, and told to its lead when it lands.
import { expect, test } from "bun:test";
import { asksQuestion } from "../src/hub/chat/rules.ts";
import { parts as split } from "../src/hub/chat/parts.ts";
import { prMerged } from "../src/hub/train/events.ts";
import { plainWords } from "../src/hub/train/plain_words.ts";
import { readyText } from "../src/hub/train/ready_text.ts";

/** The bubbles a text shows as: each one's words, or its card's kind. */
const parts = (text: string) => (split(text) ?? []).map((p) => p.block?.kind ?? text.slice(p.start, p.end));
const INVOICE = "Customers can now pay by invoice; the card form stays as it was.";

test("the line is found wherever the description has it, without its label or Markdown", () => {
  for (const body of [
    `In plain words: ${INVOICE}\n\nAdds an invoice method.\n\nUnsure: nothing`,
    `Opened by fleetd for Dana.\n\n**In plain words:** ${INVOICE}\r\n\r\nMore.`,
    `in plain words: Customers can now pay by \`invoice\`;\nthe [card form](https://example.com/a) stays as it was.`,
    `In plain words: ${INVOICE}\nUnsure: whether tax rounds`,
    `In plain words: ${INVOICE}\n- a list`,
  ]) expect(plainWords(body)).toBe(INVOICE);
});

test("before and after stay on its line, and below it they are proof", () => {
  expect(plainWords("In plain words: The list is quicker. Before: 4 s. After: 1 s.\n\nHow: …")).toBe("The list is quicker. Before: 4 s. After: 1 s.");
  for (const proof of ["Before the fix, bun test test/list.test.ts failed.\nAfter the fix, all 12 tests passed.", "Before: bun test failed.\nAfter: 12 pass.", "Now all tests pass.", "The old test didn’t test an empty list."])
    for (const more of ["", "\nI didn’t test this on a phone."])
      expect(plainWords(`In plain words: The list is quicker.${more}\n${proof}\nUnsure: nothing`)).toBe(`The list is quicker.${more.replace("\n", " ")}`);
});

test("signs that mean something stay, and only Markdown goes", () => {
  for (const words of [
    "-$5 now shows in red, while $5 stays green.",
    "Alerts now fire for balances < $50, not > $50.",
    "A big list opens in ~1 s, and 2 * 3 * 4 and a_b_c read as typed.",
    "+10% shows as a rise.",
  ]) expect(plainWords(`In plain words: ${words}\n\nMore.`)).toBe(words);
  expect(plainWords("In plain words: **Bold**, *soft*, ~~gone~~ and <b>tagged</b>.")).toBe("Bold, soft, gone and tagged.");
  expect(plainWords("**In plain words: It opens at once.**")).toBe("It opens at once.");
  expect(plainWords("> In plain words: It opens\n> at once.\n>\n> More.")).toBe("It opens at once.");
});

test("the proof right below it stays out, and what wasn't tested stays in", () => {
  for (const proof of ["Tests: bun test test/invoices.test.ts passed.\nScreenshots: billing.png", "**Screenshots:** billing.png", "tests run: 5 pass", "How it works: a cache.", "Fixes a bug from: #12", "Co-Authored-By: A", "unsure: Does it work on Android?", "Unsure:Does it work on Android?", "**unsure**: Does it?", "fixes a bug from:#12"])
    expect(plainWords(`In plain words: ${INVOICE}\n${proof}\nUnsure: nothing`)).toBe(INVOICE);
  expect(plainWords(`In plain words: ${INVOICE}\nNot tested: a real bank.\nTests: 5 pass`)).toBe(`${INVOICE} Not tested: a real bank.`);
});

test("proof with no label of its own stays out, and a wrapped sentence stays whole", () => {
  const words = "You can now download invoices. I didn’t test this on a phone.";
  const proof = "Ran bun test test/invoices.test.ts (12 passed).\nReplaced the PDF renderer in src/invoices.ts.\nUnsure: nothing";
  expect(plainWords(`In plain words: ${words}\n${proof}`)).toBe(words);
  expect(plainWords(`In plain words: You can now download invoices\n${proof}`)).toBe("You can now download invoices");
  expect(plainWords(`In plain words: You can now download invoices.\nI didn’t test this on a phone.\n${proof}`)).toBe(words);
  expect(plainWords(`In plain words: When a bot needs a repo, its message now has a button for\nGitHub that brings you back.\n${proof}`)).toBe("When a bot needs a repo, its message now has a button for GitHub that brings you back.");
});

test("a button's name that asks keeps its sentence, and waits for no answer", () => {
  for (const name of ['"Forgot your password?"', "`Forgot your password?`", "**Forgot your password?**", "“Forgot your password?”"]) {
    const text = readyText("acme/web", 7, "Update sign-in", true, `In plain words: The sign-in page now has a link called ${name}`);
    expect(parts(text)[0]).toBe("The sign-in page now has a link called “Forgot your password?”");
    expect(asksQuestion(text)).toBe(false);
  }
});

test("no line, or an empty one, is no words", () => {
  for (const body of [undefined, null, "", "Adds invoices.", "In plain words:", "In plain words: **\n\nAdds invoices.", "Said in plain words: no", "In plain words: <!-- fill in -->"]) expect(plainWords(body)).toBeUndefined();
});

test("a key in it is hidden, and a long one is cut", () => {
  expect(plainWords(`In plain words: It signs in with ghp_${"a1B2".repeat(9)} now.`)).not.toContain("a1B2");
  expect(plainWords(`In plain words: ${"word ".repeat(400)}`)!.length).toBeLessThanOrEqual(601);
});

test("the message opens with what is different, then the change's name and its card", () => {
  const text = readyText("acme/web", 7, "Add invoices", true, `In plain words: ${INVOICE} Not tested: a real bank transfer.\n\nMore.`);
  expect(parts(text)).toEqual([`${INVOICE} Not tested: a real bank transfer.`, "“Add invoices” is ready to merge: it passed review and its checks.", "pr"]);
});

test("without the words, or with words that would ask something, the message is the name and its card alone", () => {
  const plain = readyText("acme/web", 7, "Add invoices");
  expect(parts(plain)).toEqual(["“Add invoices” is ready to merge: it passed review and its checks.", "pr"]);
  for (const body of [null, "", "Adds invoices.", "In plain words:", "In plain words: Should we merge this?"]) {
    const text = readyText("acme/web", 7, "Add invoices", true, body);
    expect(text).toBe(plain);
    expect(asksQuestion(text)).toBe(false);
  }
});

test("the lead reads them with the merge, and a merge without them reads as before", () => {
  const at = ["X1", "https://github.com/acme/web/pull/7", " as abc1234", "T5"] as const;
  expect(prMerged(...at)).toBe(prMerged(...at, "Adds invoices."));
  expect(prMerged(...at)).toContain("merged as abc1234: https://github.com/acme/web/pull/7 (X1, by T5)");
  expect(prMerged(...at, `In plain words: ${INVOICE}`)).toBe(`${prMerged(...at)}\n  In plain words, from its writer: ${INVOICE}`);
});
