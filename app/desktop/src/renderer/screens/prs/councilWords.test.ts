import { describe, expect, it } from "vitest";
import type { PrCouncil, PrRow } from "../../../shared/contracts";
import { listItems, rowMeta } from "./listModel";
import { reviewsShort, reviewsWord, stateLine } from "./words";

const council = (over: Partial<PrCouncil> = {}): PrCouncil => ({
  verdict: "approved",
  line: "Approved by all three.",
  short: "Approved by 3 · 1 follow-up",
  round: 2,
  rounds: 3,
  lanes: [],
  findings: [],
  ...over,
});
const row = (c: PrCouncil, queue?: PrRow["queue"]): PrRow => ({
  repo: "acme/storefront",
  number: 232,
  url: "https://github.com/acme/storefront/pull/232",
  title: "Gift cards apply before tax",
  state: "open",
  review: { state: "changes_requested", done: 0, needed: 1, blocking: 1 },
  author: { role: "implementer", taskId: "T62" },
  createdAt: "2026-10-19T08:00:00.000Z",
  updatedAt: "2026-10-19T10:00:00.000Z",
  council: c,
  ...(queue === undefined ? {} : { queue }),
});
const STOPPED = council({
  verdict: "needs-you",
  line: "Review reached 3 rounds; back with the lead.",
  short: "3 rounds",
  ask: {
    why: "Back after two fixes.",
    limit: "rounds",
    choices: [
      { id: "merge", label: "Merge as is", personOnly: true },
      { id: "round", label: "One more round" },
    ],
  },
});

describe("a PR's review as one verdict", () => {
  it("does not infer repository CI from an empty rollup on a new head", () => {
    const pr = row(council(), { changeId: "X1", state: "ci", length: 1 });
    const none = { state: "none", failed: 0, pending: 0, passed: 0 } as const;
    expect(stateLine({ ...pr, checks: none })).toMatchObject({ word: "preparing to merge", sentence: "Preparing to merge." });
    expect(stateLine({ ...pr, checks: { ...none, pending: 1, state: "pending" } }).word).toBe("final checks");
    expect(stateLine(pr).word).toBe("final checks");
  });

  it("keeps GitHub's decision beside the new round's progress and after landing without history", () => {
    const pr = row(council({ verdict: "reviewing", short: "Reviewing", lanes: [{ company: "OpenAI", model: "Astra", verdict: "reviewing" }] }), { changeId: "X1", state: "reviewing", length: 1 });
    pr.review = { state: "pending", done: 0, needed: 1, github: "approved" };
    expect(reviewsWord(pr, [])).toEqual({ text: "Reviewing · Approved on GitHub", tone: "working" });
    pr.review.github = "pending";
    expect(reviewsWord(pr, [])?.text).toBe("Reviewing · Review required on GitHub");
    expect(reviewsWord({ state: "merged", queue: { changeId: "X1", state: "merged", length: 0 }, review: { state: "pending", done: 0, needed: 0, github: "approved" } })?.text).toBe("Approved on GitHub");
  });

  it("groups a stranded screen check under Needs a look even with green CI and an approved review", () => {
    const reason = "Recovery needed: checked on screens: step 2 failed twice";
    const pr = row(council(), { changeId: "X1", state: "reviewing", length: 1, reason });
    pr.review = { state: "approved", done: 1, needed: 1 };
    pr.checks = { state: "passing", failed: 0, pending: 0, passed: 1 };
    expect(listItems([pr])[0]).toMatchObject({ label: "Needs a look" });
    expect(rowMeta(pr).state).toMatchObject({ tone: "failed", word: "stuck", sentence: "Stuck: nobody is working on it. Ask the bot to pick it up." });
  });
});

it("prefers a train landing over stale GitHub and review states, not a mere closure", () => {
  const landed = row(STOPPED, { changeId: "X1", state: "merged", length: 0 });
  // An old hub's stale queue is not evidence that a reopened head landed.
  expect(stateLine({ ...landed, state: "open" }).word).toBe("open");
  for (const state of ["merged", "closed"] as const) {
    const pr = { ...landed, state };
    expect(stateLine(pr).word).toBe("merged");
    expect(listItems([pr])).toContainEqual({ kind: "fold", label: "Merged", count: 1 });
    expect(reviewsShort(pr)?.tone).not.toBe("needs-you");
  }
  expect(stateLine({ ...row(STOPPED), state: "closed" }).word).toBe("closed");
});
