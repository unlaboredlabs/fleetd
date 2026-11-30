// The merge train end to end over a fake GitHub backed by a real bare git origin (train_kit.ts), as
// crates/fleetd/src/hub/train/tests.rs drives the Rust one: enqueue, review, rebase, CI, the `fleetd/train` status and
// the pinned squash merge; red CI and conflicts back to their writers; batches; refusals; merges outside the train.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, GIT_ENV, httpError, Kit, PROJECT, REPO } from "./train_kit.ts";
import { awaitsChecks, checks, closingRefs, unlinked } from "../src/hub/train/rules.ts";
import { timedOut } from "../src/hub/train/notes.ts";
import { batchSkipped, gatedName, jobChecks, labelGated, unprovenBatchSkips } from "../src/hub/train/next.ts";
import { ownChecks, ownCi, withTrailers } from "../src/hub/train/batch.ts";
import { failedTest } from "../src/hub/train/flaky.ts";
import { batchHeads, squashText } from "../src/hub/train/github.ts";
import { earlyMigrations, parseRegenerate } from "../src/hub/train/regen.ts";
import { counted, deliberate, undone } from "../src/hub/train/reverts.ts";
import { leadTrainLines, trainFacts } from "../src/hub/train/digest.ts";
import { tellWriter } from "../src/hub/train/back.ts";
import { parse as parseRepoChecks } from "../src/hub/train/repo_checks.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
// Every merge, push and check goes through a real git origin, a git process each: a loaded machine (CI, or a busy
// devbox) takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

const kit = (...a: ConstructorParameters<typeof Kit>) => {
  const k = new Kit(...a);
  kits.push(k);
  return k;
};

test("one PR: reviewed, rebased, CI green, fleetd/train posted, squash-merged pinned to its head", async () => {
  const k = kit();
  k.pr(7, "fleetd/T7-pricing", { "pricing.md": "pricing\n" });
  const queued = await k.enqueue(7);
  expect(queued.state).toBe("ready");
  expect(queued.patchId).toMatch(/^[0-9a-f]{40}$/);
  await k.settle();
  const merged = k.change(7);
  expect(merged.state).toBe("merged");
  expect(merged.mergedSha).toBe(k.gh.headOf("main"));
  expect(k.gh.log.filter((l) => !l.startsWith("label") && !l.startsWith("unlabel"))).toEqual([`status fleetd/train success ${queued.headSha}`, "merge #7"]);
  const subject = k.mainLog()[0]!;
  expect(subject).toBe("change fleetd/T7-pricing (#7)");
  const body = Bun.spawnSync(["git", "log", "-1", "--format=%B", "main"], { cwd: k.origin }).stdout.toString();
  expect(body).toContain("Fleetd-Change: X1 (T7, W1)");
  expect(k.host.eventsOf("pr.merged")).toMatchObject([{ changeId: "X1", prNumber: 7, mergedSha: merged.mergedSha, taskId: "T7" }]);
  expect(k.host.eventsOf("change.state").map((e) => `${e.from}→${e.to}`)).toEqual(["queued→reviewing", "reviewing→ready", "ready→rebasing", "rebasing→ci", "ci→merging", "merging→merged"]);
  expect(k.host.wakes.at(-1)).toStartWith("- PR #7 merged as ");
});

test("red CI goes back to its writer with the pr.fix prompt, and a push of a fix merges", async () => {
  const k = kit();
  k.pr(8, "fleetd/T8-broken", { FAIL: "x\n" });
  await k.enqueue(8);
  await k.settle();
  const failed = k.change(8);
  expect(failed.state).toBe("ci_failed");
  expect(failed.lastError).toStartWith(`CI failed on ${failed.headSha.slice(0, 12)}: ci (failure) (log: https://github.com/${REPO}/actions/runs/1)`);
  const [to, text] = k.host.sends.at(-1)!;
  expect(to).toBe("T8");
  expect(text).toContain(`https://github.com/${REPO}/pull/8 (X1)`);
  expect(text).toContain("the merge train did not merge it: CI failed");
  expect(text).toContain("fleetd/T8-broken");
  // The author removes FAIL and pushes: a new patch, reviewed, merged.
  k.pr(8, "fleetd/T8-broken", { "fixed.md": "ok\n" });
  await k.settle();
  expect(k.change(8).state).toBe("merged");
});

test("a PR that conflicts with its base goes back to its writer as needs_rebase", async () => {
  const k = kit();
  k.pr(9, "fleetd/T9-a", { "shared.md": "nine\n" });
  k.pr(10, "fleetd/T10-b", { "shared.md": "ten\n" });
  await k.enqueue(9);
  await k.settle();
  expect(k.change(9).state).toBe("merged");
  await k.enqueue(10);
  await k.settle();
  const c = k.change(10);
  expect(c.state).toBe("needs_rebase");
  expect(c.lastError).toBe("conflicts with main");
  expect(k.host.sends.at(-1)![1]).toContain("the merge train could not rebase it: it conflicts with main");
  expect(k.host.eventsOf("change.needs_rebase")).toMatchObject([{ changeId: c.changeId }]);
});

/** PR 10 conflicting with PR 9, merged first: PR 10 goes back to T10 as needs_rebase, T10 in `state` then. */
async function sentBack(state: string, wait?: string): Promise<Kit> {
  const k = kit();
  k.pr(9, "fleetd/T9-a", { "shared.md": "nine\n" });
  k.pr(10, "fleetd/T10-b", { "shared.md": "ten\n" });
  await k.enqueue(9);
  await k.settle();
  k.host.tasks.get("T10")!.state = state;
  if (wait !== undefined) k.host.waits.set("T10", wait);
  await k.enqueue(10);
  await k.settle();
  expect(k.change(10).state).toBe("needs_rebase");
  return k;
}
const sentTo = (k: Kit, taskId: string) => k.host.sends.filter(([to]) => to === taskId).map(([, m]) => m);

test("a writer whose turn ends with its PR still sent back and nothing armed is continued once, with why", async () => {
  // Sent back while it runs: the message steers its turn.
  const k = await sentBack("running");
  expect(sentTo(k, "T10")).toHaveLength(1);
  await k.settle();
  expect(sentTo(k, "T10")).toHaveLength(1);
  // Its turn ends with no push and no wait: the train's next pass continues it with the reason and the PR.
  k.host.tasks.get("T10")!.state = "done";
  await k.settle();
  const told = sentTo(k, "T10");
  expect(told).toHaveLength(2);
  expect(told[1]).toContain(`https://github.com/${REPO}/pull/10 (X2)`);
  expect(told[1]).toContain("still back with you");
  expect(told[1]).toContain("conflicts with main");
  // Once per send-back: it ends again with no push, and nothing more comes.
  await k.settle();
  expect(sentTo(k, "T10")).toHaveLength(2);
  expect(k.host.wakes.filter((w) => w.includes("X2"))).toEqual([]);
});

test("an ended writer is continued at the send-back, and never again for the same one", async () => {
  const k = await sentBack("done");
  expect(sentTo(k, "T10")).toHaveLength(1);
  expect(sentTo(k, "T10")[0]).toContain("the merge train could not rebase it: it conflicts with main");
  // The continued turn ends again with no push: it was woken for this send-back already.
  await k.settle();
  expect(sentTo(k, "T10")).toHaveLength(1);
});

test("a writer with an armed wait gets the send-back held for that wait, not a second wake", async () => {
  const k = await sentBack("done", "a Monitor (pre-push check)");
  expect(sentTo(k, "T10")).toEqual([]);
  expect(k.host.held.map(([to]) => to)).toEqual(["T10"]);
  expect(k.host.held[0]![1]).toContain("the merge train could not rebase it: it conflicts with main");
  await k.settle();
  expect(sentTo(k, "T10")).toEqual([]);
  // Its wait is gone and it still hasn't pushed: continued once.
  k.host.waits.delete("T10");
  await k.settle();
  expect(sentTo(k, "T10")).toHaveLength(1);
  await k.settle();
  expect(sentTo(k, "T10")).toHaveLength(1);
});

test("a writer waiting with wait_ci on its own PR is woken when the PR goes back as conflicting: no CI runs on it", async () => {
  const k = await sentBack("done", `wait_ci on https://github.com/${REPO}/pull/10`);
  expect(k.host.held).toEqual([]);
  expect(sentTo(k, "T10")).toHaveLength(1);
  expect(sentTo(k, "T10")[0]).toContain("the merge train could not rebase it: it conflicts with main");
  // Once per send-back: its turn ends again with the same wait and no push, and nothing more comes.
  await k.settle();
  expect(sentTo(k, "T10")).toHaveLength(1);
  // Sent back for work it would undo, the PR still gets CI, so that wait's wake carries the message.
  const undoes = { ...k.change(10), lastError: "would undo 1 commit of main: rebuild it on origin/main" };
  expect(await tellWriter(k.train, undoes, "T10", "Rebuild it")).toBeUndefined();
  expect(k.host.held).toEqual([["T10", "Rebuild it"]]);
  expect(sentTo(k, "T10")).toHaveLength(1);
});

test("a PR sent back while its writer is cancelled gets one fresh writer on its branch, which takes the next send-back", async () => {
  const k = await sentBack("cancelled");
  expect(sentTo(k, "T10")).toEqual([]);
  expect(k.host.writerSpawns).toHaveLength(1);
  const spawn = k.host.writerSpawns[0]!;
  expect(spawn).toMatchObject({ workstreamId: "W1", pr: `https://github.com/${REPO}/pull/10`, notDuplicateOf: ["X2", "T10"] });
  expect(spawn.prompt).toContain("from its writer T10, which was cancelled");
  expect(spawn.prompt).toContain("git fetch origin fleetd/T10-b && git reset --hard FETCH_HEAD");
  expect(spawn.prompt).toContain("git push origin HEAD:fleetd/T10-b");
  expect(spawn.prompt).not.toContain("git checkout");
  expect(spawn.prompt).toContain("the merge train could not rebase it: it conflicts with main");
  // The fresh writer is the PR's writer now.
  expect(k.change(10).taskId).toBe("T70");
  expect(k.host.wakes.filter((w) => w.includes("X2"))).toEqual([]);
  // Exactly once: the fresh writer ends with no push, and no other one starts.
  k.host.tasks.get("T70")!.state = "done";
  await k.settle();
  await k.settle();
  expect(k.host.writerSpawns).toHaveLength(1);
  // It pushes a rebased head whose CI goes red: that send-back goes to it, continued as any ended writer is.
  k.pr(10, "fleetd/T10-b", { FAIL: "x\n" });
  k.host.tasks.get("T10")!.state = "cancelled";
  await k.settle();
  expect(k.change(10).state).toBe("ci_failed");
  expect(sentTo(k, "T70")).toHaveLength(1);
  expect(sentTo(k, "T10")).toEqual([]);
  expect(k.host.writerSpawns).toHaveLength(1);
});

test("a writer cancelled after it was told hands its PR, once, to a fresh writer, else to the lead", async () => {
  const k = await sentBack("running");
  k.host.tasks.get("T10")!.state = "cancelled";
  await k.settle();
  await k.settle();
  expect(sentTo(k, "T10")).toHaveLength(1);
  expect(k.host.writerSpawns).toHaveLength(1);
  expect(k.host.writerSpawns[0]!.prompt).toContain("the merge train sent it back: conflicts with main");
  expect(k.change(10).taskId).toBe("T70");
  expect(k.host.wakes.filter((w) => w.includes("X2"))).toEqual([]);
  // Where no writer can start (its order closed, the bot at its max agents), its lead hears, once.
  const j = await sentBack("running");
  j.host.writerRefusal = "Workstream W1 is done; tasks run only for open workstreams.";
  j.host.tasks.get("T10")!.state = "cancelled";
  await j.settle();
  await j.settle();
  const wakes = j.host.wakes.filter((w) => w.includes("X2"));
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain("T10 was cancelled");
  expect(wakes[0]).toContain("tasks run only for open workstreams");
  expect(j.change(10).taskId).toBe("T10");
});

test("a cancelled writer's PR goes to the live writer already pointed at it, never a second one", async () => {
  const k = kit();
  k.pr(9, "fleetd/T9-a", { "shared.md": "nine\n" });
  k.pr(10, "fleetd/T10-b", { "shared.md": "ten\n" });
  await k.enqueue(9);
  await k.settle();
  // The lead stopped T10 and started T40 on its PR.
  k.host.tasks.get("T10")!.state = "cancelled";
  k.host.tasks.set("T40", { taskId: "T40", projectRef: PROJECT, workstreamId: "W1", kind: "write", state: "running" });
  k.host.underWay.push({ taskId: "T40", workstreamId: "W1", text: "Fix PR 10", pr: `https://github.com/${REPO}/pull/10` });
  await k.enqueue(10);
  await k.settle();
  expect(k.change(10).state).toBe("needs_rebase");
  expect(k.host.writerSpawns).toEqual([]);
  expect(sentTo(k, "T40")).toHaveLength(1);
  expect(sentTo(k, "T40")[0]).toContain("conflicts with main");
  expect(k.change(10).taskId).toBe("T40");
  // Told as a running writer is: its turn ends with no push and nothing armed, and it is continued once.
  k.host.tasks.get("T40")!.state = "done";
  await k.settle();
  await k.settle();
  expect(sentTo(k, "T40")).toHaveLength(2);
  expect(sentTo(k, "T40")[1]).toContain("still back with you");
  expect(k.host.writerSpawns).toEqual([]);
});

test("a fresh writer's handoff moves the PR's branch while the cancelled writer's worktree still holds it", async () => {
  const k = await sentBack("cancelled");
  const prompt = k.host.writerSpawns[0]!.prompt;
  const fetch = prompt.match(/`(git fetch origin [^`]+)`/)?.[1];
  const push = prompt.match(/`(git push origin HEAD:[^`]+)`/)?.[1];
  expect(fetch).toBeDefined();
  expect(push).toBeDefined();
  // As on the machine: the cancelled writer's worktree has its branch checked out, the fresh one its own from main.
  const repo = join(k.dir, "machine");
  git(k.dir, ["clone", "-q", k.origin, repo]);
  git(repo, ["worktree", "add", "-q", join(k.dir, "old"), "fleetd/T10-b"]);
  const fresh = join(k.dir, "fresh");
  git(repo, ["worktree", "add", "-q", "-b", "fleetd/T70-fix", fresh, "origin/main"]);
  // Checking the branch out there, as the first handoff said, is refused.
  const checkout = Bun.spawnSync(["git", "checkout", "-B", "fleetd/T10-b", "origin/fleetd/T10-b"], { cwd: fresh, env: GIT_ENV, stderr: "pipe" });
  expect(checkout.exitCode).not.toBe(0);
  expect(checkout.stderr.toString()).toContain("already used by worktree");
  const sh = (cmd: string) => {
    const r = Bun.spawnSync(["sh", "-c", cmd], { cwd: fresh, env: GIT_ENV, stdout: "pipe", stderr: "pipe" });
    expect(`${cmd}: ${r.exitCode} ${r.stderr}`).toBe(`${cmd}: 0 ${r.stderr}`);
  };
  sh(fetch!);
  expect(git(fresh, ["rev-parse", "HEAD"])).toBe(k.gh.headOf("fleetd/T10-b")!);
  writeFileSync(join(fresh, "fix.md"), "fixed\n");
  git(fresh, ["add", "fix.md"]);
  git(fresh, ["commit", "-q", "-m", "fix"]);
  sh(push!);
  expect(k.gh.headOf("fleetd/T10-b")).toBe(git(fresh, ["rev-parse", "HEAD"]));
});

/** PR 25, whose head GitHub ran no CI on (as #2236's on 2026-11-26): its CI times out with T25 in `state`. */
async function ciNeverRan(state: string, wait?: string): Promise<Kit> {
  const k = kit();
  k.gh.unreadable = ["rules"];
  k.gh.runs = () => [];
  k.pr(25, "fleetd/T25-x", { "x.md": "x\n" });
  k.host.tasks.get("T25")!.state = state;
  if (wait !== undefined) k.host.waits.set("T25", wait);
  await k.enqueue(25);
  await k.settle(3);
  k.clock.ms += 46 * 60_000;
  await k.settle(3);
  expect(timedOut(k.change(25))).toBe(true);
  return k;
}

test("a PR whose CI never started goes back to its ended writer, continued once with why and to push again", async () => {
  const k = await ciNeverRan("done");
  const told = sentTo(k, "T25");
  expect(told).toHaveLength(1);
  expect(told[0]).toContain(`https://github.com/${REPO}/pull/25 (X1)`);
  expect(told[0]).toContain("CI timed out");
  expect(told[0]).toContain("push to it again (an empty commit will do) to start its CI");
  await k.settle(3);
  expect(sentTo(k, "T25")).toHaveLength(1);
});

test("a PR whose CI never started is held for its writer's armed wait, not woken twice, and continued once that wait is gone", async () => {
  const k = await ciNeverRan("done", "a Monitor (pre-push check)");
  expect(sentTo(k, "T25")).toEqual([]);
  expect(k.host.held.map(([to]) => to)).toEqual(["T25"]);
  expect(k.host.held[0]![1]).toContain("CI timed out");
  await k.settle(3);
  expect(sentTo(k, "T25")).toEqual([]);
  expect(k.host.held).toHaveLength(1);
  k.host.waits.delete("T25");
  await k.settle();
  expect(sentTo(k, "T25")).toHaveLength(1);
  expect(sentTo(k, "T25")[0]).toContain("still back with you");
  await k.settle(3);
  expect(sentTo(k, "T25")).toHaveLength(1);
});

test("the lead digest flags a sent-back PR with no push for 30 min, with its writer's state", async () => {
  const k = await sentBack("done", "a Monitor (pre-push check)");
  const writer = (id: string) => (k.host.waitingOn(id) !== undefined ? `ended, waiting on ${k.host.waitingOn(id)}` : "ended, waiting on nothing");
  const digest = () => leadTrainLines(trainFacts(k.train.records, () => true, { nowMs: k.clock.ms, writer })).join("\n");
  expect(digest()).not.toContain("No push");
  k.clock.ms += 31 * 60_000;
  expect(digest()).toContain("X2 needs_rebase");
  expect(digest()).toMatch(/No push for 3\d min; its writer T10 ended, waiting on a Monitor \(pre-push check\)/);
  // A push takes it off the list.
  k.pr(10, "fleetd/T10-b", { "rebased.md": "ten\n" });
  await k.settle();
  expect(digest()).not.toContain("No push");
});

test("two ready PRs green on their own heads land as one batch, each closed as merged in the batch's commit", async () => {
  const k = kit();
  k.pr(11, "fleetd/T11-one", { "one.md": "1\n" });
  k.pr(12, "fleetd/T12-two", { "two.md": "2\n" });
  await k.enqueue(11);
  await k.enqueue(12);
  await k.settle();
  expect([k.change(11).state, k.change(12).state]).toEqual(["merged", "merged"]);
  const batch = [...k.gh.pulls].find(([, p]) => p.branch === "fleetd/train/batch");
  expect(batch).toBeDefined();
  const [n, pull] = batch!;
  expect(pull.title).toBe("batch: PR 11 (#11); PR 12 (#12)");
  expect(batchHeads(pull.body).map(([x]) => x)).toEqual([11, 12]);
  expect(k.gh.log).toContain(`merge #${n}`);
  // GitHub shows a member Closed: its label and the train's comment say it merged, and in which commit.
  const sha = k.change(11).mergedSha!.slice(0, 12);
  for (const [m, other] of [
    [11, 12],
    [12, 11],
  ] as const) {
    const member = k.gh.pulls.get(m)!;
    expect(member.state).toBe("closed");
    expect(member.labels).toEqual(["merged"]);
    expect(member.comments).toHaveLength(1);
    expect(member.comments[0]).toStartWith(`Merged by the train in ${sha}: the fleetd merge train landed it in batch #${n} together with #${other} `);
  }
  expect(k.gh.labels).toContain("merged");
  expect(k.host.eventsOf("pr.merged").map((e) => [e.prNumber, e.batchPr])).toEqual([
    [11, n],
    [12, n],
  ]);
  const body = Bun.spawnSync(["git", "log", "-1", "--format=%B", "main"], { cwd: k.origin }).stdout.toString();
  expect(body).toContain("Fleetd-Change: X1 (T11, W1)\nFleetd-Change: X2 (T12, W1)");
});

test("a green batch waiting for the batch behind it says so, not ci, and lands with it", async () => {
  const k = kit();
  k.pr(21, "fleetd/T21-one", { "one.md": "1\n" });
  k.pr(22, "fleetd/T22-two", { "two.md": "2\n" });
  k.pr(23, "fleetd/T23-three", { "three.md": "3\n" });
  const has = (sha: string, path: string) => Bun.spawnSync(["git", "cat-file", "-e", `${sha}:${path}`], { cwd: k.origin }).exitCode === 0;
  const start = k.clock.ms;
  const seen = new Map<string, number>();
  const notes: (string | undefined)[] = [];
  // PR 23's own CI runs past the first batch's forming, so it goes in the batch stacked behind it; each batch's CI
  // takes minutes, the first's longest.
  k.gh.runs = (sha) => {
    const [one, three] = [has(sha, "one.md"), has(sha, "three.md")];
    if (!seen.has(sha)) seen.set(sha, k.clock.ms);
    let doneAt = 0;
    if (three && !one) doneAt = start + 3 * 60_000;
    else if (one && has(sha, "two.md") && !three) doneAt = start + 10 * 60_000;
    else if (one && three) {
      doneAt = seen.get(sha)! + 2 * 60_000;
      notes.push(k.change(21).lastError);
    }
    const done = k.clock.ms >= doneAt;
    return [{ id: 1, name: "ci", status: done ? "completed" : "in_progress", conclusion: done ? "success" : null, html_url: `https://github.com/${REPO}/actions/runs/1` }];
  };
  const logged: string[] = [];
  const info = console.info;
  console.info = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    await k.enqueue(21);
    await k.enqueue(22);
    await k.enqueue(23);
    await k.settle();
  } finally {
    console.info = info;
  }
  expect([21, 22, 23].map((n) => k.change(n).state)).toEqual(["merged", "merged", "merged"]);
  // While the batch behind ran, the passed one's members said they wait for it; once landed, the note is gone.
  const waiting = notes.filter((n) => n !== undefined);
  expect(waiting.length).toBeGreaterThan(0);
  expect(waiting[0]).toMatch(/^passed, waiting up to \d+ min for batch #\d+ behind it$/);
  expect(k.change(21).lastError).toBeUndefined();
  expect(logged.some((l) => /^train: batch #\d+ of acme\/storefront passed, waiting up to \d+ min for batch #\d+ behind it$/.test(l))).toBe(true);
});

test("a red batch sends each PR alone: the green one merges, the red one goes back", async () => {
  const k = kit();
  k.pr(13, "fleetd/T13-good", { "good.md": "g\n" });
  k.pr(14, "fleetd/T14-bad", { "bad.md": "b\n" });
  // PR 14's own head passes; only the batch's tree fails. Each head is looked at once: the train asks for its runs
  // thousands of times, and two git processes a time took the test past its limit where processes start slowly (a VM).
  const failing = new Map<string, boolean>();
  const has = (sha: string, path: string) => Bun.spawnSync(["git", "cat-file", "-e", `${sha}:${path}`], { cwd: k.origin }).exitCode === 0;
  k.gh.runs = (sha) => {
    let fails = failing.get(sha);
    if (fails === undefined) failing.set(sha, (fails = has(sha, "bad.md") && has(sha, "good.md")));
    return [{ id: 1, name: "ci", status: "completed", conclusion: fails ? "failure" : "success", html_url: `https://github.com/${REPO}/actions/runs/1/job/2` }];
  };
  await k.enqueue(13);
  await k.enqueue(14);
  await k.settle(20);
  expect(k.change(13).state).toBe("merged");
  expect(k.change(14).state).toBe("ci_failed");
  // About 21 s of real work alone on a 4-CPU VM (an agent's), past 30 s beside the rest of the suite there.
}, 60_000);

test("a PR left out for its own red head tells its writer once per head, with the check and its log", async () => {
  const k = kit();
  k.pr(20, "fleetd/T20-red", { FAIL: "x\n" });
  await k.enqueue(20);
  const pair = async (a: number, b: number) => {
    for (const n of [a, b]) {
      k.pr(n, `fleetd/T${n}-green`, { [`g${n}.md`]: `${n}\n` });
      await k.enqueue(n);
    }
  };
  const told = () => k.host.sends.filter(([to]) => to === "T20").map(([, m]) => m);

  await pair(21, 22);
  expect(await k.train.step(REPO)).toBe(true);
  expect([k.change(21).state, k.change(22).state]).toEqual(["merged", "merged"]);
  expect(k.change(20).lastError).toBe("not in this batch: its own head's `ci` failed");
  const head = k.change(20).headSha;
  expect(told()).toHaveLength(1);
  expect(told()[0]).toContain(`its own head's \`ci\` failed on ${head.slice(0, 12)} (log: https://github.com/${REPO}/actions/runs/1)`);

  // Left out again on the next pass: no second message for the same head.
  await pair(23, 24);
  expect(await k.train.step(REPO)).toBe(true);
  expect(told()).toHaveLength(1);

  // Green on its own head, then red again: told again.
  k.gh.runs = () => [{ id: 1, name: "ci", status: "completed", conclusion: "success" }];
  expect(await ownCi(k.train, REPO, k.change(20), "main")).toBeUndefined();
  k.gh.runs = undefined;
  await pair(25, 26);
  expect(await k.train.step(REPO)).toBe(true);
  expect(told()).toHaveLength(2);
});

test("a PR left out for its own red head is told once per head across a hub restart", async () => {
  const k = kit();
  k.pr(20, "fleetd/T20-red", { FAIL: "x\n" });
  await k.enqueue(20);
  const told = () => k.host.sends.filter(([to]) => to === "T20").map(([, m]) => m);
  const pair = async (train: typeof k.train, a: number, b: number) => {
    for (const n of [a, b]) {
      k.pr(n, `fleetd/T${n}-green`, { [`g${n}.md`]: `${n}\n` });
      await train.enqueue(PROJECT, { taskId: `T${n}`, prUrl: `https://github.com/${REPO}/pull/${n}` });
    }
  };
  await pair(k.train, 21, 22);
  expect(await k.train.step(REPO)).toBe(true);
  expect(told()).toHaveLength(1);
  // The hub restarts: the new train knows it told the writer of this head already.
  const again = k.restarted();
  await pair(again, 23, 24);
  expect(await again.step(REPO)).toBe(true);
  expect([k.change(23).state, k.change(24).state]).toEqual(["merged", "merged"]);
  expect(told()).toHaveLength(1);
});

test("enqueue refuses a PR with no workstream brief, a closed PR, and a fork's branch, with their fixes", async () => {
  const k = kit();
  k.pr(15, "fleetd/T15-x", { "x.md": "x\n" });
  k.host.workstream = () => ({ workstreamId: "W1", projectRef: PROJECT, hasBrief: false, open: true });
  await expect(k.enqueue(15)).rejects.toMatchObject({ code: "invalid", message: `The train refused https://github.com/${REPO}/pull/15: W1 has no brief yet.` });
  const k2 = kit();
  k2.pr(16, "fleetd/T16-x", { "x.md": "x\n" }, { state: "closed" });
  await expect(k2.enqueue(16)).rejects.toMatchObject({ code: "invalid", fix: "enqueue an open PR" });
  expect(k2.change(16).state).toBe("refused");
  k2.pr(17, "fleetd/T17-x", { "y.md": "y\n" }, { headRepo: "someone/fork" });
  await expect(k2.enqueue(17)).rejects.toMatchObject({ message: expect.stringContaining("Its branch lives in another repository.") });
  await expect(k2.train.enqueue(PROJECT, { prUrl: "https://example.com/x" })).rejects.toMatchObject({ code: "invalid" });
  await expect(k2.train.enqueue(PROJECT, { taskId: "T99", prUrl: `https://github.com/${REPO}/pull/17` })).rejects.toMatchObject({ code: "not_found" });
});

test("the same open PR enqueued again is the same Change; a draft waits until it is marked ready", async () => {
  const k = kit();
  k.pr(18, "fleetd/T18-x", { "x.md": "x\n" }, { draft: true });
  const a = await k.enqueue(18);
  const b = await k.enqueue(18);
  expect(b.changeId).toBe(a.changeId);
  expect(a.lastError).toBe("draft, waiting to be marked ready");
  await k.settle();
  expect(k.change(18).state).toBe("queued");
  k.gh.pulls.get(18)!.draft = false;
  await k.settle();
  expect(k.change(18).state).toBe("merged");
});

test("the hold label keeps a ready PR off the train until it is gone", async () => {
  const k = kit();
  k.pr(19, "fleetd/T19-x", { "x.md": "x\n" }, { labels: ["hold"] });
  await k.enqueue(19);
  await k.settle();
  expect(k.change(19)).toMatchObject({ state: "ready", lastError: "held: the PR has the `hold` label; the train takes it once the label is gone" });
  k.gh.pulls.get(19)!.labels = [];
  await k.settle();
  expect(k.change(19).state).toBe("merged");
});

test("a hold label added while the PR's CI runs keeps it from merging; it merges once the label is gone", async () => {
  const k = kit();
  // As fleetd-cloud #1083 on 2026-11-30: its author held it 13 s into its CI, and the train merged it when CI passed.
  k.pr(27, "fleetd/T27-x", { "x.md": "x\n" });
  let reads = 0;
  k.gh.runs = () => {
    if (reads++ === 0) return [{ id: 1, name: "build", status: "in_progress", conclusion: null }];
    k.gh.pulls.get(27)!.labels = ["hold"];
    return [{ id: 1, name: "build", status: "completed", conclusion: "success" }];
  };
  await k.enqueue(27);
  await k.settle();
  expect(reads).toBeGreaterThan(1);
  expect(k.gh.log.some((l) => l.startsWith("merge "))).toBe(false);
  expect(k.change(27)).toMatchObject({ state: "ready", lastError: "held: the PR has the `hold` label; the train takes it once the label is gone" });
  k.gh.pulls.get(27)!.labels = [];
  k.gh.runs = () => [{ id: 1, name: "build", status: "completed", conclusion: "success" }];
  await k.settle();
  expect(k.change(27).state).toBe("merged");
});

test("a repo with no CI merges a reviewed PR on its review alone, and the chat says so once", async () => {
  const k = kit();
  k.gh.noCi = true;
  k.pr(20, "fleetd/T20-x", { "x.md": "x\n" });
  await k.enqueue(20);
  await k.settle();
  expect(k.change(20).state).toBe("merged");
  expect(k.change(20).lastError).toBeUndefined();
  expect(k.gh.log).toContain(`status fleetd/train success ${k.change(20).headSha}`);
  expect(k.host.told).toEqual([`PR #20 in ${REPO} merged on its review alone: the repo has no CI.`]);
  await k.settle();
  expect(k.host.told.length).toBe(1);
});

test("a PR that timed out in a repo found to have no CI goes back in the queue by itself and merges on its review alone", async () => {
  const k = kit();
  // Its rules can't be read yet, so it may have CI, which never reports: the PR times out, as a cloud test PR
  // did on 2026-11-22 before the train knew its repo had no CI.
  k.gh.unreadable = ["rules"];
  k.gh.runs = () => [];
  k.pr(24, "fleetd/T24-x", { "x.md": "x\n" });
  await k.enqueue(24);
  await k.settle(3);
  k.clock.ms += 46 * 60_000;
  await k.settle(3);
  expect(k.change(24).state).toBe("ci_failed");
  expect(timedOut(k.change(24))).toBe(true);
  // The repo has no CI at all, now read: the timed-out watch puts it back, and it merges with nothing to wait for.
  k.gh.unreadable = [];
  k.gh.runs = undefined;
  k.gh.noCi = true;
  await k.settle(5);
  expect(k.change(24).state).toBe("merged");
  expect(k.host.wakes.some((w) => w.includes("its repo has no CI, so nothing was ever going to report: back in the queue"))).toBe(true);
});

test("enqueued again after its CI timed out, a PR is tried again at once, its review standing, never refused as still timed out", async () => {
  const k = kit();
  k.gh.unreadable = ["rules"];
  k.gh.runs = () => [];
  k.pr(25, "fleetd/T25-x", { "x.md": "x\n" });
  await k.enqueue(25);
  await k.settle(3);
  k.clock.ms += 46 * 60_000;
  await k.settle(3);
  expect(k.change(25).state).toBe("ci_failed");
  // Its lead puts it back (its CI fixed): ready for the train at once, then into CI again.
  await k.enqueue(25);
  expect(["ready", "rebasing", "ci"]).toContain(k.change(25).state);
});

test("a merge GitHub refuses goes back to ready, and after three the lead hears the train gave up", async () => {
  const k = kit();
  k.pr(21, "fleetd/T21-x", { "x.md": "x\n" });
  for (let i = 0; i < 3; i++) k.gh.mergeReplies.push(httpError(405, "Pull Request is not mergeable"));
  await k.enqueue(21);
  await k.settle(10);
  const c = k.change(21);
  expect(c.state).toBe("ci_failed");
  expect(c.lastError).toBe("GitHub refused the merge (HTTP 405): Pull Request is not mergeable; gave up after 3 tries");
  expect(k.host.wakes.at(-1)).toContain("the train gave up after 3 tries");
});

test("a PR merged into main without the train is reported once", async () => {
  const k = kit();
  k.pr(22, "fleetd/T22-x", { "x.md": "x\n" });
  await k.enqueue(22);
  await k.settle();
  // Someone merges PR 23 by hand.
  k.pr(23, "someone-else", { "z.md": "z\n" }, { state: "closed", merged: true, mergedAt: new Date(k.clock.ms + 3_600_000).toISOString(), mergeSha: "f".repeat(40) });
  k.clock.ms += 2 * 60_000;
  await k.train.step(REPO);
  expect(k.host.eventsOf("pr.merged_outside")).toMatchObject([{ repo: REPO, prNumber: 23, base: "main", head: "someone-else" }]);
  k.clock.ms += 2 * 60_000;
  await k.train.step(REPO);
  expect(k.host.eventsOf("pr.merged_outside").length).toBe(1);
  expect(k.host.wakes).toContain(`${REPO}#23 was merged into main without the merge train.`);
});

test("a PR the train merges closes no other open PR through a closing keyword; one GitHub closed so is reopened", async () => {
  const k = kit();
  // As fleetd-cloud #820, whose description said "product fix #821": its merge made GitHub close #821, in line behind it.
  k.pr(31, "fleetd/T31-x", { "x.md": "x\n" }, { labels: ["hold"] });
  k.pr(30, "fleetd/T30-y", { "y.md": "y\n" }, { body: "Green again with the product fix #31. Fixes #7." });
  await k.enqueue(31);
  await k.enqueue(30);
  await k.settle();
  expect(k.change(30).state).toBe("merged");
  expect(k.gh.pulls.get(30)!.body).toBe("Green again with the product fix PR #31. Fixes #7.");
  const pull = k.gh.pulls.get(31)!;
  expect([pull.state, k.change(31).state]).toEqual(["open", "ready"]);
  // Closed so all the same (a PR merged outside the train), it is reopened and keeps its place.
  Object.assign(pull, { state: "closed", closer: 40 });
  await k.settle();
  expect(k.gh.log).toContain("reopen #31");
  expect(pull.state).toBe("open");
  expect(pull.comments).toHaveLength(1);
  expect(pull.comments[0]).toStartWith("GitHub closed this PR because #40 names it with a closing keyword. It isn't merged");
  expect(k.host.wakes.join("\n")).not.toContain("left the train");
  pull.labels = [];
  await k.settle();
  expect(k.change(31).state).toBe("merged");
  // A person's close takes it off the train.
  k.pr(32, "fleetd/T32-z", { "z.md": "z\n" }, { labels: ["hold"] });
  await k.enqueue(32);
  k.gh.pulls.get(32)!.state = "closed";
  await k.settle();
  expect([k.change(32).state, k.change(32).lastError]).toEqual(["abandoned", "was closed"]);
  expect(k.gh.log).not.toContain("reopen #32");
});

test("GitHub's closing keywords: the references they close, and each made a plain mention of an open PR", () => {
  const text = "Product fix #821, test Fix: #822, closes acme/storefront#823, resolved other/repo#824, mentions #825.";
  expect(closingRefs(text, REPO)).toEqual([821, 822, 823]);
  expect(unlinked(text, REPO, new Set([821, 822, 823, 824]))).toBe(
    "Product fix PR #821, test Fix: PR #822, closes PR acme/storefront#823, resolved other/repo#824, mentions #825.",
  );
  expect(unlinked("fixes #9", REPO, new Set([8]))).toBe("fixes #9");
});

test("a write task's result naming its PR puts it on the train (auto-enqueue)", async () => {
  const k = kit();
  k.pr(24, "fleetd/T24-x", { "x.md": "x\n" });
  await k.train.onTaskPr("T24");
  expect(k.change(24).state).toBe("ready");
  // An already merged PR is skipped quietly.
  k.pr(25, "fleetd/T25-x", { "y.md": "y\n" }, { state: "closed", merged: true });
  await k.train.onTaskPr("T25");
  expect(k.change(25)).toBeUndefined();
});

test("a stopped order's PRs leave the train", async () => {
  const k = kit();
  k.pr(26, "fleetd/T26-x", { "x.md": "x\n" }, { labels: ["hold"] });
  await k.enqueue(26);
  const left = k.train.takeLeftovers(PROJECT, "W1", "its order was stopped");
  expect(left.map((c) => [c.changeId, c.state])).toEqual([["X1", "abandoned"]]);
});

// --- the pure rules ---

test("a head's checks read green, pending or red, a cancelled check red only once nothing runs", () => {
  const run = (name: string, status: string, conclusion?: string) => ({ id: 1, name, status, conclusion: conclusion ?? null });
  expect(checks([]).kind).toBe("none");
  expect(checks([run("a", "completed", "success"), run("b", "completed", "skipped")]).kind).toBe("green");
  expect(checks([run("a", "in_progress"), run("b", "completed", "cancelled")]).kind).toBe("pending");
  expect(checks([run("a", "completed", "cancelled")]).kind).toBe("red");
  expect(checks([run("a", "completed", "failure"), run("b", "queued")]).kind).toBe("red");
});

test("GitHub's words for a merge refused while checks are expected", () => {
  expect(awaitsChecks("3 of 3 required status checks are expected.")).toBe(true);
  expect(awaitsChecks('Required status check "build" is in progress.')).toBe(true);
  expect(awaitsChecks('Required status check "error-prone" is expected.')).toBe(true);
  expect(awaitsChecks('Required status check "build" has failed.')).toBe(false);
  expect(awaitsChecks("Base branch was modified.")).toBe(false);
});

test("job names with expressions match their checks; the label's and the batch's skips are read from workflows", () => {
  expect(gatedName("qa (${{ matrix.os }})", "qa (macos-latest)")).toBe(true);
  expect(gatedName("qa (${{ matrix.os }})", "lint (macos-latest)")).toBe(false);
  const shard = "qa (${{ matrix.os }}, ${{ matrix.shard }}/${{ matrix.of }})";
  expect(gatedName(shard, "qa (ubuntu-latest, 1/4)")).toBe(true);
  expect(gatedName(shard, "qa (ubuntu-latest)")).toBe(false);
  const ci = "name: CI\non: pull_request\njobs:\n  lint:\n    runs-on: x\n  rust:\n    name: rust (linux)\n    runs-on: x\n  qa:\n    strategy:\n      matrix:\n        os: [a, b]\n    runs-on: x\n  mobile:\n    uses: ./.github/workflows/mobile.yml\n";
  const jobs = jobChecks([["ci.yml", ci]]);
  const defined = (n: string) => jobs.some((j) => gatedName(j, n));
  for (const n of ["lint", "rust (linux)", "qa (a)", "mobile / mobile (ios)"]) expect(defined(n)).toBe(true);
  for (const n of ["rust", "rust (macos)", "qa"]) expect(defined(n)).toBe(false);
  const skips = "${{ !endsWith( github.head_ref , \"train/batch\") }}";
  const wf = (on: string, jobs: string) => `name: W\non:\n${on}\njobs:\n${jobs}`;
  const job = (id: string, cond: string) => `  ${id}:\n    if: ${cond}\n    runs-on: macos-latest\n`;
  const names = batchSkipped([
    ["ci.yml", wf("  pull_request:\n  push:", job("mac", skips) + job("batch-only", "endsWith(github.head_ref, 'train/batch')"))],
    ["typed.yml", wf("  pull_request:\n    types: [opened, synchronize, reopened]", job("typed", skips))],
    ["list.yml", wf("  [push, pull_request]", job("listed", skips))],
    ["label.yml", wf("  pull_request:\n    types: [labeled]", job("labelled", skips))],
    ["main.yml", wf("  push:", job("main", skips))],
  ]).map((s) => s.name);
  expect(names).toEqual(["mac", "typed", "listed"]);
  const labelWf = "name: L\non:\n  pull_request:\n    types: [labeled]\njobs:\n  mac:\n    if: contains(github.event.pull_request.labels.*.name, 'fleetd:next')\n    runs-on: macos-latest\n";
  expect(labelGated([["label.yml", labelWf]])).toEqual(["mac"]);
  const batch = [{ name: "mac", needs: ["scope"] }];
  const skipped = { id: 1, name: "mac", status: "completed", conclusion: "skipped" };
  expect(unprovenBatchSkips([skipped, { id: 2, name: "scope", status: "completed", conclusion: "success" }], batch)).toEqual([]);
  expect(unprovenBatchSkips([skipped, { id: 2, name: "scope", status: "completed", conclusion: "cancelled" }], batch).map((r) => r.name)).toEqual(["mac"]);
});

test("a PR's own head keeps it out of a batch for a failed, running or unreported check", () => {
  const run = (name: string, status: string, conclusion?: string) => ({ id: 1, name, status, conclusion: conclusion ?? null });
  expect(ownChecks([], [], undefined, [])).toBe("its own head has no checks yet");
  expect(ownChecks([run("ci", "completed", "failure")], [], undefined, [])).toBe("its own head's `ci` failed");
  expect(ownChecks([run("ci", "in_progress")], [], undefined, [])).toBe("its own head's `ci` still running");
  expect(ownChecks([run("ci", "completed", "success")], [], undefined, ["mac"])).toBe("its own head hasn't reported `mac` yet");
  expect(ownChecks([run("ci", "completed", "success")], [], undefined, [])).toBeUndefined();
});

test("squash messages and trailers as GitHub and git read them", () => {
  const pull = { number: 7, title: "Add pricing", body: "the body" } as never;
  expect(squashText(pull, "COMMIT_OR_PR_TITLE", "COMMIT_MESSAGES", ["one commit\n\nits body"])).toEqual(["one commit (#7)", "its body"]);
  expect(squashText(pull, "PR_TITLE", "COMMIT_MESSAGES", ["a\n\nCo-authored-by: X <x@x>", "b\n\nco-authored-by: x <x@x>"])).toEqual([
    "Add pricing (#7)",
    "* a\n\n* b\n\n---------\n\nCo-authored-by: X <x@x>",
  ]);
  const change = { changeId: "X3", taskId: "T4", workstreamId: "W2" } as never;
  expect(withTrailers("body\n\nCo-authored-by: X <x@x>", [change])).toBe("body\n\nCo-authored-by: X <x@x>\nFleetd-Change: X3 (T4, W2)");
  expect(withTrailers("just a body", [change])).toBe("just a body\n\nFleetd-Change: X3 (T4, W2)");
  expect(withTrailers("", [change])).toBe("Fleetd-Change: X3 (T4, W2)");
  expect(batchHeads("intro\n\nfleetd-batch: #12@AbC #13@def #20\n")).toEqual([
    [12, "abc"],
    [13, "def"],
    [20, undefined],
  ]);
});

test("a flaky job's log names its failing test", () => {
  expect(failedTest("2026-10-17T10:00:00.1234567Z test hub::train::tests::merges ... FAILED")).toBe("hub::train::tests::merges");
  expect(failedTest("--- FAIL: TestMerge (0.01s)")).toBe("TestMerge");
  expect(failedTest("\u001b[31mFAIL\u001b[0m src/a.test.ts > merges")).toBe("src/a.test.ts > merges");
  expect(failedTest("2026-11-12T08:58:54.9047475Z (fail) train > merges a green PR [97.28ms]")).toBe("train > merges a green PR");
  expect(failedTest("all good")).toBeUndefined();
});

test("the regenerate config and early migrations", () => {
  const c = parseRegenerate('{ "generated": ["gen/"], "run": ["make gen"], "migrations": "migrations" }');
  expect(earlyMigrations(c, ["migrations/0005_x.sql", "migrations/0009_y.sql", "src/a.ts"], ["0001_a.sql", "0007_b.sql"])).toEqual(["0005_x.sql"]);
  expect(() => parseRegenerate('{ "generated": ["../x"], "run": [] }')).toThrow("is not a path inside the repo");
  expect(() => parseRegenerate('{ "generated": [], "run": [], "extra": 1 }')).toThrow("unknown field");
  expect(parseRepoChecks('{ "fastChecks": ["site"], "afterMerge": ["e2e"] }')).toEqual({ fastChecks: ["site"], afterMerge: ["e2e"] });
  for (const bad of ['{ "fastCheck": ["site"] }', '{ "fastChecks": ["site", "site"] }', '{ "fastChecks": "site" }']) expect(() => parseRepoChecks(bad)).toThrow();
});

test("a PR that puts files back to an older version of its base undoes those commits", () => {
  const v = (commit: string, blob: string | undefined, at: number) => ({ commit, subject: commit, at, ...(blob ? { blob } : {}) });
  const history = [v("c3", "b3", 30), v("c2", "b2", 20), v("c1", "b1", 10)];
  expect(undone("b3", 25, history)).toBeUndefined();
  expect(undone("b1", 25, history)?.map((x) => x.commit)).toEqual(["c3", "c2"]);
  expect(undone("b9", 25, history)).toBeUndefined();
  const restores = [{ path: "a", undone: [v("c3", "b3", 30)] }];
  expect(counted(restores, new Set(), new Map([["c3", [["a", false], ["b", false], ["c", false]] as [string, boolean][]]]))).toEqual([]);
  expect(counted(restores, new Set(), new Map([["c3", [["a", false], ["b", false]] as [string, boolean][]]])).length).toBe(1);
  expect(deliberate("Revert #123: it broke the build")).toBe(true);
  expect(deliberate("revert abcdef1")).toBe(true);
  expect(deliberate("An ordinary change")).toBe(false);
});

test("a gh too old for pr update-branch leaves the PR landing with a note that says so, which Status shows", async () => {
  // Ubuntu's and Debian's own gh (2.45 and older) has no `pr update-branch`.
  const k = kit({}, (gh) => ({
    run: async (args) =>
      args[0] === "pr" && args[1] === "update-branch" ? { exitCode: 1, stdout: "", stderr: "unknown flag: --rebase\n\nUsage:  gh pr <command> [flags]\n" } : gh.run(args),
  }));
  k.pr(9, "fleetd/T9-old-gh", { "old.md": "old\n" });
  k.commitMain({ "other.md": "moved on\n" });
  await k.enqueue(9);
  await k.settle();
  const c = k.change(9);
  expect(c.state).toBe("ready");
  expect(c.lastError).toContain("the workspace's gh is too old for gh pr update-branch, which needs gh 2.53 or newer");
  expect(c.lastError).toContain("fleetd doctor says how to install it");
});
