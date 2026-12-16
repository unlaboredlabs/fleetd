import { expect, test } from "bun:test";
import { landingAudit } from "./activity.ts";
import { score, summarize } from "./report.ts";

const minute = 60_000;
const grade = { correctSha: "verified", passMs: 8 * minute, hidden: true, full: true, missed: 0, reverts: 0, lost: 0 };
const attempt = { order: "W1", endMs: 12 * minute, capMs: 10 * minute, grade };
const run = { start: minute, end: 4 * minute, writer: true, model: "gpt-6", input: 100, write: 0, read: 90, output: 5 };
const facts = {
  request: minute, missingThreads: 0, rounds: 3,
  merges: [
    { repo: "example", pr: 1, at: 2 * minute, sha: "preliminary", lines: 4 },
    { repo: "example", pr: 2, at: 9 * minute, sha: "verified", lines: 9 },
    { repo: "example", pr: 3, at: 10 * minute, sha: "last", lines: 1 },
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

test("only grading waits up to each endpoint stop its clock, without double counting", () => {
  const gradeQueues: [number, number][] = [[3 * minute, 5 * minute], [4 * minute, 6 * minute], [8 * minute, 11 * minute]];
  const trial = { ...attempt, capMs: 4 * minute, gradeQueues };
  expect(score(trial, facts)).toMatchObject({
    success: true, observedFirst: 1, gradeQueueMinutes: 6, pass: 4, first: 4, last: 4, workerMinutes: 6,
  });
  expect(score({ ...trial, capMs: 3 * minute }, facts)).toMatchObject({ success: false, first: 3 });
  expect(() => score({ ...trial, gradeQueues: [[2, 1]] }, facts)).toThrow();
});

test("audit uses full main SHA and GitHub event time, keeping the train timestamp", async () => {
  const landing = { repo: "github.com/example/project", pr: 14, sha: "a".repeat(40), at: 5500 };
  const event = { ref: "refs/heads/main", after: landing.sha, timestamp: "1970-01-01T00:00:05Z" };
  const check = landingAudit(async (repo, kind) => [
    { ...event, activity_type: kind, ref: "refs/heads/other" },
    { ...event, activity_type: kind, after: landing.sha.slice(0, 12) },
    { ...event, activity_type: kind, after: repo === "example/project" && kind === "push" ? "b".repeat(40) : landing.sha },
  ]);
  expect(await check(landing)).toEqual({ pr: 14, trainMs: 5500, activity: "pr_merge", githubMs: 5000, deltaMs: 500 });
  expect(await check({ ...landing, repo: "github.com/example/other" })).toMatchObject({ activity: "push" });
  expect(await check({ ...landing, sha: "c".repeat(40) })).toMatchObject({ activity: "unknown", githubMs: null });
  const unavailable = landingAudit(async () => { throw Error("unavailable"); });
  expect(await unavailable(landing)).toMatchObject({ activity: "unknown", deltaMs: null });
});
