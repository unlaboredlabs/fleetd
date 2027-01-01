import { expect } from "bun:test";
import type { MergeOutcome } from "fleetd/hub/train/host_types";
import { setup, each, MIN } from "../hosts/kit.ts";
import { pinned, timedOut } from "./other_hosts_kit.ts";

setup();

each("a successful retry with a new run ID unblocks the same head", async k => {
  const { h, time } = k;
  let again: number | undefined;
  h.asking = async () => void (again = time.ms + 1000);
  h.checks = sha => [h.check(sha, "ci", "failure", again ?? time.ms - MIN)];
  h.open(1);
  await k.take(1);
  await k.settle(6);
  expect((await k.change(1)).state).toBe("ci_failed");
  const at = time.ms + 1000;
  h.checks = sha => [h.check(sha, "ci", "success", at)];
  time.ms += 31 * MIN;
  await k.settle(6);
  expect((await k.change(1)).state).toBe("merged");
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
