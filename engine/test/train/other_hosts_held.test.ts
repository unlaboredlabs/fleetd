// What the service's own train holds or sends back on GitCafe and on Origin (../hosts/kit.ts), and for how long: a red
// check and its one re-run, an earlier pass that isn't the re-run's, a diff that can't be read, an approval not proven,
// a rule of the base, and a host that isn't connected.
import { expect } from "bun:test";
import { GhError } from "fleetd/hub/train/host_types";
import { each, MIN } from "../hosts/kit.ts";

each("a red required check never merges: it runs again once, and red again it goes to the writer", async (k) => {
  const { h, time } = k;
  let again: number | undefined;
  h.asking = async () => void (again = time.ms + 1000);
  h.checks = (sha) => [h.check(sha, "ci", "failure", again ?? time.ms - MIN)];
  h.open(1);
  await k.take(1);
  await k.settle(6);
  expect(h.merges).toEqual([]);
  expect(h.again).toHaveLength(1);
  expect((await k.change(1)).state).toBe("ci_failed");
  expect(k.toWriter().join("\n")).toContain("ci");
});

each("after a re-run only a result newer than the request counts, on another instance too", async (k) => {
  const { h, time } = k;
  const first = h.check("", "ci", "failure").id;
  // Before the re-run is in, the host still shows the check's earlier results: the red one, then a pass from before it.
  let shown = (sha: string) => [h.check(sha, "ci", "failure", first)];
  h.checks = (sha) => shown(sha);
  h.open(1);
  await k.take(1);
  // The instance dies as the re-run is asked for, its answer never read.
  let answer = () => {};
  h.asking = () => new Promise<void>((done) => (answer = done));
  const { left, back } = await k.dies(() => h.again.length === 1);
  expect(h.again).toEqual([first]);
  shown = (sha) => [h.check(sha, "ci", "success", first - 1000)];
  await k.settle(5, undefined, left);
  expect(h.merges).toEqual([]);
  answer();
  await back();
  await k.settle(3);
  expect(h.merges).toEqual([]);
  shown = (sha) => [h.check(sha, "ci", "success", time.ms - 1000)];
  await k.settle(4);
  expect(h.landed).toEqual([1]);
  expect(h.again).toHaveLength(1);
});

each("a check that isn't required and is asked for again is waited for, on another instance too", async (k) => {
  const { h, time } = k;
  const first = h.check("", "lint", "failure").id;
  let lint = (sha: string) => h.check(sha, "lint", "failure", first);
  h.checks = (sha) => [h.check(sha, "ci", "success"), lint(sha)];
  h.open(1);
  await k.take(1);
  let answer = () => {};
  h.asking = () => new Promise<void>((done) => (answer = done));
  const { left, back } = await k.dies(() => h.again.length === 1);
  await k.settle(4, undefined, left);
  expect(h.merges).toEqual([]);
  answer();
  await back();
  lint = (sha) => h.check(sha, "lint", "success", time.ms - 1000);
  await k.settle(4);
  expect(h.landed).toEqual([1]);
  expect(h.again).toHaveLength(1);
});

each("a check the host won't run again stands as failed, and is asked for once", async (k) => {
  const { h, time } = k;
  const first = time.ms - MIN;
  h.checks = (sha) => [h.check(sha, "ci", "failure", first)];
  h.asking = async () => {
    throw new GhError("failed", "not allowed", undefined, { status: 403, message: "not allowed" });
  };
  h.open(1);
  await k.take(1);
  await k.settle(5);
  expect(h.merges).toEqual([]);
  expect(h.again).toHaveLength(1);
  expect((await k.change(1)).state).toBe("ci_failed");
});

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

each("a PR of a host fleetd isn't connected to isn't taken, and one in line waits", async (k) => {
  const { h } = k;
  h.open(1);
  h.open(2);
  await k.take(1);
  k.connected(false);
  await k.settle(3);
  expect(h.merges).toEqual([]);
  const why = await k.enqueue(2).then(() => "taken", (e: Error) => e.message);
  expect(why).toContain(h.name);
  k.connected(true);
  await k.settle(4);
  expect(h.landed).toEqual([1]);
});

each("a reviewed PR in a repo with no CI at all merges on its review alone", async (k) => {
  const { h } = k;
  h.checks = () => [];
  h.required = [];
  h.more.workflowFiles = async () => [];
  h.open(1);
  await k.take(1);
  await k.settle(6);
  expect(h.landed).toEqual([1]);
});

each("the same unanswered request is still fixing after a missed read and recovery", async (k) => {
  const { h } = k;
  const asked = [{ kind: "changes", by: "ana", said: [{ by: "ana", text: "Please rename the flag." }], url: `${h.url(1)}#1`, keys: ["review:1"] }];
  let answers = true;
  h.more.people = async (_r: string, numbers: number[]) => {
    if (!answers) throw new GhError("failed", "it didn't answer");
    return new Map(numbers.map((n) => [n, asked]));
  };
  h.open(1);
  await k.enqueue(1);
  await k.settle(2);
  const requested = await k.state(1);
  expect(requested).toContain("requested changes");
  expect(k.toWriter()).toHaveLength(1);
  answers = false;
  await k.settle(1);
  expect(await k.state(1)).toBe(requested);
  answers = true;
  await k.settle(2);
  expect(await k.state(1)).toBe(requested);
  expect(await k.sides()).toEqual([true]);
});
