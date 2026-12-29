import { expect } from "bun:test";
import { GhError } from "fleetd/hub/train/host_types";
import { setup, each } from "../hosts/kit.ts";

setup();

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
