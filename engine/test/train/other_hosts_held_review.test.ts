import { expect } from "bun:test";
import { setup, each, MIN } from "../hosts/kit.ts";

setup();

each("a PR whose whole diff can't be read waits with the reason, unreviewed and unmerged", async (k) => {
  const { h } = k;
  h.diffs = false;
  h.open(1);
  await k.enqueue(1).catch(() => {});
  await k.settle(4);
  expect(h.merges).toEqual([]);
  expect(await k.reviews()).toBe(0);
  const change = await k.change(1);
  expect(change.patchId).toBeUndefined();
  expect(change.lastError).toContain("can't be read from the repo's checkout");
  expect(change.lastError).toContain("its git didn't answer");
  h.diffs = true;
  await k.settle(2);
  await k.review(1);
  await k.settle(4);
  expect(h.landed).toEqual([1]);
});

each("a new head never takes over its review while its diff can't be read", async (k) => {
  const { h } = k;
  h.open(1);
  await k.take(1);
  h.diffs = false;
  const head = h.commit("fleetd/pr-1", {}, "more");
  await k.settle(4);
  expect(h.merges).toEqual([]);
  // Back at the start of the line, before any review counts: which change it is isn't known.
  expect(await k.state(1)).toStartWith(`queued: reviews: the whole diff of ${h.repo}@${head.slice(0, 12)} can't be read`);
  h.diffs = true;
  await k.settle(5);
  expect(h.merges.map((m) => m.sha)).toEqual([h.head(1)]);
  expect(h.landed).toEqual([1]);
});

each("where the base requires an approval, a PR holds until one is known to be another person's, up to the merge", async (k) => {
  const { h } = k;
  h.approval = true;
  h.open(1);
  await k.take(1);
  for (const said of [undefined, "REVIEW_REQUIRED", "CHANGES_REQUESTED"]) {
    h.decision = said;
    await k.settle(2);
    expect(h.merges).toEqual([]);
    expect(await k.state(1)).toContain(`approval on ${h.name}`);
  }
  // Taken back while its CI is read.
  h.decision = "APPROVED";
  h.checks = (sha) => {
    h.decision = "REVIEW_REQUIRED";
    return [h.check(sha, "ci", "success")];
  };
  await k.settle(3);
  expect(h.merges).toEqual([]);
  h.checks = (sha) => [h.check(sha, "ci", "success")];
  h.decision = "APPROVED";
  await k.settle(4);
  expect(h.landed).toEqual([1]);
});

each("a rule of the base no PR can meet is named on the PR and to its lead once, and nothing merges past it", async (k) => {
  const { h } = k;
  h.rule = `${h.name} rule requiredReviewThreadResolution blocks every matching pull request`;
  h.open(1);
  await k.take(1);
  await k.settle(2);
  expect(await k.state(1)).toBe(`ready: held by its base's rules: ${h.rule}`);
  await k.settle(5, 5 * MIN);
  expect(h.merges).toEqual([]);
  expect((await k.toLead()).filter((x) => x.includes(h.rule!))).toHaveLength(1);
  h.rule = undefined;
  await k.settle(1, 11 * MIN);
  await k.settle(4);
  expect(h.landed).toEqual([1]);
});
