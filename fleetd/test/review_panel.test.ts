// The review panel (hub/reviews/panel.ts, panel_rules.ts; D839): which PRs get it, how its lanes' findings merge into one
// verdict, and over the train kit: the lanes start side by side with the reviewer, the reviewer keeps its full power,
// an extra lane's blocking finding counts only when reproduced, found by two, or upheld by a check, the writer gets one
// merged message, a lane that can't report starts once more and then holds the PR (never merged without it, its comment
// naming it), and after three blocked rounds the lead is woken while the PR stays blocked.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { blockedLanes, forWriter, type LaneVerdict, mergeFindings, panelWhy, riskOf } from "../src/hub/reviews/panel_rules.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import type { ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { resolveProfile } from "../src/hub/tasks/resolve.ts";
import type { ReviewLevel } from "../src/shared/contracts.ts";
import { Kit } from "./train_kit.ts";

setDefaultTimeout(30_000);

const file = (path: string) => ({ path, status: "modified" });
const bug = (path: string, line: number, extra: Partial<ReviewFinding> = {}): ReviewFinding => ({ severity: "blocking", path, line, claim: `${path}:${line} breaks`, ...extra });
const repro = { command: "bun test x.test.ts", output: "1 fail", test: "test('x', () => expect(f()).toBe(1));" };

test("Auto gives the panel to risky PRs only; Thorough to all; Standard to none", () => {
  const base = { files: [file("src/a.ts")], changedLines: 20, revertedFiles: [], defaultProfile: "high", writerProfile: "high" };
  expect(riskOf(base)).toBeUndefined();
  expect(riskOf({ ...base, files: [file("src/auth/session.ts")], changedLines: 51 })).toBe("it changes 51 lines and touches auth");
  expect(riskOf({ ...base, files: [file("src/auth/session.ts")], changedLines: 50 })).toBeUndefined();
  expect(riskOf({ ...base, changedLines: 401 })).toBe("it changes 401 lines");
  expect(riskOf({ ...base, unsure: "the retry timing" })).toBe("its author named a doubt");
  expect(riskOf({ ...base, writerProfile: "medium" })).toBe("its writer ran on medium, not the default");
  expect(riskOf({ ...base, revertedFiles: ["src/a.ts"] })).toBe("src/a.ts was part of a revert in the last 30 days");
  const risky = () => "it changes 900 lines";
  expect(panelWhy("standard", risky)).toBeUndefined();
  expect(panelWhy("auto", () => undefined)).toBeUndefined();
  expect(panelWhy("auto", risky)).toBe("it changes 900 lines");
  expect(panelWhy("thorough", () => undefined)).toBe("the bot's review is Thorough");
});

test("the merge: the reviewer blocks as before; an extra lane's finding blocks only reproduced, found by two, or upheld", () => {
  const v = (taskId: string, lane: LaneVerdict["lane"], findings: ReviewFinding[]): LaneVerdict => ({ taskId, lane, findings });
  const merged = mergeFindings(
    [
      v("T2", "second", [bug("b.ts", 10), bug("c.ts", 5), bug("d.ts", 1, { repro }), { severity: "nonBlocking", claim: "naming" }]),
      v("T1", "breaker", [bug("a.ts", 3, { repro }), bug("b.ts", 12), bug("e.ts", 9)]),
      v("T0", "reviewer", [bug("r.ts", 1)]),
    ],
    [{ taskId: "T2", n: 2, outcome: "refuted", why: "c.ts:5 is unreachable: the caller checks it" }],
  );
  const by = Object.fromEntries(merged.map((m) => [m.id, [m.counts, m.why, m.foundBy.join("+")]]));
  expect(by).toEqual({
    "T0#1": [true, "reviewer", "reviewer"],
    "T1#1": [true, "repro", "breaker"],
    // Found by the breaker without proof, and by the second opinion near it: two lanes, so it counts.
    "T1#2": [true, "two", "breaker+second"],
    // The breaker's unproved finding never blocks, and gets no check.
    "T1#3": [false, "advisory", "breaker"],
    "T2#2": [false, "refuted", "second"],
    "T2#3": [true, "repro", "second"],
    "T2#4": [false, "non_blocking", "second"],
  });
  expect(blockedLanes(merged)).toEqual(["breaker", "second"]);
  // A second-opinion finding nothing proves waits on its check.
  const waiting = mergeFindings([v("T0", "reviewer", []), v("T2", "second", [bug("x.ts", 1)])], []);
  expect(waiting.map((m) => m.why)).toEqual(["checking"]);
  // For the writer: what counts first, the rest as non-blocking, each with who found it.
  const listed = forWriter(merged);
  expect(listed.filter((l) => l.finding.severity === "blocking").length).toBe(4);
  expect(listed.find((l) => l.finding.path === "c.ts")?.by).toBe("the second opinion; a check found it not reachable: c.ts:5 is unreachable: the caller checks it");
  expect(listed.find((l) => l.finding.path === "e.ts")?.by).toBe("the breaker, not reproduced");
});

test("a review task runs on the default, or on the profile the review gate gave it; never on a lead's pick", () => {
  expect(resolveProfile("gemini", "review", ["high", "gemini"])).toBe("high");
  expect(resolveProfile(undefined, "review", ["high"], "neon")).toBe("neon");
  expect(resolveProfile("medium", "write", ["high", "medium"])).toBe("medium");
});

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

function lab(level: ReviewLevel, second: string | null = "neon") {
  const k = new Kit();
  kits.push(k);
  const host = k.host as unknown as Record<string, unknown>;
  host.reviewLevel = () => level;
  host.secondOpinion = () => (second === null ? { line: "No profile on another provider, so risky PRs get no second opinion." } : { profile: second, line: "Picked automatically." });
  host.defaultProfile = () => "high";
  const reviews = withReviews(k.train, k.host);
  const notes: string[] = [];
  const note = k.train.note.bind(k.train);
  k.train.note = (id: string, text: string) => {
    notes.push(text);
    note(id, text);
  };
  const verdict = async (taskId: string, sha: string, findings: ReviewFinding[], summary = "ran the nearest tests") => {
    const blocking = findings.filter((f) => f.severity === "blocking").length;
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, sha, blocking, JSON.stringify({ taskId, prHeadSha: sha, blocking, nonBlocking: findings.length - blocking, summary, findings }));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId, prHeadSha: sha, blocking, nonBlocking: findings.length - blocking } });
  };
  const ended = async (taskId: string, tail: string) => {
    const t = k.host.tasks.get(taskId)!;
    t.state = "done";
    t.resultTail = tail;
    await reviews.handle({ seq: 0, eventType: "task.completed", data: { taskId } });
  };
  const failed = async (taskId: string, tail: string) => {
    const t = k.host.tasks.get(taskId)!;
    t.state = "failed";
    t.resultTail = tail;
    await reviews.handle({ seq: 0, eventType: "task.failed", data: { taskId } });
  };
  return { k, reviews, verdict, ended, failed, notes };
}

test("Thorough: the breaker and the second opinion start beside the reviewer; clean from all three, it merges", async () => {
  const { k, verdict } = lab("thorough");
  k.pr(7, "fleetd/T7-a", { "a.md": "a\n" });
  const change = await k.enqueue(7);
  expect(k.host.spawns.map((s) => [s.title, s.profile])).toEqual([
    ["Checking: PR 7", undefined],
    ["Breaking: PR 7", undefined],
    ["Second opinion on: PR 7", "neon"],
  ]);
  expect(k.host.spawns[1]!.prompt).toContain("A finding of yours blocks only when you prove it");
  expect(k.host.spawns[2]!.prompt).toContain("You are this PR's second opinion");
  // The reviewer passes it: it still waits for the panel.
  await verdict("T50", change.headSha, []);
  expect(k.change(7).state).toBe("reviewing");
  await verdict("T51", change.headSha, [{ severity: "nonBlocking", claim: "a nit" }]);
  expect(k.change(7).state).toBe("reviewing");
  await verdict("T52", change.headSha, []);
  expect(k.change(7)).toMatchObject({ state: "ready", reviews: [{ taskId: "T50", blocking: 0 }] });
  await k.settle();
  expect(k.change(7).state).toBe("merged");
});

test("the writer gets one merged message: a reproduced bug blocks; a second opinion's unproved one goes to a check that refutes it", async () => {
  const { k, verdict, reviews } = lab("thorough");
  k.pr(8, "fleetd/T8-a", { "a.md": "a\n" });
  const change = await k.enqueue(8);
  const sent = () => k.host.sends.filter(([to]) => to === "T8");
  await verdict("T51", change.headSha, [bug("a.md", 1, { repro })]);
  await verdict("T52", change.headSha, [bug("a.md", 40)]);
  // Its unproved finding gets a check, given just that finding; nothing goes to the writer yet.
  const check = k.host.spawns.at(-1)!;
  expect(check.title).toBe("Checking a finding at a.md:40 on PR #8");
  expect(check.prompt).toContain("a.md:40 breaks");
  expect(sent()).toEqual([]);
  await verdict("T50", change.headSha, []);
  expect(sent()).toEqual([]);
  await verdict("T53", change.headSha, [], "Not reachable: line 40 is never called.");
  const messages = sent();
  expect(messages.length).toBe(1);
  const text = messages[0]![1];
  expect(text).toContain("its review panel at");
  expect(text).toContain("found 1 blocking finding (1 non-blocking)");
  expect(text).toContain("1. `a.md:1`: a.md:1 breaks (the breaker)");
  expect(text).toContain("The failing test (commit it with the fix)");
  expect(text).toContain("a check found it not reachable: Not reachable: line 40 is never called.");
  expect(k.change(8).lastError).toStartWith("waiting for a new head: the review panel found 1 blocking");
  expect((await reviews.again(k.change(8))).kind).toBe("blocked");
});

test("a lane that ends twice without a verdict holds the PR, never merged on the reviewer alone; no second opinion is said plainly", async () => {
  const { k, verdict, ended, notes } = lab("thorough", null);
  k.pr(9, "fleetd/T9-a", { "a.md": "a\n" });
  const change = await k.enqueue(9);
  expect(k.host.spawns.map((s) => s.title)).toEqual(["Checking: PR 9", "Breaking: PR 9"]);
  expect(notes.some((n) => n.includes("No profile on another provider, so risky PRs get no second opinion."))).toBe(true);
  await verdict("T50", change.headSha, []);
  await ended("T51", "I ran out of ideas");
  expect(k.host.spawns.map((s) => s.title).at(-1)).toBe("Breaking: PR 9");
  expect(k.change(9).state).toBe("reviewing");
  await ended("T52", "still nothing");
  expect(k.change(9)).toMatchObject({
    state: "reviewing",
    lastError: "held: the breaker couldn't run (T52 ended without a verdict, 2 tries), so this PR doesn't merge until it reports; enqueue it again to start it again",
  });
  await k.settle();
  expect(k.change(9).state).toBe("reviewing");
});

test("a lane whose reviewer fails to start is started again; failing again, the PR is held, never merged, and its comment names it", async () => {
  const { k, verdict, failed, reviews } = lab("thorough");
  k.pr(13, "fleetd/T13-a", { "a.md": "a\n" });
  const change = await k.enqueue(13);
  await verdict("T50", change.headSha, []);
  await verdict("T51", change.headSha, []);
  await failed("T52", "Its computer didn't start in 60 minutes of trying: the box's guest didn't answer the dial within 5 s");
  // Started again, as a new task its placement puts afresh.
  expect([k.host.spawns.at(-1)!.title, k.host.spawns.at(-1)!.profile]).toEqual(["Second opinion on: PR 13", "neon"]);
  expect(k.change(13).state).toBe("reviewing");
  await failed("T53", "Its computer didn't start in 60 minutes of trying: the box's link dropped");
  const held = "held: the second opinion couldn't run (T53 failed: Its computer didn't start in 60 minutes of trying: the box's link dropped), so this PR doesn't merge until it reports; enqueue it again to start it again";
  expect(k.change(13)).toMatchObject({ state: "reviewing", lastError: held });
  expect(k.host.wakes.filter((w) => w.includes("the second opinion couldn't run")).length).toBe(1);
  await k.settle();
  expect(k.change(13).state).toBe("reviewing");
  expect(k.host.spawns.length).toBe(4);
  // Its comment lists only the reviewers that reported, and names the one that didn't.
  await reviews.posted();
  const comment = k.gh.pulls.get(13)!.comments.at(-1)!;
  expect(comment).toContain("Review panel (the reviewer, the breaker), as the bot's review is Thorough.");
  expect(comment).toContain("The second opinion didn't report (T53 failed: Its computer didn't start in 60 minutes of trying: the box's link dropped): this PR doesn't merge until it does.");
  // Enqueued again, the held lane starts again; once it reports clean, the PR merges.
  await k.enqueue(13);
  expect(k.host.spawns.map((s) => s.title).at(-1)).toBe("Second opinion on: PR 13");
  await verdict("T54", change.headSha, []);
  expect(k.change(13).state).toBe("ready");
  await reviews.posted();
  expect(k.gh.pulls.get(13)!.comments.at(-1)!).toContain("Review panel (the reviewer, the breaker, the second opinion), as the bot's review is Thorough.");
});

test("a lane whose task fails the moment it is spawned starts again at once; failing again, it holds the PR, never merged", async () => {
  const { k, verdict, reviews } = lab("thorough");
  k.host.reviewSpawnFails = (spawn) => (spawn.title.startsWith("Second opinion") ? "[box_start] no sandbox came up for it at fleetd's computers" : undefined);
  k.pr(14, "fleetd/T14-a", { "a.md": "a\n" });
  const change = await k.enqueue(14);
  expect(k.host.spawns.map((s) => s.title)).toEqual(["Checking: PR 14", "Breaking: PR 14", "Second opinion on: PR 14", "Second opinion on: PR 14"]);
  await verdict("T50", change.headSha, []);
  await verdict("T51", change.headSha, []);
  const held = "held: the second opinion couldn't run (T53 failed: no sandbox came up for it at fleetd's computers), so this PR doesn't merge until it reports; enqueue it again to start it again";
  expect(k.change(14)).toMatchObject({ state: "reviewing", lastError: held });
  await k.settle();
  expect(k.change(14).state).toBe("reviewing");
  await reviews.posted();
  expect(k.gh.pulls.get(14)!.comments.at(-1)!).toContain("The second opinion didn't report (T53 failed: no sandbox came up for it at fleetd's computers): this PR doesn't merge until it does.");
  // Enqueued again while it still can't start, it holds the PR again, saying so, and its lead is woken again.
  const woken = k.host.wakes.filter((w) => w.includes("the second opinion couldn't run")).length;
  await k.enqueue(14);
  expect(k.change(14).state).toBe("reviewing");
  expect(k.change(14).lastError).toBe(held.replace("T53", "T54"));
  expect(k.host.wakes.filter((w) => w.includes("the second opinion couldn't run")).length).toBe(woken + 1);
  // Able to start at last, it reports clean and the PR is ready.
  k.host.reviewSpawnFails = undefined;
  await k.enqueue(14);
  await verdict("T55", change.headSha, []);
  expect(k.change(14).state).toBe("ready");
});

test("Standard: the reviewer alone; and after three blocked rounds the lead is woken once, the PR still blocked", async () => {
  const { k, verdict } = lab("standard");
  k.pr(10, "fleetd/T10-a", { "a.md": "a\n" });
  let change = await k.enqueue(10);
  expect(k.host.spawns.length).toBe(1);
  for (let round = 1; round <= 4; round++) {
    const reviewer = `T${49 + k.host.spawns.length}`;
    await verdict(reviewer, change.headSha, [bug("a.md", round)]);
    expect(k.change(10).state).toBe("reviewing");
    k.pr(10, "fleetd/T10-a", { [`f${round}.md`]: `${round}\n` });
    await k.settle();
    change = k.change(10);
  }
  const woken = k.host.wakes.filter((line) => line.includes("blocked 3 rounds"));
  expect(woken.length).toBe(1);
  expect(woken[0]).toContain("Step in with the writer");
  expect(k.change(10).state).toBe("reviewing");
});

test("a push before the panel reported starts the whole panel afresh on the new head; it never merges on the reviewer alone", async () => {
  const { k, verdict } = lab("thorough");
  k.pr(11, "fleetd/T11-a", { "a.md": "a\n" });
  await k.enqueue(11);
  expect(k.host.spawns.map((s) => s.title)).toEqual(["Checking: PR 11", "Breaking: PR 11", "Second opinion on: PR 11"]);
  // The writer pushes a CI fix before any lane reported: those lanes are overtaken.
  k.pr(11, "fleetd/T11-a", { "b.md": "b\n" });
  await k.settle();
  expect(k.host.spawns.slice(3).map((s) => s.title)).toEqual(["Checking: PR 11", "Breaking: PR 11", "Second opinion on: PR 11"]);
  // The fresh breaker reviews the whole PR, not a delta from a head it never saw.
  expect(k.host.spawns[4]!.prompt).not.toContain("This PR was reviewed before");
  const head = k.change(11).headSha;
  await verdict("T53", head, []);
  expect(k.change(11).state).toBe("reviewing");
  await verdict("T54", head, []);
  await verdict("T55", head, []);
  expect(k.change(11).state).toBe("ready");
});
