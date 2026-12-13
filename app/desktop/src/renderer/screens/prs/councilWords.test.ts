import { describe, expect, it } from "vitest";
import type { PrCouncil, PrRow } from "../../../shared/contracts";
import { councilOf, groupsOf, placeOf, primaryChoice } from "./councilWords";
import { listItems, rowMeta } from "./listModel";
import { reviewsShort, stateLine, verdictWord } from "./words";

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
  it("groups a stranded screen check under Needs a look even with green CI and an approved review", () => {
    const reason = "Recovery needed: checked on screens: step 2 failed twice";
    const pr = row(council(), { changeId: "X1", state: "reviewing", length: 1, reason });
    pr.review = { state: "approved", done: 1, needed: 1 };
    pr.checks = { state: "passing", failed: 0, pending: 0, passed: 1 };
    expect(listItems([pr])[0]).toMatchObject({ label: "Needs a look" });
    expect(rowMeta(pr).state).toMatchObject({ tone: "failed", sentence: reason });
  });

  it("says a stopped review needs you over where the queue has it, why it stopped as its sentence, and its short words", () => {
    const r = row(STOPPED, { changeId: "X1", state: "reviewing", length: 2 });
    expect(stateLine(r)).toEqual({
      word: "round limit",
      sentence: "Stopped after 3 rounds of review.",
      tone: "needs-you",
    });
    expect(reviewsShort(r)).toEqual({
      text: "3 rounds",
      tone: "needs-you",
    });
  });

  it("lists a stopped review under Needs a look, its hold's why not said again under the verdict", () => {
    const r = row(STOPPED, { changeId: "X1", state: "reviewing", length: 2, heldFor: "review", reason: "needs you: Back after two fixes." });
    expect(listItems([r]).map((i) => (i.kind === "group" ? i.label : i.kind))).toEqual(["Needs a look", "pr"]);
    expect(rowMeta(r).why).toBeUndefined();
  });

  it("never puts a review choice button on a chat card", () => {
    expect(primaryChoice(STOPPED)).toBeUndefined();
    expect(primaryChoice(council())).toBeUndefined();
  });

  it("shortens a place to file:line, the full path kept for its hover", () => {
    expect(placeOf({ path: "src/tax/apply.ts", line: 57 })).toEqual({
      short: "apply.ts:57",
      full: "src/tax/apply.ts:57",
    });
    expect(placeOf({ at: "src/cart/api.ts:64" })).toEqual({
      short: "api.ts:64",
      full: "src/cart/api.ts:64",
    });
    expect(placeOf({})).toBeUndefined();
  });

  it("groups findings by what happens to them, unclassified findings stay visible", () => {
    const f = (bucket: string) => ({ bucket, claim: bucket, by: "Opus 5.5" });
    expect(groupsOf([f("note"), f("later"), f("must")]).map((g) => [g.title, g.findings.map((x) => x.claim)])).toEqual([
      ["Must fix", ["must"]],
      ["Other findings", ["later"]],
      ["Notes", ["note"]],
    ]);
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

it("does not infer approval or a handoff from totals or authorship", () => {
  const review = { state: "pending", done: 1, needed: 1 };
  expect(reviewsShort({ review })?.text).not.toMatch(/approved/iu);
  const held = { ...row(council(), { changeId: "X1", state: "reviewing", length: 1 }), review: { ...review, blocking: 1 } };
  expect(reviewsShort(held)?.text).toContain("1 open finding");
  expect(stateLine(held).sentence).not.toMatch(/writer|merges/iu);
});

it("keeps GitHub holds separate from an attributable decision and treats legacy synthesis as unconfirmed", () => {
  const pr = { ...row(council()), review: { state: "approved", done: 1, needed: 1 } };
  expect(reviewsShort(pr)?.text).toBe("Review not confirmed");
  const current = { ...pr, council: council({ current: true, lanes: [{ model: "Opus 5.5", company: "Claude", verdict: "approved" }], short: "Approved" }) };
  expect(reviewsShort(current)?.text).toBe("Approved");
  expect(reviewsShort({ ...current, review: { ...current.review, state: "pending" } })?.text).toBe("Review required on GitHub");
  const held = { ...current, review: { ...current.review, people: 1, state: "changes_requested" } };
  expect(reviewsShort(held)?.text).toBe("1 GitHub review hold");
  expect(councilOf(held)?.short).toBe("Approved");
});

it("does not replace a pending decision with an approval when both reviewers reported", () => {
  const lane = { model: "Opus 5.5", company: "Claude", verdict: "approved" };
  const c = council({ verdict: "reviewing", short: "Waiting for lead", line: "Waiting for the lead to answer a review question.", lanes: [lane, { ...lane, verdict: "blocked" }] });
  const text = reviewsShort(row(c))?.text;
  expect(text).toContain("Waiting for lead");
  expect(text).toContain("2 of 2");
});

it("labels old and new individual agent reports separately from people's GitHub votes", () => {
  const entry = { current: true, text: "", at: "2026-10-19T10:00:00Z", verdict: "approved" };
  expect(verdictWord({ ...entry, login: "dana" }).text).toBe("approved");
  expect(verdictWord({ ...entry, blocking: 0 }).text).toBe("reported");
  expect(verdictWord({ ...entry, blocking: 0, verdict: "commented" }).text).toBe("reported");
});

it("does not repeat a legacy placeholder count or guessed model and approval", () => {
  const queue = { changeId: "X1", state: "queued" as const, length: 1 };
  const review = { state: "pending", done: 0, needed: 1 };
  expect(reviewsShort({ queue, review })?.text).toBe("Review pending");
  const legacy = council({ lanes: [{ company: "Claude", model: "Opus 5.5", verdict: "approved" }] });
  const shown = councilOf({ queue, review, council: legacy });
  expect(shown?.lanes).toEqual([]);
  expect(shown?.line).not.toContain("Approved");
});

it("clears profile-derived finding credits from old councils without losing the evidence", () => {
  const evidence = { bucket: "note", claim: "Typo", path: "receipt.ts", proof: { kind: "test" as const, command: "bun test" } };
  for (const model of ["Opus 5.5", "GPT-6.3 Astra"]) {
    const legacy = council({ lanes: [{ company: "", model, verdict: "approved" }], findings: [{ ...evidence, by: model }] });
    expect(councilOf({ council: legacy })?.findings).toEqual([{ ...evidence, by: "" }]);
    expect(councilOf({ council: { ...legacy, current: true } })?.findings[0]?.by).toBe(model);
  }
});
