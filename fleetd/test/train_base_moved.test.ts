// "Test, then merge" lands only a tree its CI ran on, on a repo whose base requires no up-to-date branches: a base that
// moved after a PR's or a batch's CI passed sends its PRs back to be rebased or rebuilt and tested again. "Merge, then
// verify" as before.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import fc from "fast-check";
import { git, gitOut, Kit } from "./train_kit.ts";
import { checkAsync } from "./property/fc.ts";
import { BASE_MOVED } from "../src/hub/train/notes.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

/**
 * A kit whose base takes a PR behind it (no up-to-date rule) and whose CI is green everywhere, the trees it ran on kept.
 * `moveOn`: the first CI read of PR `moveOn`'s head (or of `branch`'s, a batch it is in) while it is in `ci` pushes to
 * main, as a person's merge during its CI.
 */
function kit(moveOn?: number, branch?: string): [Kit, Set<string>] {
  const k = new Kit();
  kits.push(k);
  k.gh.upToDate = false;
  const tested = new Set<string>();
  let moved = false;
  k.gh.runs = (ref) => {
    const sha = gitOut(k.origin, ["rev-parse", ref]) ?? ref;
    // Only a tree CI ran on before it reached main: main's own CI after a merge proves nothing of what was tested first.
    const onMain = gitOut(k.origin, ["merge-base", "--is-ancestor", sha, "main"]) !== undefined;
    if (!onMain) tested.add(git(k.origin, ["rev-parse", `${sha}^{tree}`]));
    const inCi = moveOn !== undefined && k.train.records.latestFor("acme/storefront", moveOn)?.state === "ci";
    if (inCi && !moved && sha === k.gh.headOf(branch ?? k.gh.pulls.get(moveOn!)!.branch)) {
      moved = true;
      k.commitMain({ "other.md": "a person's merge\n" });
    }
    return [{ id: 1, name: "ci", status: "completed", conclusion: "success", html_url: "https://github.com/acme/storefront/actions/runs/1" }];
  };
  return [k, tested];
}

const tree = (k: Kit, sha: string) => git(k.origin, ["rev-parse", `${sha}^{tree}`]);
const merges = (k: Kit) => k.gh.log.filter((l) => l.startsWith("merge #"));

test("main moves after a PR's CI passed, with no up-to-date rule: the train rebases it and lands only the tree its CI ran on", async () => {
  const [k, tested] = kit(7);
  k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" });
  const first = (await k.enqueue(7)).headSha;
  await k.settle();
  const c = k.change(7);
  expect(c.state).toBe("merged");
  // Rebased onto the moved main and tested there, then merged once: never the first head squashed onto the new main.
  expect(c.headSha).not.toBe(first);
  expect(k.gh.log).toContain("rebase #7");
  expect(merges(k)).toEqual(["merge #7"]);
  expect(git(k.origin, ["show", "main:other.md"])).toBe("a person's merge");
  expect(tested.has(tree(k, c.mergedSha!))).toBe(true);
  expect(k.host.eventsOf("change.state").map((e) => `${e.from}→${e.to}`)).toContain("merging→ready");
  // No failed try, and nothing to the writer or the lead about it.
  expect(k.host.wakes.filter((w) => w.includes("gave up") || w.includes("not merged"))).toEqual([]);
  expect(k.host.sends).toEqual([]);
});

test("the PR sent back for a moved base says why while it waits in line", async () => {
  const [k] = kit(7);
  k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" });
  await k.enqueue(7);
  // One pass: CI green, main moved meanwhile, back in line before any merge.
  k.clock.ms += 61_000;
  await k.train.step("acme/storefront");
  const c = k.change(7);
  expect(c.state).toBe("ready");
  expect(c.lastError).toBe(`${BASE_MOVED}main`);
  expect(merges(k)).toEqual([]);
});

test("main unchanged since its CI: the PR merges at once, with no second rebase or CI run", async () => {
  const [k, tested] = kit();
  k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" });
  const queued = await k.enqueue(7);
  await k.settle();
  const c = k.change(7);
  expect(c.state).toBe("merged");
  expect(c.headSha).toBe(queued.headSha);
  expect(k.gh.log.filter((l) => !l.startsWith("label") && !l.startsWith("unlabel"))).toEqual([`status fleetd/train success ${queued.headSha}`, "merge #7"]);
  expect(tested.has(tree(k, c.mergedSha!))).toBe(true);
});

test("Merge, then verify is unchanged: a PR lands on a moved main as it is, for the base's own CI to verify", async () => {
  const [k] = kit(7);
  k.host.mode = "verify_after";
  k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" });
  const queued = await k.enqueue(7);
  // Its line runs beside the pass: each pass waits for it.
  for (let i = 0; i < 4 && k.change(7).state !== "merged"; i++) {
    k.clock.ms += 61_000;
    await k.train.step("acme/storefront");
    await k.train.lanes.idle();
  }
  const c = k.change(7);
  expect(c.state).toBe("merged");
  expect(c.headSha).toBe(queued.headSha);
  expect(k.gh.log).not.toContain("rebase #7");
  expect(merges(k)).toEqual(["merge #7"]);
  expect(git(k.origin, ["show", "main:other.md"])).toBe("a person's merge");
});

test("main unchanged since a batch's CI: two ready PRs land as one batch at once", async () => {
  const [k, tested] = kit();
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  k.pr(12, "fleetd/T12-two", { "two.md": "2\n" });
  await k.enqueue(11);
  await k.enqueue(12);
  await k.settle();
  expect([k.change(11).state, k.change(12).state]).toEqual(["merged", "merged"]);
  const batch = [...k.gh.pulls].find(([, p]) => p.branch === "fleetd/train/batch");
  expect(batch).toBeDefined();
  expect(merges(k)).toEqual([`merge #${batch![0]}`]);
  expect(tested.has(tree(k, k.change(11).mergedSha!))).toBe(true);
});

test("main moves after a batch's CI passed, with no up-to-date rule: its PRs form again on the new main and land only a tree CI ran on", async () => {
  const [k, tested] = kit(11, "fleetd/train/batch");
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  k.pr(12, "fleetd/T12-two", { "two.md": "2\n" });
  await k.enqueue(11);
  await k.enqueue(12);
  // One pass: the batch's CI green, main moved meanwhile, its PRs back in line before any merge, as no failed try.
  k.clock.ms += 61_000;
  await k.train.step("acme/storefront");
  for (const n of [11, 12]) {
    expect(k.change(n).state).toBe("ready");
    expect(k.change(n).lastError).toBe(`${BASE_MOVED}main`);
  }
  expect(merges(k)).toEqual([]);
  await k.settle();
  expect([k.change(11).state, k.change(12).state]).toEqual(["merged", "merged"]);
  // Rebuilt on the moved main and tested there: one merge, of a tree CI ran on, with the person's merge in it.
  expect(merges(k)).toHaveLength(1);
  expect(git(k.origin, ["show", "main:other.md"])).toBe("a person's merge");
  expect(tested.has(tree(k, k.change(11).mergedSha!))).toBe(true);
  expect(k.host.wakes.filter((w) => w.includes("gave up") || w.includes("not merged"))).toEqual([]);
  expect(k.host.sends).toEqual([]);
});

test("a branch GitHub can't rebase (merge commits in it) gets main merged in and lands, never left ready on GitHub's refusal", async () => {
  const [k] = kit();
  k.pr(8, "fleetd/T8-merged-main", { "eight.md": "eight\n" }, { rebaseable: false });
  k.commitMain({ "other.md": "main moved on\n" });
  await k.enqueue(8);
  await k.settle();
  expect(k.change(8).state).toBe("merged");
  expect(k.gh.log).toContain("update #8");
  expect(k.gh.log).not.toContain("refused rebase #8");
  expect(merges(k)).toEqual(["merge #8"]);
});

test("a rebase GitHub refuses though the PR didn't say it can't is followed by main merged in, and the PR lands", async () => {
  const [k] = kit();
  k.pr(9, "fleetd/T9-unsaid", { "nine.md": "nine\n" }, { refusesRebase: true });
  k.commitMain({ "other.md": "main moved on\n" });
  await k.enqueue(9);
  await k.settle();
  expect(k.change(9).state).toBe("merged");
  expect(k.gh.log.filter((l) => /^(refused rebase|update|rebase|merge) #9$/.test(l))).toEqual(["refused rebase #9", "update #9", "merge #9"]);
});

// A person's merge in the train's own window, after it checked the base and before GitHub merged (the invariant hunt's
// counterexample 2): GitHub squashes onto the moved base, a tree no CI ran on. The train reads the merged commit, finds
// its parent isn't the base it checked, and watches it as it watches a "Merge, then verify" merge: a check red there
// is the merge's, re-run once and then blamed, never left because the train waited for it on another tree.

/** Main's run of `ci` on `red` failed; every other run green. */
function redOn(k: Kit, red: string): void {
  k.gh.runs = (ref) => {
    const sha = gitOut(k.origin, ["rev-parse", ref]) ?? ref;
    return [{ id: sha === red ? 2 : 1, name: "ci", status: "completed", conclusion: sha === red ? "failure" : "success", html_url: `https://github.com/acme/storefront/actions/runs/${sha === red ? 2 : 1}/job/${sha === red ? 2 : 1}` }];
  };
}

const watchOf = (k: Kit, sha: string) => k.train.records.watches("acme/storefront").find((w) => w.sha === sha);
const reran = (k: Kit) => [...k.gh.reruns, ...k.gh.failedReruns, ...k.gh.runReruns];

test("a person's merge between the train's base check and a PR's merge: the merged tree is watched as untested, and a check red there is re-run", async () => {
  const [k, tested] = kit();
  k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" });
  await k.enqueue(7);
  k.gh.beforeMerge = () => k.commitMain({ "other.md": "a person's merge\n" });
  await k.settle();
  const c = k.change(7);
  expect(c.state).toBe("merged");
  // GitHub squashed it onto the person's merge: a tree no CI ran on.
  expect(git(k.origin, ["show", "main:other.md"])).toBe("a person's merge");
  expect(tested.has(tree(k, c.mergedSha!))).toBe(false);
  expect(watchOf(k, c.mergedSha!)?.untested).toBe(true);
  redOn(k, c.mergedSha!);
  k.clock.ms += 61_000;
  await k.train.step("acme/storefront");
  expect(reran(k)).toHaveLength(1);
});

test("a person's merge between the train's base check and a batch's merge: the batch's merged tree is watched as untested", async () => {
  const [k, tested] = kit();
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  k.pr(12, "fleetd/T12-two", { "two.md": "2\n" });
  await k.enqueue(11);
  await k.enqueue(12);
  k.gh.beforeMerge = () => k.commitMain({ "other.md": "a person's merge\n" });
  await k.settle();
  expect([k.change(11).state, k.change(12).state]).toEqual(["merged", "merged"]);
  const merged = k.change(11).mergedSha!;
  expect(tested.has(tree(k, merged))).toBe(false);
  expect(watchOf(k, merged)?.untested).toBe(true);
  redOn(k, merged);
  k.clock.ms += 61_000;
  await k.train.step("acme/storefront");
  expect(reran(k)).toHaveLength(1);
});

test("with no merge in the window, the merged tree is the tested one: watched as before, its red check the train already waited for left alone", async () => {
  const [k, tested] = kit();
  k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" });
  await k.enqueue(7);
  await k.settle();
  const c = k.change(7);
  expect(tested.has(tree(k, c.mergedSha!))).toBe(true);
  expect(watchOf(k, c.mergedSha!)?.untested).toBe(false);
  redOn(k, c.mergedSha!);
  k.clock.ms += 61_000;
  await k.train.step("acme/storefront");
  expect(reran(k)).toEqual([]);
});

test("Merge, then verify reads no merged commit: its merge lands on a moved main as before, and is watched as every merge there is", async () => {
  const [k] = kit();
  k.host.mode = "verify_after";
  k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" });
  await k.enqueue(7);
  k.gh.beforeMerge = () => k.commitMain({ "other.md": "a person's merge\n" });
  for (let i = 0; i < 4 && k.change(7).state !== "merged"; i++) {
    k.clock.ms += 61_000;
    await k.train.step("acme/storefront");
    await k.train.lanes.idle();
  }
  const c = k.change(7);
  expect(c.state).toBe("merged");
  expect(merges(k)).toEqual(["merge #7"]);
  expect(watchOf(k, c.mergedSha!)?.untested).toBe(false);
  expect(k.gh.calls.filter((args) => args.some((a) => a.includes("/git/commits/")))).toEqual([]);
});

test("property: a merged commit is watched as untested exactly when it landed a tree no CI ran on, by any merge method, alone or in a batch", async () => {
  await checkAsync(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.constantFrom("squash", "merge", "rebase"), async (handMerge, batch, method) => {
      const [k, tested] = kit();
      try {
        k.gh.methods = [method];
        const prs = batch ? [11, 12] : [7];
        for (const n of prs) k.pr(n, `fleetd/T${n}-change`, { [`f${n}.md`]: `${n}\n` });
        for (const n of prs) await k.enqueue(n);
        if (handMerge) k.gh.beforeMerge = () => k.commitMain({ "other.md": "a person's merge\n" });
        await k.settle();
        const watched = k.train.records.watches("acme/storefront");
        expect(watched.length).toBeGreaterThan(0);
        for (const w of watched) expect(w.untested).toBe(!tested.has(tree(k, w.sha)));
        for (const n of prs) expect(k.change(n).state).toBe("merged");
      } finally {
        k.done();
        kits = kits.filter((x) => x !== k);
      }
    }),
    { runs: 24 },
  );
});
