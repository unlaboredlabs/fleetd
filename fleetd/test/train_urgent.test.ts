// Emergency lane: an urgent PR (marked via change_enqueue/spawn_agent or GitHub label `urgent`)
// jumps to the front of its repo's queue, never waits behind a non-urgent batch, runs review and CI
// in parallel, and merges as soon as both pass — never unreviewed or red.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Kit, REPO } from "./train_kit.ts";
import type { Change } from "../src/shared/contracts.ts";
import type { ReviewGate } from "../src/hub/train/service.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

const kit = (...a: ConstructorParameters<typeof Kit>) => {
  const k = new Kit(...a);
  kits.push(k);
  return k;
};

test("an urgent-labelled PR jumps ahead of queued PRs and merges alone first", async () => {
  const k = kit();
  k.pr(11, "fleetd/T11-first", { "first.md": "1\n" });
  k.pr(12, "fleetd/T12-second", { "second.md": "2\n" });
  k.pr(13, "fleetd/T13-urgent", { "urgent.md": "3\n" });
  k.gh.pulls.get(13)!.labels.push("urgent");

  await k.enqueue(11);
  await k.enqueue(12);
  await k.enqueue(13);

  // First step must merge #13 alone, before the #11/#12 batch.
  await k.train.step(REPO);
  expect(k.change(13).state).toBe("merged");
  expect(k.change(13).urgent).toBe(true);
  // #11 and #12 have not merged yet on that first step.
  expect(k.change(11).state).not.toBe("merged");
  expect(k.change(12).state).not.toBe("merged");

  // Next step merges #11 and #12.
  await k.settle();
  expect(k.change(11).state).toBe("merged");
  expect(k.change(12).state).toBe("merged");
  const merges = k.gh.log.filter((l) => l.startsWith("merge #"));
  expect(merges[0]).toBe("merge #13");
});

test("an urgent PR starts CI while review is still pending and merges once both pass", async () => {
  let reviewCalls = 0;
  let releaseReview = false;
  const pendingGate: ReviewGate = {
    review: async (change: Change) => {
      reviewCalls++;
      if (!releaseReview) return { kind: "pending" };
      return { kind: "ready", reviews: [{ taskId: "T9", prHeadSha: change.headSha, patchId: change.patchId!, blocking: 0, nonBlocking: 0 }] };
    },
    resolved: async () => undefined,
    again: async (change: Change) => {
      if (!releaseReview) return { kind: "pending" };
      return { kind: "ready", reviews: [{ taskId: "T9", prHeadSha: change.headSha, patchId: change.patchId!, blocking: 0, nonBlocking: 0 }] };
    },
    rereview: () => false,
  };

  const k = kit();
  k.gate.review = pendingGate.review;
  k.gate.again = pendingGate.again;
  k.pr(21, "fleetd/T21-urgent-par", { "fix.md": "ok\n" });
  k.gh.pulls.get(21)!.labels.push("urgent");

  const queued = await k.enqueue(21);
  expect(queued.state).toBe("reviewing");
  expect(queued.urgent).toBe(true);

  // Start stepping while review is still pending: CI should start in parallel, then wait for review,
  // and merge as soon as review finishes.
  const stepPromise = k.train.step(REPO);
  const deadline = Date.now() + 5_000;
  while (k.change(21).state !== "ci" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(k.change(21).state).toBe("ci");
  expect(reviewCalls).toBeGreaterThan(0);

  // Now review passes: train merges immediately.
  releaseReview = true;
  k.train.reviewRecorded();
  await stepPromise;
  expect(k.change(21).state).toBe("merged");
});

test("an urgent PR never merges if review is blocked or CI is red", async () => {
  const k = kit();
  k.pr(31, "fleetd/T31-urgent-blocked", { "a.md": "1\n" });
  k.gh.pulls.get(31)!.labels.push("urgent");
  k.gate.blocking.add("X1");
  await k.enqueue(31);
  await k.train.step(REPO);
  expect(k.change(31).state).toBe("reviewing");

  k.pr(32, "fleetd/T32-urgent-red", { FAIL: "1\n" });
  k.gh.pulls.get(32)!.labels.push("urgent");
  await k.enqueue(32);
  await k.train.step(REPO);
  expect(k.change(32).state).toBe("ci_failed");
});

test("an urgent label added by a bot or via a GitHub App token is ignored; only a person's urgent label activates the urgent lane", async () => {
  const k = kit();
  k.pr(41, "fleetd/T41-normal", { "a.md": "1\n" });
  k.pr(42, "fleetd/T42-bot-urgent", { "b.md": "2\n" });
  k.pr(43, "fleetd/T43-app-user-urgent", { "c.md": "3\n" });
  const p42 = k.gh.pulls.get(42)!;
  p42.labels.push("urgent");
  p42.labelEvents = [{ event: "labeled", label: { name: "urgent" }, actor: { login: "fleetd[bot]", type: "Bot" } }];
  const p43 = k.gh.pulls.get(43)!;
  p43.labels.push("urgent");
  p43.labelEvents = [{ event: "labeled", label: { name: "urgent" }, actor: { login: "alice", type: "User" }, performed_via_github_app: { id: 123, slug: "fleetd" } }];

  await k.enqueue(41);
  await k.enqueue(42);
  await k.enqueue(43);
  expect(k.change(42).urgent).toBeUndefined();
  expect(k.change(43).urgent).toBeUndefined();
});
