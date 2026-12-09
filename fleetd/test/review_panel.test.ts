// The review panel (hub/reviews/panel.ts, panel_rules.ts; D839): which PRs get it, how its lanes' findings merge into one
// verdict, and over the train kit: the lanes start side by side with the reviewer, the reviewer keeps its full power,
// an extra lane's blocking finding counts only when reproduced, found by two, or upheld by a check, the writer gets one
// merged message, a lane that can't report starts once more and then holds the PR (never merged without it, its comment
// naming it), and after three blocked rounds the lead is woken while the PR stays blocked.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { blockedLanes, forWriter, type LaneVerdict, mergeFindings } from "../src/hub/reviews/panel_rules.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import type { ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import type { ReviewLevel } from "../src/shared/contracts.ts";
import { Kit } from "./train_kit.ts";

setDefaultTimeout(30_000);

const bug = (path: string, line: number, extra: Partial<ReviewFinding> = {}): ReviewFinding => ({ severity: "blocking", path, line, claim: `${path}:${line} breaks`, ...extra });
const repro = { command: "bun test x.test.ts", output: "1 fail", test: "test('x', () => expect(f()).toBe(1));" };

test("the merge: 2+ companies or proof = must fix; unproven single-company or out-of-scope = follow-up; notes never go to writer", () => {
  const v = (taskId: string, lane: LaneVerdict["lane"], findings: ReviewFinding[], company?: LaneVerdict["company"], model?: string): LaneVerdict => ({
    taskId,
    lane,
    ...(company ? { company } : {}),
    ...(model ? { model } : {}),
    findings,
  });
  const merged = mergeFindings(
    [
      v("T2", "google", [bug("b.ts", 10), bug("c.ts", 5), bug("d.ts", 1, { repro }), { severity: "nonBlocking", claim: "naming" }], "google", "gemini-4-neon"),
      v("T1", "breaker", [bug("a.ts", 3, { repro }), bug("e.ts", 9)], "claude", "claude-opus-5-5"),
      v("T0", "claude", [bug("b.ts", 12), bug("r.ts", 1)], "claude", "claude-opus-5-5"),
    ],
    [{ taskId: "T2", n: 2, outcome: "refuted", why: "c.ts:5 is unreachable: the caller checks it" }],
    { connectedCompanies: 2 },
  );
  const by = Object.fromEntries(merged.map((m) => [m.id, [m.bucket, m.counts, m.why, m.companies.join("+")]]));
  expect(by).toEqual({
    // Found by Claude at b.ts:12 and Google at b.ts:10 (within ±3 lines, same claim): 2 companies = Must fix.
    "T0#1": ["must", true, "two", "claude+google"],
    // Single-company blocker with no proof waits on proof check.
    "T0#2": ["followup", false, "checking", "claude"],
    // Breaker finding with failing test repro = Must fix (breaker doesn't cast a company vote).
    "T1#1": ["must", true, "repro", ""],
    // Breaker finding without repro = Follow-up (unproven).
    "T1#2": ["followup", false, "unproven", ""],
    // Refuted single-company blocker = Follow-up (unproven).
    "T2#2": ["followup", false, "unproven", "google"],
    // Single-company blocker with repro = Must fix.
    "T2#3": ["must", true, "repro", "google"],
    // Non-blocking = Note.
    "T2#4": ["note", false, "non_blocking", "google"],
  });
  expect(blockedLanes(merged)).toEqual(["breaker"]);
  // For the writer: ONLY must-fix findings; notes and follow-ups never go to the writer.
  const listed = forWriter(merged);
  expect(listed.length).toBe(3);
  expect(listed.every((l) => l.finding.severity === "blocking")).toBe(true);
  expect(listed.find((l) => l.finding.path === "b.ts")?.by).toBe("Opus 5.5, Gemini 4 Neon");
  expect(listed.find((l) => l.finding.path === "a.ts")?.by).toBe("Proven by a failing test");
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
    lastError: "held: the failing-test check couldn't run (T52 ended without a verdict, 2 tries), so this PR doesn't merge until it reports; enqueue it again to start it again",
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
  const held = "held: the second model couldn't run (T53 failed: Its computer didn't start in 60 minutes of trying: the box's link dropped), so this PR doesn't merge until it reports; enqueue it again to start it again";
  expect(k.change(13)).toMatchObject({ state: "reviewing", lastError: held });
  expect(k.host.wakes.filter((w) => w.includes("the second model couldn't run")).length).toBe(1);
  await k.settle();
  expect(k.change(13).state).toBe("reviewing");
  expect(k.host.spawns.length).toBe(4);
  // Its comment lists only the reviewers that reported, and names the one that didn't.
  await reviews.posted();
  const comment = k.gh.pulls.get(13)!.comments.at(-1)!;
  expect(comment).toContain("Review panel (the reviewer, the failing-test check), as the bot's review is Thorough.");
  expect(comment).toContain("The second model didn't report (T53 failed: Its computer didn't start in 60 minutes of trying: the box's link dropped): this PR doesn't merge until it does.");
  // Enqueued again, the held lane starts again; once it reports clean, the PR merges.
  await k.enqueue(13);
  expect(k.host.spawns.map((s) => s.title).at(-1)).toBe("Second opinion on: PR 13");
  await verdict("T54", change.headSha, []);
  expect(k.change(13).state).toBe("ready");
  await reviews.posted();
  expect(k.gh.pulls.get(13)!.comments.at(-1)!).toContain("Review panel (the reviewer, the failing-test check, the second model), as the bot's review is Thorough.");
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
