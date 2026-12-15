import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { APPROVAL } from "../src/hub/train/person.ts";
import { Kit, REPO } from "./train_kit.ts";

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

const merges = (k: Kit) => k.gh.log.filter((l) => l.startsWith("merge #"));

test("a batch member sent back to review while the batch's CI runs does not land with it", async () => {
  const k = kit();
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  k.pr(12, "fleetd/T12-two", { "two.md": "2\n" });
  await k.enqueue(11);
  await k.enqueue(12);
  let sent = false;
  k.gh.runs = (sha) => {
    // The batch's head is in CI: a person's review sends PR 12 back.
    if (!sent && sha === k.gh.headOf("fleetd/train/batch")) {
      sent = true;
      k.gate.blocking.add(k.change(12).changeId);
      k.train.toReview(k.change(12));
    }
    return [{ id: 1, name: "ci", status: "completed", conclusion: "success", html_url: `https://github.com/${REPO}/actions/runs/1` }];
  };
  await k.settle();
  expect(sent).toBe(true);
  expect(k.change(12).state).toBe("reviewing");
  expect(k.gh.pulls.get(12)!.state).toBe("open");
  expect(k.mainLog().some((l) => l.includes("PR 12"))).toBe(false);
  expect(k.change(11).state).toBe("merged");
});

/** `n` passes of the train a minute apart, whether it takes anything or not. */
async function passes(k: Kit, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    k.clock.ms += 61_000;
    await k.train.step(REPO);
  }
}

const mergeCalls = (k: Kit) => k.gh.calls.filter((c) => c.some((a) => a.endsWith("/merge")));

// One at a time where approvals are required.

test("a base that requires an approval: approved PRs merge one at a time, each as itself, never as a batch", async () => {
  const k = kit();
  k.gh.required = ["ci"];
  k.gh.approvals = {};
  for (const n of [11, 12, 13]) k.pr(n, `fleetd/T${n}-x`, { [`f${n}.md`]: `${n}\n` });
  for (const n of [11, 12, 13]) await k.enqueue(n);
  k.approve(11);
  k.approve(12);
  await k.settle(12);
  expect([...k.gh.pulls.values()].some((p) => p.branch.startsWith("fleetd/train/"))).toBe(false);
  expect(merges(k)).toEqual(["merge #11", "merge #12"]);
  expect(k.change(13)).toMatchObject({ state: "ready", lastError: APPROVAL });
  k.approve(13);
  await k.settle();
  expect(merges(k)).toEqual(["merge #11", "merge #12", "merge #13"]);
});

// The merge method the repo allows.

test("squash merges off: the train merges by rebase, and one PR at a time", async () => {
  const k = kit();
  k.gh.methods = ["rebase", "merge"];
  k.pr(21, "fleetd/T21-x", { "x.md": "x\n" });
  k.pr(22, "fleetd/T22-y", { "y.md": "y\n" });
  await k.enqueue(21);
  await k.enqueue(22);
  await k.settle(12);
  expect(merges(k)).toEqual(["merge #21 by rebase", "merge #22 by rebase"]);
  expect([...k.gh.pulls.values()].some((p) => p.branch.startsWith("fleetd/train/"))).toBe(false);
  expect(k.change(22).state).toBe("merged");
});

test("a PR that adds the repo's first workflow waits for its own CI, and red goes back to its author: never merged on review alone", async () => {
  const k = kit();
  k.gh.noCi = true;
  const actions = { slug: "github-actions" };
  k.gh.runs = () => [{ id: 9, name: "ci", status: "completed", conclusion: "failure", app: actions, html_url: `https://github.com/${REPO}/actions/runs/9/job/9` }];
  k.pr(47, "fleetd/T47-ci", { ".github/workflows/ci.yml": "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: false\n" });
  await k.enqueue(47);
  await k.settle();
  expect(k.change(47).state).toBe("ci_failed");
  expect(mergeCalls(k)).toEqual([]);
  expect(k.host.told).toEqual([]);
});

test("a required check is CI even with no workflow and nothing reported yet: the PR waits for it", async () => {
  const k = kit();
  k.gh.noCi = true;
  k.gh.required = ["build"];
  k.pr(44, "fleetd/T44-x", { "x.md": "x\n" });
  await k.enqueue(44);
  await passes(k, 3);
  expect(k.change(44).state).not.toBe("merged");
  expect(mergeCalls(k)).toEqual([]);
  expect(k.host.told).toEqual([]);
});

test("CI that reports only on PRs, not yet on the head a rebase made: the PR waits for it there, never merging on review alone", async () => {
  const k = kit();
  k.gh.noCi = true;
  k.pr(45, "fleetd/T45-x", { "x.md": "x\n" });
  const first = k.gh.headOf("fleetd/T45-x")!;
  let rebased = false;
  // CircleCI reported on the PR's own head; on the head the train's rebase makes, only once told to.
  k.gh.provider = (sha) => (sha === first || rebased ? [["ci/circleci: build", "success"]] : []);
  k.commitMain({ "other.md": "o\n" });
  await k.enqueue(45);
  await passes(k, 3);
  expect(k.change(45).headSha).not.toBe(first);
  expect(k.change(45).state).not.toBe("merged");
  expect(mergeCalls(k)).toEqual([]);
  rebased = true;
  await k.settle();
  expect(k.change(45).state).toBe("merged");
  expect(k.host.told).toEqual([]);
});

test("a repo whose CI can't be read is never taken for one with no CI", async () => {
  const k = kit();
  k.gh.noCi = true;
  k.gh.unreadable = ["workflows"];
  k.pr(39, "fleetd/T39-x", { "x.md": "x\n" });
  await k.enqueue(39);
  await passes(k, 3);
  expect(k.change(39).state).not.toBe("merged");
  expect(mergeCalls(k)).toEqual([]);
  expect(k.host.told).toEqual([]);
});
