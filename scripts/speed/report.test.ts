import { expect, test } from "bun:test";
import { score, summarize } from "./report.ts";

const minute = 60_000;
const grade = { correctSha: "verified", passMs: 8 * minute, hidden: true, full: true, missed: 0, reverts: 0, lost: 0 };
const attempt = { order: "W1", endMs: 12 * minute, capMs: 10 * minute, grade };
const run = { start: minute, end: 4 * minute, writer: true, model: "gpt-6", input: 100, write: 0, read: 90, output: 5 };
const facts = {
  request: minute, missingThreads: 0, rounds: 3,
  merges: [
    { at: 2 * minute, sha: "preliminary", lines: 4 }, { at: 9 * minute, sha: "verified", lines: 9 },
    { at: 10 * minute, sha: "last", lines: 1 },
  ],
  runs: [run, { ...run, writer: false, model: "claude-opus", write: 20 }],
  rebases: [{ start: minute, end: 3 * minute }, { start: 2 * minute, end: 4 * minute }],
};

test("preliminary landings don't win; concurrent rebase waits count once", () => {
  expect(score(attempt, facts)).toMatchObject({
    success: true, observedFirst: 1, first: 8, last: 9, pass: 7, lines: 14, rounds: 3,
    sendBacks: 2, rebaseMinutes: 3, workerMinutes: 6, peak: 2,
    workers: { fresh: 110, write: 20, read: 180, output: 10, tokens: 320 },
    writers: { fresh: 10, tokens: 105 },
  });
});

test("failures cost the cap and their model usage still counts", () => {
  const failed = score({ ...attempt, grade: { ...grade, correctSha: null, passMs: null, hidden: false } }, { ...facts, merges: [] });
  const success = score(attempt, facts);
  expect(summarize([failed]).perSuccess).toBeNull();
  const report = summarize([success, failed]);
  expect(report.capped?.first).toEqual({ p50: 9, p90: 9.8 });
  expect(report.successful?.first?.p50).toBe(8);
  expect(report.perSuccess?.tokens).toBe(640);
  expect(report.perSuccess?.usd).toBeCloseTo(2 * (0.000123 + 0.000636), 8);
  expect(score({ ...attempt, capMs: 8 * minute }, facts).success).toBe(false);
});

test("unknown grades and incomplete accounting are not successes or free work", () => {
  const ungraded = score({ ...attempt, grade: undefined }, facts);
  expect(summarize([ungraded])).toMatchObject({ successes: null, capped: null, perSuccess: null });
  expect(() => score({ ...attempt, grade: { ...grade, correctSha: "unseen" } }, facts)).toThrow();
  expect(() => score({ ...attempt, grade: { ...grade, full: false } }, facts)).toThrow();
  const partial = score(attempt, { ...facts, runs: [{ ...run, end: 15 * minute }] });
  expect(partial.workerMinutes).toBe(11);
  expect(summarize([partial])).toMatchObject({ successes: 1, perSuccess: null });
  expect(summarize([score(attempt, { ...facts, missingThreads: 1 })]).perSuccess).toBeNull();
  const legacy = score(attempt, { ...facts, runs: [{ ...run, model: null, profileModel: run.model }] });
  expect(legacy.workers).toMatchObject({ inferredModels: 1, missing: 0, tokens: 105 });
});
