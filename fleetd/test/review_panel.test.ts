import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { withReviews } from "../src/hub/reviews/service.ts";
import type { ReviewFinding } from "../src/hub/reviews/verdict_input.ts";
import { listModels } from "../src/shared/ai_models.ts";
import type { AiCompany } from "../src/shared/contracts.ts";
import { Kit } from "./train_kit.ts";

setDefaultTimeout(30_000);

const bug = (path: string, line: number, extra: Partial<ReviewFinding> = {}): ReviewFinding => ({ severity: "blocking", path, line, claim: `${path}:${line} breaks`, ...extra });
const repro = { command: "bun test x.test.ts", output: "1 fail", test: "test('x', () => expect(f()).toBe(1));" };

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
  // This lead assigns these exact models.
  const picks = { claude: "claude-opus-5-5", google: "gemini-4-neon", openai: "gpt-6.3-astra" } as const;
  host.assignedReviewers = () => companies.filter((c) => c in picks).map((c) => ({ model: picks[c as keyof typeof picks], fast: false, effort: "high" }));
  const reviews = withReviews(k.train, k.host);
  const verdict = async (taskId: string, sha: string, findings: ReviewFinding[], summary = "ran the nearest tests") => {
    const blocking = findings.filter((f) => f.severity === "blocking").length;
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, sha, blocking, JSON.stringify({ taskId, prHeadSha: sha, blocking, nonBlocking: findings.length - blocking, summary, findings }));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId, prHeadSha: sha, blocking, nonBlocking: findings.length - blocking } });
  };
  return { k, reviews, verdict };
}

test("blockers follow a cancelled writer's successor and an explicit enqueue can reassign the PR", async () => {
  const { k, verdict } = lab(["claude"]);
  k.pr(8, "fleetd/T8-a", { "a.txt": "a\n" });
  const change = await k.enqueue(8);
  const old = k.host.tasks.get("T8")!;
  old.state = "cancelled";
  for (const taskId of ["T9", "T10"]) k.host.tasks.set(taskId, { ...old, taskId, state: "running" });
  k.host.underWay.push(
    { taskId: "T11", workstreamId: "W999", text: "Separate order", pr: change.prUrl, notDuplicateOf: ["T8"] },
    { taskId: "T10", workstreamId: change.workstreamId, text: "Other PR", pr: "https://github.com/acme/storefront/pull/9", notDuplicateOf: ["T8"] },
    { taskId: "T9", workstreamId: change.workstreamId, text: "Take over", pr: change.prUrl, notDuplicateOf: ["T8"] },
  );
  await verdict("T50", change.headSha, [bug("a.txt", 1, { repro })]);
  expect(k.change(8).taskId).toBe("T9");
  expect(k.host.sends.at(-1)?.[0]).toBe("T9");
  expect(k.host.writerSpawns).toHaveLength(0);
  await k.train.enqueue(change.projectRef, { taskId: "T10", prUrl: change.prUrl });
  expect(k.change(8).taskId).toBe("T10");
  expect(k.host.sends.at(-1)?.[0]).toBe("T10");
});

test("batch merge pre-merge guard blocks a batch member whose review gate is no longer clean", async () => {
  const { k, verdict } = lab(["claude"]);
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
