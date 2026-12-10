import { describe, expect, it } from "vitest";
import type { PrCouncil, PrRow } from "../../../shared/contracts";
import { groupsOf, placeOf, primaryChoice } from "./councilWords";
import { listItems, rowMeta } from "./listModel";
import { reviewsShort, stateLine } from "./words";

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

  it("never puts Merge as is on a card, whatever order the workspace sends", () => {
    expect(primaryChoice(STOPPED)?.id).toBe("round");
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

  it("groups findings by what happens to them, a bucket it doesn't know among the notes", () => {
    const f = (bucket: string) => ({ bucket, claim: bucket, by: "Opus 5.5" });
    expect(groupsOf([f("note"), f("later"), f("must")]).map((g) => [g.title, g.findings.map((x) => x.claim)])).toEqual([
      ["Must fix", ["must"]],
      ["Notes", ["note", "later"]],
    ]);
  });
});
