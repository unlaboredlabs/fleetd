// A review's findings as a structured list: what `report` takes (hub/reviews/verdict_input.ts), the counts derived from
// it, and how the writer, the PR comment and review_read read it back (hub/reviews/finding_text.ts).
import { expect, test } from "bun:test";
import { findingsText, verdictText, where } from "../src/hub/reviews/finding_text.ts";
import { encode, readVerdict, type ReviewFinding } from "../src/hub/reviews/verdict_input.ts";

const blocking: ReviewFinding = {
  severity: "blocking",
  path: "src/cart.ts",
  line: 42,
  claim: "An empty cart's checkout divides by zero and the page shows NaN.",
  evidence: "total / items.length with items = []",
  repro: { command: "bun test test/cart.test.ts", output: "expected 0, received NaN", test: 'test("empty", () => expect(total([])).toBe(0));' },
};
const minor: ReviewFinding = { severity: "nonBlocking", path: "src/cart.ts", line: 7, endLine: 9, claim: "The name `x` says little." };

test("a verdict with findings takes its counts from the list; counts that disagree with it are refused", () => {
  const v = readVerdict({ blocking: 1, nonBlocking: 1, summary: "Ran test/cart.test.ts: 1 failed.", findings: [blocking, minor] });
  // A blocking verdict whose list is an empty placeholder never records as clean, nor one listing fewer blockers.
  expect(() => readVerdict({ blocking: 1, nonBlocking: 0, summary: "1 blocking: x.ts:3 crashes", findings: [] })).toThrow("blocking: 1, but findings lists 0");
  expect(() => readVerdict({ blocking: 2, nonBlocking: 1, summary: "s", findings: [minor] })).toThrow("blocking: 2, but findings lists 0");
  expect(() => readVerdict({ blocking: 0, nonBlocking: 0, summary: "s", findings: [blocking] })).toThrow("blocking: 0, but findings lists 1");
  expect(v).toEqual({ blocking: 1, nonBlocking: 1, summary: "Ran test/cart.test.ts: 1 failed.", findings: [blocking, minor] });
  // The counts may be left out with a list, never without one.
  expect(readVerdict({ summary: "clean", findings: [] })).toEqual({ blocking: 0, nonBlocking: 0, summary: "clean", findings: [] });
  expect(() => readVerdict({ summary: "clean" })).toThrow("findings: expected the list of findings");
  // An older reviewer's counts and summary still record as before.
  expect(readVerdict({ blocking: 2, nonBlocking: 0, summary: "two" })).toEqual({ blocking: 2, nonBlocking: 0, summary: "two" });
  expect(JSON.parse(encode(v)).findings).toEqual([blocking, minor]);
  expect(JSON.parse(encode(readVerdict({ blocking: 0, nonBlocking: 0, summary: "s" })))).toEqual({ blocking: 0, nonBlocking: 0, summary: "s" });
});

test("a finding the contract doesn't take is refused, naming where", () => {
  const bad = (f: unknown) => () => readVerdict({ summary: "s", findings: [f] });
  expect(bad({ severity: "major", claim: "x" })).toThrow("findings[0].severity: expected blocking or nonBlocking");
  expect(bad({ severity: "blocking", claim: "" })).toThrow("findings[0].claim");
  expect(bad({ severity: "blocking", claim: "x", line: 0 })).toThrow("findings[0].line");
  expect(bad({ severity: "blocking", claim: "x", repro: { command: "c" } })).toThrow("findings[0].repro.output");
  expect(() => readVerdict({ summary: "s", findings: Array.from({ length: 51 }, () => minor) })).toThrow("at most 50");
});

test("findings in words: blocking ones numbered with their evidence and failing test, then the rest, then the summary", () => {
  expect(where(minor)).toBe("src/cart.ts:7-9");
  expect(where({ path: "a.ts" })).toBe("a.ts");
  expect(where({})).toBeUndefined();
  const text = verdictText({ summary: "Ran test/cart.test.ts.", findings: [minor, blocking] });
  expect(text).toBe(
    [
      "Blocking:",
      "1. `src/cart.ts:42`: An empty cart's checkout divides by zero and the page shows NaN.",
      "   Evidence: total / items.length with items = []",
      "   Reproduced at this head with `bun test test/cart.test.ts`:",
      "   ```",
      "   expected 0, received NaN",
      "   ```",
      "   The failing test (commit it with the fix):",
      "   ```",
      '   test("empty", () => expect(total([])).toBe(0));',
      "   ```",
      "",
      "Non-blocking:",
      "- `src/cart.ts:7-9`: The name `x` says little.",
      "",
      "Ran test/cart.test.ts.",
    ].join("\n"),
  );
  // A verdict that listed none is its summary alone, as before.
  expect(verdictText({ summary: "clean" })).toBe("clean");
  // Who found each, when several reviewers' findings are merged.
  expect(findingsText([blocking], () => "the breaker")).toContain("shows NaN. (the breaker)");
  // Output with a fence in it can't close the block around it.
  expect(findingsText([{ ...blocking, repro: { command: "c", output: "```\nboom" } }])).toContain("````\n   ```\n   boom\n   ````");
});
