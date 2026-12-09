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

const SPLIT = { id: "split", label: "Split off the extra" } as const;
const ROUND = { id: "round", label: "One more round" } as const;
const MERGE = { id: "merge", label: "Merge as is", personOnly: true } as const;

const stuck: PrCouncil = {
  verdict: "needs-you",
  line: "Needs you: the same finding is back after two fixes.",
  short: "Needs you · same finding twice",
  round: 3,
  rounds: 3,
  lanes: [{ company: "Claude", model: "Opus 5.5", verdict: "blocked" }],
  findings: [
    { bucket: "followup", claim: "Store credit isn't taken off before tax.", at: "src/tax/apply.ts:51", path: "src/tax/apply.ts", line: 51, by: "Outside the brief", after: "Store credit before tax" },
    { bucket: "must", claim: "Two tabs lose one cart.", at: "src/cart/api.ts:64", path: "src/cart/api.ts", line: 64, by: "Proven by a failing test", state: "fixed", after: "Fixed", proof: { kind: "test", url: "https://github.com/lab/storefront/blob/main/test/cart/refresh.test.ts" } },
  ],
  size: { first: 41, now: 612, budget: 161 },
  ask: { limit: "repeat", why: "The same finding is back after two fixes.", choices: [SPLIT, ROUND, MERGE] },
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

  it("puts a stopped review on the chat card in amber, with the recommended choice as its button", () => {
    const f = cardFacts(row({ council: stuck }));
    expect(f.parts).toEqual([{ text: "All 9 checks passed" }, { text: "Needs you · same finding twice", tone: "warning" }]);
    expect(f.choice).toEqual(SPLIT);
  });

  it("never puts Merge as is on the card", () => {
    expect(cardFacts(row({ council: { ...stuck, ask: { limit: "size", why: "", choices: [MERGE] } } })).choice).toBeUndefined();
  });

  it("reads a PR from a workspace without the verdict as before", () => {
    const f = cardFacts(row({ review: { done: 1, needed: 1, state: "approved" } }));
    expect(f.parts.map((p) => p.text)).toEqual(["open", "All 9 checks passed", "Approved"]);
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
