// The host sweep over recorded GitHub answers (fixtures/github/), no
// network: a first read's 90-day backfill and routes (bots, batches, other bases, merge-backs, direct pushes), the
// person's reviews and comments, the train's richer events agreeing with it, a failing host, and when a repo is read.
// Then a repo whose host fleetd can't read (no_host_tests.rs), over a real bare-repo origin and a checkout of it: each
// route told apart from git alone, the next read picking up only what landed since, and the view saying what git
// can't know.
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubSource } from "../src/hub/metrics/github.ts";
import * as store from "../src/hub/metrics/store.ts";
import * as sweep from "../src/hub/metrics/sweep.ts";
import { isoMs } from "../src/hub/store/time.ts";
import type { GhOut, GhRunner } from "../src/hub/train/gh.ts";
import { DAY, NOW, admin, change, done, get, hub, ms, orders, rows, sql, type H } from "./metrics-helpers.ts";

afterEach(done);

const REPO = "github.com/acme/web";
const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures/metrics/github", name), "utf8");
const REPO_JSON = fixture("repo.json");
const MERGED_1 = fixture("merged-1.json");
const MERGED_2 = fixture("merged-2.json");
const COMMITS = fixture("commits.json");
const COMMITS_LATE = fixture("commits-late.json");
const ACTS = fixture("acts.json");
const USER = fixture("user.json");

/** `gh` answering from the recorded responses, or signed out. */
class Recorded implements GhRunner {
  signedOut = false;
  /** The default branch has moved on with a commit made before the first read. */
  latePush = false;
  readonly calls: string[][] = [];

  runs(): string[] {
    return this.calls.map((a) => a.join(" "));
  }

  mergedPages(): number {
    return this.runs().filter((r) => r.includes("states: MERGED")).length;
  }

  async run(args: string[]): Promise<GhOut> {
    const joined = args.join(" ");
    this.calls.push(args);
    if (this.signedOut) return { exitCode: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" };
    const body =
      args[1] === "repos/acme/web"
        ? REPO_JSON
        : args[1] === "user"
          ? USER
          : joined.includes("history(")
            ? this.latePush
              ? COMMITS_LATE
              : COMMITS
            : joined.includes("reviews(last")
              ? ACTS
              : joined.includes("states: MERGED") && joined.includes(" after=")
                ? MERGED_2
                : joined.includes("states: MERGED")
                  ? MERGED_1
                  : undefined;
    if (body === undefined) throw new Error(`no recorded answer for gh ${joined}`);
    return { exitCode: 0, stdout: body, stderr: "" };
  }
}

/** acme/web checked out as devbox/web; X45 landed in a batch, X50 on its own, both through the train. */
function checkout(h: H) {
  orders(h);
  change(h, 45, 45, "W1", "T45", "merged", "2026-10-21T08:00:00.000Z");
  change(h, 50, 50, "W1", "T50", "merged", "2026-10-23T08:00:00.000Z");
  sql(h, "INSERT INTO metric_project_repos (machine_id, project_id, repo, checked_ms) VALUES ('devbox', 'web', ?1, ?2)", REPO, ms(NOW));
  // T7 wrote #43 (`fleetd/T7-checkout`) on the 23rd: it ran from 10:00 to 10:35, was continued, and ran again from
  // 11:40 to 11:50. The task itself started at 10:00 and ended at 11:50.
  sql(
    h,
    `INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, ended_at, data)
     VALUES (7, 'devbox', 'web', 'W1', 'done', '2026-10-23T11:50:00.000Z', ?1)`,
    JSON.stringify({ taskId: "T7", createdAt: "2026-10-23T09:55:00.000Z", startedAt: "2026-10-23T10:00:00.000Z" }),
  );
  for (const [run, start, end] of [
    ["r1", "2026-10-23T10:00:00Z", "2026-10-23T10:35:00Z"],
    ["r2", "2026-10-23T11:40:00Z", "2026-10-23T11:50:00Z"],
  ] as const) {
    sql(
      h,
      `INSERT INTO time_spans (src, src_key, kind, cat, start_ms, end_ms, machine_id, project_id, task_id, run_id, lane, status)
       VALUES ('n', ?1, 1, 0, ?2, ?3, 'devbox', 'web', 'T7', ?4, 'run', 0)`,
      `t7/${run}/run`,
      ms(start),
      ms(end),
      run,
    );
  }
}

/** unit key → [route, why skipped]. */
const routes = (h: H) => Object.fromEntries(rows(h).map((r) => [r.unitKey, [r.route, r.skipWhy ?? null]]));
const route = (r: string) => [r, null];
const skipped = (why: string) => ["skipped", why];
const sha = (tag: string) => tag.repeat(40).slice(0, 40);
const byKey = (h: H) => new Map(rows(h).map((r) => [r.unitKey, r]));

test("a first read backfills 90 days and routes every landed change", async () => {
  const { hub: h } = hub();
  checkout(h);
  const gh = new Recorded();
  const swept = await sweep.sweepRepo(h, new GitHubSource(gh), REPO, ms(NOW));

  const want = {
    "pr:50": route("train"),
    "pr:41": route("outside"),
    "pr:42": skipped("bot"),
    "pr:43": route("fleetd_by_hand"),
    // The batch PR #44 is its two members, each one landed change.
    "pr:45": route("train"),
    "pr:46": route("train"),
    "pr:47": skipped("other_base"),
    // Stacked: #47 went into release/2.0, then #48 took release/2.0 into main. The work counts once, as #48, the PR
    // that reached the default branch. A sync from upstream is a merge-back.
    "pr:48": route("outside"),
    "pr:49": skipped("merge_back"),
    // Merged on 1 September: the backfill's second page. #20 is older than 90 days.
    "pr:30": route("outside"),
    [`commit:${sha("b2")}`]: route("direct"),
    [`commit:${sha("b4")}`]: skipped("bot"),
  };
  expect(routes(h)).toEqual(want);
  expect(swept.rows).toBe(Object.keys(want).length);
  // #50's squash isn't linked to its PR yet, and the wip commit is off the default branch's own line.
  expect(gh.mergedPages()).toBe(2);

  const keyed = byKey(h);
  const outside = keyed.get("pr:41")!;
  expect(outside.mergedMs).toBe(ms("2026-10-24T10:00:00Z"));
  expect(outside.prCreatedMs).toBe(ms("2026-10-20T08:00:00Z"));
  expect([outside.authorKind, outside.mergedByKind]).toEqual(["human", "human"]);
  expect([outside.additions, outside.deletions]).toEqual([12, 3]);
  expect(outside.title).toBe("Fix the cart total");
  expect([outside.machineId, outside.projectId]).toEqual(["devbox", "web"]);
  const member = keyed.get("pr:45")!;
  expect([member.batchPr, member.changeId, member.workstreamId]).toEqual([44, "X45", "W1"]);
  expect(member.mergedMs).toBe(ms("2026-10-22T12:00:00Z"));
  expect(keyed.get("pr:43")!.taskId).toBe("T7");

  // The person's two acts on #41 count toward outside work, the review of fleetd's #43 toward fleetd's; the bot's
  // comment and the pending review are not acts.
  const touches = h.db.conn
    .query<{ pr: number; kind: string; outside: number }, []>(
      "SELECT pr_number AS pr, kind, outside FROM metric_touches WHERE src = 'host' ORDER BY at_ms",
    )
    .all()
    .map((t) => [t.pr, t.kind, t.outside !== 0]);
  expect(touches).toEqual([
    [43, "host.review", false],
    [43, "host.review", false],
    [43, "host.comment", false],
    [41, "host.review", true],
    [41, "host.comment", true],
  ]);
  expect(swept.touches).toBe(5);

  // Thirty days: three through the train, one fleetd PR merged by hand, two outside, one direct push.
  const out = await get(h, admin(), { since: isoMs(ms(NOW) - 30 * DAY), tz: "UTC" });
  const merged = out.tiles.merged;
  const by = merged.byRoute;
  expect([by.train, by.fleetdByHand, by.outside, by.direct]).toEqual([3, 1, 2, 1]);
  expect(out.tiles.throughFleetd.pct).toBeCloseTo(300 / 7, 9);
  // The backfill reaches past the previous 30 days, so the delta is shown: #30 on 1 September.
  expect(merged.previousPerDay).toBeCloseTo(1 / 30, 9);
  const cov = out.coverage.repos[0]!;
  expect(cov.defaultBranch).toBe("main");
  expect(cov.knownSince).toBe(isoMs(ms(NOW) - 90 * DAY));
  expect(out.coverage.stale).toEqual([]);
  // #47 into release/2.0.
  expect(out.days.find((d) => d.day === "2026-10-22")!.notCounted.length).toBe(1);
});

test("a review between two runs of the same task is the person's", async () => {
  const { hub: h } = hub();
  checkout(h);
  await sweep.sweepRepo(h, new GitHubSource(new Recorded()), REPO, ms(NOW));
  const reviews = store
    .touches(h.db.conn, 0, Number.MAX_SAFE_INTEGER)
    .filter((t) => t.kind === "host.review" && t.prNumber === 43)
    .map((t) => [t.atMs, t.keyId]);
  // T7 was continued: its task spans 10:00 to 11:50, but it ran only until 10:35 and from 11:40. The person's review at
  // 11:00 and a colleague's at 11:30 fall between the runs.
  expect(reviews).toEqual([
    [ms("2026-10-23T11:00:00Z"), "ada-lovelace"],
    [ms("2026-10-23T11:30:00Z"), "grace-hopper"],
  ]);
});
