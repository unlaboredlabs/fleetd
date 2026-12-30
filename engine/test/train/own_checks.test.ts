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
  expect(judge([], [skipped]).kind).toBe("red");
  expect(judge([], [skipped, other]).kind).toBe("green");
  expect(judge([], [], [{ context: "fleetd/train", state: "success" }]).kind).toBe("none");
  for (const result of ["failure", "neutral", "cancelled", null]) {
    expect(judge([], [other, run(1, "test", result)]).kind).not.toBe("green");
  }
  expect(judge([], [other], [{ context: "build", state: "pending" }]).kind).toBe("pending");
});

test("only a later attempt can replace an earlier result, never another workflow, App or status", () => {
  const failed = { ...run(1, "test", "failure"), app: { slug: "github-actions" }, run_id: 7 };
  const retry = { ...failed, id: 2, conclusion: "success" };
  expect(judge(["test"], [run(1, "test", "failure"), run(2, "test", "success")]).kind).toBe("red");
  expect(judge(["test"], [retry, failed]).kind).toBe("green");
  expect(judge(["test"], [failed, { ...retry, run_id: 8 }]).kind).toBe("red");
  expect(judge(["test"], [failed, { ...retry, app: { slug: "other" } }]).kind).toBe("red");
  expect(judge(["test"], [passed], [{ context: "test", state: "failure" }]).kind).toBe("red");
  expect(judge(["test"], [], [{ context: "test", state: "success" }]).kind).toBe("green");
});
