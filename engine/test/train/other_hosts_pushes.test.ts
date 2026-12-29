import { expect } from "bun:test";
import { setup, each } from "../hosts/kit.ts";
import { pinned, timedOut } from "./other_hosts_kit.ts";

setup();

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
