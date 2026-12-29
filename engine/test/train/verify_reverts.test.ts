import { expect } from "bun:test";
import { GithubError } from "../../src/github/index.ts";
import { GithubUnavailable } from "../../src/train/host.ts";
import { drain } from "./standin.ts";
import { setup, BASE, MINUTE, TEST, change, db, fixOrders, hubOf, job, leadLines, mergedInTurn, one, ownTest, packagedAndEdge, ranTo, settle, sha, two } from "./verify_kit.ts";

setup();

// The same test fails on two merges, and the one whose CI ends first has no readable log: only that one is left unjudged,
// and the first merge is taken back on the other's (the hub's rows).
for (const [unread, asked] of [[2000, [2000, 1000]], [1000, [1000, 2000]]] as const) {
  ownTest(`a log not to be had on one merge (job ${unread}) holds back no other merge's failure`, async ({ a, time }) => {
    await mergedInTurn(a, [1, 2]);
    const h = hubOf(a);
    h.base.set(BASE, [job(1, 10, "tests", "success")]);
    h.unread = (id) => id === unread;
    for (let i = 0; i < 8; i++) {
      for (const [n, run, id] of [[1, 11, 1000], [2, 12, 2000]] as const) {
        const now = h.reruns.includes(id) ? id + 1 : id;
        h.logs.set(now, TEST);
        // The other's CI still runs, or, the newer merge's, hasn't begun.
        const early = id !== unread && i === 0;
        h.base.set(sha("c", n), early && n === 2 ? [] : [job(now, run, "tests", early ? null : "failure")]);
      }
      time.ms += 4 * MINUTE;
      await settle(a);
    }
    expect([h.reruns, h.reverts.map((r) => r.split(":")[0]), await fixOrders(a)]).toEqual([asked, ["#1"], []]);
  });
}

ownTest("a job cut off twice that somebody re-runs green before the check that repeated it is judged blames no merge", async ({ a, time }) => {
  const { h, show } = await packagedAndEdge(a, time);
  h.timedOut.add(111).add(112);
  const first = ranTo(time.ms, job(120, 13, "edge", "failure"));
  await show(ranTo(time.ms - 17 * MINUTE, job(111, 12, "packaged", "cancelled")), first);
  await show(ranTo(time.ms, job(112, 12, "packaged", "cancelled")), first);
  expect(h.reruns).toEqual([111, 120]);
  const edge = ranTo(time.ms, job(121, 13, "edge", "failure"));
  await show(ranTo(time.ms + MINUTE, job(113, 12, "packaged", "success")), edge);
  expect(h.reverts).toEqual([]);
});

/** PRs 1 and 2 merged; `unit` green on the first, red on the second and again on its re-run: PR 2 bisected and reverted in PR 502. */
async function reverted(t: string, time: { ms: number }): Promise<string> {
  await mergedInTurn(t, [1, 2]);
  hubOf(t).base.set(sha("c", 1), [job(101, 11, "unit", "success")]);
  hubOf(t).base.set(sha("c", 2), [job(102, 12, "unit", "failure")]);
  time.ms += 2 * MINUTE;
  await settle(t);
  hubOf(t).base.set(sha("c", 2), [job(103, 12, "unit", "failure")]);
  time.ms += 2 * MINUTE;
  await settle(t);
  await settle(t);
  expect(hubOf(t).reverts.map((r) => r.split(":")[0])).toEqual(["#2"]);
  const [revert] = await db.admin<{ n: string }[]>`select n from changes where team_id = ${t} and pr_number = 502`;
  // Its reviewer takes its time: the revert waits in review, its turn not come.
  expect((await change(t, `X${revert!.n}`)).state).toBe("reviewing");
  return `X${revert!.n}`;
}

ownTest("a revert still in review when main went green again by itself is dropped: its PR closed with one line, never merged", async ({ a, time }) => {
  const revert = await reverted(a, time);
  // A later push to main (a person's fix, say) made `unit` green again on its head: the revert would break it again.
  hubOf(a).history.unshift(sha("d", 3));
  hubOf(a).base.set(sha("d", 3), [job(104, 13, "unit", "success")]);
  time.ms += 2 * MINUTE;
  await settle(a);
  await settle(a);
  expect(hubOf(a).pulls.get(502)).toMatchObject({ state: "closed", merged: false });
  expect(hubOf(a).merges).not.toContain(502);
  expect(hubOf(a).closed.get(502)).toEqual([
    `Closed by the merge train: \`unit\` is green again on main at ${sha("d", 3).slice(0, 12)}, so this revert of ${sha("c", 2).slice(0, 12)} is no longer needed, and landing it would undo what made it green.`,
  ]);
  expect(await change(a, revert)).toMatchObject({ state: "abandoned", lastError: expect.stringContaining("is green again on main") });
  // The lead hears it left, once.
  expect((await leadLines(a)).filter((l) => l.includes("is green again on main"))).toHaveLength(1);
});

ownTest("a healed revert keeps its green-again reason when the review pass sees its closed PR before dropHealed moves it", async ({ a, time }) => {
  const revert = await reverted(a, time);
  hubOf(a).history.unshift(sha("d", 3));
  hubOf(a).base.set(sha("d", 3), [job(104, 13, "unit", "success")]);
  let raced = 0;
  hubOf(a).onClose = async (n) => {
    if (n !== 502) return;
    raced++;
    // Force the review pass on the other instance to observe the closed PR before dropHealed finishes moving the Change.
    await db.admin`update jobs set due_at = now(), leased_until = null where kind = 'train.reviews' and team_id = ${a}`;
    await drain([two]);
  };
  time.ms += 2 * MINUTE;
  await db.admin`update jobs set due_at = now(), leased_until = null where kind = 'train.step' and team_id = ${a}`;
  await drain([one]);
  await settle(a);
  expect(raced).toBe(1);
  expect(hubOf(a).pulls.get(502)).toMatchObject({ state: "closed", merged: false });
  expect(await change(a, revert)).toMatchObject({ state: "abandoned", lastError: expect.stringContaining("is green again on main") });
  const lines = await leadLines(a);
  expect(lines.filter((l) => l.includes("is green again on main"))).toHaveLength(1);
  expect(lines.filter((l) => l.includes("was closed"))).toHaveLength(0);
});

async function failedHealedClose(a: string, time: { ms: number }, error: Error) {
  const revert = await reverted(a, time);
  const h = hubOf(a);
  h.history.unshift(sha("d", 3));
  h.base.set(sha("d", 3), [job(104, 13, "unit", "success")]);
  h.onClose = async (n) => {
    if (n !== 502) return;
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "open" });
    throw error;
  };
  time.ms += 2 * MINUTE;
  await db.admin`update jobs set due_at = now(), leased_until = null where kind = 'train.step' and team_id = ${a}`;
  await drain([one]);
  h.onClose = undefined;
  h.history.unshift(sha("d", 4));
  h.base.set(sha("d", 4), [job(105, 14, "unit", "failure")]);
  time.ms += 5 * MINUTE;
  await settle(a);
  h.pulls.set(502, { ...h.pulls.get(502)!, state: "closed" });
  time.ms += 2 * MINUTE;
  await settle(a);
  expect((await change(a, revert)).lastError).toContain("was closed");
  const lines = await leadLines(a);
  expect(lines.filter((l) => l.includes("was closed"))).toHaveLength(1);
  expect(lines.filter((l) => l.includes("is green again on main"))).toHaveLength(0);
}

ownTest("a revert whose healed close was refused (403), closed by a person once main is red again, says it was closed", async ({ a, time }) => {
  await failedHealedClose(a, time, new GithubError("Resource not accessible by integration", 403));
});

ownTest("a revert whose healed close went unanswered, closed by a person once main is red again, says it was closed", async ({ a, time }) => {
  await failedHealedClose(a, time, new GithubUnavailable("GitHub did not answer"));
});
