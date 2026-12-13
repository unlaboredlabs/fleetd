import { describe, expect, it } from "vitest";
import type { PrGetOutput, ReviewAssignment, ReviewSlot } from "../../desktop";
import { amendment, assignmentOf, changeProblem, reviewerName, sameOffer } from "./reviewers";

const first: ReviewSlot = { model: "first", effort: "high", mandate: "required" };
const second: ReviewSlot = { model: "second", effort: "medium", mandate: "exact" };
const opened: ReviewAssignment = {
  headSha: "a".repeat(40),
  revision: "original",
  reviewers: [first, second],
  models: [
    { id: first.model, name: "First", efforts: ["medium", "high"], defaultEffort: "high", company: "openai" },
    { id: second.model, name: "Second", efforts: ["medium"], defaultEffort: "medium", company: "claude" },
  ],
};
const change = { pr: { repo: "devbox/storefront", number: 232, state: "open" }, headSha: opened.headSha, reviewAssignment: opened } as PrGetOutput;

describe("changing reviewers on the phone", () => {
  it("invalidates an open sheet when reconnect changes models or efforts but not the revision", () => {
    expect(sameOffer(opened, { ...opened, models: opened.models.map((model) => ({ ...model })) })).toBe(true);
    const refreshed = { ...opened, models: opened.models.slice(0, 1) };
    expect(sameOffer(opened, refreshed)).toBe(false);
    expect(sameOffer(opened, { ...opened, models: opened.models.map((model) => ({ ...model, efforts: ["medium"] })) })).toBe(false);
    expect(amendment({ ...change, reviewAssignment: refreshed }, opened, [first])).toBeUndefined();
  });

  it("distinguishes model IDs that share a display name even at the same effort", () => {
    const ids = ["gpt-5-mini", "gpt-5-mini-2025-08-07"];
    const models = ids.map((id) => ({ ...opened.models[0]!, id, name: "GPT-5 Mini" }));
    const names = models.map(({ id }) => reviewerName({ ...opened, models }, { ...first, model: id }));
    expect(names).toEqual(ids);
  });

  it("needs the workspace's owner-only offer on an open change at this head", () => {
    const { reviewAssignment, ...withoutOffer } = change;
    expect(assignmentOf(withoutOffer)).toBeUndefined();
    expect(assignmentOf({ ...change, pr: { ...change.pr, state: "merged" } })).toBeUndefined();
    expect(assignmentOf({ ...change, headSha: "b".repeat(40) })).toBeUndefined();
    expect(assignmentOf({ ...change, reviewAssignment: { ...opened, reviewers: [] } })).toBeUndefined();
    expect(assignmentOf({ ...change, reviewAssignment: { ...opened, models: [] } })).toBeUndefined();
  });

  it("keeps unavailable picks visible but demands a supported replacement", () => {
    const [enabled, disabled] = opened.models;
    const assignment = assignmentOf({ ...change, reviewAssignment: { ...opened, models: [enabled!, { ...disabled!, off: true }] } })!;
    expect(reviewerName(assignment, first)).toBe("First");
    expect(reviewerName(assignment, second)).toBe("second");
    expect(changeProblem(assignment, [second])).toMatch(/unavailable/);
    expect(changeProblem(assignment, [{ ...first, effort: "low" }])).toMatch(/unavailable/);
    expect(changeProblem(assignment, [first])).toBeUndefined();
  });

  it("won't send empty, oversized, reordered or stale changes", () => {
    for (const slots of [[], Array<ReviewSlot>(33).fill(first), [second, { model: first.model, effort: first.effort }]]) {
      expect(amendment(change, opened, slots)).toBeUndefined();
    }
    expect(amendment(change, { ...opened, revision: "previous" }, [first])).toBeUndefined();
    expect(amendment(change, { ...opened, headSha: "b".repeat(40) }, [first])).toBeUndefined();
  });

  it("confirms just this revision and exact slots, without carrying forward mandates or mutating the original", () => {
    expect(amendment(change, opened, [second])).toEqual({
      repo: "devbox/storefront", number: 232, headSha: opened.headSha, revision: "original", confirm: true,
      reviewers: [{ model: "second", effort: "medium" }],
    });
    expect(amendment(change, opened, [first, first])?.reviewers).toHaveLength(2);
    expect(amendment(change, opened, [{ ...first, effort: "medium" }, second])).toBeDefined();
    expect(opened.reviewers).toEqual([first, second]);
  });
});
