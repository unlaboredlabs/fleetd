import { expect } from "bun:test";
import { setup, each } from "../hosts/kit.ts";
import { git } from "../hosts/standin.ts";
import { pinned } from "./other_hosts_kit.ts";

setup();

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
