// The review gate over the train kit (crates/fleetd/src/hub/reviews tests): one fresh reviewer per patch, verdicts
// bound to the patch they reviewed, blocking findings back to the author, a reviewer ending without a verdict asked
// once then replaced, tools failing not counted against the retries, and findings the lead resolved.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { withReviews } from "../src/hub/reviews/service.ts";
import { compare } from "../src/hub/reviews/rebase.ts";
import { reviewPrompt } from "../src/hub/reviews/rules.ts";
import { Kit } from "./train_kit.ts";

// The train's kit merges and pushes through a real git origin, a git process each: a loaded machine (CI, or a busy
// devbox) takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

function lab() {
  const k = new Kit();
  kits.push(k);
  const reviews = withReviews(k.train, k.host);
  /** The reviewer records a verdict on the head it reviewed: the row `fleetd review verdict` writes, and its event. */
  const verdict = async (taskId: string, sha: string, blocking: number, summary = "looks fine") => {
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, sha, blocking, JSON.stringify({ taskId, prHeadSha: sha, blocking, nonBlocking: 1, summary }));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId, prHeadSha: sha, blocking, nonBlocking: 1 } });
  };
  const ended = async (taskId: string, tail: string, how = "completed") => {
    const t = k.host.tasks.get(taskId)!;
    t.state = how === "completed" ? "done" : how;
    t.resultTail = tail;
    await reviews.handle({ seq: 0, eventType: `task.${how}`, data: { taskId } });
  };
  return { k, reviews, verdict, ended };
}

test("a fresh reviewer per patch; its clean verdict makes the Change ready, and the train merges it", async () => {
  const { k, verdict } = lab();
  k.pr(7, "fleetd/T7-a", { "a.md": "a\n" });
  const change = await k.enqueue(7);
  expect(change.state).toBe("reviewing");
  expect(k.host.spawns.map((s) => [s.title, s.by, s.pr])).toEqual([["Checking: PR 7", "hub:reviews", "https://github.com/acme/storefront/pull/7"]]);
  expect(k.host.spawns[0]!.prompt).toContain(change.headSha);
  // The same head again starts no second reviewer.
  await k.train.step("acme/storefront");
  expect(k.host.spawns.length).toBe(1);
  await verdict("T50", change.headSha, 0);
  expect(k.change(7)).toMatchObject({ state: "ready", reviews: [{ taskId: "T50", blocking: 0, patchId: change.patchId }] });
  await k.settle();
  expect(k.change(7).state).toBe("merged");
});

test("blocking findings go back to the author, and the Change waits for a new head, which gets a new reviewer", async () => {
  const { k, reviews } = lab();
  const report = async (taskId: string, sha: string, findings: unknown[], summary = "looks good", resolved?: { id: string; status: "fixed" | "open"; why?: string }[]) => {
    const blocking = findings.filter((f) => (f as { severity?: string }).severity === "blocking").length;
    const nonBlocking = findings.length - blocking;
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, sha, blocking, JSON.stringify({ taskId, prHeadSha: sha, blocking, nonBlocking, summary, findings, ...(resolved ? { resolved } : {}) }));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId, prHeadSha: sha, blocking, nonBlocking } });
  };
  k.pr(8, "fleetd/T8-a", { "a.md": "a\n" });
  const change = await k.enqueue(8);
  // Single-company blocker with a failing-test repro + a non-blocking note: only the must-fix goes to the author.
  await report("T50", change.headSha, [
    {
      severity: "blocking",
      path: "a.md",
      line: 1,
      claim: "a.md:1 leaks the key",
      repro: { command: "bun test a.test.ts", output: "expected masked key" },
    },
    { severity: "nonBlocking", path: "a.md", line: 1, claim: "nit: rename variable" },
  ]);
  const held = k.change(8);
  expect(held.state).toBe("reviewing");
  expect(held.lastError).toBe(`waiting for a new head: review found 1 must-fix at ${change.headSha.slice(0, 12)}; sent to T8`);
  const [to, text] = k.host.sends.at(-1)!;
  expect(to).toBe("T8");
  expect(text).toContain("a.md:1 leaks the key");
  expect(text).not.toContain("nit: rename variable");
  expect(text).not.toContain("non-blocking");
  expect((await reviews.again(held)).kind).toBe("blocked");
  // The author pushes a fix: a new patch, a new reviewer; the old one counts no more.
  k.pr(8, "fleetd/T8-a", { "b.md": "b\n" });
  await k.settle();
  expect(k.host.spawns.length).toBe(2);
  const moved = k.change(8);
  expect(moved.headSha).not.toBe(change.headSha);
  await report("T51", moved.headSha, [], "looks good", [{ id: "M1", status: "fixed", why: "fixed" }]);
  await k.settle();
  expect(k.change(8).state).toBe("merged");
});

/** A reviewer's result on 2026-11-12, verbatim: the 429 cooldown the node then classed invalid_request. */
const LIMITED_TAIL = `[invalid_request] API Error: Request rejected (429) · All credentials for model claude-fable-5-2 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (reset after 4m15s)
--- stderr tail ---
[claude-code:unrecognized_model] {"model":"claude-fable-5-2","query_source":"sdk"}

Not resumed automatically: API Error: Request rejected (429) · All credentials for model claude-fable-5-2 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again la…, which resuming won't fix. Decide: continue it with instructions (message_agent), split the work, or cancel it.`;

test("reviewers a usage or rate limit stopped are no tries: the next starts at the reset, and the patch never stalls", async () => {
  const { k, ended, verdict } = lab();
  k.pr(13, "fleetd/T13-a", { "a.md": "a\n" });
  const change = await k.enqueue(13);
  for (const [i, reviewer] of ["T50", "T51"].entries()) {
    await ended(reviewer, LIMITED_TAIL, "failed");
    expect(k.change(13).lastError).toStartWith(`review panel: the reviewer ${reviewer} was stopped by a usage or rate limit; it starts again at`);
    // Nothing starts before the reset the error named.
    k.clock.ms += 4 * 60_000;
    await k.train.step("acme/storefront");
    expect(k.host.spawns.length).toBe(i + 1);
    k.clock.ms += 15_000;
    await k.train.step("acme/storefront");
    expect(k.host.spawns.length).toBe(i + 2);
    expect(k.change(13).lastError).toContain(`it has reset: T5${i + 1} reviews it now`);
  }
  expect(k.host.wakes.some((w) => w.includes("no more start until a new head") || w.includes("ended without one"))).toBe(false);
  expect(k.change(13).state).toBe("reviewing");
  // The gate holds as ever: only a recorded clean verdict makes it ready.
  await verdict("T52", change.headSha, 0);
  expect(k.change(13).state).toBe("ready");
});

test("a rebase that moved the approved lines alone carries the approval; one that changed them doesn't", () => {
  const patch = (start: number, lines: string) => `diff --git a/f b/f\nindex 1..2 100644\n--- a/f\n+++ b/f\n@@ -${start},1 +${start},2 @@\n ctx\n${lines}`;
  const approved = patch(10, "+mine\n");
  expect(compare(approved, patch(12, "+mine\n"), "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,0 +1,2 @@\n+x\n+y\n").kind).toBe("unchanged");
  expect(compare(approved, patch(10, "+changed\n"), "").kind).toBe("changed");
});

test("a revert the train opened is reviewed by its own bar, not the reverted PR's brief; any other PR by its brief", async () => {
  const { k } = lab();
  k.pr(7, "fleetd/T7-a", { "a.md": "a\n" });
  k.pr(8, "revert-6-fleetd/T6-b", { "b.md": "b\n" });
  // PR 8 is the train's revert of the merge that turned `mobile` red.
  k.train.records.putRevert("acme/storefront", "f57965bb5aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "mobile", "ea3e927dbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 8, 0);
  await k.enqueue(7);
  await k.enqueue(8);
  const [own, revert] = k.host.spawns.map((s) => s.prompt);
  expect(own).toContain("against the goal and done-when");
  expect(own).not.toContain("revert");
  expect(revert).toContain("the merge train's own revert of f57965bb5: `mobile` went red on the base at ea3e927db");
  expect(revert).toContain("in place of the goal and done-when: it applies cleanly on the base, it undoes f57965bb5 so `mobile` passes again, and it breaks nothing else");
  expect(revert).toContain("The order's brief you were given is the reverted PR's, not this PR's");
  expect(revert).toContain("a miss against that brief is never blocking");
});

test("reviewPrompt lists earlier must-fixes even on a fresh review without a prior reviewed sha", () => {
  const set = { render: (id: string) => `[${id}]` };
  const change = { prUrl: "https://github.com/acme/web/pull/1", repo: "acme/web", prNumber: 1, headSha: "abc123" } as Parameters<typeof reviewPrompt>[1];
  const prompt = reviewPrompt(set, change, undefined, null, undefined, { earlierMustFixes: "M1: `a.ts:1`: leaks the key" });
  expect(prompt).not.toContain("[review.delta]");
  expect(prompt).toContain("M1: `a.ts:1`: leaks the key");
});

test("a PR blocked by findings starts a fresh review when main is merged into it with the same patch id, while non-blocked PRs keep patch-id dedupe", async () => {
  const { k, reviews } = lab();
  const report = async (taskId: string, sha: string, findings: unknown[], resolved?: { id: string; status: "fixed" | "open"; why?: string }[]) => {
    const blocking = findings.filter((f) => (f as { severity?: string }).severity === "blocking").length;
    const nonBlocking = findings.length - blocking;
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, sha, blocking, JSON.stringify({ taskId, prHeadSha: sha, blocking, nonBlocking, summary: "checked", findings, ...(resolved ? { resolved } : {}) }));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId, prHeadSha: sha, blocking, nonBlocking } });
  };

  // 1. Blocked PR whose head moves via update-branch (main merged in, same patch id) gets a fresh review of the new head.
  k.pr(15, "fleetd/T15-a", { "a.md": "a\n" });
  const c1 = await k.enqueue(15);
  expect(k.host.spawns.length).toBe(1);
  await report("T50", c1.headSha, [
    { severity: "blocking", path: "a.md", line: 1, claim: "a.md:1 leaks the key", repro: { command: "bun test", output: "fail" } },
  ]);
  expect(k.change(15).state).toBe("reviewing");
  expect((await reviews.again(k.change(15))).kind).toBe("blocked");

  // Fix lands on main, then GitHub's update-branch merges main into PR #15: new head sha, identical patch id.
  k.commitMain({ "fix-on-main.md": "fixed\n" });
  expect(await k.train.github.updateBranch("acme/storefront", 15, false)).toBe("rebased");
  const head2 = (await k.train.github.pull("acme/storefront", 15)).head.sha.toLowerCase();
  expect(head2).not.toBe(c1.headSha);
  expect(await k.train.github.patchId("acme/storefront", "main", head2)).toBe(c1.patchId!);

  await k.train.step("acme/storefront");
  expect(k.change(15).headSha).toBe(head2);
  expect(k.host.spawns.length).toBe(2);
  expect(k.host.spawns[1]!.prompt).toContain(head2);
  expect(k.host.spawns[1]!.prompt).toContain("M1:");

  await report("T51", head2, [], [{ id: "M1", status: "fixed", why: "fixed on main" }]);
  expect(k.change(15).state).toBe("ready");
  await k.settle();
  expect(k.change(15).state).toBe("merged");

  // 2. Non-blocked PRs (in-flight review and approved ready PR) keep patch-id dedupe when main is merged in.
  k.pr(16, "fleetd/T16-b", { "b.md": "b\n" });
  const c2 = await k.enqueue(16);
  const spawnsAfterPr16 = k.host.spawns.length;
  k.commitMain({ "other-main-1.md": "m1\n" });
  expect(await k.train.github.updateBranch("acme/storefront", 16, false)).toBe("rebased");
  const inFlightHead2 = (await k.train.github.pull("acme/storefront", 16)).head.sha.toLowerCase();
  expect(inFlightHead2).not.toBe(c2.headSha);
  expect(await k.train.github.patchId("acme/storefront", "main", inFlightHead2)).toBe(c2.patchId!);

  await k.train.step("acme/storefront");
  expect(k.change(16).headSha).toBe(inFlightHead2);
  expect(k.host.spawns.length).toBe(spawnsAfterPr16);

  // Clean verdict approves PR #16; another main merge on the ready PR also keeps patch-id dedupe and merges without re-review.
  await report("T52", c2.headSha, []);
  expect(k.change(16).state).toBe("ready");
  k.commitMain({ "other-main-2.md": "m2\n" });
  expect(await k.train.github.updateBranch("acme/storefront", 16, false)).toBe("rebased");
  const readyHead3 = (await k.train.github.pull("acme/storefront", 16)).head.sha.toLowerCase();
  expect(readyHead3).not.toBe(inFlightHead2);
  expect(await k.train.github.patchId("acme/storefront", "main", readyHead3)).toBe(c2.patchId!);

  await k.settle();
  expect(k.host.spawns.length).toBe(spawnsAfterPr16);
  expect(k.change(16).state).toBe("merged");
});
