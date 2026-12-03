// How review does (metrics/escapes.ts, escapes_store.ts): findings read from a structured list or an old verdict's
// summary, what became of each (fixed, disputed, ignored) from its file at its head and at the merge, the PRs a later
// PR's text names as buggy, and on a hub: the fold from the train's merges, review tasks, verdicts and spans, the
// escapes it finds (a train revert, a fix naming the PR, a fix order whose fix changed the same files), and
// metrics_get's reviews figures.
import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { findingsOf, outcomeOf, refsOf, summaryFindings } from "../src/hub/metrics/escapes.ts";
import type { BlobKey, PrText, ReviewsGitHub } from "../src/hub/metrics/escapes_github.ts";
import type { MetricsReviews } from "../src/shared/contracts.ts";
import { pass, read } from "../src/hub/metrics/escapes_store.ts";
import * as store from "../src/hub/metrics/store.ts";
import { setReviewLevel } from "../src/hub/project_lead/store.ts";
import { write } from "../src/hub/time/store.ts";
import { DAY, HOUR, MIN, NOW, REPO, admin, done, get, hub, ms, sql, type H } from "./metrics-helpers.ts";

afterEach(done);

// ---- pure -----------------------------------------------------------------------------------------------------------

test("an old verdict's findings are the path:line items under its Blocking and Non-blocking headings", () => {
  const summary = [
    "Intent: the train parks idle teams. I read src/train/idle.ts:4 first.",
    "",
    "BLOCKING",
    "1. src/github/webhook.ts:28 (TRAIN_EVENTS), with src/jobs.ts:116. A resolved thread no longer reaches the train.",
    "   - Why: the people pass (src/train/people.ts:40) never runs.",
    "",
    "Non-blocking:",
    "- `app/desktop/src/main/index.ts:444-450`: the question is asked before the window opens.",
    "- the docs could say more (no path)",
    "",
    "Tests run:",
    "- test/train.test.ts:12 passed",
  ].join("\n");
  expect(summaryFindings(summary)).toEqual([
    { blocking: true, path: "src/github/webhook.ts", line: 28, source: "summary" },
    { blocking: false, path: "app/desktop/src/main/index.ts", line: 444, endLine: 450, source: "summary" },
  ]);
  // "Blocking: 0" says nothing; a heading with a finding on its own line counts.
  expect(summaryFindings("Blocking: none.\nNon-blocking: 1. src/a.ts:3 is slow")).toEqual([
    { blocking: false, path: "src/a.ts", line: 3, source: "summary" },
  ]);
});

test("a structured list wins over the summary, its severity read as blocking or not", () => {
  const data = {
    blocking: 1,
    nonBlocking: 1,
    summary: "Blocking\n- src/x.ts:1 ignored here",
    findings: [
      { severity: "blocking", path: "src/a.ts", line: 10, endLine: 12, claim: "breaks" },
      { severity: "nonBlocking", claim: "naming" },
    ],
  };
  expect(findingsOf(data)).toEqual([
    { blocking: true, path: "src/a.ts", line: 10, endLine: 12, source: "list" },
    { blocking: false, source: "list" },
  ]);
});

test("a finding is fixed when its lines changed by the merge, ignored or disputed when they stayed", () => {
  const before = ["a", "b", "c", "let x = broken();", "d", "e", "f"].join("\n");
  const f = { blocking: true, path: "src/a.ts", line: 4, source: "list" as const };
  expect(outcomeOf(f, before, before.replace("broken()", "fixed()"), false)).toBe("fixed");
  // Moved down by other edits, but the lines are all there.
  expect(outcomeOf(f, before, `header\n\n${before}\n`, false)).toBe("ignored");
  expect(outcomeOf(f, before, before, true)).toBe("disputed");
  // Gone with its file.
  expect(outcomeOf(f, before, null, false)).toBe("fixed");
  // Unreadable on either side, or no path: not judged.
  expect(outcomeOf(f, undefined, before, false)).toBeUndefined();
  expect(outcomeOf({ blocking: true, source: "list" }, before, before, false)).toBeUndefined();
});

test("a later PR names a merged PR as buggy by reverting it, by a Fixes a bug from line, or in a fix's sentence about a bug", () => {
  expect(refsOf('Revert "fix(mac): builds run on"', "Reverts #2266 (4124befbdc7b).\n\n`fleetd` failed on main at 4124befbdc7b")).toEqual([
    { how: "revert", pr: 2266 },
    { how: "revert", sha: "4124befbdc7b" },
  ]);
  expect(refsOf("A fresh writer moves its branch", "Follow-up to #2308, from its review.\n\n**Bug:** when a writer was cancelled, #2308's fresh writer was told to check out the branch, which broke it.")).toEqual([
    { how: "fix", pr: 2308 },
  ]);
  expect(refsOf("Usage shows the right number", "Some text.\n\nFixes a bug from: #41, and a1b2c3d4e")).toEqual([
    { how: "fix", pr: 41 },
    { how: "fix", sha: "a1b2c3d4e" },
  ]);
  // Sentences from real fix PRs: a culprit is named next to what it did.
  const fix = (body: string) => refsOf("fix: the check passes again", body).map((r) => r.pr ?? r.sha);
  expect(fix("Main went red after #1979: its new timing test failed.")).toEqual([1979]);
  expect(fix("`desktop-budgets` went red on main at 5b4d3ba86 (#2057), both attempts.")).toEqual([2057, "5b4d3ba86"]);
  expect(fix("Main's `fleetd` check went red at 16c103ea2 (the merge of #1884), and it failed again.")).toEqual([1884, "16c103ea2"]);
  expect(fix("Fixes main's red `qa` check, which #857 caused.")).toEqual([857]);
  expect(fix("The first two failed on main as #2079 left it.")).toEqual([2079]);
  // …and not when it fixed the bug, didn't cause it, or is only listed beside one.
  expect(fix("It's a flaky test that was already there, not caused by #1414.")).toEqual([]);
  expect(fix("The jobs-claim bug that #205 fixed doesn't fit this failure.")).toEqual([]);
  expect(fix("Skipped, as the order says: the setup loop (#2245), and the file card's bugs.")).toEqual([]);
  expect(fix("Fixed on main meanwhile by the bug hunt (#1121), so this PR broke nothing.")).toEqual([]);
  expect(fix("I couldn't read this crash, because remote `logs` arrives in #960.")).toEqual([]);
  // A feature that only builds on PRs names no bug; another repo's PR is not this repo's.
  expect(refsOf("Phone releases on merge", "Builds on #2288. Stacked on #2262.")).toEqual([]);
  expect(refsOf("fix: the cloud's usage row", "The bug came from fleetd-cloud #978 and acme/web#3.")).toEqual([]);
});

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

function reviewed(h: H, task: number, change: number, pr: number, sha: string, data: Record<string, unknown>, opts: { role?: string; tokens?: number } = {}) {
  sql(h, "INSERT INTO review_tasks (task_id, change_id, role, patch_id) VALUES (?1, ?2, ?3, 'p')", `T${task}`, `X${change}`, opts.role ?? "reviewer");
  const t = { taskId: `T${task}`, kind: "review", profile: "opus", projectRef: { machineId: "devbox", projectId: "web" } };
  sql(h, "INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (?1, 'devbox', 'web', 'W1', 'done', ?2)", task, JSON.stringify(t));
  sql(h, "INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?1, ?2, ?3, ?4, 0, ?5)", `T${task}`, `${REPO}/pull/${pr}`, sha, Number(data.blocking ?? 0), JSON.stringify(data));
  const span = { ids: { taskId: `T${task}` }, lane: `task:T${task}`, status: "ok" as const, src: "h" as const };
  write(h.db.conn, { ...span, srcKey: `T${task}/m`, kind: "model.message", startMs: 0, endMs: 1, extra: { outputTokens: 500 } });
  if (opts.tokens !== undefined) {
    write(h.db.conn, { ...span, srcKey: `T${task}/r`, kind: "run", startMs: 0, endMs: 2, extra: { inputTokens: 10, cacheReadTokens: opts.tokens - 510, cacheWriteTokens: 0, runOutputTokens: 500 } });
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
  reviewed(h, 2, 2, 12, SHA("b"), { blocking: 0, nonBlocking: 0, summary: "Clean." });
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

test("without GitHub the fold still records reviews, with no outcomes, and the train's reverts", async () => {
  const { hub: h } = hub();
  const now = ms(NOW);
  merged(h, 1, 11, now - 3 * DAY, SHA("1"), "Checkout total");
  reviewed(h, 1, 1, 11, SHA("a"), { blocking: 1, nonBlocking: 0, summary: "Blocking\n- src/a.ts:4 broken" });
  // Landed a minute ago: not settled yet.
  merged(h, 2, 12, now - MIN, SHA("2"), "Search box");
  sql(h, "INSERT INTO train_reverts (repo, culprit_sha, check_name, red_sha, revert_pr, at_ms) VALUES ('acme/web', ?1, 'test', ?1, 16, ?2)", SHA("1"), now - DAY);
  await pass(h, undefined);
  const rows = h.db.conn.query<{ change_id: string; checked: number }, []>("SELECT change_id, checked FROM metric_review_changes").all();
  expect(rows).toEqual([{ change_id: "X1", checked: 0 }]);
  expect(h.db.conn.query<{ outcome: string | null }, []>("SELECT outcome FROM metric_findings").all()).toEqual([{ outcome: null }]);
  // The revert's files aren't known, so whether a finding flagged them isn't either.
  expect(h.db.conn.query<{ flagged: number | null }, []>("SELECT flagged FROM metric_escapes").all()).toEqual([{ flagged: null }]);
});

test("the prune drops the review figures with their merges", async () => {
  const { hub: h } = hub();
  const now = ms(NOW);
  merged(h, 1, 11, now - 3 * DAY, SHA("1"), "Checkout total");
  reviewed(h, 1, 1, 11, SHA("a"), { blocking: 0, nonBlocking: 0, summary: "Clean." });
  await pass(h, undefined);
  h.db.transaction((c) => store.prune(c, now + 500 * DAY));
  for (const t of ["metric_review_changes", "metric_reviews", "metric_findings", "metric_escapes", "metric_pr_texts"]) {
    expect(h.db.conn.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${t}`).get()!.n).toBe(0);
  }
});

/** `c` counting the statements it runs. */
function counted(c: Database): { conn: Database; runs: () => number } {
  let runs = 0;
  const statement = <S extends object>(st: S): S =>
    new Proxy(st, {
      get: (target, key) => {
        const v: unknown = Reflect.get(target, key, target);
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          if (key === "all" || key === "get" || key === "run" || key === "values") runs++;
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  const conn = new Proxy(c, {
    get: (target, key) => (key === "query" ? (text: string) => statement(target.query(text)) : Reflect.get(target, key, target)),
  });
  return { conn, runs: () => runs };
}

test("the reviews figures read the same few statements however many changes landed", () => {
  const { hub: h } = hub();
  const now = ms(NOW);
  const seed = (from: number, n: number) => {
    for (let i = from; i < from + n; i++) {
      const at = now - DAY + i * MIN;
      sql(h, "INSERT INTO metric_review_changes VALUES (?1, ?2, ?3, ?4, 'standard', 1, 2, 1)", `C${i}`, REPO, 100 + i, at);
      for (const lane of ["correctness", "security"]) {
        sql(h, "INSERT INTO metric_reviews VALUES (?1, ?2, ?3, 'opus', 1, 1, 0, 400, 9000)", `T${i}${lane}`, `C${i}`, lane);
      }
      sql(h, "INSERT INTO metric_findings VALUES (?1, 0, ?2, 'correctness', 'opus', 1, 'src/a.ts', 4, 'list', 'fixed')", `T${i}correctness`, `C${i}`);
      if (i % 2 === 0) {
        sql(h, "INSERT INTO metric_escapes VALUES (?1, ?2, 'revert', 'train', ?3, ?4, ?5, 'standard', '[]', 1)", REPO, 100 + i, `C${i}`, at, at + HOUR);
      }
    }
  };
  const figures = (): [MetricsReviews | undefined, number] => {
    const c = counted(h.db.conn);
    return [read(c.conn, now - 2 * DAY, now, [REPO]), c.runs()];
  };
  seed(0, 4);
  const [few, fewRuns] = figures();
  seed(4, 36);
  const [many, manyRuns] = figures();
  expect(few?.merged).toBe(4);
  expect(few?.escapes).toHaveLength(2);
  expect(many?.merged).toBe(40);
  expect(many?.escapes).toHaveLength(20);
  expect(many?.byReviewer.reduce((n, r) => n + r.reviews, 0)).toBe(80);
  // One read per table, rather than three per change and one per escaped PR.
  expect(manyRuns).toBe(fewRuns);
  expect(fewRuns).toBeLessThanOrEqual(5);
});

test("fleetd metrics lays out the reviews figures under the routes", async () => {
  const { render } = await import("../src/cli/metrics.ts");
  const { hub: h } = hub();
  const now = ms(NOW);
  merged(h, 1, 11, now - 3 * DAY, SHA("1"), "Checkout total");
  reviewed(h, 1, 1, 11, SHA("a"), { blocking: 1, nonBlocking: 0, summary: "Blocking\n- src/a.ts:4 broken" }, { tokens: 41_000 });
  merged(h, 2, 12, now - 2 * DAY, SHA("2"), "Search box");
  reviewed(h, 2, 2, 12, SHA("b"), { blocking: 0, nonBlocking: 0, summary: "Clean." });
  sql(h, "INSERT INTO train_reverts (repo, culprit_sha, check_name, red_sha, revert_pr, at_ms) VALUES ('acme/web', ?1, 'test', ?1, 16, ?2)", SHA("1"), now - DAY);
  await pass(h, undefined);
  const out = await get(h, admin(), { since: new Date(now - 6 * DAY).toISOString(), tz: "UTC" });
  const text = render("acme/web", 7, out, "UTC");
  expect(text).toContain("escaped review  1 of 2 (50%) merged PRs found buggy later");
  expect(text).toMatch(/reviewer\s+reviews\s+escaped\s+findings\s+fixed\s+disputed\s+ignored\s+fix rate\s+blocking fixed\s+tokens\/review/);
  expect(text).toMatch(/ {2}reviewer \(opus\)\s+2\s+1\s+1\s+0\s+0\s+0\s+—\s+—\s+41k/);
});
