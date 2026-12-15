// A review's findings as a structured list: what `report` takes (hub/reviews/verdict_input.ts), the counts derived from
// it, and how the writer, the PR comment and review_read read it back (hub/reviews/finding_text.ts).
import { expect, test } from "bun:test";
import { decodeFrame } from "../src/hub/lead_calls/decode.ts";
import { encode, readVerdict, refusePlaceholder, type ReviewFinding } from "../src/hub/reviews/verdict_input.ts";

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
    summary: "checked M1, M2 and M3",
    findings: [],
    resolved: [
      { id: "M1", status: "fixed", why: "redacted" },
      { id: "M2", status: "open" },
      { id: "M3", status: "note", why: "Unchanged but outside scope" },
    ],
  });
  expect(withResolved.resolved).toEqual([
    { id: "M1", status: "fixed", why: "redacted" },
    { id: "M2", status: "open" },
    { id: "M3", status: "note", why: "Unchanged but outside scope" },
  ]);
  expect(JSON.parse(encode(withResolved)).resolved).toEqual(withResolved.resolved);
  expect(() => readVerdict({ summary: "s", findings: [], resolved: [{ id: "M1", status: "maybe" }] })).toThrow("status: expected fixed, open or note");
  expect(() => readVerdict({ summary: "s", findings: [], resolved: [{ id: "  ", status: "open" }] })).toThrow("id: expected a non-empty id");

  // Checker per-finding `checks` list validates, derives counts without needing `findings`, and round-trips cleanly.
  const withChecks = readVerdict({
    summary: "F1 upheld (F2 duplicate of F1), F3 refuted, F4 non-blocking",
    checks: [
      { id: "F1", verdict: "upheld", blocking: true, evidence: "divides by zero on empty cart" },
      { id: "F2", verdict: "upheld", blocking: true, duplicateOf: "F1", evidence: "same bug as F1" },
      { id: "F3", verdict: "refuted", blocking: false, evidence: "guarded by caller" },
      { id: "F4", verdict: "upheld", blocking: false, evidence: "naming nit only" },
    ],
  });
  expect(withChecks.blocking).toBe(1);
  expect(withChecks.nonBlocking).toBe(1);
  expect(JSON.parse(encode(withChecks)).checks).toEqual(withChecks.checks);
  expect(
    readVerdict({
      summary: "F1 upheld with empty findings array",
      findings: [],
      checks: [{ id: "F1", verdict: "upheld", blocking: true, evidence: "real bug" }],
    }).blocking,
  ).toBe(1);
  // LeadCall.json schema accepts `checks` on `review_verdict` and rejects invalid verdict values.
  expect(
    decodeFrame({
      id: "c1",
      cwd: "/work/app",
      call: {
        op: "review_verdict",
        summary: "checked 2 findings",
        checks: [
          { id: "F1", verdict: "upheld", blocking: true, evidence: "confirmed" },
          { id: "F2", verdict: "refuted", blocking: false, duplicateOf: "F1", evidence: "same bug" },
        ],
      } as never,
    }).call.op,
  ).toBe("review_verdict");
  expect(() =>
    decodeFrame({
      id: "c1",
      cwd: "/work/app",
      call: { op: "review_verdict", summary: "bad", checks: [{ id: "F1", verdict: "invalid" }] } as never,
    }),
  ).toThrow();
  expect(() => readVerdict({ summary: "s", checks: [{ id: "F1", verdict: "maybe" }] })).toThrow("verdict: expected upheld or refuted");
  expect(() => readVerdict({ summary: "s", checks: [{ id: "F1", verdict: "upheld", duplicateOf: "  " }] })).toThrow("duplicateOf: expected a non-empty id");
});

test("only a near-empty stand-in verdict is refused, naming the words that matched; a real one that mentions placeholders, TODOs or WIP records", () => {
  const refused = (summary: string, claim?: string) => {
    try {
      refusePlaceholder({ blocking: 0, nonBlocking: claim ? 1 : 0, summary, findings: claim ? [{ severity: "nonBlocking", claim }] : [] });
      return undefined;
    } catch (e) {
      return (e as Error).message;
    }
  };
  // Real verdicts on code with placeholders in it, or on this very check (a reviewer's examples).
  for (const real of [
    "Checked the diff: placeholder verdicts are now refused and real ones recorded, tests pass.",
    "Placeholder text in the empty state is fine; checked the copy.",
    "TODO comments left in a.ts are harmless; read the whole diff.",
    "WIP commits are squashed by the train, so nothing blocks here.",
  ]) {
    expect(refused(real)).toBeUndefined();
  }
  expect(refused("Checked the whole diff of a.md and ran its tests.", "TODO left in a.ts:3 drops the error")).toBeUndefined();
  // Stand-ins, each refusal naming what matched.
  expect(refused("Placeholder; will update after checking the diff")).toBe(
    'summary: "Placeholder; will update after checking the diff" reads as a stand-in for the verdict: "Placeholder" in only 7 words, so it was not recorded.',
  );
  expect(refused("TODO")).toBe('summary: "TODO" reads as a stand-in for the verdict: "TODO" in a single word, so it was not recorded.');
  expect(refused("Checked the whole diff of a.md and ran its tests.", "placeholder finding")).toBe(
    'findings[0].claim: "placeholder finding" is only a stand-in, so this verdict was not recorded.',
  );
});
