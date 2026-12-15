// A person's urgent priority orders eligible PRs without displacing work already in CI.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Kit, PROJECT, REPO } from "./train_kit.ts";
import { APPROVAL } from "../src/hub/train/person.ts";
import { BASE_HELD } from "../src/hub/train/restack.ts";
import { WAIT_CI } from "../src/hub/train/records.ts";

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

test("a pending first review cannot take the only place in CI from a ready PR", async () => {
  const k = kit({ reviewWaitMs: 0 });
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

// Change the queue on the first read of live CI, then finish that same check on its next read.
function duringCi(k: Kit, pr: number, changeQueue: () => void) {
  const { changeId } = k.change(pr);
  let watched: string | undefined;
  k.gh.runs = (sha) => {
    if (!watched && k.train.records.wait(changeId, WAIT_CI)?.head === sha) {
      watched = sha;
      changeQueue();
      return [{ id: 1, name: "ci", status: "in_progress", conclusion: null }];
    }
    return [{ id: 1, name: "ci", status: "completed", conclusion: "success" }];
  };
}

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
