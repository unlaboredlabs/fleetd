import { afterEach, expect, test } from "bun:test";
import type { BlobKey, PrText, ReviewsGitHub } from "../src/hub/metrics/escapes_github.ts";
import { pass } from "../src/hub/metrics/escapes_store.ts";
import * as store from "../src/hub/metrics/store.ts";
import { setReviewLevel } from "../src/hub/project_lead/store.ts";
import { write } from "../src/hub/time/store.ts";
import { DAY, HOUR, NOW, REPO, admin, done, get, hub, ms, sql, type H } from "./metrics-helpers.ts";

afterEach(done);

// ---- pure -----------------------------------------------------------------------------------------------------------

// ---- on a hub -------------------------------------------------------------------------------------------------------

const SHA = (c: string) => c.repeat(40);

class FakeGitHub implements ReviewsGitHub {
  calls = 0;
  constructor(
    private readonly prs: Map<number, PrText>,
    private readonly files: Map<string, string>,
  ) {}
  async pulls(_repo: string, numbers: number[]) {
    this.calls++;
    return new Map(numbers.map((n) => [n, this.prs.get(n) ?? null]));
  }
  async blobs(_repo: string, wants: BlobKey[]) {
    this.calls++;
    return new Map(wants.map((w) => [`${w.sha}:${w.path}`, this.files.get(`${w.sha}:${w.path}`) ?? null]));
  }
}

function merged(h: H, n: number, pr: number, at: number, sha: string, title: string, workstream?: string) {
  store.upsertMerge(h.db.conn, {
    repo: REPO,
    unitKey: `pr:${pr}`,
    machineId: "devbox",
    projectId: "web",
    prNumber: pr,
    mergedMs: at,
    mergedSha: sha,
    route: "train",
    changeId: `X${n}`,
    title,
    ...(workstream ? { workstreamId: workstream } : {}),
    src: "event",
  });
}

function reviewed(h: H, task: number, change: number, pr: number, sha: string, data: Record<string, unknown>, opts: { role?: string; tokens?: number; model?: string } = {}) {
  sql(h, "INSERT INTO review_tasks (task_id, change_id, role, patch_id) VALUES (?1, ?2, ?3, 'p')", `T${task}`, `X${change}`, opts.role ?? "reviewer");
  const t = { taskId: `T${task}`, kind: "review", profile: "opus", projectRef: { machineId: "devbox", projectId: "web" } };
  sql(h, "INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (?1, 'devbox', 'web', 'W1', 'done', ?2)", task, JSON.stringify(t));
  sql(h, "INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?1, ?2, ?3, ?4, 0, ?5)", `T${task}`, `${REPO}/pull/${pr}`, sha, Number(data.blocking ?? 0), JSON.stringify(data));
  const span = { ids: { taskId: `T${task}` }, lane: `task:T${task}`, status: "ok" as const, src: "h" as const };
  write(h.db.conn, { ...span, srcKey: `T${task}/m`, kind: "model.message", startMs: 0, endMs: 1, extra: { outputTokens: 500 } });
  if (opts.tokens !== undefined) {
    write(h.db.conn, { ...span, srcKey: `T${task}/r`, kind: "run", startMs: 0, endMs: 2, extra: { model: opts.model, inputTokens: opts.model ? opts.tokens - 500 : 10, cacheReadTokens: opts.tokens - 510, cacheWriteTokens: 0, runOutputTokens: 500 } });
  }
}

const FILE = ["import x", "", "export function go() {", "  return broken();", "}", "", "// end"].join("\n");

test("the fold records each merged PR's reviews and findings, and the escapes later PRs and the train find", async () => {
  const { hub: h } = hub();
  const now = ms(NOW);
  // A bot from before the Review setting: migrated to Standard (a bot with no settings row is on Auto).
  setReviewLevel(h.db.conn, { machineId: "devbox", projectId: "web" }, "standard");
  // #11: blocked once on src/a.ts:4, the writer fixed it; reverted by the train later.
  merged(h, 1, 11, now - 3 * DAY, SHA("1"), "Checkout total");
  reviewed(h, 1, 1, 11, SHA("a"), { blocking: 1, nonBlocking: 1, summary: "Blocking\n1. src/a.ts:4 returns broken\n\nNon-blocking\n- src/b.ts:2 naming" }, { tokens: 40_000 });
  // #12: clean; a later fix names it.
  merged(h, 2, 12, now - 2 * DAY, SHA("2"), "Search box");
  reviewed(h, 2, 2, 12, SHA("b"), { blocking: 0, nonBlocking: 0, summary: "Clean." }, { tokens: 40_000, model: "gpt-6.3-astra" });
  // #13: a non-blocking finding left alone; the lead resolved its review. A fix order's fix changed its file.
  merged(h, 3, 13, now - 2 * DAY + HOUR, SHA("3"), "Login page");
  reviewed(h, 3, 3, 13, SHA("c"), { blocking: 0, nonBlocking: 1, summary: "Non-blocking:\n- src/c.ts:4 could fail" }, { role: "resolved" });
  // The fixes.
  merged(h, 4, 14, now - DAY, SHA("4"), "fix: search returns stale results");
  merged(h, 5, 15, now - DAY + HOUR, SHA("5"), "The login check passes again", "W9");
  sql(h, "INSERT INTO train_reverts (repo, culprit_sha, check_name, red_sha, revert_pr, at_ms) VALUES ('acme/web', ?1, 'test', ?1, 16, ?2)", SHA("1"), now - DAY - 2 * HOUR);
  sql(h, "INSERT INTO train_fix_orders (repo, check_name, sha, workstream_id, at_ms) VALUES ('acme/web', 'test', ?1, 'W9', ?2)", SHA("3"), now - DAY - HOUR);
  const gh = new FakeGitHub(
    new Map<number, PrText>([
      [11, { title: "Checkout total", body: "", files: ["src/a.ts", "src/b.ts"] }],
      [12, { title: "Search box", body: "", files: ["src/search.ts"] }],
      [13, { title: "Login page", body: "", files: ["src/c.ts"] }],
      [14, { title: "fix: search returns stale results", body: "The bug came in with #12, which caches the query.", files: ["src/search.ts"] }],
      [15, { title: "The login check passes again", body: "", files: ["src/c.ts"] }],
    ]),
    new Map([
      [`${SHA("a")}:src/a.ts`, FILE],
      [`${SHA("1")}:src/a.ts`, FILE.replace("broken()", "fine()")],
      [`${SHA("a")}:src/b.ts`, FILE],
      [`${SHA("1")}:src/b.ts`, FILE],
      [`${SHA("c")}:src/c.ts`, FILE],
      [`${SHA("3")}:src/c.ts`, FILE],
    ]),
  );
  await pass(h, gh);
  const count = (t: string) => h.db.conn.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${t}`).get()!.n;
  expect([count("metric_pr_texts"), count("metric_review_changes"), count("metric_reviews"), count("metric_findings")]).toEqual([5, 5, 3, 3]);
  const outcomes = h.db.conn
    .query<{ task_id: string; path: string; blocking: number; outcome: string }, []>("SELECT task_id, path, blocking, outcome FROM metric_findings ORDER BY task_id, n")
    .all();
  expect(outcomes).toEqual([
    { task_id: "T1", path: "src/a.ts", blocking: 1, outcome: "fixed" },
    { task_id: "T1", path: "src/b.ts", blocking: 0, outcome: "ignored" },
    { task_id: "T3", path: "src/c.ts", blocking: 0, outcome: "disputed" },
  ]);
  const escapes = h.db.conn
    .query<{ pr_number: number; how: string; by_ref: string; flagged: number | null; level: string; reviewers: string }, []>(
      "SELECT pr_number, how, by_ref, flagged, level, reviewers FROM metric_escapes ORDER BY pr_number",
    )
    .all();
  expect(escapes).toEqual([
    { pr_number: 11, how: "revert", by_ref: "#16", flagged: 1, level: "standard", reviewers: '[{"lane":"reviewer","profile":"opus"}]' },
    { pr_number: 12, how: "fix", by_ref: "#14", flagged: 0, level: "standard", reviewers: '[{"lane":"reviewer","profile":"opus"}]' },
    { pr_number: 13, how: "fix_order", by_ref: "test · #15", flagged: 1, level: "standard", reviewers: '[{"lane":"reviewer","profile":"opus"}]' },
  ]);
  // A second pass reads and records nothing new.
  const calls = gh.calls;
  await pass(h, gh);
  expect([gh.calls, count("metric_escapes"), count("metric_findings")]).toEqual([calls, 3, 3]);

  const out = await get(h, admin(), { since: new Date(now - 6 * DAY).toISOString(), tz: "UTC" });
  const r = out.reviews!;
  expect([r.merged, r.escaped]).toEqual([5, 3]);
  expect(r.byLevel).toEqual([{ level: "standard", panel: false, merged: 5, escaped: 3 }]);
  expect(r.byReviewer).toEqual([
    {
      lane: "reviewer",
      profile: "opus",
      reviews: 3,
      prs: 3,
      escaped: 3,
      findings: 3,
      blocking: 1,
      fixed: 1,
      disputed: 1,
      ignored: 1,
      fixRatePct: 33.3,
      blockingFixRatePct: 100,
      outputTokensPerReview: 500,
      tokensPerReview: 40_000,
    },
  ]);
  // Newest found first.
  expect(r.escapes.map((e) => [e.prNumber, e.how, e.by, e.flagged])).toEqual([
    [13, "fix_order", "test · #15", true],
    [12, "fix", "#14", false],
    [11, "revert", "#16", true],
  ]);
});
