// The service's own train merging on GitCafe and on Origin (../hosts/kit.ts): one pull request at a time, each rebased
// by git and pinned to the head and base its checks ran on. Nothing merges that isn't known to be what was reviewed and
// checked, whatever moved, went unanswered or stopped in the middle.
import { expect } from "bun:test";
import type { MergeOutcome } from "fleetd/hub/train/host_types";
import { GhError } from "fleetd/hub/train/host_types";
import { each, type Kit, MIN } from "../hosts/kit.ts";
import { git } from "../hosts/standin.ts";

const timedOut = () => new GhError("unavailable", "timed out");
/** Every merge asked for was of its PR's head as it then was, on the base's tip, which that head has in it. */
const pinned = ({ h }: Kit) => {
  for (const { sha, base } of h.merges) expect(git(h.origin, "merge-base", base!.sha, sha)).toBe(base!.sha);
};

each("ready PRs merge one by one, the second rebased by git onto the first and pinned to what its checks ran on", async (k) => {
  const { h, settle } = k;
  h.open(1);
  h.open(2);
  const before = h.head(2);
  await k.take(1, 2);
  // Held until both are ready: a step between the two would take the first alone.
  for (const n of [1, 2]) h.pulls.get(n)!.labels = ["hold"];
  await settle(1);
  for (const n of [1, 2]) expect(await k.state(n)).toStartWith("ready: ");
  for (const n of [1, 2]) h.pulls.get(n)!.labels = [];
  h.checks = (sha) => [h.check(sha, "ci")];
  await settle(1);
  expect(await k.state(2)).toBe(`ready: not in this batch: X1 goes first: ${h.name} has no way to test PRs together, so they merge one by one`);
  h.checks = (sha) => [h.check(sha, "ci", "success")];
  await settle(5);
  expect(h.landed).toEqual([1, 2]);
  expect(h.head(2)).not.toBe(before);
  expect(h.merges[1]).toEqual({ n: 2, sha: h.head(2), base: { ref: "main", sha: h.pulls.get(1)!.merged! } });
  pinned(k);
  for (const n of [1, 2]) expect(await k.change(n)).toMatchObject({ state: "merged", mergedSha: h.pulls.get(n)!.merged });
  expect(git(h.origin, "branch", "--list", "fleetd/train/*")).toBe("");
  expect(k.toWriter()).toEqual([]);
});

each("a PR that conflicts with its base goes back to its writer, its branch as it was", async (k) => {
  const { h } = k;
  h.open(1, { "a.md": "a\n" });
  await k.take(1);
  h.commit("main", { "a.md": "other\n" });
  const head = h.head(1);
  await k.settle();
  expect(h.merges).toEqual([]);
  expect(h.head(1)).toBe(head);
  expect((await k.change(1)).state).toBe("needs_rebase");
  expect(k.toWriter().join("\n")).toContain("conflict");
});

each("with its machine offline a PR behind its base waits, says why, and goes on once it is back", async (k) => {
  const { h } = k;
  h.open(1);
  await k.take(1);
  h.commit("main", { "m.md": "m\n" });
  await k.offline();
  await k.settle();
  expect(h.merges).toEqual([]);
  expect(await k.state(1)).toBe("ready: waiting to be rebased: devbox, where the repo's checkout is, is offline");
  expect(k.toWriter()).toEqual([]);
  await k.online();
  await k.settle(4);
  expect(h.landed).toEqual([1]);
  pinned(k);
});

each("a push while git rebases is never overwritten, and the PR goes on with the new head", async (k) => {
  const { h } = k;
  h.open(1);
  await k.take(1);
  h.commit("main", { "m.md": "m\n" });
  let theirs = "";
  h.onRun = (argv) => {
    if (argv[1] === "push" && theirs === "") theirs = h.commit("fleetd/pr-1", {}, "theirs");
  };
  await k.settle(5);
  expect(theirs).not.toBe("");
  expect(git(h.origin, "log", "--format=%s", h.head(1))).toContain("theirs");
  expect(h.landed).toEqual([1]);
  expect(h.merges.map((m) => m.sha)).toEqual([h.head(1)]);
  pinned(k);
});

each("a head that moved as it merged isn't merged as checked", async (k) => {
  const { h } = k;
  h.open(1);
  await k.take(1);
  const checked = h.head(1);
  h.answers.push(async (land) => {
    h.commit("fleetd/pr-1", {}, "late");
    return await land();
  });
  h.checks = (sha) => [h.check(sha, "ci", sha === checked ? "success" : undefined)];
  await k.settle();
  expect(h.merges.map((m) => m.sha)).toEqual([checked]);
  expect(h.landed).toEqual([]);
  h.checks = (sha) => [h.check(sha, "ci", "success")];
  await k.settle(4);
  expect(h.merges.map((m) => m.sha)).toEqual([checked, h.head(1)]);
  expect(h.landed).toEqual([1]);
});

each("a head pushed with other changes is reviewed anew before it merges", async (k) => {
  const { h } = k;
  h.open(1);
  await k.take(1);
  h.commit("fleetd/pr-1", { "more.md": "more\n" });
  await k.settle();
  expect(h.merges).toEqual([]);
  // Its checks may run meanwhile, and its review is of other changes.
  const { patchId, reviews } = await k.change(1);
  expect(reviews.map((r) => r.patchId)).not.toContain(patchId!);
  await k.review(1);
  await k.settle();
  expect(h.merges.map((m) => m.sha)).toEqual([h.head(1)]);
  expect(h.landed).toEqual([1]);
});

each("a base that moved as it merged is rebased onto and checked anew", async (k) => {
  const { h } = k;
  h.open(1);
  await k.take(1);
  const checked = h.head(1);
  h.answers.push(async (land) => {
    h.commit("main", { "m.md": "m\n" });
    return await land();
  });
  h.checks = (sha) => [h.check(sha, "ci", sha === checked ? "success" : undefined)];
  await k.settle(4);
  expect(h.landed).toEqual([]);
  expect(h.merges).toHaveLength(1);
  h.checks = (sha) => [h.check(sha, "ci", "success")];
  await k.settle(4);
  expect(h.landed).toEqual([1]);
  expect(h.merges).toHaveLength(2);
  expect(h.merges[1]!.sha).not.toBe(checked);
  pinned(k);
});

each("an unclear answer is read back: a merge that landed counts once, and one that didn't is tried again", async (k) => {
  const { h } = k;
  h.open(1);
  h.open(2);
  await k.take(1);
  h.answers.push(async (land) => {
    await land();
    throw timedOut();
  });
  await k.settle(2);
  expect(await k.change(1)).toMatchObject({ state: "merged", mergedSha: h.at("main") });
  await k.take(2);
  h.answers.push(async () => {
    throw timedOut();
  });
  await k.settle(6);
  expect(h.landed).toEqual([1, 2]);
  expect(h.merges.map((m) => m.n)).toEqual([1, 2, 2]);
  pinned(k);
});

each("a merge whose answer is lost counts once what landed is read, on another instance too, and nothing merges before", async (k) => {
  const { h } = k;
  h.open(1);
  h.open(2);
  await k.take(1, 2);
  h.answers.push(async (land) => {
    await land();
    throw timedOut();
  });
  h.unreadLandings = 1000;
  await k.settle(4);
  expect(h.merges).toHaveLength(1);
  expect((await k.change(1)).state).not.toBe("merged");
  expect((await k.change(1)).mergedSha).toBeUndefined();
  expect(await k.state(1)).toContain("the train reads its PR again before anything else merges");
  expect((await k.change(2)).state).toBe("ready");
  h.unreadLandings = 0;
  await k.settle(5);
  expect(await k.change(1)).toMatchObject({ state: "merged", mergedSha: h.pulls.get(1)!.merged });
  expect((await k.change(1)).byHand).toBeUndefined();
  expect(h.landed).toEqual([1, 2]);
  pinned(k);
});

each("what landed not as checked stops the repo's line and is told once, until its lead has looked", async (k) => {
  const { h } = k;
  h.open(1);
  h.open(2);
  await k.take(1, 2);
  h.answers.push(async (): Promise<MergeOutcome> => {
    h.commit("main", { "m.md": "m\n" });
    h.land(1);
    throw timedOut();
  });
  await k.settle(5);
  expect(await k.change(1)).toMatchObject({ state: "ci_failed", lastError: expect.stringContaining("unexpected landing") });
  expect((await k.change(1)).mergedSha).toBeUndefined();
  expect(h.merges).toHaveLength(1);
  expect(await k.state(2)).toContain("held: the line is stopped: X1 (#1) landed, but not as checked");
  expect((await k.toLead()).filter((x) => x.includes("unexpected landing"))).toHaveLength(1);
  // Its lead looked at it and enqueues it again: the line goes on.
  await k.enqueue(1).catch(() => {});
  await k.settle(5);
  expect(h.landed).toEqual([1, 2]);
  expect(h.merges.map((m) => m.n)).toEqual([1, 2]);
});

each("an instance that dies as its merge lands leaves it to the other, which counts it once and asks for none again", async (k) => {
  const { h } = k;
  h.open(1);
  h.open(2);
  await k.take(1, 2);
  let answer = (_: MergeOutcome) => {};
  h.answers.push(async (land) => {
    const landed = await land();
    await new Promise((done) => (answer = done as typeof answer));
    return landed;
  });
  const { left, back } = await k.dies(() => h.merges.length === 1);
  await k.settle(5, undefined, left);
  expect(await k.change(1)).toMatchObject({ state: "merged", mergedSha: h.pulls.get(1)!.merged });
  expect(h.merges.map((m) => m.n)).toEqual([1, 2]);
  answer({ kind: "merged", sha: h.pulls.get(1)!.merged! });
  await back();
  await k.settle(2);
  expect(h.landed).toEqual([1, 2]);
  expect(h.merges).toHaveLength(2);
  pinned(k);
});

each("an instance that dies before its merge lands: the other waits, and a base that moved is checked anew", async (k) => {
  const { h } = k;
  h.open(1);
  await k.take(1);
  let answer = (_: MergeOutcome) => {};
  h.answers.push(() => new Promise((done) => (answer = done)));
  const { left, back } = await k.dies(() => h.merges.length === 1);
  const checked = h.head(1);
  h.commit("main", { "m.md": "m\n" });
  // It may land yet: nothing is asked again for a while.
  await k.settle(1, MIN / 2, left);
  expect(h.merges).toHaveLength(1);
  h.checks = (sha) => [h.check(sha, "ci", sha === checked ? "success" : undefined)];
  await k.settle(4, undefined, left);
  expect(h.merges).toHaveLength(1);
  // The first is back, with an answer of a merge that never was: it writes nothing.
  answer({ kind: "refused", status: 409, message: "Base branch moved" });
  await back();
  h.checks = (sha) => [h.check(sha, "ci", "success")];
  await k.settle(4);
  expect(h.landed).toEqual([1]);
  expect(h.merges).toHaveLength(2);
  pinned(k);
});

each("a PR stacked on another goes to its lead, who is told to merge the parent first", async (k) => {
  const { h } = k;
  h.open(1);
  await k.take(1);
  h.answers.push(async () => ({ kind: "refused", status: 409, message: `Merge parent #7 first. ${h.name} merges the whole stack below this PR.` }));
  await k.settle(4);
  expect(h.landed).toEqual([]);
  expect(h.merges).toHaveLength(1);
  expect((await k.change(1)).state).toBe("ci_failed");
  const lead = (await k.toLead()).join("\n");
  expect(lead).toContain("Merge parent #7 first");
  expect(lead).toContain("once its parent has merged, call `change_enqueue` for it again");
  await k.enqueue(1);
  await k.settle(4);
  expect(h.landed).toEqual([1]);
});

each("side by side in CI, PRs still merge one at a time, and a landing not as checked stops the ones behind it", async (k) => {
  const { h } = k;
  await k.sideBySide();
  let active = 0;
  let peak = 0;
  const once = async (land: () => Promise<MergeOutcome>) => {
    peak = Math.max(peak, ++active);
    await Bun.sleep(50);
    active--;
    if (h.merges.length < 2) return await land();
    h.commit("main", { "m.md": "m\n" });
    h.land(h.merges[1]!.n);
    throw timedOut();
  };
  for (const n of [1, 2, 3]) {
    h.open(n);
    h.answers.push(once);
  }
  await k.take(1, 2, 3);
  await k.settle(6);
  expect(peak).toBe(1);
  expect(h.merges).toHaveLength(2);
  expect((await Promise.all([1, 2, 3].map(async (n) => (await k.change(n)).state))).sort()).toEqual(["ci_failed", "merged", "ready"]);
});
