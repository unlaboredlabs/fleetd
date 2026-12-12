// A person's urgent priority orders eligible PRs without displacing work already in CI.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Kit, PROJECT, REPO } from "./train_kit.ts";
import { APPROVAL } from "../src/hub/train/person.ts";
import { BASE_HELD } from "../src/hub/train/restack.ts";
import { WAIT_CI } from "../src/hub/train/records.ts";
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

for (const mode of ["test_first", "verify_after"] as const) {
  test(`${mode}: a pending first review cannot take the only place in CI from a ready PR`, async () => {
    const k = kit({ reviewWaitMs: 0 });
    k.host.mode = mode;
    k.commitMain({ ".fleetd/train.json": JSON.stringify({ ciAtOnce: 1 }) });
    k.pr(21, "fleetd/T21-fix", { "fix.md": "fix\n" });
    k.pr(22, "fleetd/T22-ready", { "ready.md": "ready\n" });
    const review = k.gate.review.bind(k.gate);
    k.gate.review = async (c) => c.prNumber === 21 ? { kind: "pending" } : review(c);
    await k.enqueue(21);
    await k.enqueue(22);
    k.train.setUrgent(REPO, 21, true);

    await k.train.step(REPO);
    await k.train.lanes.idle();
    expect(k.change(22).state).toBe("merged");
    expect(k.change(21).state).toBe("reviewing");
    expect(k.change(21).reviews).toHaveLength(0);

    k.gate.review = review;
    await k.train.step(REPO);
    await k.train.lanes.idle();
    expect(k.change(21).state).toBe("merged");
  });
}

// Change the queue on the first read of live CI, then finish that same check on its next read.
function duringCi(k: Kit, pr: number, changeQueue: () => void, result: "success" | "failure" = "success") {
  const { changeId } = k.change(pr);
  let watched: string | undefined;
  k.gh.runs = (sha) => {
    if (!watched && k.train.records.wait(changeId, WAIT_CI)?.head === sha) {
      watched = sha;
      changeQueue();
      return [{ id: 1, name: "ci", status: "in_progress", conclusion: null }];
    }
    return [{ id: 1, name: "ci", status: "completed", conclusion: sha === watched ? result : "success" }];
  };
}

test("marking a PR awaiting review urgent does not stop ordinary CI or reserve its follower", async () => {
  const k = kit({ pipelineDepth: 2 });
  k.pr(61, "fleetd/T61-running", { "first.md": "first\n" });
  k.pr(62, "fleetd/T62-next", { "next.md": "next\n" }, { labels: ["hold"] });
  k.pr(63, "fleetd/T63-pending", { "fix.md": "fix\n" });
  const review = k.gate.review.bind(k.gate);
  k.gate.review = async (c) => c.prNumber === 63 ? { kind: "pending" } : review(c);
  for (const n of [61, 62, 63]) await k.enqueue(n);
  duringCi(k, 61, () => {
    k.train.setUrgent(REPO, 63, true);
    k.gh.pulls.get(62)!.labels = [];
  });

  await k.train.step(REPO);
  expect(k.change(63).urgent).toBe(true);
  expect(k.change(63).state).toBe("reviewing");
  expect(k.change(61).state).toBe("merged");
  expect(k.change(62).state).toBe("merged");
});

test("an urgent re-review wins a follower conflict with an ordinary ready PR", async () => {
  const k = kit({ pipelineDepth: 2, reviewWaitMs: 0 });
  k.pr(11, "fleetd/T11-lead", { lead: "lead\n" });
  k.pr(12, "fleetd/T12-normal", { same: "normal\n" }, { labels: ["hold"] });
  k.pr(13, "fleetd/T13-fix", { same: "fix\n" }, { labels: ["hold"] });
  for (const n of [11, 12, 13]) await k.enqueue(n);
  k.pr(13, "fleetd/T13-fix", { same: "updated fix\n" }, { labels: ["hold"] });
  const review = k.gate.review.bind(k.gate);
  k.gate.rereview = () => true;
  k.gate.review = async (c) => c.prNumber === 13 && c.state !== "ci" ? { kind: "pending" } : review(c);
  duringCi(k, 11, () => {
    for (const n of [12, 13]) k.gh.pulls.get(n)!.labels = [];
    k.train.setUrgent(REPO, 13, true);
  });

  await k.train.step(REPO);
  expect(k.change(11).state).toBe("merged");
  expect(k.change(13).state).toBe("merged");
  expect(k.change(12).state).toBe("ready");
});

for (const held of [false, true]) {
  test(`after a red batch, ${held ? "a held urgent PR leaves solo retries free" : "an eligible urgent PR goes before solo retries"}`, async () => {
    const k = kit({ pipelineDepth: 1 });
    for (const n of [11, 12, 13]) {
      k.pr(n, `fleetd/T${n}-change`, { [`${n}.md`]: `${n}\n` }, { labels: n === 13 ? ["hold"] : [] });
      await k.enqueue(n);
    }
    duringCi(k, 11, () => {
      if (!held) k.gh.pulls.get(13)!.labels = [];
      k.train.setUrgent(REPO, 13, true);
    }, "failure");

    await k.train.step(REPO);
    expect(k.change(13).urgent).toBe(true);
    if (held) {
      expect(k.change(13).state).toBe("ready");
      expect(k.gh.log.filter((line) => line.startsWith("merge #"))).toEqual(["merge #11", "merge #12"]);
    } else {
      await k.train.step(REPO);
      expect(k.gh.log.find((line) => line.startsWith("merge #"))).toBe("merge #13");
    }
  });
}

test("a ready urgent PR goes next without sending a healthy batch back to the queue", async () => {
  const k = kit({ pipelineDepth: 1 });
  for (const n of [71, 72, 73, 74]) {
    k.pr(n, `fleetd/T${n}-change`, { [`${n}.md`]: `${n}\n` }, { labels: n > 72 ? ["hold"] : [] });
    await k.enqueue(n);
  }
  duringCi(k, 71, () => {
    for (const n of [73, 74]) k.gh.pulls.get(n)!.labels = [];
    k.train.setUrgent(REPO, 74, true);
  });

  await k.train.step(REPO);
  expect(k.change(74).urgent).toBe(true);
  expect(k.change(71).state).toBe("merged");
  expect(k.change(72).state).toBe("merged");
  expect(k.change(74).state).toBe("ready");
  await k.train.step(REPO);
  expect(k.change(74).state).toBe("merged");
  expect(k.change(73).state).toBe("ready");
  await k.train.step(REPO);
  expect(k.change(73).state).toBe("merged");
});

test("verify_after: an urgent PR takes the next free place, not an extra one", async () => {
  const k = kit();
  k.host.mode = "verify_after";
  k.commitMain({ ".fleetd/train.json": JSON.stringify({ ciAtOnce: 1 }) });
  for (const n of [81, 82, 83]) {
    k.pr(n, `fleetd/T${n}-change`, { [`${n}.md`]: `${n}\n` });
    await k.enqueue(n);
  }
  k.train.setUrgent(REPO, 82, true);
  k.train.setUrgent(REPO, 83, true);
  const busy = k.train.lanes.of(REPO);
  busy.add("X-already-in-ci");
  await k.train.step(REPO);
  await k.train.lanes.idle();
  expect(k.change(82).state).toBe("ready");
  expect(k.change(82).lastError).toContain("waiting for a free place in CI");
  // Clearing priority while waiting puts #82 back behind #81; only #83 should jump the queue.
  k.train.setUrgent(REPO, 82, false);
  busy.delete("X-already-in-ci");
  for (const n of [83, 81, 82]) {
    await k.train.step(REPO);
    await k.train.lanes.idle();
    expect(k.change(n).state).toBe("merged");
  }
  expect(k.gh.log.filter((line) => line.startsWith("merge #"))).toEqual(["merge #83", "merge #81", "merge #82"]);
});

test("an urgent PR can still overlap CI with a re-review, but not merge on the old review", async () => {
  const k = kit({ reviewWaitMs: 0 });
  k.pr(23, "fleetd/T23-fix", { "fix.md": "first\n" });
  const first = await k.enqueue(23);
  k.train.setUrgent(REPO, 23, true);
  k.pr(23, "fleetd/T23-fix", { "fix.md": "updated\n" });
  const review = k.gate.review.bind(k.gate);
  k.gate.rereview = () => true;
  k.gate.review = async () => ({ kind: "pending" });
  let ran = false;
  duringCi(k, 23, () => { ran = true; });
  await k.train.step(REPO);
  expect(ran).toBe(true);
  expect(k.change(23).patchId).not.toBe(first.patchId);
  expect(k.change(23).state).toBe("reviewing");
  k.gate.review = review;
  await k.train.step(REPO);
  expect(k.change(23).state).toBe("merged");
});

test("urgent PRs waiting on approval, a dependency or a closed base leave the dependency free to land", async () => {
  const k = kit();
  k.gh.approvals = {};
  const base = k.pr(91, "fleetd/T91-base", { "base.md": "base\n" }, { approved: true });
  await k.enqueue(91);
  k.pr(92, "fleetd/T92-approval", { "approval.md": "approval\n" });
  await k.enqueue(92);
  const prUrl = k.pr(93, "fleetd/T93-dependent", { "next.md": "next\n" }, { approved: true });
  await k.train.enqueue(PROJECT, { taskId: "T93", prUrl, after: [base] });
  k.pr(94, "fleetd/T94-closed", { "closed.md": "closed\n" }, { state: "closed" });
  k.pr(95, "fleetd/T95-stacked", { "stacked.md": "stacked\n" }, { base: "fleetd/T94-closed", approved: true });
  await k.enqueue(95);
  for (const n of [92, 93, 95]) k.train.setUrgent(REPO, n, true);

  await k.train.step(REPO);
  expect(k.change(91).state).toBe("merged");
  expect(k.change(92).lastError).toBe(APPROVAL);
  expect(k.change(93).state).toBe("ready");
  expect(k.change(95).lastError).toStartWith(BASE_HELD);
  await k.train.step(REPO);
  expect(k.change(93).state).toBe("merged");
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

  await k.train.step(REPO);
  expect(k.change(55).state).toBe("merged");
});
