import { expect } from "bun:test";
import type { MergeOutcome } from "fleetd/hub/train/host_types";
import { setup, each } from "../hosts/kit.ts";
import { timedOut } from "./other_hosts_kit.ts";

setup();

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
