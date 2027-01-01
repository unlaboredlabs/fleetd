// The train on a git host without batches (hub/train/host_rules.ts), over a stand-in for GitCafe and for Origin: one PR
// at a time, brought up to date by git, a red check run again as the host can, and nothing merged that isn't known to be
// the reviewed and checked head.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { rerequests } from "../src/hub/train/connect.ts";
import { rerunFloor } from "../src/hub/train/host_rules.ts";
import { GhError, type MergeOutcome } from "../src/hub/train/host_types.ts";
import type { TrainOptions } from "../src/hub/train/service.ts";
import { HostKit, type Other } from "./host_kit.ts";
import { git, PROJECT } from "./train_kit.ts";

let kits: HostKit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

const kit = (id: Other, options?: Partial<TrainOptions>) => {
  const k = new HostKit(id, options);
  kits.push(k);
  return k;
};
const MIN = 60_000;
/** Pushes a commit to `branch` as its author would. */
function push(k: HostKit, branch: string, file: string): string {
  git(k.clone, ["fetch", "-q", "origin"]);
  git(k.clone, ["checkout", "-q", "-B", branch, `origin/${branch}`]);
  git(k.clone, ["commit", "-q", "--allow-empty", "-m", `more: ${file}`]);
  git(k.clone, ["push", "-q", "origin", `${branch}:${branch}`]);
  return k.gh.headOf(branch)!;
}
/** What the PR's writer was told. */
const toWriter = (k: HostKit, n: number) => k.host.sends.filter(([task]) => task === `T${n}`).map(([, text]) => text).join("\n");
const toLead = (k: HostKit) => k.host.wakes.join("\n");

describe.each([["gitcafe", "GitCafe"], ["origin", "Origin"]] as [Other, string][])("%s", (id, name) => {
  test("a successful retry with a new run ID unblocks the same head", async () => {
    const k = kit(id);
    k.gh.required = ["ci"];
    k.checks = sha => [k.check(sha, "ci", "failure", k.again.length ? k.clock.ms + 1 : undefined)];
    k.pr(1, "fleetd/retry", { "a.md": "a\n" });
    await k.enqueue(1);
    await k.settle();
    expect(k.change(1).state).toBe("ci_failed");
    const at = k.clock.ms + 10_000;
    k.checks = sha => [k.check(sha, "ci", "success", at)];
    await k.train.refresh(k.repo);
    await k.settle();
    expect(k.change(1).state).toBe("merged");
  });

  test("ready PRs merge one by one, each rebased by git and checked on the base it lands on, and no writer is woken", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    k.pr(2, "fleetd/T2-b", { "b.md": "b\n" });
    const before = k.head(2);
    await k.enqueue(1);
    await k.enqueue(2);
    await k.step();
    expect(k.landed()).toEqual([1]);
    expect(k.change(2).lastError).toBe(`not in this batch: X1 goes first: ${name} has no way to test PRs together, so they merge one by one`);
    const main = k.gh.headOf("main")!;
    await k.settle();
    expect(k.landed()).toEqual([1, 2]);
    expect(k.head(2)).not.toBe(before);
    // Pinned to the head its checks ran on, and to the base it was rebased onto.
    expect(k.merges[1]).toMatchObject({ n: 2, sha: k.head(2), base: { ref: "main", sha: main } });
    expect(git(k.origin, ["merge-base", main, k.head(2)])).toBe(main);
    expect(k.host.sends).toEqual([]);
    expect(git(k.origin, ["branch", "--list", "fleetd/train/*"])).toBe("");
  });

  test("the base branch's own CI is read, and a red one is said", async () => {
    const k = kit(id);
    k.checks = (sha) => [k.check(sha, "ci", "failure")];
    await k.train.mainCiPass(k.repo, PROJECT);
    expect(k.train.mainCi(k.repo)).toMatchObject({ sha: k.gh.headOf("main")!, state: "red", failing: ["ci"] });
  });

  test("a PR that conflicts with its base goes back to its writer, its branch as it was", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    k.commitMain({ "a.md": "other\n" });
    const head = k.head(1);
    await k.enqueue(1);
    await k.settle();
    expect(k.merges).toEqual([]);
    expect(k.head(1)).toBe(head);
    expect(k.change(1).state).toBe("needs_rebase");
    expect(toWriter(k, 1)).toContain("conflict");
  });

  test("with no machine online a PR behind its base waits, says why, and goes on once one is back", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    k.commitMain({ "m.md": "m\n" });
    k.online = false;
    await k.settle(3);
    expect(k.merges).toEqual([]);
    expect(k.change(1)).toMatchObject({ state: "ready", lastError: "waiting to be rebased: devbox is offline" });
    expect(toWriter(k, 1)).toBe("");
    k.online = true;
    await k.settle();
    expect(k.landed()).toEqual([1]);
  });

  test("and after the train's limit it goes to its writer", async () => {
    const k = kit(id, { ciTimeoutMs: 30 * MIN });
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    k.commitMain({ "m.md": "m\n" });
    k.online = false;
    for (let i = 0; i < 5; i++) await k.step(9 * MIN);
    expect(k.merges).toEqual([]);
    expect(k.change(1).state).toBe("needs_rebase");
    expect(toWriter(k, 1)).toContain("devbox is offline");
  });

  test("a push while git rebases is never overwritten, and the PR goes on with the new head", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    k.commitMain({ "m.md": "m\n" });
    const run = k.host.nodeRun;
    let theirs = "";
    k.host.nodeRun = async (...a) => {
      if (a[2][1] === "push" && theirs === "") theirs = push(k, "fleetd/T1-a", "theirs");
      return run(...a);
    };
    await k.step();
    expect(theirs).not.toBe("");
    expect(k.head(1)).toBe(theirs);
    expect(k.merges).toEqual([]);
    await k.settle();
    expect(k.landed()).toEqual([1]);
    expect(k.merges.every((m) => m.sha === k.head(1))).toBe(true);
  });

  test("a red required check never merges: it runs again once, and red again it goes to the writer", async () => {
    const k = kit(id);
    k.gh.required = ["ci"];
    k.checks = (sha) => [k.check(sha, "ci", "failure", k.again.length > 0 ? k.clock.ms + 1 : undefined)];
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    await k.settle();
    expect(k.merges).toEqual([]);
    expect(k.again).toHaveLength(1);
    expect(k.change(1).state).toBe("ci_failed");
    expect(toWriter(k, 1)).toContain("ci");
  });

  test("after a re-run only a result newer than the request counts, after a hub restart too", async () => {
    const k = kit(id, { ciTimeoutMs: 24 * 60 * MIN });
    k.gh.required = ["ci"];
    const first = k.check("", "ci", "failure").id;
    // Before the re-run is in, the host still shows the check's earlier results: the red one, then a pass from before it.
    let shown: (sha: string) => ReturnType<HostKit["check"]>[] = (sha) => [k.check(sha, "ci", "failure", first)];
    k.checks = (sha) => shown(sha);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    // The hub stops as the re-run is asked for.
    const stopped = new Error("stopped");
    const sleep = k.train.options.sleep;
    k.train.options.sleep = async (ms) => {
      if (k.again.length > 0) throw stopped;
      return sleep(ms);
    };
    await k.step().catch((e) => expect(e).toBe(stopped));
    expect(k.again).toEqual([first]);
    expect(k.merges).toEqual([]);
    const t = k.restarted();
    shown = (sha) => [k.check(sha, "ci", "success", first - 1)];
    let waits = 0;
    t.options.sleep = async (ms) => {
      k.clock.ms += ms;
      // Long enough after, the new result.
      if (++waits === 5) {
        expect(k.merges).toEqual([]);
        shown = (sha) => [k.check(sha, "ci", "success", k.clock.ms)];
      }
      await Bun.sleep(0);
    };
    await k.settle();
    expect(waits).toBeGreaterThanOrEqual(5);
    expect(k.landed()).toEqual([1]);
    expect(k.again).toHaveLength(1);
  });

  test("a check asked for again is waited for after a hub restart, required or not", async () => {
    const k = kit(id, { ciTimeoutMs: 24 * 60 * MIN });
    k.gh.required = ["ci"];
    let lint: ReturnType<HostKit["check"]> | undefined;
    k.checks = (sha) => [k.check(sha, "ci", "success"), lint ?? k.check(sha, "lint", "failure", Date.parse("2026-10-17T09:59:30Z"))];
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    // Behind its base, so its CI is read rather than taken from its own head.
    await k.enqueue(1);
    k.commitMain({ "m.md": "m\n" });
    const stopped = new Error("stopped");
    const sleep = k.train.options.sleep;
    k.train.options.sleep = async (ms) => {
      if (k.again.length > 0) throw stopped;
      return sleep(ms);
    };
    await k.step().catch((e) => expect(e).toBe(stopped));
    expect(k.again).toHaveLength(1);
    const t = k.restarted();
    let waits = 0;
    t.options.sleep = async (ms) => {
      k.clock.ms += ms;
      if (++waits === 5) {
        expect(k.merges).toEqual([]);
        lint = k.check("", "lint", "success", k.clock.ms);
      }
      await Bun.sleep(0);
    };
    await k.settle();
    expect(waits).toBeGreaterThanOrEqual(5);
    expect(k.landed()).toEqual([1]);
  });

  test("a check the host doesn't run again stands as failed", async () => {
    const k = kit(id);
    k.gh.required = ["ci"];
    k.checks = (sha) => [k.check(sha, "ci", k.again.length > 0 ? "success" : "failure")];
    k.refuseAgain = new GhError("failed", "not allowed", undefined, { status: 403, message: "not allowed" });
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    await k.step();
    expect(k.merges).toEqual([]);
    expect(k.change(1).state).toBe("ci_failed");
  });

  test("a PR whose whole diff can't be read waits with the reason, unreviewed and unmerged", async () => {
    const k = kit(id);
    k.online = false;
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    await k.settle(3);
    expect(k.gate.reviewed).toEqual([]);
    expect(k.merges).toEqual([]);
    expect(k.change(1).patchId).toBeUndefined();
    expect(k.change(1).lastError).toContain("can't be read from the repo's checkout: devbox is offline");
    k.online = true;
    await k.settle();
    expect(k.landed()).toEqual([1]);
  });

  test("a new head's review credit is never carried over while its diff can't be read", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    expect(k.change(1).state).toBe("ready");
    const reviewed = k.head(1);
    const head = push(k, "fleetd/T1-a", "more");
    k.online = false;
    await k.settle(3);
    expect(k.merges).toEqual([]);
    // Its credit stays with the head that was reviewed.
    expect(k.change(1).headSha).toBe(reviewed);
    expect(k.change(1).lastError).toContain(`the whole diff of ${k.repo}@${head.slice(0, 12)} can't be read`);
    k.online = true;
    await k.settle();
    expect(k.merges.map((m) => m.sha)).toEqual([k.head(1)]);
  });

  test("a head that moved as it merged isn't merged as checked", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    const checked = k.head(1);
    let moved = "";
    k.answers.push(async (): Promise<MergeOutcome> => {
      moved = push(k, "fleetd/T1-a", "late");
      return { kind: "refused", status: 409, message: "The pull request changed during merge" };
    });
    await k.step();
    expect(k.landed()).toEqual([]);
    expect(k.merges.map((m) => m.sha)).toEqual([checked]);
    await k.settle();
    expect(k.merges.map((m) => m.sha)).toEqual([checked, moved]);
    expect(k.landed()).toEqual([1]);
  });

  test("a base that moved as it merged is rebased onto and checked anew", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    k.answers.push(async (land) => {
      k.commitMain({ "m.md": "m\n" });
      return land();
    });
    await k.settle();
    expect(k.landed()).toEqual([1]);
    expect(k.merges).toHaveLength(2);
    expect(k.merges[1]!.sha).not.toBe(k.merges[0]!.sha);
    expect(git(k.origin, ["merge-base", "--is-ancestor", k.merges[1]!.base!.sha, k.merges[1]!.sha])).toBe("");
  });

  test("an unclear answer is read back: merged counts once, and anything else is no merge", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    k.pr(2, "fleetd/T2-b", { "b.md": "b\n" });
    await k.enqueue(1);
    k.answers.push(async (land) => {
      await land();
      throw new GhError("unavailable", "timed out");
    });
    await k.step();
    expect(k.change(1)).toMatchObject({ state: "merged", mergedSha: k.gh.headOf("main") });
    await k.enqueue(2);
    const timeout = async () => {
      throw new GhError("unavailable", "timed out");
    };
    k.answers.push(timeout);
    await k.step();
    expect(k.change(2).state).toBe("ready");
    expect(k.change(2).lastError).toContain("timed out");
    expect(k.landed()).toEqual([1]);
    await k.settle();
    expect(k.landed()).toEqual([1, 2]);
  });

  test("a merge that is never confirmed is given up on, and nothing counts as merged", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    for (let i = 0; i < 10; i++) k.answers.push(async () => ({ kind: "refused", status: 409, message: `Could not confirm the merge` }));
    await k.settle(6);
    expect(k.landed()).toEqual([]);
    expect(k.merges).toHaveLength(3);
    expect(k.change(1).lastError).toBe(`${name} refused the merge (HTTP 409): Could not confirm the merge; gave up after 3 tries`);
  });

  test("what landed not as checked stops the repo's line and is told once, until its lead has looked", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    k.pr(2, "fleetd/T2-b", { "b.md": "b\n" });
    await k.enqueue(1);
    await k.enqueue(2);
    let late = "";
    k.answers.push(async () => {
      late = push(k, "fleetd/T1-a", "late");
      Object.assign(k.gh.pulls.get(1)!, { merged: true, state: "closed", mergeSha: late });
      return { kind: "refused", status: 409, message: "the merge isn't clear" };
    });
    await k.settle(3);
    expect(k.change(1).state).toBe("ci_failed");
    expect(k.change(1).mergedSha).toBeUndefined();
    expect(k.change(1).lastError).toContain(`${name} unexpected landing: ${late.slice(0, 8)} merged into main`);
    k.restarted();
    await k.settle(3);
    expect(k.merges).toHaveLength(1);
    expect(k.change(2)).toMatchObject({ state: "ready", lastError: expect.stringContaining("held: the line is stopped: X1 (#1) landed, but not as checked") });
    expect(k.host.wakes.filter((w) => w.includes("unexpected landing"))).toHaveLength(1);
    // Its lead looked at it and enqueues it again: the line goes on.
    await k.enqueue(1).catch(() => {});
    await k.settle();
    expect(k.landed()).toEqual([2]);
  });

  test("a PR stacked on another goes to its lead, who is told to merge the parent first", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    k.answers.push(async () => ({ kind: "refused", status: 409, message: "Merge parent #7 first. Origin merges the whole stack below this PR." }));
    await k.settle(4);
    expect(k.landed()).toEqual([]);
    expect(k.merges).toHaveLength(1);
    expect(k.change(1).state).toBe("ci_failed");
    expect(toLead(k)).toContain("Merge parent #7 first");
    expect(toLead(k)).toContain("once its parent has merged, call `change_enqueue` for it again");
    await k.enqueue(1);
    await k.settle();
    expect(k.landed()).toEqual([1]);
  });

  test("where the base requires an approval, a PR holds until one is known to be another person's, up to the merge", async () => {
    const k = kit(id);
    k.rules.approval = true;
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    for (const said of [undefined, "REVIEW_REQUIRED", "CHANGES_REQUESTED"]) {
      k.decision = said;
      await k.settle(2);
      expect(k.merges).toEqual([]);
      expect(k.change(1)).toMatchObject({ state: "ready", lastError: expect.stringContaining(`approval on ${name}`) });
    }
    // Taken back while its CI is read.
    k.decision = "APPROVED";
    k.checks = (sha) => {
      k.decision = "REVIEW_REQUIRED";
      return [k.check(sha, "ci", "success")];
    };
    await k.step();
    expect(k.merges).toEqual([]);
    k.checks = (sha) => [k.check(sha, "ci", "success")];
    k.decision = "APPROVED";
    await k.settle();
    expect(k.landed()).toEqual([1]);
  });

  test("a rule of the base no PR can meet is named on the PR and to its lead once, and nothing merges past it", async () => {
    const k = kit(id, { checksStartWaitMs: 5 * MIN });
    const rule = "Origin rule requiredReviewThreadResolution blocks every matching pull request";
    k.rules.blocks = rule;
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    await k.settle(3);
    expect(k.change(1)).toMatchObject({ state: "ready", lastError: `held by its base's rules: ${rule}` });
    for (let i = 0; i < 4; i++) await k.step(5 * MIN);
    expect(k.merges).toEqual([]);
    expect(k.host.wakes.filter((w) => w.includes(rule))).toHaveLength(1);
    k.rules.blocks = undefined;
    await k.step(11 * MIN);
    await k.settle();
    expect(k.landed()).toEqual([1]);
  });

  test("a PR of a host fleetd isn't connected to isn't taken, and one in line waits", async () => {
    const k = kit(id);
    const url = k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    const connected = k.train[id];
    k.train.connect(id, undefined);
    expect(await k.step()).toBe(false);
    expect(k.merges).toEqual([]);
    expect(k.train.parsePr(url)).toBeUndefined();
    k.pr(2, "fleetd/T2-b", { "b.md": "b\n" });
    let why = "";
    await k.enqueue(2).catch((e: Error) => (why = e.message));
    expect(why).toContain(`fleetd isn't connected to ${name}`);
    k.train[id] = connected;
    await k.settle();
    expect(k.landed()).toEqual([1]);
    expect(k.host.tasks.get("T1")!.projectRef).toEqual(PROJECT);
  });

  /** The hub stops in the middle of a merge the host still does; `base` moves first where given. */
  const stopped = new Error("stopped");
  /** PR `n` lands on a base commit it wasn't checked on, whatever the train pinned. */
  const landElsewhere = (k: HostKit, n: number) => {
    k.commitMain({ [`moved-${n}.md`]: "m\n" });
    const main = k.gh.headOf("main")!;
    const sha = git(k.origin, ["commit-tree", `${main}^{tree}`, "-p", main, "-p", k.head(n), "-m", `merge #${n}`]);
    git(k.origin, ["update-ref", "refs/heads/main", sha]);
    Object.assign(k.gh.pulls.get(n)!, { merged: true, state: "closed", mergeSha: sha });
  };

  test("a merge whose answer is lost counts once what landed is read, after a restart too, and nothing merges before", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    k.pr(2, "fleetd/T2-b", { "b.md": "b\n" });
    await k.enqueue(1);
    await k.enqueue(2);
    k.answers.push(async (land) => {
      await land();
      throw new GhError("unavailable", "timed out");
    });
    k.unreadLandings = 20;
    await k.step();
    expect(k.change(1).state).toBe("ready");
    k.restarted();
    await k.settle(3);
    expect(k.landed()).toEqual([1]);
    expect(k.change(1).state).toBe("ready");
    expect(k.change(2)).toMatchObject({ state: "ready", lastError: expect.stringContaining("X1 (#1) may have merged, and the train couldn't read yet whether as checked") });
    k.unreadLandings = 0;
    await k.settle();
    expect(k.change(1)).toMatchObject({ state: "merged", mergedSha: k.gh.pulls.get(1)!.mergeSha });
    expect(k.change(1).byHand).toBeUndefined();
    expect(k.landed()).toEqual([1, 2]);
  });

  test("a merge the hub stopped in, landed on a base it wasn't checked on, stops the line after the restart", async () => {
    const k = kit(id);
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    k.pr(2, "fleetd/T2-b", { "b.md": "b\n" });
    await k.enqueue(1);
    await k.enqueue(2);
    k.answers.push(async () => {
      landElsewhere(k, 1);
      throw stopped;
    });
    k.unreadLandings = 1;
    await k.step().catch((e) => expect(e).toBe(stopped));
    k.restarted();
    await k.settle(4);
    expect(k.change(1)).toMatchObject({ state: "ci_failed", lastError: expect.stringContaining("unexpected landing") });
    expect(k.change(1).mergedSha).toBeUndefined();
    expect(k.merges).toHaveLength(1);
    expect(k.change(2).state).toBe("ready");
    expect(k.host.wakes.filter((w) => w.includes("unexpected landing"))).toHaveLength(1);
  });

  test("an unclear refusal that lands later is judged by what landed; after a clear one a person's merge is theirs", async () => {
    for (const unclear of [true, undefined]) {
      const k = kit(id);
      k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
      await k.enqueue(1);
      k.answers.push(async () => ({ kind: "refused", status: 409, message: "no", ...(unclear ? { unclear } : {}) }));
      await k.step();
      expect(k.change(1).state).toBe("ready");
      landElsewhere(k, 1);
      await k.settle(3);
      expect(k.change(1)).toMatchObject(unclear ? { state: "ci_failed" } : { state: "merged", byHand: true });
    }
  });

  test("side by side in CI, PRs still merge one at a time, and a landing not as checked stops the ones behind it", async () => {
    const k = kit(id);
    k.host.mode = "verify_after";
    let active = 0;
    let peak = 0;
    for (const n of [1, 2, 3]) {
      k.pr(n, `fleetd/T${n}-a`, { [`${n}.md`]: "a\n" });
      await k.enqueue(n);
      k.answers.push(async (land) => {
        peak = Math.max(peak, ++active);
        await Bun.sleep(20);
        if (k.merges.length === 2) landElsewhere(k, k.merges[1]!.n);
        active--;
        return k.merges.length === 2 ? { kind: "refused", status: 409, message: "not clear" } : land();
      });
    }
    await k.step();
    await k.train.lanes.idle();
    await k.settle(3);
    await k.train.lanes.idle();
    expect(peak).toBe(1);
    expect(k.merges).toHaveLength(2);
    expect([1, 2, 3].map((n) => k.change(n).state).sort()).toEqual(["ci_failed", "merged", "ready"]);
  });

  test("side by side, a merge with no answer and none read back holds the ones behind it until it is settled", async () => {
    for (const { landed, restart } of [{ landed: true, restart: false }, { landed: true, restart: true }, { landed: false, restart: false }]) {
      const k = kit(id);
      k.host.mode = "verify_after";
      for (const n of [1, 2]) {
        k.pr(n, `fleetd/T${n}-a`, { [`${n}.md`]: "a\n" });
        await k.enqueue(n);
      }
      k.answers.push(async () => {
        if (landed) landElsewhere(k, k.merges[0]!.n);
        throw new GhError("unavailable", "HTTP 503");
      });
      k.unreadLandings = 1;
      await k.step();
      await k.train.lanes.idle();
      const first = k.merges[0]!.n;
      const other = 3 - first;
      expect(k.merges).toHaveLength(1);
      expect(k.change(other).state).toBe("ready");
      // Read as open too soon after, it may still go through.
      const t = restart ? k.restarted() : k.train;
      await k.step(1000);
      await t.lanes.idle();
      expect(k.merges).toHaveLength(1);
      for (let i = 0; i < 4; i++) {
        await k.step();
        await t.lanes.idle();
      }
      expect(k.change(first).state).toBe(landed ? "ci_failed" : "merged");
      expect(k.change(other).state).toBe(landed ? "ready" : "merged");
      if (landed) expect(k.merges).toHaveLength(1);
    }
  });

  test("after a restart a landing not as checked stops the line before any CI goes on to a merge", async () => {
    const k = kit(id);
    k.host.mode = "verify_after";
    k.pr(1, "fleetd/T1-a", { "1.md": "a\n" });
    k.pr(2, "fleetd/T2-a", { "2.md": "a\n" });
    await k.enqueue(1);
    await k.enqueue(2);
    let hang!: () => void;
    k.answers.push(() => new Promise<MergeOutcome>((_, stop) => (hang = () => stop(stopped))));
    await k.step();
    while (k.merges.length === 0) await Bun.sleep(5);
    const first = k.merges[0]!.n;
    const other = first === 1 ? 2 : 1;
    // The other one waits in CI as the hub stops.
    k.train.update(k.change(other).changeId, undefined, (c) => ({ ...c, state: "ci" }));
    expect([k.change(first).state, k.change(other).state]).toEqual(["merging", "ci"]);
    landElsewhere(k, first);
    const t = k.restarted();
    await k.settle(3);
    await t.lanes.idle();
    expect(k.merges).toHaveLength(1);
    expect(k.change(first).state).toBe("ci_failed");
    expect(k.change(other).state).toBe("ready");
    hang();
  });

  test("a check that runs again is waited for while it runs, after a hub restart too", async () => {
    const k = kit(id, { ciTimeoutMs: 24 * 60 * MIN });
    k.gh.required = ["ci"];
    let lint = (sha: string) => k.check(sha, "lint", "failure", Date.parse("2026-10-17T09:59:30Z"));
    k.checks = (sha) => [k.check(sha, "ci", "success"), lint(sha)];
    k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
    await k.enqueue(1);
    k.commitMain({ "m.md": "m\n" });
    const sleep = k.train.options.sleep;
    k.train.options.sleep = async (ms) => {
      if (k.again.length > 0) throw stopped;
      return sleep(ms);
    };
    await k.step().catch((e) => expect(e).toBe(stopped));
    expect(k.again).toHaveLength(1);
    const started = k.clock.ms + 1000;
    lint = (sha) => k.check(sha, "lint", undefined, started);
    const t = k.restarted();
    let waits = 0;
    t.options.sleep = async (ms) => {
      k.clock.ms += ms;
      if (++waits === 5) {
        expect(k.merges).toEqual([]);
        lint = (sha) => k.check(sha, "lint", "success", started);
      }
      await Bun.sleep(0);
    };
    await k.settle();
    expect(waits).toBeGreaterThanOrEqual(5);
    expect(k.landed()).toEqual([1]);
  });

  test("a check the host won't run again is asked for once, and its writer hears the refusal", async () => {
    for (const conclusion of ["cancelled", "failure"]) {
      const k = kit(id, { ciTimeoutMs: 60 * MIN });
      k.gh.required = ["ci"];
      k.checks = (sha) => [k.check(sha, "ci", conclusion)];
      k.refuseAgain = new GhError("failed", "not allowed", undefined, { status: 422, message: "not allowed" });
      k.pr(1, "fleetd/T1-a", { "a.md": "a\n" });
      await k.enqueue(1);
      const from = k.clock.ms;
      await k.step();
      expect(k.again).toHaveLength(1);
      expect(k.clock.ms - from).toBeLessThan(10 * MIN);
      expect(k.merges).toEqual([]);
      expect(k.change(1).state).toBe("ci_failed");
      if (conclusion === "cancelled") expect(toWriter(k, 1)).toContain(`${name} won't run`);
    }
  });

  test("after the merge a red check runs again once, and only a fresh red result opens a fix order", async () => {
    for (const fixed of [true, false]) {
      const k = kit(id);
      k.gh.required = ["ci"];
      k.pr(1, "fleetd/T1-b", { "b.md": "b\n" });
      await k.enqueue(1);
      await k.step();
      const merged = k.change(1).mergedSha!;
      const red = k.clock.ms - 10_000;
      let again: number | undefined;
      k.checks = (sha) => [
        k.check(sha, "ci", "success"),
        sha !== merged ? k.check(sha, "deploy", "success") : again === undefined ? k.check(sha, "deploy", "failure", red) : k.check(sha, "deploy", fixed ? "success" : "failure", again),
      ];
      await k.step();
      await k.step();
      expect(k.again).toEqual([red]);
      expect(k.host.orders).toEqual([]);
      again = k.clock.ms;
      await k.settle(3);
      expect(k.again).toHaveLength(1);
      expect(k.host.orders).toHaveLength(fixed ? 0 : 1);
    }
  });

  test("a red check after the merge that can't run again, or never shows its new run, opens its fix order", async () => {
    for (const refused of [true, false]) {
      const k = kit(id);
      k.gh.required = ["ci"];
      if (refused) k.refuseAgain = new GhError("failed", "not allowed", undefined, { status: 422, message: "not allowed" });
      k.pr(1, "fleetd/T1-b", { "b.md": "b\n" });
      await k.enqueue(1);
      await k.step();
      const merged = k.change(1).mergedSha!;
      const red = k.clock.ms - 10_000;
      k.checks = (sha) => [k.check(sha, "ci", "success"), k.check(sha, "deploy", sha === merged ? "failure" : "success", red)];
      await k.step();
      expect(k.host.orders).toHaveLength(refused ? 1 : 0);
      for (let i = 0; i < 4; i++) await k.step(10 * MIN);
      expect(k.again).toHaveLength(1);
      expect(k.host.orders).toHaveLength(1);
    }
  });

  test("a re-run after the merge whose answer is lost is waited for, and opens a fix order only if it fails or never shows", async () => {
    for (const then of ["success", "failure", undefined]) {
      const k = kit(id);
      k.gh.required = ["ci"];
      k.pr(1, "fleetd/T1-b", { "b.md": "b\n" });
      await k.enqueue(1);
      await k.step();
      const merged = k.change(1).mergedSha!;
      const red = k.clock.ms - 10_000;
      let again: number | undefined;
      k.checks = (sha) => [k.check(sha, "ci", "success"), sha === merged ? k.check(sha, "deploy", again === undefined ? "failure" : then, again ?? red) : k.check(sha, "deploy", "success")];
      k.refuseAgain = new GhError("unavailable", "HTTP 504");
      await k.step();
      await k.step();
      expect(k.again).toEqual([red]);
      expect(k.host.orders).toEqual([]);
      if (then !== undefined) again = k.clock.ms;
      await k.step();
      expect(k.host.orders).toHaveLength(then === "failure" ? 1 : 0);
      await k.step(16 * MIN);
      expect(k.again).toHaveLength(1);
      expect(k.host.orders).toHaveLength(then === "success" ? 0 : 1);
    }
  });

  test("a hub stopped while it asked for a re-run after the merge still opens the fix order when none shows, for that check alone", async () => {
    const k = kit(id);
    k.gh.required = ["ci"];
    k.pr(1, "fleetd/T1-b", { "b.md": "b\n" });
    await k.enqueue(1);
    await k.step();
    const merged = k.change(1).mergedSha!;
    const red = k.clock.ms - 10_000;
    // `lint` passed in the same run, so on GitCafe it was asked for with it.
    k.checks = (sha) => [k.check(sha, "ci", "success"), k.check(sha, "lint", "success", red), k.check(sha, "deploy", sha === merged ? "failure" : "success", red)];
    const asked = k.checks(merged).filter((r) => r.name === "deploy" || (r.name === "lint" && id === "gitcafe"));
    k.train.records.putAsked(k.repo, merged, asked.map((r) => [r.name, rerunFloor(k.repo, r, k.clock.ms)] as const), k.clock.ms);
    k.restarted();
    await k.step(10 * MIN);
    expect(k.host.orders).toEqual([]);
    await k.step(6 * MIN);
    expect(k.host.orders).toHaveLength(1);
    await k.settle(3);
    expect(k.host.orders).toHaveLength(1);
    expect(JSON.stringify(k.host.orders)).not.toContain("lint");
    expect(k.again).toEqual([]);
  });

  test("a check that passed never times out as failed after the merge, whoever asked for it again", async () => {
    for (const by of ["train", "someone"]) {
      const k = kit(id);
      k.gh.required = ["ci"];
      k.pr(1, "fleetd/T1-b", { "b.md": "b\n" });
      await k.enqueue(1);
      await k.step();
      const merged = k.change(1).mergedSha!;
      const red = k.clock.ms - 10_000;
      let again: number | undefined;
      // The re-run lists `deploy` alone, and `lint`, which had passed, is gone.
      k.checks = (sha) => [
        k.check(sha, "ci", "success"),
        k.check(sha, "deploy", sha === merged && by === "train" && again === undefined ? "failure" : "success", again ?? red),
        ...(sha === merged && again !== undefined ? [] : [k.check(sha, "lint", "success", red)]),
      ];
      await k.step();
      again = k.clock.ms;
      // Its reporter's word that it was asked for again, as Origin's client keeps it.
      if (by === "someone") await rerequests(k.train).record(k.repo, merged, "lint", again);
      for (let i = 0; i < 4; i++) await k.step(10 * MIN);
      expect(k.again).toHaveLength(by === "train" ? 1 : 0);
      expect(k.host.orders).toEqual([]);
    }
  });

  test("a red check whose re-run is asked for as the hub stops opens its fix order even if its old result is gone", async () => {
    const k = kit(id);
    k.gh.required = ["ci"];
    k.pr(1, "fleetd/T1-b", { "b.md": "b\n" });
    await k.enqueue(1);
    await k.step();
    const merged = k.change(1).mergedSha!;
    const red = k.clock.ms - 10_000;
    let gone = false;
    k.checks = (sha) => [k.check(sha, "ci", "success"), ...(gone ? [] : [k.check(sha, "deploy", sha === merged ? "failure" : "success", red)])];
    k.asking = () => {
      gone = true;
      return new Promise(() => {});
    };
    void k.step();
    while (!gone) await Bun.sleep(5);
    k.restarted();
    await k.step(10 * MIN);
    expect(k.host.orders).toEqual([]);
    for (let i = 0; i < 2; i++) await k.step(10 * MIN);
    expect(k.host.orders).toHaveLength(1);
  });
});

test("a failing test the PR adds goes back to its writer where the host has the job's log, never run again as a flake", async () => {
  const k = kit("gitcafe");
  k.gh.required = ["ci"];
  k.jobLog = "(fail) payment validation";
  k.checks = (sha) => [
    { ...k.check(sha, "lint", "failure"), job_id: "actjob_lint", html_url: "https://git.cafe/acme/storefront/actions/runs/actwfrun_abc" },
    { ...k.check(sha, "ci", "failure"), job_id: "actjob_abc", html_url: "https://git.cafe/acme/storefront/actions/runs/actwfrun_abc" },
  ];
  k.pr(1, "fleetd/T1-a", { "test/payment.test.ts": 'test("payment validation", () => {});\n' });
  await k.enqueue(1);
  await k.settle();
  expect(k.again).toEqual([]);
  expect(k.merges).toEqual([]);
  expect(k.change(1).state).toBe("ci_failed");
  expect(toWriter(k, 1)).toContain("payment validation");
});
