import { describe, expect, it } from "vitest";
import type { PrGetOutput, ReviewAssignment, ReviewSlot } from "../../desktop";
import { amendment, assignmentOf, reviewerName } from "./reviewers";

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
  it("keeps a model without effort controls at its default when adding a reviewer", () => {
    const custom = { model: "grok-custom", effort: "high" } as const;
    const reviewAssignment: ReviewAssignment = { ...opened, reviewers: [custom], models: [...opened.models,
      { id: custom.model, name: "Grok custom", company: "xai", defaultEffort: custom.effort, efforts: [] },
    ] };
    const got = { ...change, reviewAssignment };
    expect(amendment(got, reviewAssignment, [custom, second])?.reviewers).toEqual([custom, { model: second.model, effort: second.effort }]);
    expect(amendment(got, reviewAssignment, [{ ...custom, effort: "medium" }, second])).toBeUndefined();
  });

  it("needs the workspace's owner-only offer on an open change at this head", () => {
    const { reviewAssignment, ...withoutOffer } = change;
    expect(assignmentOf(withoutOffer)).toBeUndefined();
    expect(assignmentOf({ ...change, pr: { ...change.pr, state: "merged" } })).toBeUndefined();
    expect(assignmentOf({ ...change, headSha: "b".repeat(40) })).toBeUndefined();
    expect(assignmentOf({ ...change, reviewAssignment: { ...opened, reviewers: [] } })).toBeUndefined();
    expect(assignmentOf({ ...change, reviewAssignment: { ...opened, models: [] } })).toBeUndefined();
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

  it("says whose an endpoint's model is, also when nothing else has its name", () => {
    const kimi = (id: string, name: string) => ({ id: `@${id}/moonshotai/kimi-k3`, name: "Kimi K3", company: `@${id}`, defaultEffort: "high" as const, efforts: [], connection: { id, name, model: "moonshotai/kimi-k3" } });
    const [acme, router] = [kimi("a1b2c3d4", "Acme"), kimi("e5f6a7b8", "Router")];
    expect(reviewerName({ ...opened, models: [...opened.models, acme] }, { model: acme.id })).toBe("Kimi K3 from Acme");
    expect(reviewerName({ ...opened, models: [acme, router] }, { model: router.id })).toBe("Kimi K3 from Router");
  });
});
