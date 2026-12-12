import { describe, expect, it } from "vitest";
import type { PrCouncil, PrRow } from "../../desktop";
import { cardFacts, findingMeta, githubOf, titleOf } from "./model";

const row = (over: Partial<PrRow> = {}): PrRow =>
  ({
    author: {},
    createdAt: "2026-12-09T10:00:00Z",
    updatedAt: "2026-12-09T11:00:00Z",
    number: 232,
    repo: "lab/storefront",
    review: { done: 0, needed: 1, state: "pending" },
    state: "open",
    title: "Gift cards larger than the order",
    url: "https://github.com/lab/storefront/pull/232",
    checks: { passed: 9, failed: 0, pending: 0 },
    ...over,
  }) as PrRow;

const ROUND = { id: "round", label: "One more round" } as const;
const MERGE = { id: "merge", label: "Merge as is", personOnly: true } as const;

const stuck: PrCouncil = {
  verdict: "needs-you",
  line: "Review reached 3 rounds; back with the lead.",
  short: "3 rounds",
  round: 3,
  rounds: 3,
  lanes: [{ company: "Claude", model: "Opus 5.5", verdict: "blocked" }],
  findings: [
    { bucket: "followup", claim: "Store credit isn't taken off before tax.", at: "src/tax/apply.ts:51", path: "src/tax/apply.ts", line: 51, by: "Outside the brief", after: "Store credit before tax" },
    { bucket: "must", claim: "Two tabs lose one cart.", at: "src/cart/api.ts:64", path: "src/cart/api.ts", line: 64, by: "Proven by a failing test", state: "fixed", after: "Fixed", proof: { kind: "test", url: "https://github.com/lab/storefront/blob/main/test/cart/refresh.test.ts" } },
  ],
  ask: { limit: "rounds", why: "1 must-fix finding is still open after 3 rounds.", choices: [ROUND, MERGE] },
};

describe("a PR's one verdict on the phone", () => {
  it("says a finding's place as its file and line, and a follow-up's task", () => {
    expect(findingMeta(stuck.findings[0]!)).toEqual({ parts: [{ text: "apply.ts:51" }, { text: "Outside the brief" }, { text: "Task: Store credit before tax" }] });
  });

  it("links a failing-test proof to the test", () => {
    const m = findingMeta(stuck.findings[1]!);
    expect(m.proof).toBe("https://github.com/lab/storefront/blob/main/test/cart/refresh.test.ts");
    expect(m.parts[1]).toEqual({ text: "Proven by a failing test", link: true });
  });

  it("puts a stopped review on the chat card in amber without prompting a choice button", () => {
    const f = cardFacts(row({ council: stuck }));
    expect(f.parts).toEqual([{ text: "All 9 checks passed" }, { text: "3 rounds", tone: "warning" }]);
    expect(f.choice).toBeUndefined();
  });

  it("never puts Merge as is on the card", () => {
    expect(cardFacts(row({ council: { ...stuck, ask: { limit: "rounds", why: "", choices: [MERGE] } } })).choice).toBeUndefined();
  });

  it("does not promote a legacy one-of-one count to approval", () => {
    const f = cardFacts(row({ review: { done: 1, needed: 1, state: "approved" } }));
    expect(f.parts.map((p) => p.text)).toEqual(["open", "All 9 checks passed", "Review not confirmed"]);
    expect(f.choice).toBeUndefined();
  });

  it("keeps the chat's title while GitHub doesn't answer", () => {
    expect(titleOf("PR #232", "Gift cards larger than the order", 232)).toBe("Gift cards larger than the order");
    expect(titleOf("Gift cards: no negative tax", "Gift cards larger than the order", 232)).toBe("Gift cards: no negative tax");
  });

  it("opens on GitHub even when the workspace can't read the PR", () => {
    expect(githubOf(undefined, "lab/storefront", 232)).toBe("https://github.com/lab/storefront/pull/232");
    expect(githubOf(row({ url: "https://github.com/lab/storefront/pull/232" }), "lab/storefront", 232)).toBe("https://github.com/lab/storefront/pull/232");
  });
});

it("keeps a train merge on the card even when a stale review stopped", () => {
  const facts = cardFacts(row({ state: "closed", queue: { changeId: "X1", state: "merged", length: 0 }, council: stuck }));
  expect(facts.parts[0]).toEqual({ text: "merged" });
  expect(facts.parts.some((p) => p.tone === "warning")).toBe(false);
});

it("preserves GitHub's own decision when no agent reviews are involved", () => {
  const f = cardFacts(row({ review: { done: 0, needed: 0, state: "approved" } }));
  expect(f.parts.map((p) => p.text)).toContain("Approved on GitHub");
});
