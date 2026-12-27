import { expect, test } from "bun:test";
import { failedTests } from "../src/hub/train/flaky.ts";
import { bisect, repeated, type Seen } from "../src/hub/train/verify.ts";
import { behind, NONE, required, upToDateFrom, upToDateLine, withoutUpToDate } from "../src/hub/train/up_to_date.ts";

test("with no green run to start from, nothing is blamed", () => {
  expect(bisect(["red", "red"])).toEqual({ kind: "unknown" });
  expect(bisect(["none", "cancelled", "red"])).toEqual({ kind: "unknown" });
  expect(bisect(["green", "green"])).toEqual({ kind: "unknown" });
});

test("a run still going between the last green and the first red is waited for", () => {
  expect(bisect(["green", "cancelled", "pending", "red"])).toEqual({ kind: "wait" });
});

test("cancelled runs between are re-run from the middle, halving what is left each time", () => {
  // Seven merges between the last green and the red one, every run cancelled: the culprit is the 5th.
  const truth: Seen[] = ["green", "green", "green", "green", "green", "red", "red", "red", "red"];
  const seen: Seen[] = ["green", "cancelled", "cancelled", "cancelled", "cancelled", "cancelled", "cancelled", "cancelled", "red"];
  let probes = 0;
  for (;;) {
    const step = bisect(seen);
    if (step.kind === "culprit") {
      expect(step.at).toBe(5);
      break;
    }
    expect(step.kind).toBe("probe");
    if (step.kind !== "probe") return;
    seen[step.at] = truth[step.at]!;
    probes++;
  }
  // A binary search: ⌈log2(7 + 1)⌉ re-runs, never one per merge.
  expect(probes).toBeLessThanOrEqual(Math.ceil(Math.log2(7 + 1)));
});

test("a failure repeats when a test the first red run named fails again on the re-run, compared by its own name", () => {
  expect(repeated(["a > times out"], ["a > times out"])).toEqual(["a > times out"]);
  // Its timing, file or describe blocks spelled differently: the same test.
  expect(repeated(["test/a.test.ts > times out 5132ms"], ["a > times out (5029ms)"])).toEqual(["test/a.test.ts > times out 5132ms"]);
  expect(repeated(["a > one", "b > two"], ["c > three", "b > two"])).toEqual(["b > two"]);
  // A different test, or none, failing on the re-run: it didn't repeat.
  expect(repeated(["a > times out"], ["b > no such frame"])).toEqual([]);
  expect(repeated(["a > times out"], [])).toEqual([]);
  // The first run named none (a build or lint failure): only its failing again is there to confirm, as before.
  expect(repeated([], ["a > times out"])).toBeUndefined();
  expect(repeated([], [])).toBeUndefined();
});

test("a log's failed tests are the lines a test runner prints for one, named without time or number", () => {
  const log = [
    // Bun in colour, vitest, Playwright.
    "\u001b[31m✗\u001b[0m cart > restores the basket\u001b[2m [3.71ms]\u001b[0m",
    "   × slow 705ms",
    "   × retried 1ms (retry x1)",
    " FAIL  a.test.ts > cart > slow",
    "  ✘   8 [screens] › qa/screens.spec.ts:36:3 › settings · narrow window (13.7s)",
    "● parser › reads a header",
    // A program's own.
    "✗  git is not installed. Fix: install it",
    "× not there",
    "✘ not there",
  ];
  expect(failedTests(log.map((l) => `2026-10-17T09:00:00.1234567Z ${l}\r\n`).join(""))).toEqual([
    "cart > restores the basket",
    "slow",
    "retried",
    "a.test.ts > cart > slow",
    "[screens] › qa/screens.spec.ts:36:3 › settings · narrow window",
    "parser › reads a header",
  ]);
});

test("a test Bun prints in colour without a time, as it failed within microseconds, is named too", () => {
  // Bun 1.4.3's own bytes.
  const log = [
    "\u001b[0m\u001b[31m✗\u001b[0m\u001b[0m\u001b[1m reads a header\u001b[0m",
    "\u001b[0m\u001b[31m✗\u001b[0m \u001b[0mcart\u001b[2m > \u001b[0mbasket\u001b[2m >\u001b[0m\u001b[1m keeps its order\u001b[0m",
    "\u001b[0m\u001b[31m✗\u001b[0m \u001b[0mcart\u001b[2m >\u001b[0m\u001b[1m is slow\u001b[0m \u001b[0m\u001b[2m[\u001b[1m10.57ms\u001b[0m\u001b[2m]\u001b[0m",
    // A program's own, its title and its fix in bold.
    "\u001b[31m✗\u001b[0m  \u001b[1mGit\u001b[0m not installed. Fix: \u001b[1minstall it\u001b[0m",
    "\u001b[31m✗\u001b[0m  \u001b[1mGit\u001b[0m",
  ];
  expect(failedTests(log.map((l) => `2026-10-17T09:00:00.1234567Z ${l}\r\n`).join(""))).toEqual(["reads a header", "cart > basket > keeps its order", "cart > is slow"]);
});

test("a base requires up-to-date branches through its own ruleset, an organization's, or classic protection", () => {
  const rule = (strict: boolean, source = "Repository", id = 7) => ({
    type: "required_status_checks",
    ruleset_source_type: source,
    ruleset_id: id,
    parameters: { strict_required_status_checks_policy: strict, required_status_checks: [{ context: "fleetd" }] },
  });
  expect(required(upToDateFrom([], null))).toBe(false);
  expect(upToDateFrom([rule(false)], { requiresStrictStatusChecks: false })).toEqual(NONE);
  expect(upToDateFrom([rule(true), rule(true), { type: "deletion", ruleset_id: 8 }], null)).toEqual({ rulesets: [7], orgRulesets: [], classic: false });
  expect(upToDateFrom([rule(true, "Organization", 9)], null)).toEqual({ rulesets: [], orgRulesets: [9], classic: false });
  expect(upToDateFrom([], { requiresStrictStatusChecks: true }).classic).toBe(true);
  // Only that one parameter changes: the required check and every other rule stay.
  const before = [{ type: "deletion" }, rule(true)];
  expect(withoutUpToDate(before)).toEqual([{ type: "deletion" }, rule(false)]);
  expect(upToDateLine("acme/storefront", "main", { rulesets: [7], orgRulesets: [], classic: false })).toContain("one at a time");
  expect(upToDateLine("acme/storefront", "main", { rulesets: [], orgRulesets: [9], classic: false })).toContain("organization owner");
  expect(behind("Head branch is not up to date with the base branch")).toBe(true);
  expect(behind("Base branch was modified. Review and try the merge again.")).toBe(true);
  expect(behind("Required status check \"fleetd\" is expected.")).toBe(false);
});
