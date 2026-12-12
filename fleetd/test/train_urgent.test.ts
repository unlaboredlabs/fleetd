// Emergency lane: an urgent PR (marked by a person via `pr_priority`, never by GitHub labels)
// jumps to the front of its repo's queue, never waits behind a non-urgent batch, runs review and CI
// in parallel, and merges as soon as both pass — never unreviewed or red, and ineligible urgent PRs
// never starve ordinary batches.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Kit, REPO } from "./train_kit.ts";
import type { Change } from "../src/shared/contracts.ts";
import type { ReviewGate } from "../src/hub/train/service.ts";
import { ROUND_LIMIT_PREFIX } from "../src/hub/train/notes.ts";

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

test("an urgent PR jumps ahead of queued PRs and merges alone first, and clearing urgent restores FIFO order", async () => {
  const k = kit();
  k.pr(11, "fleetd/T11-first", { "first.md": "1\n" });
  k.pr(12, "fleetd/T12-second", { "second.md": "2\n" });
  k.pr(13, "fleetd/T13-urgent", { "urgent.md": "3\n" });

  await k.enqueue(11);
  await k.enqueue(12);
  await k.enqueue(13);

  // Mark #13 urgent (moves to position 0), then clear it (restores position 2), then mark #13 urgent again.
  k.train.setUrgent(REPO, 13, true);
  expect(k.change(13).urgent).toBe(true);
  expect(k.train.records.positioned([k.change(13)])[0]!.position).toBe(0);
  k.train.setUrgent(REPO, 13, false);
  expect(k.change(13).urgent).toBeUndefined();
  expect(k.train.records.positioned([k.change(13)])[0]!.position).toBe(2);
  k.train.setUrgent(REPO, 13, true);
  expect(k.change(13).urgent).toBe(true);
  expect(k.train.records.positioned([k.change(13)])[0]!.position).toBe(0);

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

  const queued = await k.enqueue(21);
  expect(queued.state).toBe("reviewing");
  k.train.setUrgent(REPO, 21, true);
  expect(k.change(21).urgent).toBe(true);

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
  k.gate.blocking.add("X1");
  await k.enqueue(31);
  k.train.setUrgent(REPO, 31, true);
  await k.train.step(REPO);
  expect(k.change(31).state).toBe("reviewing");

  k.pr(32, "fleetd/T32-urgent-red", { FAIL: "1\n" });
  await k.enqueue(32);
  k.train.setUrgent(REPO, 32, true);
  await k.train.step(REPO);
  expect(k.change(32).state).toBe("ci_failed");
});

test("GitHub urgent label alone does not activate urgent priority", async () => {
  const k = kit();
  k.pr(41, "fleetd/T41-normal", { "a.md": "1\n" });
  k.pr(42, "fleetd/T42-labelled", { "b.md": "2\n" });
  k.gh.pulls.get(42)!.labels.push("urgent");

  await k.enqueue(41);
  await k.enqueue(42);
  expect(k.change(42).urgent).toBeUndefined();
});

test("ineligible urgent PRs (blocked, held, draft, round-limited) do not starve or preempt ordinary PRs", async () => {
  const k = kit();
  // Blocked urgent PR
  k.pr(51, "fleetd/T51-blocked", { "a.md": "1\n" });
  k.gate.blocking.add("X1");
  await k.enqueue(51);
  k.train.setUrgent(REPO, 51, true);

  // Held urgent PR
  k.pr(52, "fleetd/T52-held", { "b.md": "2\n" });
  k.gh.pulls.get(52)!.labels.push("hold");
  await k.enqueue(52);
  k.train.setUrgent(REPO, 52, true);

  // Draft urgent PR
  k.pr(53, "fleetd/T53-draft", { "c.md": "3\n" });
  k.gh.pulls.get(53)!.draft = true;
  await k.enqueue(53);
  k.train.setUrgent(REPO, 53, true);

  // Round-limited urgent PR (heldFor === "review")
  k.pr(54, "fleetd/T54-limit", { "d.md": "4\n" });
  k.gate.blocking.add("X4");
  await k.enqueue(54);
  k.train.setUrgent(REPO, 54, true);
  k.train.records.note(k.change(54).changeId, `${ROUND_LIMIT_PREFIX}3 rounds`);

  // Ordinary ready PR #55 must not be preempted or starved by any of them.
  k.pr(55, "fleetd/T55-ordinary", { "e.md": "5\n" });
  await k.enqueue(55);

  expect(await k.train.hasUrgentWaiting(REPO)).toBe(false);
  await k.train.step(REPO);
  expect(k.change(55).state).toBe("merged");
});
