// The check on screens (reviews/screens.ts) over the train kit: a step that fails twice holds the merge and goes back to
// the writer once, with a hidden step's words nowhere outside the hub; a flake and "couldn't run it" show on the PR and
// hold nothing; a check still at work holds a passed review a while at most; a PR that touches nothing it covers costs
// nothing.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { ReviewSpawn, TrainHost } from "../src/hub/train/host.ts";
import { CHECKER_PROMPT, commands, HOLD_MS, parseConfig, RUN_MAX_MS, seen, withLine } from "../src/hub/reviews/screens_rules.ts";
import { refusePlaceholder } from "../src/hub/reviews/verdict_input.ts";
import { SCREENS_HOLD } from "../src/hub/reviews/screens.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import type { UserStep } from "../src/shared/contracts.ts";
import { Kit } from "./train_kit.ts";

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

test("first-run checks only switch commands in repos that opt in", () => {
  const steps = [{ text: "Open the first-run screen" }];
  expect(commands(parseConfig(CONFIG), steps).start).toBe("scripts/screen-check.sh start --fresh");
  expect(commands({ paths: ["app/**"], start: "open-app" }, steps).start).toBe("open-app");
});

test("new owners get the repo's fresh workspace on both attempts without passing step text to the launcher", async () => {
  const { k, checks, verdict } = lab([{ text: "Open the app as a brand-new owner with no model connected", hidden: true }]);
  k.pr(7, "fleetd/T7-a", { "app/start.tsx": "x\n" });
  const change = await k.enqueue(7);
  await verdict(checks()[0]!, change.headSha, [{ severity: "blocking", claim: "Step 1: the app is blank" }]);
  expect(k.host.spawns.flatMap((spawn) => spawn.screens ? [spawn.screens.start] : [])).toEqual([
    "scripts/screen-check.sh start --fresh",
    "scripts/screen-check.sh start --fresh",
  ]);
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

test("a step that fails once in two tries holds nothing, and says so on the PR, with its clip for members", async () => {
  const { k, checks, reviewers, verdict, body } = lab();
  // fleetd cloud's host: its web app's route to the check's desktop, which only members open.
  (k.host as TrainHost).clipLink = (task) => `https://app.devbox.test/#/session/m1/p1/${task}`;
  k.pr(7, "fleetd/T7-a", { "app/settings.tsx": "x\n" });
  const change = await k.enqueue(7);
  await verdict(checks()[0]!, change.headSha, [{ severity: "blocking", claim: "Step 3: the sidebar still shows the old name" }]);
  expect(body(7)).toContain(`again: step 2 failed the first time. [Watch the clip](https://app.devbox.test/#/session/m1/p1/${checks()[0]}), for members only.`);
  await verdict(checks()[1]!, change.headSha);
  expect(body(7)).toContain(
    `Checked on screens: 3 of 3 steps passed on a second try (step 2 failed the first time). [Watch the clip](https://app.devbox.test/#/session/m1/p1/${checks()[1]}), for members only.`,
  );
  // The train's status has the line alone.
  expect(k.change(7).lastError ?? "").not.toContain("Watch the clip");
  await verdict(reviewers()[0]!, change.headSha);
  expect(k.change(7).state).toBe("ready");
  await k.settle();
  expect(k.change(7).state).toBe("merged");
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

test("a config the check can't use says so on the PR and holds nothing, where it used to skip without a word", async () => {
  const { k, checks, reviewers, verdict, body } = lab(STEPS, JSON.stringify({ paths: ["app/**"] }));
  k.pr(7, "fleetd/T7-a", { "app/settings.tsx": "x\n" });
  const seven = await k.enqueue(7);
  expect(checks().length).toBe(0);
  expect(body(7)).toContain('Checked on screens: couldn\'t run it: .fleetd/screen-check.json needs "start": the command that opens the app.');
  await verdict(reviewers()[0]!, seven.headSha);
  expect(k.change(7).state).toBe("ready");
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

test("a run past its time is stopped on the gate's next look, and counts as one that couldn't run", async () => {
  const { k, reviews, checks, body } = lab();
  k.pr(7, "fleetd/T7-a", { "app/settings.tsx": "x\n" });
  await k.enqueue(7);
  const [first] = checks();
  await reviews.again(k.change(7));
  expect(k.host.tasks.get(first!)!.state).toBe("running");
  k.clock.ms += RUN_MAX_MS;
  await reviews.again(k.change(7));
  expect(k.host.tasks.get(first!)!.state).toBe("cancelled");
  await reviews.handle({ seq: 0, eventType: "task.cancelled", data: { taskId: first } });
  expect(checks().length).toBe(2);
  expect(body(7)).toContain("Being checked on screens again: it couldn't run the first time.");
  k.host.tasks.get(checks()[1]!)!.state = "done";
  await reviews.handle({ seq: 0, eventType: "task.completed", data: { taskId: checks()[1] } });
  expect(body(7)).toContain("Checked on screens: couldn't run it: its checker ended without a verdict.");
});

test("a PR that touches nothing the check covers, or an order without steps, starts no checker", async () => {
  const { k, checks, body } = lab();
  k.pr(7, "fleetd/T7-a", { "app/settings.test.ts": "x\n", "docs/a.md": "a\n" });
  await k.enqueue(7);
  const none = lab(null);
  none.k.pr(8, "fleetd/T8-a", { "app/settings.tsx": "x\n" });
  await none.k.enqueue(8);
  expect([checks().length, none.checks().length]).toEqual([0, 0]);
  expect(body(7)).not.toContain("screens");
});

test("a blocking count with no step named is a failure, never a pass; the PR's line replaces its own and keeps the rest", () => {
  expect(seen([], 1)).toEqual({ kind: "ran", failed: [{ n: 0, what: "the checker didn't say what" }], untried: [] });
  const once = withLine("## Design\nkept", "Being checked on screens: 3 steps.");
  const twice = withLine(once, "Checked on screens: 3 of 3 steps passed.");
  expect(twice).toBe("<!-- fleetd:screens -->\nChecked on screens: 3 of 3 steps passed.\n<!-- /fleetd:screens -->\n\n## Design\nkept");
});

test("the verdict the checker's prompt shows as its example is one report records", () => {
  const summary = /the summary: [^"]*"([^"]+)"/.exec(CHECKER_PROMPT)?.[1];
  const claim = /"(Step 3: [^"]+)"/.exec(CHECKER_PROMPT)?.[1];
  expect(summary && claim).toBeTruthy();
  expect(() => refusePlaceholder({ blocking: 0, nonBlocking: 0, summary: summary!, findings: [] })).not.toThrow();
  expect(() => refusePlaceholder({ blocking: 1, nonBlocking: 0, summary: summary!, findings: [{ severity: "blocking", claim: claim! }] })).not.toThrow();
});
