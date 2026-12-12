// The metrics over a fresh hub (touch_tests.rs): the projector's routes and
// stamps from the train's events, replays, the person's touches, metrics_get's figures by calendar day in a zone, its
// bounds and grants, the prune, and reviews and comments on the git host (host_acts.rs).
import { afterEach, expect, test } from "bun:test";
import { prune, seeRepo, upsertMerge } from "../src/hub/metrics/store.ts";
import { sweepArea } from "../src/hub/metrics/sweep.ts";
import { DAY, HOUR, REPO, admin, change, done, event, get, hub, ms, orders, projectFrom, rows, sql, type H } from "./metrics-helpers.ts";

afterEach(done);

/** A week on acme/web: the train's change, two fleetd PRs merged by hand, one from outside, and a bot's PR. */
function aWeek(h: H) {
  orders(h);
  sql(h, "INSERT INTO trains (repo, machine_id, project_id, watch_since_ms) VALUES ('acme/web', 'devbox', 'web', 0)");
  sql(h, "INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (3, 'devbox', 'web', 'W2', 'done', '{}')");
  change(h, 1, 7, "W1", "T1", "merged", "2026-10-20T09:00:00.000Z");
  change(h, 2, 8, "W2", undefined, "abandoned", "2026-10-21T10:00:00.000Z");
  const moved = (at: string, from: string, to: string) =>
    event(h, at, "change.state", { changeId: "X1", workstreamId: "W1", repo: "acme/web", prNumber: 7, from, to });
  event(h, "2026-10-20T08:00:00.000Z", "workstream.created", { workstreamId: "W1" });
  moved("2026-10-20T09:30:00.000Z", "queued", "reviewing");
  moved("2026-10-20T10:00:00.000Z", "reviewing", "ready");
  // A bounce back to ready later keeps the first pass.
  moved("2026-10-20T10:30:00.000Z", "ready", "rebasing");
  moved("2026-10-20T11:00:00.000Z", "rebasing", "ready");
  event(h, "2026-10-20T12:00:00.000Z", "pr.merged", {
    changeId: "X1",
    workstreamId: "W1",
    repo: "acme/web",
    prNumber: 7,
    taskId: "T1",
    mergedSha: "A".repeat(40),
    batchPr: 12,
  });
  // Reported an hour after it merged: the git host's time counts.
  event(h, "2026-10-21T15:00:00.000Z", "pr.merged_outside", { repo: "acme/web", prNumber: 8, changeId: "X2", mergedAt: "2026-10-21T14:00:00.000Z" });
  event(h, "2026-10-22T11:00:00.000Z", "pr.merged_outside", {
    repo: "acme/web",
    prNumber: 9,
    prCreatedAt: "2026-10-22T10:00:00.000Z",
    authorKind: "human",
    mergedByKind: "human",
  });
  event(h, "2026-10-23T10:00:00.000Z", "pr.merged_outside", { repo: "acme/web", prNumber: 10, head: "fleetd/T3-fix-totals" });
  event(h, "2026-10-23T12:00:00.000Z", "pr.merged_outside", { repo: "acme/web", prNumber: 11, head: "dependabot/npm/left-pad", authorKind: "bot" });
}

test("a week of merges reads as routes, rates and order times", async () => {
  const { hub: h } = hub();
  aWeek(h);
  projectFrom(h, 0);
  const out = await get(h, admin(), { since: "2026-10-19T00:00:00.000Z", tz: "UTC" });
  // 19th to the 25th: six whole days and half of today.
  expect(out.days.length).toBe(7);
  const merged = out.tiles.merged;
  expect(merged.n).toBe(4);
  expect(merged.byRoute).toEqual({ train: 1, fleetdByHand: 2, outside: 1, direct: 0 });
  expect(Math.abs(merged.perDay - 4 / 6.5)).toBeLessThan(1e-9);
  const lead = out.tiles.orderToMerged;
  expect([lead.n, lead.medianMs, lead.p90Ms]).toEqual([3, 5 * HOUR, 49 * HOUR]);
  expect([lead.fromOpened, lead.noOrder]).toEqual([2, 1]);
  expect(lead.prOpenMedianMs).toBe(HOUR);
  expect(lead.previousMedianMs).toBeUndefined();
  expect(lead.previousN).toBeUndefined();
  expect(lead.previousTrend).toBeUndefined();
  // Two PRs from the same lead-opened order each count. The outside and bot PRs do not.
  expect(lead.trend?.map((b) => b.n)).toEqual([0, 1, 1, 0, 1, 0, 0]);
  expect(lead.trend?.map((b) => b.fromOpened)).toEqual([0, 0, 1, 0, 1, 0, 0]);
  const share = out.tiles.throughFleetd;
  expect([share.pct, share.madeByFleetdPct]).toEqual([25, 75]);
  // Nothing before the projector's first event was read: no previous period to compare with.
  expect(merged.previousPerDay).toBeUndefined();
  expect(out.merges.map((m) => [m.prNumber, m.route])).toEqual([
    [10, "fleetd_by_hand"],
    [9, "outside"],
    [8, "fleetd_by_hand"],
    [7, "train"],
  ]);
  expect(out.mergesTotal).toBe(4);
  const train = out.merges[3]!;
  expect([train.batchPr, train.mergedBy, train.requestedBasis, train.firstPrAt, train.reviewPassedAt, train.sha]).toEqual([
    12,
    "train",
    "source",
    "2026-10-20T09:00:00.000Z",
    "2026-10-20T10:00:00.000Z",
    "a".repeat(40),
  ]);
  const byBranch = out.merges[0]!;
  expect([byBranch.taskId, byBranch.workstreamId, byBranch.requestedBasis]).toEqual(["T3", "W2", "opened"]);
  const outside = out.merges[1]!;
  expect([outside.workstreamId, outside.orderToMergedMs, outside.author]).toEqual([undefined, undefined, "human"]);
  // The bot's PR is counted on its day as not counted, never dropped.
  const the23rd = out.days.find((d) => d.day === "2026-10-23")!;
  expect(the23rd.merged.fleetdByHand).toBe(1);
  expect(the23rd.notCounted).toEqual([{ why: "bot", n: 1 }]);
  expect(out.repos!.map((r) => [r.repo, r.n])).toEqual([[REPO, 4]]);
  expect(out.coverage.repos[0]!.repo).toBe(REPO);
  expect(out.coverage.invisible.length).toBe(7);
});

test("a replay writes the same rows and the train has the last word", () => {
  const { hub: h } = hub();
  aWeek(h);
  const cursor = projectFrom(h, 0);
  const first = rows(h);
  expect(first.length).toBe(5);
  expect(projectFrom(h, 0)).toBe(cursor);
  expect(rows(h)).toEqual(first);
  // A report of the train's own merge as made outside it changes nothing that matters.
  event(h, "2026-10-24T09:00:00.000Z", "pr.merged_outside", { repo: "acme/web", prNumber: 7, mergedByKind: "human" });
  projectFrom(h, cursor);
  const pr7 = rows(h).find((r) => r.unitKey === "pr:7")!;
  expect([pr7.route, pr7.mergedMs, pr7.mergedByKind]).toEqual(["train", ms("2026-10-20T12:00:00.000Z"), "train"]);
});

test("metrics_get cache invalidates on in-place merge updates and still requests sweeps on cache hits", async () => {
  const { hub: h } = hub();
  const c = h.db.conn;
  sql(h, "INSERT INTO trains (repo, machine_id, project_id, watch_since_ms) VALUES ('acme/web', 'devbox', 'web', 0)");
  upsertMerge(c, {
    repo: REPO,
    unitKey: "pr:7",
    prNumber: 7,
    route: "direct",
    mergedMs: ms("2026-10-20T12:00:00.000Z"),
    additions: 10,
    deletions: 2,
    src: "sweep",
  });
  const q = { since: "2026-10-18T00:00:00.000Z", until: "2026-10-25T12:00:00.000Z", tz: "UTC" };

  const wanted: string[][] = [];
  const area = sweepArea(h);
  const origWant = area.want.bind(area);
  area.want = (repos) => {
    wanted.push([...repos]);
    origWant(repos);
  };

  const before = await get(h, admin(), q);
  expect(before.merges[0]?.route).toBe("direct");
  expect(before.tiles.throughFleetd.pct).toBe(0);
  expect(wanted).toEqual([[REPO]]);

  // Cache hit still nudges sweepArea.want for the cached repos.
  const hit = await get(h, admin(), q);
  expect(hit.merges[0]?.route).toBe("direct");
  expect(wanted).toEqual([[REPO], [REPO]]);

  // Upgrading the same PR row in-place from direct to train invalidates the cache immediately.
  upsertMerge(c, {
    repo: REPO,
    unitKey: "pr:7",
    prNumber: 7,
    route: "train",
    mergedMs: ms("2026-10-20T12:00:00.000Z"),
    requestedMs: ms("2026-10-20T08:00:00.000Z"),
    additions: 10,
    deletions: 2,
    src: "event",
  });
  const after = await get(h, admin(), q);
  expect(after.merges[0]?.route).toBe("train");
  expect(after.tiles.throughFleetd.pct).toBe(100);
});

test("order trend cuts partial days at local midnight across DST and distinguishes gaps from zero", async () => {
  const { hub: h } = hub();
  sql(h, "INSERT INTO time_cursors (source, value) VALUES ('metrics:known_since', 0)");
  const since = "2026-03-07T17:00:00.000Z";
  const until = "2026-03-09T19:00:00.000Z";
  const midnight = ms("2026-03-08T08:00:00Z");
  const next = midnight + 23 * HOUR;
  for (const [mergedMs, duration] of [
    [ms(since), 0], [midnight - 1, 5], [midnight, 12], [next - 1, 8], [next, undefined], [ms(until), 100],
  ] as const) {
    upsertMerge(h.db.conn, {
      repo: REPO, unitKey: `pr:${mergedMs}`, machineId: "devbox", projectId: "web", route: "train", src: "event", mergedMs,
      ...(duration === undefined ? {} : { requestedMs: mergedMs - duration }),
    });
  }
  const out = await get(h, admin(), { since, until, tz: "America/Los_Angeles" });
  const lead = out.tiles.orderToMerged;
  expect([out.tiles.merged.n, lead.n]).toEqual([5, 4]);
  expect(lead.trend).toEqual([
    { from: "2026-03-07", to: "2026-03-07", n: 2, fromOpened: 0, medianMs: 2, p90Ms: 5 },
    { from: "2026-03-08", to: "2026-03-08", n: 2, fromOpened: 0, medianMs: 10, p90Ms: 12 },
    { from: "2026-03-09", to: "2026-03-09", n: 0, fromOpened: 0 },
  ]);
  expect(lead.previousN).toBe(0);
  expect(lead.previousP90Ms).toBeUndefined();
  expect(lead.previousTrend?.map((b) => b.n)).toEqual([0, 0, 0]);
});

test("a partly pruned comparison isn't a known period even if the original backfill reached it", async () => {
  const { hub: h, clock } = hub();
  const c = h.db.conn;
  seeRepo(c, REPO, "github");
  sql(h, "UPDATE metric_repos SET backfilled_ms = 0");
  for (const age of [410, 350, 50]) {
    const mergedMs = clock.now() - age * DAY;
    upsertMerge(c, { repo: REPO, unitKey: `pr:${age}`, route: "train", src: "event", mergedMs, requestedMs: mergedMs - HOUR });
  }
  prune(c, clock.now());
  const since = new Date(clock.now() - 210 * DAY).toISOString();
  const out = await get(h, admin(), { since, tz: "UTC", compare: true });
  expect(out.tiles.orderToMerged.n).toBe(1);
  expect(out.tiles.orderToMerged.previousN).toBeUndefined();
  expect(out.tiles.orderToMerged.previousMedianMs).toBeUndefined();
  expect(out.tiles.orderToMerged.previousTrend).toBeUndefined();
  expect(out.coverage.repos[0]?.knownSince).toBe(new Date(clock.now() - 400 * DAY).toISOString());
});

test("weekly order trends use all scoped changes in both 100-day periods, not daily medians or the newest 1,000", async () => {
  const { hub: h } = hub();
  const since = "2026-06-01T00:00:00.000Z";
  const until = "2026-09-09T00:00:00.000Z";
  const start = ms(since);
  const prev = start - 100 * DAY;
  sql(h, "INSERT INTO time_cursors (source, value) VALUES ('metrics:known_since', ?1)", prev);
  let pr = 0;
  const add = (mergedMs: number, hours: number, basis = "source", projectId = "web") => {
    upsertMerge(h.db.conn, {
      repo: `github.com/acme/${projectId}`, unitKey: `pr:${++pr}`, prNumber: pr, machineId: "devbox", projectId,
      mergedMs, requestedMs: mergedMs - hours * HOUR, requestedBasis: basis, route: "train", src: "event",
    });
  };
  add(prev - 1, 100);
  add(prev, 1, "opened");
  add(prev + DAY, 3);
  add(start - 1, 20);
  add(start, 0, "opened");
  for (const hours of [1, 2, 3, 4, 5, 6, 7, 8, 999]) add(start + DAY, hours);
  add(start, 800, "chat", "other");
  for (let i = 0; i < 1000; i++) add(ms(until) - 1, 5);
  const out = await get(h, admin(), { since, until, tz: "UTC", compare: true, projectRef: { machineId: "devbox", projectId: "web" } });
  expect([out.truncated, out.merges.length, out.mergesTotal]).toEqual([true, 1000, 1010]);
  const lead = out.tiles.orderToMerged;
  expect([lead.n, lead.medianMs, lead.p90Ms]).toEqual([1010, 5 * HOUR, 5 * HOUR]);
  expect(lead.trend).toHaveLength(15);
  expect(lead.trend?.[0]).toEqual({ from: "2026-06-01", to: "2026-06-07", n: 10, fromOpened: 1, medianMs: 4.5 * HOUR, p90Ms: 8 * HOUR });
  expect(lead.trend?.[1]).toEqual({ from: "2026-06-08", to: "2026-06-14", n: 0, fromOpened: 0 });
  expect(lead.trend?.at(-1)).toEqual({ from: "2026-09-07", to: "2026-09-08", n: 1000, fromOpened: 0, medianMs: 5 * HOUR, p90Ms: 5 * HOUR });
  expect([lead.previousN, lead.previousFromOpened, lead.previousMedianMs, lead.previousP90Ms]).toEqual([3, 1, 3 * HOUR, 20 * HOUR]);
  expect(lead.previousTrend?.[0]).toEqual({ from: "2026-02-21", to: "2026-02-27", n: 2, fromOpened: 1, medianMs: 2 * HOUR, p90Ms: 3 * HOUR });
  expect(lead.previousTrend?.at(-1)?.to).toBe(out.compare?.days.at(-1)?.day);
});
