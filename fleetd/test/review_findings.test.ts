// A review's findings as a structured list: what `report` takes (hub/reviews/verdict_input.ts), the counts derived from
// it, and how the writer, the PR comment and review_read read it back (hub/reviews/finding_text.ts).
import { expect, test } from "bun:test";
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

  // Round 2+ `resolved` answers by stable must-fix id validate and round-trip cleanly.
  const withResolved = readVerdict({
    summary: "checked M1 and M2",
    findings: [],
    resolved: [
      { id: "M1", status: "fixed", why: "redacted" },
      { id: "M2", status: "open" },
    ],
  });
  expect(withResolved.resolved).toEqual([
    { id: "M1", status: "fixed", why: "redacted" },
    { id: "M2", status: "open" },
  ]);
  expect(JSON.parse(encode(withResolved)).resolved).toEqual(withResolved.resolved);
  expect(() => readVerdict({ summary: "s", findings: [], resolved: [{ id: "M1", status: "maybe" }] })).toThrow("status: expected fixed or open");
  expect(() => readVerdict({ summary: "s", findings: [], resolved: [{ id: "  ", status: "open" }] })).toThrow("id: expected a non-empty id");
});
