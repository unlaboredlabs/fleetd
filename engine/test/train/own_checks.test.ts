import { expect, test } from "bun:test";
import type { CheckRun, CommitStatus } from "fleetd/hub/train/checks";
import { directChecks, reportsOf } from "../../src/train/own_checks.ts";

const sha = "a".repeat(40);
const run = (id: number, name: string, conclusion: string | null): CheckRun =>
  ({ id, name, status: conclusion === null ? "in_progress" : "completed", conclusion, head_sha: sha });
const passed = run(1, "test", "success");
const other = run(2, "other", "success");
const skipped = run(3, "test", "skipped");
const judge = (names: string[], runs: CheckRun[], statuses: CommitStatus[] = [], complete = true) =>
  directChecks(sha, { names, complete }, reportsOf(runs, statuses));

test("each required check must succeed on the landing commit itself", () => {
  const names = ["test", "fleetd/train"];
  expect(judge(names, [passed]).kind).toBe("green");
  expect(judge(names, [other]).kind).toBe("pending");
  expect(judge(names, []).kind).toBe("pending");
  expect(judge(names, [passed], [], false).kind).toBe("pending");
  expect(judge(names, [{ ...passed, head_sha: "b".repeat(40) }]).kind).toBe("pending");
  expect(judge(names, [{ ...passed, asked_again: true }]).kind).toBe("pending");
  expect(judge(names, [skipped, other])).toMatchObject({ kind: "red", runs: [{ name: "test (skipped)" }] });
  for (const result of ["failure", "neutral", "cancelled", null]) {
    expect(judge(names, [other, run(1, "test", result)]).kind).not.toBe("green");
  }
});

test("without required checks every started job must pass and at least one must run", () => {
  expect(judge([], [skipped]).kind).toBe("pending");
  expect(judge([], [skipped], [], false).kind).toBe("pending");
  expect(judge(["other"], [skipped]).kind).toBe("pending");
  expect(judge([], [other, run(4, "fleetd/train", "failure")]).kind).toBe("red");
  expect(judge([], [skipped, other]).kind).toBe("green");
  expect(judge([], [], [{ context: "fleetd/train", state: "success" }]).kind).toBe("none");
  for (const result of ["failure", "neutral", "cancelled", null]) {
    expect(judge([], [other, run(1, "test", result)]).kind).not.toBe("green");
  }
  expect(judge([], [other], [{ context: "build", state: "pending" }]).kind).toBe("pending");
});

test("jobs with the same display name, even in one workflow, and commit statuses all count", () => {
  const failed = { ...run(1, "test", "failure"), app: { slug: "github-actions" }, run_id: 7 };
  const sibling = { ...failed, id: 2, conclusion: "success" };
  expect(judge(["test"], [run(1, "test", "failure"), run(2, "test", "success")]).kind).toBe("red");
  expect(judge(["test"], [sibling, failed]).kind).toBe("red");
  expect(judge([], [failed, sibling]).kind).toBe("red");
  expect(judge([], [{ ...failed, status: "in_progress", conclusion: null }, sibling]).kind).toBe("pending");
  expect(judge(["test"], [sibling]).kind).toBe("green");
  expect(judge(["test"], [failed, { ...sibling, run_id: 8 }]).kind).toBe("red");
  expect(judge(["test"], [failed, { ...sibling, app: { slug: "other" } }]).kind).toBe("red");
  expect(judge(["test"], [passed], [{ context: "test", state: "failure" }]).kind).toBe("red");
  expect(judge(["test"], [], [{ context: "test", state: "success" }]).kind).toBe("green");
});

test("every pinned App must report the required check itself", () => {
  const sources = [1, 2].map((appId) => ({ name: "test", appId }));
  const read = (...reports: CheckRun[]) => directChecks(sha, { names: ["test"], complete: true, sources }, reports);
  const first = { ...passed, app: { id: 1 } };
  const second = { ...passed, id: 2, app: { id: 2 } };
  expect(read(first, passed).kind).toBe("pending");
  expect(read(first, { ...skipped, app: { id: 3 } }).kind).toBe("pending");
  expect(read(first, { ...second, conclusion: "skipped" }).kind).toBe("red");
  expect(read(first, second).kind).toBe("green");
});
