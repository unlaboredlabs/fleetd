// Stacked PRs through the train: a writer's larger work goes out as a stack, each PR's branch on the one before.
// Whichever is enqueued first, they land in stack order, each as its own squash on main.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { git, Kit, PROJECT, REPO, WS } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
// Every merge, push and check goes through a real git origin: a loaded machine takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

const kit = () => {
  const k = new Kit();
  kits.push(k);
  return k;
};

const url = (n: number) => `https://github.com/${REPO}/pull/${n}`;

/** A write task's PR #`n` from `branch`, one commit of `files` on top of `on`, into `base`. */
function stacked(k: Kit, n: number, branch: string, on: string, base: string, files: Record<string, string>): void {
  git(k.clone, ["fetch", "-q", "origin"]);
  git(k.clone, ["checkout", "-q", "-B", branch, `origin/${on}`]);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(k.clone, path, ".."), { recursive: true });
    writeFileSync(join(k.clone, path), text);
  }
  git(k.clone, ["add", "-A"]);
  git(k.clone, ["commit", "-q", "-m", `change ${branch}`]);
  git(k.clone, ["push", "-q", "-f", "origin", `${branch}:${branch}`]);
  k.gh.pulls.set(n, { repo: REPO, branch, base, title: `PR ${n}`, body: "", state: "open", merged: false, labels: [], draft: false, comments: [] });
  k.host.tasks.set(`T${n}`, { taskId: `T${n}`, projectRef: PROJECT, workstreamId: WS, kind: "write", state: "done", prUrl: url(n) });
}

const merges = (k: Kit) => k.gh.log.filter((l) => l.startsWith("merge "));

test("a reviewed child never squashes into its blocked parent, even after the parent pushes again", async () => {
  const k = kit();
  const parent = "fleetd/T2907-accounts";
  stacked(k, 2907, parent, "main", "main", { "accounts.md": "accounts\n" });
  stacked(k, 2917, "fleetd/T2907-accounts-2", parent, parent, { "pool.md": "pool\n" });
  git(k.clone, ["checkout", "-q", parent]);
  writeFileSync(join(k.clone, "fix.md"), "fix\n");
  git(k.clone, ["add", "-A"]);
  git(k.clone, ["commit", "-q", "-m", "fix"]);
  git(k.clone, ["push", "-q", "origin", parent]);
  const tip = git(k.origin, ["rev-parse", parent]);
  k.gate.blocking.add("X1");
  await k.enqueue(2907);
  await k.enqueue(2917);
  expect(k.change(2917).after ?? []).toEqual([]);
  await k.settle();
  expect(k.change(2907).state).toBe("reviewing");
  expect(merges(k)).toEqual([]);
  expect(git(k.origin, ["rev-parse", parent])).toBe(tip);
  expect(k.change(2917)).toMatchObject({ state: "ready", lastError: `held: its base is ${parent}; waiting for the PR to target main` });

  k.gate.blocking.clear();
  await k.train.step(REPO);
  expect(merges(k)).toEqual(["merge #2907"]);
  k.gh.pulls.get(2917)!.base = "main";
  await k.settle();
  expect(merges(k)).toEqual(["merge #2907", "merge #2917"]);
  expect(git(k.origin, ["show", "main:pool.md"])).toBe("pool");
});

test("a stacked PR into main whose lower PR is red waits, held on it, and lands once the lower one is fixed", async () => {
  const k = kit();
  stacked(k, 41, "fleetd/T41-core", "main", "main", { "core.md": "core\n", FAIL: "x\n" });
  stacked(k, 42, "fleetd/T41-core-2", "fleetd/T41-core", "main", { "more.md": "more\n" });
  await k.enqueue(42);
  await k.enqueue(41);
  await k.settle(20);
  expect(k.change(41).state).toBe("ci_failed");
  expect(k.change(42).state).not.toBe("merged");
  expect(merges(k)).toEqual([]);
  // The writer fixes the lower PR and rebuilds the one above on it.
  git(k.clone, ["checkout", "-q", "fleetd/T41-core"]);
  git(k.clone, ["rm", "-q", "FAIL"]);
  git(k.clone, ["commit", "-q", "-m", "fix"]);
  git(k.clone, ["push", "-q", "-f", "origin", "fleetd/T41-core:fleetd/T41-core"]);
  git(k.clone, ["checkout", "-q", "fleetd/T41-core-2"]);
  git(k.clone, ["rebase", "-q", "fleetd/T41-core"]);
  git(k.clone, ["push", "-q", "-f", "origin", "fleetd/T41-core-2:fleetd/T41-core-2"]);
  await k.settle(30);
  expect([41, 42].map((n) => k.change(n).state)).toEqual(["merged", "merged"]);
  expect(merges(k)).toEqual(["merge #41", "merge #42"]);
});

/** The train's checkout of the repo on its node, where it rebases a stacked PR whose base landed. */
function checkout(k: Kit): string {
  const dir = join(k.dir, "checkout");
  git(k.dir, ["clone", "-q", k.origin, dir]);
  k.host.checkout = dir;
  return dir;
}

test("a PR stacked on a branch the train rebased and landed moves onto main with only its own commits, and lands", async () => {
  const k = kit();
  checkout(k);
  stacked(k, 51, "fleetd/T51-core", "main", "main", { "core.md": "core\n" });
  // Its base is the lower PR's branch, which the train rewrites when it rebases that PR onto main: GitHub then finds
  // it conflicts with that branch, and runs no CI on it.
  stacked(k, 52, "fleetd/T51-core-2", "fleetd/T51-core", "fleetd/T51-core", { "api.md": "api\n" });
  k.gh.pulls.get(52)!.mergeable = false;
  k.commitMain({ "other.md": "other\n" });
  await k.enqueue(52);
  await k.enqueue(51);
  expect(k.change(52).after).toEqual([url(51)]);
  await k.settle(30);
  expect([51, 52].map((n) => k.change(n).state)).toEqual(["merged", "merged"]);
  expect(k.gh.pulls.get(52)!.base).toBe("main");
  // Rebased past the lower PR's old commit, onto its squash on main.
  expect(git(k.origin, ["rev-parse", "fleetd/T51-core-2^"])).toBe(k.gh.pulls.get(51)!.mergeSha!);
  expect(k.host.nodeRuns.some((argv) => argv[1] === "push" && argv[3]?.startsWith("--force-with-lease=refs/heads/fleetd/T51-core-2:"))).toBe(true);
  expect(k.mainLog().slice(0, 4)).toEqual(["change fleetd/T51-core-2 (#52)", "change fleetd/T51-core (#51)", "main: other.md", "init"]);
  const told = k.host.sends.filter(([id]) => id === "T52").map(([, text]) => text);
  expect(told).toEqual([expect.stringContaining("The merge train moved your PR")]);
  expect(told[0]).toContain("its base fleetd/T51-core landed in #51, so it now goes into main");
});

test("a writer's push during the train's rebase of its stacked PR is never pushed over", async () => {
  const k = kit();
  checkout(k);
  stacked(k, 71, "fleetd/T71-core", "main", "main", { "core.md": "core\n" });
  stacked(k, 72, "fleetd/T71-core-2", "fleetd/T71-core", "fleetd/T71-core", { "api.md": "api\n" });
  k.gh.pulls.get(72)!.mergeable = false;
  k.commitMain({ "other.md": "other\n" });
  // The writer pushes again just before the train's rebased head would go out.
  const run = k.host.nodeRun.bind(k.host);
  k.host.nodeRun = async (c: ProjectRef, cwd: string, argv: string[]) => {
    if (argv[1] === "push" && argv.some((a) => a.includes("fleetd/T71-core-2"))) {
      git(k.clone, ["checkout", "-q", "fleetd/T71-core-2"]);
      writeFileSync(join(k.clone, "late.md"), "late\n");
      git(k.clone, ["add", "-A"]);
      git(k.clone, ["commit", "-q", "-m", "late"]);
      git(k.clone, ["push", "-q", "origin", "fleetd/T71-core-2:fleetd/T71-core-2"]);
    }
    return run(c, cwd, argv);
  };
  await k.enqueue(72);
  await k.enqueue(71);
  await k.settle(30);
  // The train's lease on the head it saw refused its push: the writer's commit went through as any push does.
  expect(k.host.nodeRuns.some((argv) => argv[1] === "push")).toBe(true);
  expect(k.host.sends.filter(([id, text]) => id === "T72" && text.includes("pushed"))).toEqual([]);
  expect(k.gh.pulls.get(72)!.base).toBe("main");
  expect(k.change(72).state).toBe("merged");
  expect(git(k.origin, ["ls-tree", "--name-only", "main"]).split("\n")).toEqual(expect.arrayContaining(["api.md", "late.md"]));
});

/** A kit whose GitHub `wrap` stands between the train and the fake: it sees, and may answer, each call first. */
const wrapped = (wrap: (args: string[], gh: Kit["gh"]) => ReturnType<Kit["gh"]["run"]> | undefined) => {
  const k = new Kit({}, (gh) => ({ run: (args: string[]) => wrap(args, gh) ?? gh.run(args) }));
  kits.push(k);
  return k;
};

test("the repo's current default, not a cached main, decides where a PR may land", async () => {
  const k = kit();
  git(k.origin, ["branch", "trunk", "main"]);
  k.train.sync.setBase(REPO, "main");
  const read = k.gh.pullJson.bind(k.gh);
  k.gh.pullJson = (number, pull) => ({ ...read(number, pull), base: { ref: pull.base, repo: { default_branch: "trunk" } } });
  k.pr(21, "fleetd/T21-pricing", { "pricing.md": "pricing\n" }, { mergeable: false });
  await k.enqueue(21);
  await k.settle();
  expect(k.change(21)).toMatchObject({ state: "ready", lastError: "held: its base is main; waiting for the PR to target trunk" });
  Object.assign(k.gh.pulls.get(21)!, { base: "trunk", mergeable: true });
  await k.settle();
  expect(k.change(21).state).toBe("merged");
  expect(git(k.origin, ["show", "trunk:pricing.md"])).toBe("pricing");
});

test("a PR retargeted during CI never merges into the other branch and moves back to main once that branch lands", async () => {
  const k = wrapped((args, gh) => {
    if (gh.pulls.get(81)?.state === "open" && args.some((a) => a.includes("/statuses/")) && args.includes("state=success")) {
      gh.pulls.get(82)!.base = "fleetd/T81-core";
    }
    return undefined;
  });
  stacked(k, 81, "fleetd/T81-core", "main", "main", { "core.md": "core\n" });
  stacked(k, 82, "fleetd/T81-core-2", "main", "main", { "api.md": "api\n" });
  await k.enqueue(82);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.change(82).lastError).toContain("waiting for the PR to target main");
  Object.assign(k.gh.pulls.get(81)!, { state: "closed", merged: true, mergedAt: "2026-10-17T10:05:00Z" });
  await k.settle(30);
  expect(k.gh.pulls.get(82)!.base).toBe("main");
  expect(k.change(82).state).toBe("merged");
  // Its commit is on main, and never went into the landed branch.
  expect(git(k.origin, ["ls-tree", "--name-only", "main"]).split("\n")).toContain("api.md");
  expect(git(k.origin, ["ls-tree", "--name-only", "fleetd/T81-core"]).split("\n")).not.toContain("api.md");
});

test("a solo retarget during the tested-base check still stops the merge", async () => {
  const k = kit();
  git(k.origin, ["branch", "release", "main"]);
  const tip = k.gh.headOf("release");
  k.pr(7, "fleetd/T7-price", { "price.md": "price\n" });
  await k.enqueue(7);
  const read = k.train.github.branchSha.bind(k.train.github);
  k.train.github.branchSha = async (...args) => {
    if (k.change(7).state === "merging") k.gh.pulls.get(7)!.base = "release";
    return read(...args);
  };
  await k.settle();
  expect(k.gh.headOf("release")).toBe(tip);
  expect(k.change(7)).toMatchObject({ state: "ready", lastError: "held: its base is release; waiting for the PR to target main" });
});

test.each(["member in CI", "batch in CI", "member at status"])("a retarget stops the batch: %s", async (which) => {
  const k = kit();
  git(k.origin, ["branch", "release", "main"]);
  const tip = k.gh.headOf("release");
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  k.pr(12, "fleetd/T12-two", { "two.md": "2\n" });
  await k.enqueue(11);
  await k.enqueue(12);
  if (which === "member at status") {
    const post = k.train.github.postTrainStatus.bind(k.train.github);
    k.train.github.postTrainStatus = async (...args) => {
      k.gh.pulls.get(12)!.base = "release";
      return post(...args);
    };
  } else {
    k.gh.runs = () => {
      const batch = [...k.gh.pulls.values()].find((pull) => pull.branch === "fleetd/train/batch");
      if (batch && k.change(12).state === "ci") (which === "member in CI" ? k.gh.pulls.get(12)! : batch).base = "release";
      return [{ id: 1, name: "ci", status: "completed", conclusion: "success" }];
    };
  }
  await k.train.step(REPO);
  expect([...k.gh.pulls.values()].some((pull) => pull.base === "release")).toBe(true);
  expect(merges(k)).toEqual([]);
  expect(k.gh.headOf("release")).toBe(tip);
  expect(k.change(12).state).toBe("ready");
});

test("a retargeted child needs review of the new diff before it can join a batch at the same head", async () => {
  const k = kit();
  const parent = "fleetd/T10-parent";
  stacked(k, 10, parent, "main", "main", { "discarded.md": "unfinished\n" });
  stacked(k, 11, "fleetd/T11-child", parent, parent, { "child.md": "child\n" });
  git(k.clone, ["checkout", "-q", parent]);
  git(k.clone, ["mv", "discarded.md", "approved.md"]);
  git(k.clone, ["commit", "-q", "-m", "replace"]);
  git(k.clone, ["push", "-q", "origin", parent]);
  await k.enqueue(10);
  const child = await k.enqueue(11);
  await k.train.step(REPO);
  expect(k.change(10).state).toBe("merged");
  const patch = await k.train.github.patchId(REPO, "main", child.headSha);
  expect(patch).not.toBe(child.patchId);
  k.gate.blocking.add(child.changeId);
  k.gh.pulls.get(11)!.base = "main";
  k.pr(12, "fleetd/T12-other", { "other.md": "other\n" });
  await k.enqueue(12);
  await k.settle();
  expect(k.change(11)).toMatchObject({ state: "reviewing", patchId: patch, headSha: child.headSha });
  expect(k.change(12).state).toBe("merged");
  expect(git(k.origin, ["ls-tree", "--name-only", "main"]).split("\n")).not.toContain("discarded.md");
});

test("a stack of three, each PR based on the branch before, enqueued top first, lands bottom up, each into main", async () => {
  const k = kit();
  stacked(k, 31, "fleetd/T31-schema", "main", "main", { "schema.md": "schema\n" });
  stacked(k, 32, "fleetd/T31-schema-2", "fleetd/T31-schema", "fleetd/T31-schema", { "api.md": "api\n" });
  stacked(k, 33, "fleetd/T31-schema-3", "fleetd/T31-schema-2", "fleetd/T31-schema-2", { "ui.md": "ui\n" });
  await k.enqueue(33);
  await k.enqueue(32);
  await k.enqueue(31);
  // Each waits on the PRs under it, found from its own commits.
  expect(k.change(33).after).toEqual(expect.arrayContaining([url(32), url(31)]));
  expect(k.change(32).after).toEqual([url(31)]);
  await k.settle(30);
  expect([31, 32, 33].map((n) => k.change(n).state)).toEqual(["merged", "merged", "merged"]);
  expect(merges(k)).toEqual(["merge #31", "merge #32", "merge #33"]);
  // Each went into main once the branch under it landed, never into the landed branch.
  expect([31, 32, 33].map((n) => k.gh.pulls.get(n)!.base)).toEqual(["main", "main", "main"]);
  expect(k.mainLog().slice(0, 3)).toEqual(["change fleetd/T31-schema-3 (#33)", "change fleetd/T31-schema-2 (#32)", "change fleetd/T31-schema (#31)"]);
  const files = git(k.origin, ["ls-tree", "--name-only", "main"]).split("\n");
  expect(files).toEqual(expect.arrayContaining(["schema.md", "api.md", "ui.md"]));
});
