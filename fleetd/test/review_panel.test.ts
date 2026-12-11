// The review panel (hub/reviews/panel.ts, panel_rules.ts; D839): which PRs get it, how its lanes' findings merge into one
// verdict, and over the train kit: the lanes start side by side with the reviewer, the reviewer keeps its full power,
// an extra lane's blocking finding counts only when reproduced, found by two, or upheld by a check, the writer gets one
// merged message, a lane that can't report starts once more and then holds the PR (never merged without it, its comment
// naming it), and after three blocked rounds the lead is woken while the PR stays blocked.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { blockedLanes, forWriter, type LaneVerdict, mergeFindings } from "../src/hub/reviews/panel_rules.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import type { ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { listModels } from "../src/shared/ai_models.ts";
import type { AiCompany } from "../src/shared/contracts.ts";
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

function lab(companies: AiCompany[] = ["claude", "google"]) {
  const k = new Kit();
  kits.push(k);
  const host = k.host as unknown as Record<string, unknown>;
  host.offeredModels = () => listModels(companies);
  // The person's picks in Settings › AI, one per company: reviews run only on these.
  const picks = { claude: "claude-opus-5-5", google: "gemini-4-neon", openai: "gpt-6.3-astra" } as const;
  host.reviewModels = () => companies.filter((c) => c in picks).map((c) => ({ model: picks[c as keyof typeof picks], fast: false, effort: "high" }));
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

test("Risky PR council: connected companies start side by side; clean from all members, it merges", async () => {
  const { k, verdict } = lab(["claude", "google", "openai"]);
  k.pr(7, "fleetd/T7-a", { "db/migrations/001.sql": "create table x(id int);\n" });
  const change = await k.enqueue(7);
  expect(k.host.spawns.map((s) => s.title)).toEqual([
    "Reviewing (Claude): PR 7",
    "Reviewing (Google Antigravity): PR 7",
    "Reviewing (OpenAI): PR 7",
  ]);
  // One member passes it: it still waits for the rest of the council.
  await verdict("T50", change.headSha, []);
  expect(k.change(7).state).toBe("reviewing");
  await verdict("T51", change.headSha, [{ severity: "nonBlocking", claim: "a nit" }]);
  expect(k.change(7).state).toBe("reviewing");
  await verdict("T52", change.headSha, []);
  expect(k.change(7)).toMatchObject({ state: "ready" });
  await k.settle();
  expect(k.change(7).state).toBe("merged");
});

test("a lane that ends twice without a verdict is dropped, saying so, while a company's lane decides; single-company council runs the failing-test check", async () => {
  const { k, verdict, ended, notes } = lab(["claude"]);
  k.pr(9, "fleetd/T9-a", { "db/migrations/001.sql": "create table x(id int);\n" });
  const change = await k.enqueue(9);
  expect(k.host.spawns.map((s) => s.title)).toEqual(["Reviewing (Claude): PR 9", "Testing: PR 9"]);
  expect(notes.some((n) => n.includes("review council: Claude, the failing-test check"))).toBe(true);
  await verdict("T50", change.headSha, []);
  await ended("T51", "I ran out of ideas");
  expect(k.host.spawns.map((s) => s.title).at(-1)).toBe("Testing: PR 9");
  expect(k.change(9).state).toBe("reviewing");
  await ended("T52", "still nothing");
  expect(notes).toContain("review council: The failing-test check T52 ended without a verdict, 2 tries, so the review went on without the failing-test check.");
  expect(k.host.wakes).toEqual([]);
  expect(k.change(9).state).toBe("ready");
  await k.settle();
  expect(k.change(9).state).toBe("merged");
});

test("the only company's lane that ends twice without a verdict holds the PR: the failing-test check alone never merges it", async () => {
  const { k, verdict, ended } = lab(["claude"]);
  k.pr(10, "fleetd/T10-a", { "db/migrations/001.sql": "create table x(id int);\n" });
  const change = await k.enqueue(10);
  await verdict("T51", change.headSha, []);
  await ended("T50", "I ran out of ideas");
  expect(k.host.spawns.map((s) => s.title).at(-1)).toBe("Reviewing (Claude): PR 10");
  await ended("T52", "still nothing");
  expect(k.change(10)).toMatchObject({
    state: "reviewing",
    lastError: "held: Claude couldn't run (T52 ended without a verdict, 2 tries), so this PR doesn't merge until it reports; enqueue it again to start it again",
  });
  await k.settle();
  expect(k.change(10).state).toBe("reviewing");
});

test("a council member that fails to start is started again; failing again, it is dropped, its comment names it, and the others' verdicts decide", async () => {
  const { k, verdict, failed, reviews } = lab(["claude", "google"]);
  k.pr(13, "fleetd/T13-a", { "db/migrations/001.sql": "create table x(id int);\n" });
  const change = await k.enqueue(13);
  await verdict("T50", change.headSha, []);
  await failed("T51", "Its computer didn't start in 60 minutes of trying: the box's guest didn't answer the dial within 5 s");
  // Started again, as a new task its placement puts afresh.
  expect(k.host.spawns.at(-1)!.title).toBe("Reviewing (Google Antigravity): PR 13");
  expect(k.change(13).state).toBe("reviewing");
  await failed("T52", "Its computer didn't start in 60 minutes of trying: the box's link dropped");
  expect(k.host.wakes).toEqual([]);
  expect(k.change(13).state).toBe("ready");
  expect(k.host.spawns.length).toBe(2 + 1);
  // Its comment lists the reviewers that reported, and says why the other was dropped.
  await reviews.posted();
  const comment = k.gh.pulls.get(13)!.comments.at(-1)!;
  expect(comment).toContain("Review council (Claude)");
  expect(comment).toContain(
    "Google Antigravity's reviewer T52 failed: Its computer didn't start in 60 minutes of trying: the box's link dropped, so the review went on without Google Antigravity.",
  );
  await k.settle();
  expect(k.change(13).state).toBe("merged");
});

test("a push before the council reported starts the whole council afresh on the new head; it never merges on one member alone", async () => {
  const { k, verdict } = lab(["claude", "google"]);
  k.pr(11, "fleetd/T11-a", { "db/migrations/001.sql": "create table x(id int);\n" });
  await k.enqueue(11);
  expect(k.host.spawns.map((s) => s.title)).toEqual(["Reviewing (Claude): PR 11", "Reviewing (Google Antigravity): PR 11"]);
  // The writer pushes a CI fix before any lane reported: those lanes are overtaken.
  k.pr(11, "fleetd/T11-a", { "db/migrations/001.sql": "create table x(id int);\n", "b.md": "b\n" });
  await k.settle();
  expect(k.host.spawns.slice(2).map((s) => s.title)).toEqual(["Reviewing (Claude): PR 11", "Reviewing (Google Antigravity): PR 11"]);
  // The fresh reviewers review the whole PR, not a delta from a head they never saw.
  expect(k.host.spawns[3]!.prompt).not.toContain("This PR was reviewed before");
  const head = k.change(11).headSha;
  await verdict("T52", head, []);
  expect(k.change(11).state).toBe("reviewing");
  await verdict("T53", head, []);
  expect(k.change(11).state).toBe("ready");
});

test("the council never settles or posts while a started council lane task has not reported", async () => {
  const { k, verdict, reviews } = lab(["claude", "google"]);
  k.pr(42, "fleetd/T42-a", { "db/migrations/001.sql": "create table x(id int);\n" });
  const change = await k.enqueue(42);
  expect(k.host.spawns.map((s) => s.title)).toEqual(["Reviewing (Claude): PR 42", "Reviewing (Google Antigravity): PR 42"]);
  // Simulate a panel row whose lanes list is missing a started lane task.
  k.db.conn.query("UPDATE review_panels SET lanes = 'claude' WHERE change_id = ?1").run(change.changeId);
  await verdict("T50", change.headSha, []);
  await reviews.posted();
  // Even though Claude approved and review_panels.lanes omitted Google, T51 was started and has not reported:
  // no verdict comment posts and the Change stays in reviewing.
  expect(k.change(42).state).toBe("reviewing");
  expect(k.gh.pulls.get(42)!.comments).toHaveLength(0);
  // Once the started Google task reports clean, the council settles and the Change becomes ready.
  await verdict("T51", change.headSha, []);
  await reviews.posted();
  expect(k.change(42).state).toBe("ready");
  expect(k.gh.pulls.get(42)!.comments).toHaveLength(1);
});

test("a lane whose first try binds late while its second try is running waits, and resolves if the second try ends without a verdict", async () => {
  const { k, verdict, ended } = lab(["claude", "google"]);
  k.pr(43, "fleetd/T43-a", { "db/migrations/001.sql": "create table x(id int);\n" });
  const change = await k.enqueue(43);
  await verdict("T50", change.headSha, []);
  // Google's first try (T51) ends without a verdict -> second try (T52) starts.
  await ended("T51", "stopped early");
  expect(k.host.spawns.at(-1)!.title).toBe("Reviewing (Google Antigravity): PR 43");
  expect(k.change(43).state).toBe("reviewing");
  // T51 binds a clean verdict late while T52 is still live: council must NOT settle early.
  await verdict("T51", change.headSha, []);
  expect(k.change(43).state).toBe("reviewing");
  // T52 then ends without a verdict: lane resolves using T51's bound verdict without deadlocking.
  await ended("T52", "no verdict");
  expect(k.change(43).state).toBe("ready");
});

test("a late blocking verdict after settling reopens the council and pulls an unmerged PR (including ci and ci_failed) back to review", async () => {
  const { k, verdict, reviews } = lab(["claude", "google"]);
  k.pr(44, "fleetd/T44-a", { "db/migrations/001.sql": "create table x(id int);\n" });
  const change = await k.enqueue(44);
  await verdict("T50", change.headSha, []);
  await verdict("T51", change.headSha, []);
  await reviews.posted();
  expect(k.change(44).state).toBe("ready");
  expect(k.gh.pulls.get(44)!.comments).toHaveLength(1);

  // Move the Change to ci (simulating it entered the train after settling clean).
  k.train.update(change.changeId, ["ready"], (c) => ({ ...c, state: "ci" }));
  expect(k.change(44).state).toBe("ci");

  // Google reports a late blocking finding on the same patch while the PR is in ci.
  await verdict("T51", change.headSha, [bug("src/call.ts", 199, { claim: "pipelined verify commits duplicate writes" })], "One blocking finding.");
  const pulled = k.change(44);
  expect(pulled.state).toBe("reviewing");
  expect(pulled.reviews.some((r) => r.patchId === pulled.patchId && r.blocking === 0)).toBe(false);
  // A proof task was started for the single-company blocker.
  const checkSpawn = k.host.spawns.at(-1)!;
  expect(checkSpawn.title).toBe("Checking 1 finding on #44");
  const checkTaskId = `T${50 + k.host.spawns.length - 1}`;
  // Once the proof upholds the finding, the council re-posts a blocking verdict and does not merge.
  await verdict(checkTaskId, change.headSha, [bug("src/call.ts", 199, { claim: "reproduced duplicate writes" })], "Upheld.");
  await reviews.posted();
  expect(k.change(44).state).toBe("reviewing");
  expect(k.gh.pulls.get(44)!.comments.length).toBeGreaterThanOrEqual(2);
  expect(k.gh.pulls.get(44)!.comments.at(-1)!).toContain("Must fix");

  // Also verify ci_failed (e.g., timed-out CI) is pulled back on a late blocking verdict.
  k.train.update(change.changeId, ["reviewing"], (c) => ({
    ...c,
    state: "ci_failed",
    reviews: [{ taskId: "T50", prHeadSha: change.headSha, patchId: change.patchId!, blocking: 0, nonBlocking: 0 }],
  }));
  await verdict("T50", change.headSha, [bug("src/call.ts", 199, { claim: "pipelined verify commits duplicate writes" })], "Confirmed.");
  expect(k.change(44).state).toBe("reviewing");
  expect(k.change(44).reviews.some((r) => r.patchId === change.patchId)).toBe(false);
});

test("batch merge pre-merge guard blocks a batch member whose review gate is no longer clean", async () => {
  const { k, verdict } = lab(["claude", "google"]);
  k.pr(51, "fleetd/T51-a", { "a.txt": "a\n" });
  k.pr(52, "fleetd/T52-a", { "b.txt": "b\n" });
  const c1 = await k.enqueue(51);
  const c2 = await k.enqueue(52);
  // Both PRs are low-risk single-reviewer PRs: T50 for PR 51, T51 for PR 52.
  await verdict("T50", c1.headSha, []);
  await verdict("T51", c2.headSha, []);
  expect(k.change(51).state).toBe("ready");
  expect(k.change(52).state).toBe("ready");

  // Simulate a late blocking verdict recorded directly in review_bindings on PR 51 (e.g., carried approval overturned)
  // while PR 51 still has its stale clean review in Change.reviews and both PRs form a batch.
  k.db.conn
    .query("UPDATE review_bindings SET blocking = 1 WHERE task_id = 'T50'")
    .run();
  k.db.conn
    .query("UPDATE review_verdicts SET blocking = 1, data = ?1 WHERE task_id = 'T50'")
    .run(JSON.stringify({ taskId: "T50", prHeadSha: c1.headSha, blocking: 1, nonBlocking: 0, summary: "late blocker", findings: [bug("a.txt", 1, { repro })] }));

  await k.settle();
  // PR 51 must NEVER be merged; the pre-merge guard pulls it back to reviewing and clears its stale clean review.
  expect(k.change(51).state).toBe("reviewing");
  expect(k.change(51).reviews.some((r) => r.patchId === c1.patchId)).toBe(false);
  // PR 52 (which remained clean) still merges cleanly.
  expect(k.change(52).state).toBe("merged");
});

test("a breaker proof that fails without a verdict refutes the finding and the PR merges", async () => {
  const { k, verdict, failed } = lab(["claude"]);
  k.pr(53, "fleetd/T53-a", { "a.ts": "export const x = 1;\n" });
  const c1 = await k.enqueue(53);
  await verdict("T50", c1.headSha, [bug("a.ts", 1, { claim: "Unproved race condition in export" })]);
  expect(k.host.spawns[1]!.title).toBe("Proving 1 finding on #53");
  await failed("T51", "crashed");
  await k.settle();
  expect(k.change(53).state).toBe("merged");
});

test("a late blocking verdict during baseSinceCi stops mergeAlone before github.merge", async () => {
  const { k, verdict } = lab(["claude", "google"]);
  k.pr(54, "fleetd/T54-a", { "db/migrations/001.sql": "create table y(id int);\n" });
  const c1 = await k.enqueue(54);
  await verdict("T50", c1.headSha, []);
  await verdict("T51", c1.headSha, []);
  expect(k.change(54).state).toBe("ready");

  const origContains = k.train.github.contains.bind(k.train.github);
  let fired = false;
  k.train.github.contains = async (...args) => {
    const res = await origContains(...args);
    if (!fired) {
      fired = true;
      await verdict("T51", c1.headSha, [bug("db/migrations/001.sql", 1, { repro })], "Late blocker during baseSinceCi");
    }
    return res;
  };

  await k.settle();
  expect(k.change(54).state).toBe("reviewing");
  expect(k.gh.pulls.get(54)!.merged).toBe(false);
});

test("a late blocking verdict on a real carried rebase (including from another council lane) pulls the PR back and stops the merge", async () => {
  const { k, verdict, reviews } = lab(["claude", "google"]);
  k.pr(55, "fleetd/T55-a", { "db/migrations/001.sql": "create table z(id int);\n" });
  const c1 = await k.enqueue(55);
  const sha1 = c1.headSha;
  await verdict("T50", sha1, []);
  await verdict("T51", sha1, []);
  expect(k.change(55).state).toBe("ready");

  // Advance main on an unrelated file and rebase PR 55 in git so Reviews.carried() carries the approval to sha2/patch2.
  k.commitMain({ "unrelated.txt": "hello\n" });
  k.pr(55, "fleetd/T55-a", { "db/migrations/001.sql": "create table z(id int);\n" });
  const sha2 = k.gh.headOf("fleetd/T55-a")!;
  expect(sha2).not.toBe(sha1);
  // Drive reviews.review() on the rebased head (as the train does) so deltaRanges is populated and carried() runs.
  k.train.update(c1.changeId, ["ready"], (c) => ({ ...c, state: "reviewing", headSha: sha2, patchId: undefined }));
  const v = await reviews.review(k.change(55));
  expect(v.kind).toBe("ready");
  if (v.kind === "ready") {
    k.train.update(c1.changeId, ["reviewing"], (c) => ({ ...c, patchId: v.reviews[0]!.patchId }));
    k.train.markReady(c1.changeId, v.reviews);
  }
  const afterCarry = k.change(55);
  expect(afterCarry.state).toBe("ready");
  expect(reviews.gateReady(afterCarry)).toBe(true);

  // T50 (a council lane other than from_task T51) delivers a late blocking verdict with repro on sha1.
  await verdict("T50", sha1, [bug("db/migrations/001.sql", 1, { repro })], "Late blocker on carried council review");
  expect(reviews.gateReady(k.change(55))).toBe(false);
  expect(k.change(55).state).toBe("reviewing");
  expect(k.change(55).reviews.some((r) => r.patchId === afterCarry.patchId)).toBe(false);
  await k.settle();
  expect(k.change(55).state).toBe("reviewing");
  expect(k.gh.pulls.get(55)!.merged).toBe(false);
});

test("carrying an approved round-2 PR with a dropped unchanged-line finding still merges", async () => {
  const { k, verdict, reviews } = lab(["claude"]);
  k.commitMain({ "a.ts": "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n" });
  k.pr(70, "fleetd/T70-a", { "a.ts": "l1\nl2\nl3\nl4X\nl5\nl6\nl7\nl8\nl9\nl10X\n" });
  const c1 = await k.enqueue(70);
  await verdict("T50", c1.headSha, [bug("a.ts", 4, { repro })]);
  k.pr(70, "fleetd/T70-a", { "a.ts": "l1\nl2\nl3\nl4FIXED\nl5\nl6\nl7\nl8\nl9\nl10X\n" });
  await k.settle();
  const c2 = k.change(70);
  const r2Task = [...k.host.tasks.keys()].at(-1)!;
  k.db.conn
    .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, 1, 0, ?)")
    .run(
      r2Task,
      c2.headSha,
      JSON.stringify({
        taskId: r2Task,
        prHeadSha: c2.headSha,
        blocking: 1,
        nonBlocking: 0,
        summary: "ran",
        findings: [bug("a.ts", 10, { repro })],
        resolved: [{ id: "M1", status: "fixed", why: "fixed" }],
      }),
    );
  await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId: r2Task, prHeadSha: c2.headSha, blocking: 1, nonBlocking: 0 } });
  expect(k.change(70).state).toBe("ready");
  k.commitMain({ "a.ts": "l1\nl2X\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n", "b.ts": "x\n" });
  await k.settle();
  expect(k.gh.pulls.get(70)!.merged).toBe(true);
});
