// "Test, then merge" lands only a tree its CI ran on, on a repo whose base requires no up-to-date branches: a base that
// moved after a PR's or a batch's CI passed sends its PRs back to be rebased or rebuilt and tested again. "Merge, then
// verify" as before.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { GhRunner } from "../src/hub/train/gh.ts";
import { git, gitOut, Kit } from "./train_kit.ts";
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
 * main, as a person's merge during its CI. `wrap`: a stand-in between the train and the fake GitHub.
 */
function kit(moveOn?: number, branch?: string, wrap?: (gh: GhRunner) => GhRunner): [Kit, Set<string>] {
  const k = new Kit({}, wrap);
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

// The same window, and the hub gone right after GitHub merged (the nightly's model found it, seed 804091324): the train
// that restarts finishes the merge it never heard back from, and watches it as its own, untested where GitHub squashed
// it onto the moved base. Before, the restart marked it merged and never watched it at all.

/** GitHub as a hub that dies at its first merge sees it: the merge done, its answer never read. */
function dieAfterMerge(died: () => void): (gh: GhRunner) => GhRunner {
  let dead = false;
  return (gh) => ({
    async run(args) {
      const merging = !dead && args.includes("PUT") && args.some((a) => a.endsWith("/merge"));
      const out = await gh.run(args);
      if (!merging) return out;
      dead = true;
      died();
      return new Promise(() => {});
    },
  });
}

for (const moved of [true, false]) {
  test(`a hub gone right after GitHub merged a lone PR${moved ? " onto a main moved in the window" : ""}: the restarted train watches it as ${moved ? "untested" : "tested"}`, async () => {
    let died!: () => void;
    const gone = new Promise<void>((r) => (died = r));
    const [k, tested] = kit(undefined, undefined, dieAfterMerge(died));
    k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" });
    await k.enqueue(7);
    if (moved) k.gh.beforeMerge = () => k.commitMain({ "other.md": "a person's merge\n" });
    void k.settle();
    await gone;
    expect(k.gh.pulls.get(7)!.merged).toBe(true);
    expect(k.change(7).state).toBe("merging");
    k.clock.ms += 61_000;
    await k.restarted().step("acme/storefront");
    const c = k.change(7);
    expect(c.state).toBe("merged");
    expect(tested.has(tree(k, c.mergedSha!))).toBe(!moved);
    expect(watchOf(k, c.mergedSha!)?.untested).toBe(moved);
  });
}

test("a hub gone right after GitHub merged a batch onto a main moved in the window: the restarted train watches it as untested", async () => {
  let died!: () => void;
  const gone = new Promise<void>((r) => (died = r));
  const [k, tested] = kit(undefined, undefined, dieAfterMerge(died));
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  k.pr(12, "fleetd/T12-two", { "two.md": "2\n" });
  await k.enqueue(11);
  await k.enqueue(12);
  k.gh.beforeMerge = () => k.commitMain({ "other.md": "a person's merge\n" });
  void k.settle();
  await gone;
  expect([k.change(11).state, k.change(12).state]).toEqual(["merging", "merging"]);
  k.clock.ms += 61_000;
  await k.restarted().step("acme/storefront");
  expect([k.change(11).state, k.change(12).state]).toEqual(["merged", "merged"]);
  const sha = k.change(11).mergedSha!;
  expect(k.change(12).mergedSha).toBe(sha);
  expect(tested.has(tree(k, sha))).toBe(false);
  expect(watchOf(k, sha)?.untested).toBe(true);
});
