// What the service's own train holds or sends back on GitCafe and on Origin (../hosts/kit.ts), and for how long: a red
// check and its one re-run, an earlier pass that isn't the re-run's, a diff that can't be read, an approval not proven,
// a rule of the base, and a host that isn't connected.
import { expect } from "bun:test";
import { GhError } from "fleetd/hub/train/host_types";
import { setup, each, MIN } from "../hosts/kit.ts";

setup();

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
