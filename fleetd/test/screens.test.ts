// The check on screens (reviews/screens.ts) over the train kit: a step that fails twice holds the merge and goes back to
// the writer once, with a hidden step's words nowhere outside the hub; a flake and "couldn't run it" show on the PR and
// hold nothing; a check still at work holds a passed review a while at most; a PR that touches nothing it covers costs
// nothing.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { ReviewSpawn, TrainHost } from "../src/hub/train/host.ts";
import { HOLD_MS, seen, withLine } from "../src/hub/reviews/screens_rules.ts";
import { SCREENS_HOLD } from "../src/hub/reviews/screens.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import type { UserStep } from "../src/shared/contracts.ts";
import { Kit, REPO } from "./train_kit.ts";

setDefaultTimeout(30_000);

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

const HIDDEN = "Type Zoë as the name and press Enter";
const STEPS: UserStep[] = [{ text: "Open Settings, then General" }, { text: HIDDEN, hidden: true }, { text: "Save, and see the name in the sidebar" }];
const CONFIG = JSON.stringify({
  paths: ["app/**", "!**/*.test.ts"],
  build: "scripts/screen-check.sh build",
  start: "scripts/screen-check.sh start",
  startFresh: "scripts/screen-check.sh start --fresh",
});

type Finding = { severity: "blocking" | "nonBlocking"; claim: string };

function lab(steps: UserStep[] | null = STEPS, config = CONFIG) {
  const k = new Kit();
  kits.push(k);
  k.commitMain({ ".fleetd/screen-check.json": config });
  (k.host as TrainHost).proofSteps = () => steps;
  const reviews = withReviews(k.train, k.host);
  const ids = (screens: boolean) => k.host.spawns.flatMap((s: ReviewSpawn, i) => ((s.screens !== undefined) === screens ? [`T${50 + i}`] : []));
  /** A review task's verdict: the row `report` writes, and its event. */
  const verdict = async (taskId: string, sha: string, findings: Finding[] = []) => {
    const blocking = findings.filter((f) => f.severity === "blocking").length;
    const nonBlocking = findings.length - blocking;
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, sha, blocking, JSON.stringify({ taskId, prHeadSha: sha, blocking, nonBlocking, summary: "done", findings }));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId, prHeadSha: sha, blocking, nonBlocking } });
  };
  const ended = async (taskId: string) => {
    k.host.tasks.get(taskId)!.state = "done";
    await reviews.handle({ seq: 0, eventType: "task.completed", data: { taskId } });
  };
  return { k, reviews, checks: () => ids(true), reviewers: () => ids(false), verdict, ended, body: (n: number) => k.gh.pulls.get(n)!.body };
}

test("a frozen candidate carries a proven clean rebase but not its screen check", async () => {
  const { k, checks, reviewers, reviews, verdict } = lab();
  Object.assign(k.host, { frozenCandidate: () => true });
  k.pr(7, "fleetd/T7-a", { "app/settings.tsx": "x\n" });
  const first = await k.enqueue(7);
  await verdict(checks()[0]!, first.headSha);
  await verdict(reviewers()[0]!, first.headSha);
  expect(k.change(7).state).toBe("ready");
  k.commitMain({ "other.txt": "moved\n" });
  await k.train.github.updateBranch(first.repo, 7, false);
  await k.train.readyMoved(k.change(7), await k.train.github.pull(first.repo, 7));
  const second = k.change(7);
  expect(second.patchId).toBe(first.patchId);
  expect(second.headSha).not.toBe(first.headSha);
  expect(reviewers()).toHaveLength(1);
  expect(checks()).toHaveLength(2);
  expect((await reviews.again(second)).kind).toBe("pending");
  await verdict(checks()[1]!, first.headSha);
  expect(k.change(7).state).toBe("reviewing");
  expect(checks()).toHaveLength(3);
  await verdict(checks()[2]!, second.headSha);
  expect(k.change(7).state).toBe("ready");
});

for (const screensFirst of [true, false]) test(`a frozen candidate combines failed screens and review in one repair (screens first: ${screensFirst})`, async () => {
  const { k, checks, reviewers, reviews, verdict } = lab();
  Object.assign(k.host, { frozenCandidate: () => true });
  k.pr(7, "fleetd/T7-a", { "app/settings.tsx": "x\n" });
  const change = await k.enqueue(7);
  const failReview = () => verdict(reviewers()[0]!, change.headSha, [{ severity: "blocking", claim: "did not persist" }]);
  const failScreens = async () => {
    const failure: Finding[] = [{ severity: "blocking", claim: "Step 2: the name field takes no text" }];
    await verdict(checks()[0]!, change.headSha, failure);
    await verdict(checks()[1]!, change.headSha, failure);
  };
  await (screensFirst ? failScreens() : failReview());
  expect(k.host.sends).toEqual([[change.taskId!, expect.stringContaining("do not push")]]);
  await (screensFirst ? failReview() : failScreens());
  await reviews.again(k.change(7));
  expect(reviews.gateReady(k.change(7))).toBe(false);
  expect(k.host.sends).toHaveLength(2);
  const packet = k.host.sends[1]![1];
  expect(packet).toContain("Repair packet");
  expect(packet).toContain("did not persist");
  expect(packet).toContain("a hidden step failed both times");
  expect(packet).toContain("The name field takes no text.");
  expect(k.host.sends.some(([, text]) => text.includes(HIDDEN))).toBe(false);
});

test("a frozen candidate with clean reviews still combines failed screens and late CI", async () => {
  const { k, checks, reviewers, reviews, verdict } = lab();
  Object.assign(k.host, { frozenCandidate: () => true });
  let running = true;
  k.gh.runs = () => [{ id: 1, name: "ci", status: running ? "in_progress" : "completed", conclusion: running ? null : "failure", html_url: "https://ci.example.invalid/7" }];
  k.pr(7, "fleetd/T7-a", { "app/settings.tsx": "x\n" });
  const change = await k.enqueue(7);
  for (const index of [0, 1]) await verdict(checks()[index]!, change.headSha, [{ severity: "blocking", claim: "Step 2: name missing" }]);
  await verdict(reviewers()[0]!, change.headSha);
  expect(k.host.sends).toEqual([[change.taskId!, expect.stringContaining("do not push")]]);
  running = false;
  await k.train.step(REPO);
  await reviews.again(k.change(7));
  expect(reviews.gateReady(k.change(7))).toBe(false);
  expect(k.host.sends).toHaveLength(2);
  const packet = k.host.sends[1]![1];
  expect(packet).toContain("Repair packet");
  expect(packet).toContain("Name missing.");
  expect(packet).not.toContain(HIDDEN);
  expect(packet).toContain("https://ci.example.invalid/7");
});

test("a hidden step that fails twice holds the merge and goes to the writer once; its words stay in the hub", async () => {
  const { k, reviews, checks, reviewers, verdict, body } = lab();
  k.pr(7, "fleetd/T7-a", { "app/settings.tsx": "x\n" });
  const change = await k.enqueue(7);
  expect(checks().length).toBe(1);
  expect(k.host.spawns.find((s) => s.screens)).toMatchObject({ by: "hub:screens", screens: { start: "scripts/screen-check.sh start", build: "scripts/screen-check.sh build" } });
  expect(body(7)).toContain("Being checked on screens: 3 steps.");
  // The diff review passes; the check is still at work, so the PR waits for it.
  await verdict(reviewers()[0]!, change.headSha);
  expect(k.change(7).state).toBe("reviewing");
  const failed: Finding[] = [{ severity: "blocking", claim: "Step 2: the name field takes no text" }];
  await verdict(checks()[0]!, change.headSha, failed);
  // Once is not enough to hold it: the check runs again.
  expect(checks().length).toBe(2);
  expect(body(7)).toContain("Being checked on screens again: a hidden step failed the first time.");
  await verdict(checks()[1]!, change.headSha, failed);
  expect(k.change(7)).toMatchObject({ state: "reviewing", lastError: `${SCREENS_HOLD}a hidden step failed twice` });
  expect(body(7)).toContain("Checked on screens: a hidden step failed, twice; the writer has the details.");
  const toWriter = k.host.sends.filter(([to]) => to === "T7");
  expect(toWriter.length).toBe(1);
  expect(toWriter[0]![1]).toContain("a hidden step failed both times");
  expect(toWriter[0]![1]).toContain("The name field takes no text.");
  // The step's own words: in no line, status or message outside the hub.
  for (const text of [body(7), k.change(7).lastError ?? "", ...k.host.sends.map(([, t]) => t), ...k.host.spawns.map((s) => s.prompt)]) {
    expect(text).not.toContain(HIDDEN);
  }
  // It never merges at this patch, and the writer isn't told twice.
  expect(reviews.gateReady(k.change(7))).toBe(false);
  await k.settle();
  expect(k.change(7).state).toBe("reviewing");
  expect(k.host.sends.filter(([to]) => to === "T7").length).toBe(1);
});

test("a failed check holds the same head only while its steps are unchanged", async () => {
  const steps: UserStep[] = [{ text: "Open Settings" }];
  const { k, checks, reviewers, reviews, verdict } = lab(steps);
  k.pr(7, "fleetd/T7-a", { "app/settings.tsx": "x\n" });
  const change = await k.enqueue(7);
  await verdict(reviewers()[0]!, change.headSha);
  const failTwice = async () => {
    const failed: Finding[] = [{ severity: "blocking", claim: "Step 1: the page is blank" }];
    await verdict(checks().at(-1)!, change.headSha, failed);
    await verdict(checks().at(-1)!, change.headSha, failed);
    expect(k.change(7).lastError).toStartWith(SCREENS_HOLD);
  };
  await failTwice();
  steps[0] = { text: "Open Settings" };
  await k.train.step(change.repo);
  expect(k.change(7).lastError).toStartWith(SCREENS_HOLD);
  expect(checks()).toHaveLength(2);

  steps[0] = { text: "Open General" };
  await k.train.step(change.repo);
  expect(checks()).toHaveLength(3);
  expect(k.change(7).lastError).toContain("waits for its check on screens");
  await failTwice();

  steps[0] = { text: "Open General", hidden: true };
  await k.train.step(change.repo);
  expect(checks()).toHaveLength(5);
  await failTwice();

  steps.length = 0;
  expect(reviews.gateReady(k.change(7))).toBe(true);
  expect((await reviews.again(k.change(7))).kind).toBe("ready");
  expect(k.change(7).lastError).toBeUndefined();
  expect(checks()).toHaveLength(6);
});

test("a check that couldn't run says so on the PR and holds nothing; one still at work holds a passed review 10 minutes at most", async () => {
  const { k, checks, reviewers, verdict, ended, reviews, body } = lab();
  k.pr(7, "fleetd/T7-a", { "app/settings.tsx": "x\n" });
  k.pr(8, "fleetd/T8-a", { "app/menu.tsx": "x\n" });
  const seven = await k.enqueue(7);
  const eight = await k.enqueue(8);
  const [check7, check8] = checks();
  // #7's checker: the app never came up, then its second run ended without a verdict.
  await verdict(check7!, seven.headSha, [{ severity: "nonBlocking", claim: "Couldn't run it: the app's window never opened" }]);
  await ended(checks()[2]!);
  // A hub on its own has no web app to link: the line says where in fleetd the clip is.
  expect(body(7)).toContain("Checked on screens: couldn't run it: its checker ended without a verdict. The clip is in fleetd, under the bot's Screens: Check PR #7 on screens.");
  await verdict(reviewers()[0]!, seven.headSha);
  expect(k.change(7).state).toBe("ready");
  // #8's review passed while its check works: it waits, then goes on without it.
  await verdict(reviewers()[1]!, eight.headSha);
  expect(k.change(8).state).toBe("reviewing");
  expect(k.change(8).lastError).toContain("waits for its check on screens");
  k.clock.ms += HOLD_MS + 1;
  await reviews.again(k.change(8));
  await k.train.step("acme/storefront");
  expect(["ready", "rebasing", "ci", "merging", "merged"]).toContain(k.change(8).state);
  expect(check8).toBeDefined();
});

test("a step that failed once is tried again once GitHub answers, never called a flake while GitHub can't be read", async () => {
  const { k, reviews, checks, verdict, body } = lab();
  k.pr(7, "fleetd/T7-a", { "app/settings.tsx": "x\n" });
  const change = await k.enqueue(7);
  const failed: Finding[] = [{ severity: "blocking", claim: "Step 3: the sidebar still shows the old name" }];
  const github = k.train.github;
  const pull = github.pull;
  github.pull = () => Promise.reject(new Error("API rate limit exceeded"));
  await verdict(checks()[0]!, change.headSha, failed);
  expect(checks().length).toBe(1);
  github.pull = pull;
  // Not a flake: the train's status says nothing settled.
  expect(k.change(7).lastError ?? "").not.toContain("Checked on screens");
  // The gate's next look starts the rerun; the same step failing again holds the PR.
  await reviews.again(k.change(7));
  expect(checks().length).toBe(2);
  expect(body(7)).toContain("Being checked on screens again: step 2 failed the first time.");
  await verdict(checks()[1]!, change.headSha, failed);
  expect(k.change(7).lastError).toBe(`${SCREENS_HOLD}step 2 failed twice`);
});

test("a blocking count with no step named is a failure, never a pass; the PR's line replaces its own and keeps the rest", () => {
  expect(seen([], 1)).toEqual({ kind: "ran", failed: [{ n: 0, what: "the checker didn't say what" }], untried: [] });
  const once = withLine("## Design\nkept", "Being checked on screens: 3 steps.");
  const twice = withLine(once, "Checked on screens: 3 of 3 steps passed.");
  expect(twice).toBe("<!-- fleetd:screens -->\nChecked on screens: 3 of 3 steps passed.\n<!-- /fleetd:screens -->\n\n## Design\nkept");
});
