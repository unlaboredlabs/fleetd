// What a pull request that waits for a person says: in plain words, with Merge named only where the button is, and
// never the merge train's own terms.
import { expect, it } from "vitest";
import type { PrCouncil, PrRow } from "../../../shared/contracts";
import { openGroup, rowMeta } from "./listModel";
import { mergeRuleWords, saysItsWait, stateLine } from "./words";

const row = (queue: Partial<NonNullable<PrRow["queue"]>>, checks: "passing" | "pending" | "failing" = "passing"): PrRow => ({
  repo: "acme/shop",
  number: 31,
  url: "https://github.com/acme/shop/pull/31",
  title: "Totals in the cart",
  state: "open",
  author: { role: "implementer" },
  review: { state: "approved", done: 1, needed: 1 },
  checks: { state: checks, passed: 3, failed: checks === "failing" ? 1 : 0, pending: checks === "pending" ? 1 : 0 },
  createdAt: "2026-12-24T10:00:00.000Z",
  updatedAt: "2026-12-24T10:05:00.000Z",
  queue: { changeId: "X31", state: "ready", length: 1, ...queue },
});

const rule = "GitHub's rules for main only accept pull requests.";
it.each([
  ["on hold", rule, row({ state: "queued", heldFor: "rules", reason: rule })],
  ["on hold", rule, row({ state: "ready", heldFor: "rules", reason: rule })],
  ["yours to merge", "Ready for you to merge.", row({ heldFor: "person", canMerge: true })],
  ["ready to merge", "Ready, waiting for someone to merge it.", row({ heldFor: "person" })],
  ["waiting for checks", "Reviewed. Waiting for its checks to finish.", row({ heldFor: "person" }, "pending")],
  ["checks being fixed", "Reviewed. Waiting for its failed checks to be fixed.", row({ heldFor: "person" }, "failing")],
  ["on hold", "On hold until someone takes its hold label off on GitHub.", row({ heldFor: "hold", reason: "the PR has the `hold` label; the train takes it once the label is gone" })],
  ["needs approval", "Waiting for an approval on GitHub. It merges after that.", row({ heldFor: "approval", reason: "waiting for a person's approval on GitHub; the train merges it once it is approved" })],
] as const)("says %s", (word, sentence, pr) => {
  expect(stateLine(pr)).toMatchObject({ word, sentence });
  // Its row's hover says the same, not the train's reason, and it stands with what needs a look only if a person can end it.
  expect(rowMeta(pr).why).toBe(sentence);
  expect(saysItsWait(pr.queue)).toBe(true);
  expect(openGroup(pr)).toBe(word.includes("checks") ? "train" : "look");
});

const found = (n: number, lanes: readonly ("approved" | "blocked" | "reviewing")[], verdict: PrCouncil["verdict"]): PrCouncil => ({
  current: true,
  verdict,
  line: "",
  short: verdict === "reviewing" ? "Reviewing" : `${String(n)} must-fix`,
  round: 2,
  rounds: 3,
  lanes: lanes.map((v) => ({ company: "OpenAI", model: "Astra", verdict: v })),
  findings: Array.from({ length: n }, () => ({ bucket: "must", state: "open", claim: "Totals round twice.", by: "Astra" })),
});
const asked = { state: "changes_requested", done: 1, needed: 2 } as const;

it.each([
  ["its next review, not begun", "in review", "Waiting for its review.", { ...row({ state: "reviewing" }), review: asked, council: found(2, ["reviewing", "reviewing"], "reviewing") }],
  ["reviewers still at it", "in review", "Waiting for its review: 1 of 2 reviewers done.", { ...row({ state: "reviewing" }), review: asked, council: found(2, ["approved", "reviewing"], "reviewing") }],
  ["fixes to findings", "being fixed", "Waiting for its writer to fix 2 findings.", { ...row({ state: "reviewing" }, "failing"), review: asked, council: found(2, ["approved", "blocked"], "fixing") }],
  ["its screens", "being fixed", "Waiting for its writer to fix a problem.", row({ state: "reviewing", reason: "checked on screens: step 2 failed twice" })],
  ["a person's review", "being fixed", "Waiting for its author to fix what was asked on GitHub.", { ...row({ state: "reviewing" }), author: { login: "sam" }, review: { ...asked, people: 1 } }],
  ["a conflict", "conflict being fixed", "Waiting for its writer to fix a conflict with main.", row({ state: "needs_rebase", reason: "conflicts with main in cart.ts" })],
  ["failed checks", "checks being fixed", "Waiting for its writer to fix its failed checks.", row({ state: "ci_failed", reason: "test failed" }, "failing")],
  ["slow checks", "waiting for checks", "Waiting for its checks, which are taking long.", row({ state: "ci_failed", reason: "CI timed out. After 60 min" }, "pending")],
] as const)("leaves what fleetd has in hand quiet, and says it waits for %s", (_what, word, sentence, pr: PrRow) => {
  expect(stateLine(pr)).toMatchObject({ word, sentence });
  expect(openGroup(pr)).toBe("train");
  const { state, checks, review } = rowMeta(pr);
  expect([state.tone, checks?.tone, review?.tone]).not.toContain("failed");
});

it("says once, on its row, that a review is on", () => {
  const reviewing: PrRow = { ...row({ state: "reviewing" }), review: { state: "pending", done: 0, needed: 1 } };
  expect(rowMeta({ ...reviewing, council: found(0, ["reviewing"], "reviewing") }).review).toBeUndefined();
  expect(rowMeta(reviewing).review).toBeUndefined();
  expect(rowMeta({ ...reviewing, council: { ...found(2, ["blocked"], "fixing"), short: "2 must-fix" } }).review).toBeDefined();
});

it("asks for a look, in red, once nobody is left to fix it, or it was never fleetd's", () => {
  expect(openGroup(row({ state: "ci_failed", reason: "Recovery needed: writer failed. Verify the latest runs." }, "failing"))).toBe("look");
  const { queue: _queue, ...theirs } = row({}, "failing");
  expect(openGroup(theirs)).toBe("look");
  expect(rowMeta(theirs).checks?.tone).toBe("failed");
});

it("is merging from the moment someone pressed Merge", () => {
  const pr = row({ askedBy: { personId: "P1", name: "Dana" }, position: 1, length: 3 });
  expect(stateLine(pr)).toMatchObject({ word: "merging", sentence: "Merging, 2nd of 3 in line." });
  expect(openGroup(pr)).toBe("train");
});

it("says who merges only when a rule of the bot's decides it", () => {
  for (const ordinary of [undefined, "", "waits for a person: people merge this bot's PRs", "waits for a person: people merge this bot's PRs, and cart.ts matches no merges-itself rule"]) {
    expect(mergeRuleWords(ordinary)).toBeUndefined();
  }
  expect(mergeRuleWords("merges itself: all it changes is docs, tests")).toBe("Merges itself: all it changes is docs, tests.");
  expect(mergeRuleWords("merges itself: every file matches the merges-itself rules docs, tests")).toBe("Merges itself: all it changes is docs, tests.");
  expect(mergeRuleWords("waits for a person: infra/main.tf always waits for a person")).toBe("Always a person: it changes infra/main.tf.");
  expect(mergeRuleWords("waits for a person: infra/main.tf matches the always-a-person rule infra/**")).toBe("Always a person: it changes infra/main.tf.");
});
