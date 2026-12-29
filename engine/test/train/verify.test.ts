import { expect } from "bun:test";
import type { Change } from "fleetd/contracts";
import { setup, MINUTE, at, change, db, fixOrders, hubOf, job, leadLines, mergedInTurn, messages, ownTest, pr, reviewed, settle, sha } from "./verify_kit.ts";

setup();

const states = async (t: string, ids: string[]) => Promise.all(ids.map(async (id) => (await change(t, id)).state));

ownTest("reviewed PRs run CI side by side, and each merges on its own green CI with no batch", async ({ a, time }) => {
  for (const n of [1, 2, 3]) pr(a, n);
  const ids = [await reviewed(a, 1), await reviewed(a, 2), await reviewed(a, 3)];
  await settle(a);
  expect(await states(a, ids)).toEqual(["ci", "ci", "ci"]);
  // The second goes green first: it merges at once, the others still in CI.
  time.ms += 5 * MINUTE;
  hubOf(a).ci.set(2, [job(20, 2, "unit", "success")]);
  await settle(a);
  expect(await states(a, ids)).toEqual(["ci", "merged", "ci"]);
  // The third goes red, and again on its one re-run: it goes back to its writer, holding no other.
  hubOf(a).ci.set(3, [job(30, 3, "unit", "failure")]);
  hubOf(a).ci.set(1, [job(10, 1, "unit", "success")]);
  await settle(a);
  expect(hubOf(a).reruns).toEqual([30]);
  hubOf(a).ci.set(3, [job(31, 3, "unit", "failure")]);
  await settle(a);
  await settle(a);
  expect(await states(a, ids)).toEqual(["merged", "merged", "ci_failed"]);
  expect(hubOf(a).merges).toEqual([2, 1]);
  expect(hubOf(a).batches).toBe(0);
});

ownTest("a check red on the base again after its re-run is bisected: the culprit is reverted first, its writer and the lead told once", async ({ a, time }) => {
  const [, second] = await mergedInTurn(a, [1, 2]);
  // Green on the first merge, red from the second, which passed on its own CI.
  hubOf(a).base.set(sha("c", 1), [job(101, 11, "unit", "success")]);
  hubOf(a).base.set(sha("c", 2), [job(102, 12, "unit", "failure")]);
  time.ms += 2 * MINUTE;
  await settle(a);
  // A failure is re-run once first, as in "Test, then merge".
  expect(hubOf(a).reruns).toEqual([102]);
  expect(hubOf(a).reverts).toEqual([]);
  hubOf(a).base.set(sha("c", 2), [job(103, 12, "unit", "failure")]);
  time.ms += 2 * MINUTE;
  await settle(a);
  await settle(a);
  // Bisected onto the second PR: GitHub's revert of it, enqueued under its order at the front of the line.
  expect(hubOf(a).reverts.map((r) => r.split(":")[0])).toEqual(["#2"]);
  expect(hubOf(a).reverts[0]).toContain("Reverts #2");
  const [revert] = await db.admin<{ n: string; data: Change; train_order: string }[]>`select n, data, train_order from changes where team_id = ${a} and pr_number = 502`;
  expect(revert?.data.workstreamId).toBe((await change(a, second!)).workstreamId);
  const [first] = await db.admin<{ min: string }[]>`select min(train_order) as min from changes where team_id = ${a}`;
  expect(revert?.train_order).toBe(first?.min);
  // Its writer hears what to do; the lead hears once, and no fix order opens.
  expect(messages.filter((m) => m.taskId === at[a]!.author && m.text.includes("reverted it in https://github.com/acme/web/pull/502"))).toHaveLength(1);
  const told = (await leadLines(a)).filter((l) => l.includes("reverted:"));
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("https://github.com/acme/web/pull/2");
  // Later passes tell it nothing more and revert nothing more.
  time.ms += 2 * MINUTE;
  await settle(a);
  expect((await leadLines(a)).filter((l) => l.includes("reverted:"))).toHaveLength(1);
  expect(hubOf(a).reverts).toHaveLength(1);
  expect(await fixOrders(a)).toHaveLength(0);
});
