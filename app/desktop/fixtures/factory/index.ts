// Factory fixtures: a busy period (done + open requests, merges, prior comparison) and an empty period.
import { defineGroup } from "../kit/group.ts";
import { Fixture, NOW } from "../kit/fixture.ts";
import { isObject, type JsonValue } from "../kit/json.ts";
import type { MetricsDay, MetricsGetOutput, MetricsMerge, MetricsRequestOrder, ProjectRef } from "../../src/shared/contracts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;

const SINCE = "2026-09-19T00:00:00.000Z";
const UNTIL = NOW; // 2026-10-19T10:30:00.000Z
const PREV_SINCE = "2026-08-20T00:00:00.000Z";

const list = (v: JsonValue | undefined): JsonValue[] => (Array.isArray(v) ? v : []);
const projectsOf = (f: Fixture): Array<ProjectRef & { title: string }> =>
  list(f.snapshot?.["projects"]).flatMap((p) =>
    isObject(p) && typeof p["machineId"] === "string" && typeof p["projectId"] === "string" && typeof p["title"] === "string"
      ? [{ machineId: p["machineId"], projectId: p["projectId"], title: p["title"] }]
      : [],
  );

const dayIso = (startMs: number, offsetDays: number): string => new Date(startMs + offsetDays * DAY_MS).toISOString().slice(0, 10);

function buildDays(startIso: string, count: number, counts?: ReadonlyMap<number, number>): MetricsDay[] {
  const startMs = Date.parse(startIso);
  const out: MetricsDay[] = [];
  for (let i = 0; i < count; i++) {
    const train = counts?.get(i) ?? 0;
    out.push({
      day: dayIso(startMs, i),
      merged: { train, fleetdByHand: 0, outside: 0, direct: 0 },
      human: train > 0 ? [{ source: "chat", ms: train * 4 * MIN_MS, touches: train }] : [],
      notCounted: [],
    });
  }
  return out;
}

function busyMetrics(projects: ReadonlyArray<ProjectRef & { title: string }>): MetricsGetOutput {
  const first: ProjectRef = projects[0]
    ? { machineId: projects[0].machineId, projectId: projects[0].projectId }
    : { machineId: "devbox", projectId: "p1" };
  const second: ProjectRef = projects[1]
    ? { machineId: projects[1].machineId, projectId: projects[1].projectId }
    : first;
  const repo = "github.com/acme/storefront";
  const nowMs = Date.parse(UNTIL);

  const openOrders: MetricsRequestOrder[] = [
    {
      workstreamId: "W41",
      title: "Migrate checkout webhooks to idempotent retry queue",
      projectRef: first,
      requestedAt: new Date(nowMs - (3 * DAY_MS + 4 * HOUR_MS)).toISOString(),
      requestedBasis: "chat",
      durationMs: 3 * DAY_MS + 4 * HOUR_MS,
    },
    {
      workstreamId: "W42",
      title: "Audit mobile invoice PDF margins on small screens",
      projectRef: second,
      requestedAt: new Date(nowMs - (18 * HOUR_MS + 20 * MIN_MS)).toISOString(),
      requestedBasis: "opened",
      durationMs: 18 * HOUR_MS + 20 * MIN_MS,
    },
    {
      workstreamId: "W43",
      title: "Trim cold-start delay on staging previews",
      projectRef: first,
      requestedAt: new Date(nowMs - (2 * HOUR_MS + 10 * MIN_MS)).toISOString(),
      requestedBasis: "chat",
      durationMs: 2 * HOUR_MS + 10 * MIN_MS,
    },
  ];

  const doneOrders: MetricsRequestOrder[] = [
    {
      workstreamId: "W36",
      title: "Compare payment processor settlement timings",
      projectRef: second,
      requestedAt: "2026-10-18T09:15:00.000Z",
      requestedBasis: "chat",
      doneAt: "2026-10-18T10:00:00.000Z",
      durationMs: 45 * MIN_MS,
    },
    {
      workstreamId: "W35",
      title: "Ship receipt timezone formatting across exports",
      projectRef: first,
      requestedAt: "2026-10-16T08:00:00.000Z",
      requestedBasis: "chat",
      doneAt: "2026-10-16T10:30:00.000Z",
      durationMs: 2 * HOUR_MS + 30 * MIN_MS,
    },
    {
      workstreamId: "W34",
      title: "Fix stale currency cache after region switch",
      projectRef: first,
      requestedAt: "2026-10-13T11:00:00.000Z",
      requestedBasis: "source",
      doneAt: "2026-10-13T13:00:00.000Z",
      durationMs: 2 * HOUR_MS,
    },
    {
      workstreamId: "W33",
      title: "Consolidate refund notification templates",
      projectRef: second,
      requestedAt: "2026-10-09T09:00:00.000Z",
      requestedBasis: "chat",
      doneAt: "2026-10-09T17:40:00.000Z",
      durationMs: 8 * HOUR_MS + 40 * MIN_MS,
    },
    {
      workstreamId: "W32",
      title: "Add keyboard shortcut to jump between open orders",
      projectRef: first,
      requestedAt: "2026-10-04T10:00:00.000Z",
      requestedBasis: "chat",
      doneAt: "2026-10-04T11:30:00.000Z",
      durationMs: 90 * MIN_MS,
    },
    {
      workstreamId: "W31",
      title: "Document webhook signing secret rotation",
      projectRef: second,
      requestedAt: "2026-09-28T13:00:00.000Z",
      requestedBasis: "opened",
      doneAt: "2026-09-28T16:15:00.000Z",
      durationMs: 3 * HOUR_MS + 15 * MIN_MS,
    },
  ];

  const merges: MetricsMerge[] = [
    {
      repo,
      prNumber: 214,
      title: "Format receipt dates with Intl",
      url: "https://github.com/acme/storefront/pull/214",
      mergedAt: "2026-10-16T10:25:00.000Z",
      requestedAt: "2026-10-16T08:00:00.000Z",
      requestedBasis: "chat",
      orderToMergedMs: 2 * HOUR_MS + 25 * MIN_MS,
      prOpenToMergedMs: 42 * MIN_MS,
      route: "train",
      projectRef: first,
      workstreamId: "W35",
      workstreamTitle: "Ship receipt timezone formatting across exports",
      touches: 1,
      additions: 84,
      deletions: 19,
    },
    {
      repo,
      prNumber: 213,
      title: "Backfill receipt export timezone tests",
      url: "https://github.com/acme/storefront/pull/213",
      mergedAt: "2026-10-16T09:10:00.000Z",
      requestedAt: "2026-10-16T08:00:00.000Z",
      requestedBasis: "chat",
      orderToMergedMs: 70 * MIN_MS,
      prOpenToMergedMs: 25 * MIN_MS,
      route: "train",
      projectRef: first,
      workstreamId: "W35",
      workstreamTitle: "Ship receipt timezone formatting across exports",
      touches: 0,
      additions: 62,
      deletions: 4,
    },
    {
      repo,
      prNumber: 210,
      title: "Invalidate currency cache when region changes",
      url: "https://github.com/acme/storefront/pull/210",
      mergedAt: "2026-10-13T12:55:00.000Z",
      requestedAt: "2026-10-13T11:00:00.000Z",
      requestedBasis: "source",
      orderToMergedMs: 115 * MIN_MS,
      prOpenToMergedMs: 36 * MIN_MS,
      route: "train",
      projectRef: first,
      workstreamId: "W34",
      workstreamTitle: "Fix stale currency cache after region switch",
      touches: 1,
      additions: 48,
      deletions: 12,
    },
    {
      repo,
      prNumber: 206,
      title: "Consolidate refund notification templates",
      url: "https://github.com/acme/storefront/pull/206",
      mergedAt: "2026-10-09T17:30:00.000Z",
      requestedAt: "2026-10-09T09:00:00.000Z",
      requestedBasis: "chat",
      orderToMergedMs: 8 * HOUR_MS + 30 * MIN_MS,
      prOpenToMergedMs: 55 * MIN_MS,
      route: "train",
      projectRef: second,
      workstreamId: "W33",
      workstreamTitle: "Consolidate refund notification templates",
      touches: 2,
      additions: 140,
      deletions: 92,
    },
    {
      repo,
      prNumber: 201,
      title: "Add keyboard shortcut to jump between open orders",
      url: "https://github.com/acme/storefront/pull/201",
      mergedAt: "2026-10-04T11:20:00.000Z",
      requestedAt: "2026-10-04T10:00:00.000Z",
      requestedBasis: "chat",
      orderToMergedMs: 80 * MIN_MS,
      prOpenToMergedMs: 28 * MIN_MS,
      route: "train",
      projectRef: first,
      workstreamId: "W32",
      workstreamTitle: "Add keyboard shortcut to jump between open orders",
      touches: 1,
      additions: 51,
      deletions: 8,
    },
  ];

  const days = buildDays(SINCE, 31, new Map([[15, 1], [20, 1], [24, 1], [27, 2]]));
  const prevDays = buildDays(PREV_SINCE, 30, new Map([[5, 1], [12, 1], [19, 1], [25, 1]]));

  return {
    since: SINCE,
    until: UNTIL,
    days,
    compare: { since: PREV_SINCE, until: SINCE, days: prevDays },
    merges,
    mergesTotal: merges.length,
    requests: {
      done: 6,
      fromOpened: 1,
      medianMs: 2 * HOUR_MS + 15 * MIN_MS,
      p90Ms: 8 * HOUR_MS + 40 * MIN_MS,
      previousDone: 5,
      previousMedianMs: 3 * HOUR_MS + 30 * MIN_MS,
      previousP90Ms: 11 * HOUR_MS + 10 * MIN_MS,
      open: 3,
      oldestOpenMs: 3 * DAY_MS + 4 * HOUR_MS,
      stopped: 1,
      automated: 4,
      betweenBots: 12,
      openOrders,
      doneOrders,
    },
    tiles: {
      merged: {
        n: 5,
        perDay: 0.17,
        previousPerDay: 0.13,
        byRoute: { train: 5, fleetdByHand: 0, outside: 0, direct: 0 },
        spark: [
          { since: "2026-09-19T00:00:00.000Z", value: 0 },
          { since: "2026-09-29T00:00:00.000Z", value: 1 },
          { since: "2026-10-09T00:00:00.000Z", value: 4 },
        ],
      },
      throughFleetd: {
        n: 5,
        pct: 100,
        madeByFleetdPct: 100,
        previousPct: 100,
        lines: [{ route: "train", additions: 385, deletions: 135 }],
        spark: [{ since: "2026-09-19T00:00:00.000Z", value: 100 }],
      },
      orderToMerged: {
        n: 5,
        noOrder: 0,
        fromOpened: 0,
        medianMs: 115 * MIN_MS,
        p90Ms: 8 * HOUR_MS + 30 * MIN_MS,
        prOpenMedianMs: 36 * MIN_MS,
        previousN: 4,
        previousMedianMs: 3 * HOUR_MS + 10 * MIN_MS,
        previousP90Ms: 9 * HOUR_MS,
        previousFromOpened: 0,
        spark: [{ since: "2026-09-19T00:00:00.000Z", value: 115 * MIN_MS }],
        trend: [
          { from: "2026-09-19", to: "2026-09-25", n: 0, fromOpened: 0 },
          { from: "2026-09-26", to: "2026-10-02", n: 0, fromOpened: 0 },
          { from: "2026-10-03", to: "2026-10-09", n: 2, fromOpened: 0, medianMs: 295 * MIN_MS, p90Ms: 8 * HOUR_MS + 30 * MIN_MS },
          { from: "2026-10-10", to: "2026-10-16", n: 3, fromOpened: 0, medianMs: 115 * MIN_MS, p90Ms: 2 * HOUR_MS + 25 * MIN_MS },
          { from: "2026-10-17", to: "2026-10-19", n: 0, fromOpened: 0 },
        ],
        previousTrend: [
          { from: "2026-08-20", to: "2026-08-26", n: 1, fromOpened: 0, medianMs: 3 * HOUR_MS, p90Ms: 3 * HOUR_MS },
          { from: "2026-08-27", to: "2026-09-02", n: 1, fromOpened: 0, medianMs: 3 * HOUR_MS + 20 * MIN_MS, p90Ms: 3 * HOUR_MS + 20 * MIN_MS },
          { from: "2026-09-03", to: "2026-09-09", n: 1, fromOpened: 0, medianMs: 9 * HOUR_MS, p90Ms: 9 * HOUR_MS },
          { from: "2026-09-10", to: "2026-09-16", n: 1, fromOpened: 0, medianMs: 2 * HOUR_MS + 40 * MIN_MS, p90Ms: 2 * HOUR_MS + 40 * MIN_MS },
          { from: "2026-09-17", to: "2026-09-18", n: 0, fromOpened: 0 },
        ],
      },
      human: {
        prs: 5,
        totalMs: 20 * MIN_MS,
        lowMs: 12 * MIN_MS,
        perPrMs: 4 * MIN_MS,
        previousPerPrMs: 6 * MIN_MS,
        outsidePrs: 0,
        outsideTotalMs: 0,
        spark: [{ since: "2026-09-19T00:00:00.000Z", value: 4 * MIN_MS }],
      },
    },
    repos: [
      {
        repo,
        projects: [first, second],
        n: 5,
        mergedPerDay: 0.17,
        throughFleetdPct: 100,
        orderToMergedMedianMs: 115 * MIN_MS,
        humanPerPrMs: 4 * MIN_MS,
        spark: [{ since: "2026-09-19T00:00:00.000Z", value: 5 }],
      },
    ],
    coverage: {
      repos: [
        {
          repo,
          host: "github",
          defaultBranch: "main",
          knownSince: "2026-07-20T00:00:00.000Z",
          lastRead: UNTIL,
        },
      ],
      stale: [],
      invisible: ["Reading and thinking away from the app."],
    },
  };
}

function emptyMetrics(): MetricsGetOutput {
  return {
    since: SINCE,
    until: UNTIL,
    days: buildDays(SINCE, 31),
    compare: { since: PREV_SINCE, until: SINCE, days: buildDays(PREV_SINCE, 30) },
    merges: [],
    mergesTotal: 0,
    requests: {
      done: 0,
      fromOpened: 0,
      previousDone: 0,
      open: 0,
      stopped: 0,
      automated: 0,
      openOrders: [],
      doneOrders: [],
    },
    tiles: {
      merged: {
        n: 0,
        perDay: 0,
        previousPerDay: 0,
        byRoute: { train: 0, fleetdByHand: 0, outside: 0, direct: 0 },
        spark: [],
      },
      throughFleetd: {
        n: 0,
        lines: [],
        spark: [],
      },
      orderToMerged: {
        n: 0,
        noOrder: 0,
        fromOpened: 0,
        previousN: 0,
        spark: [],
        trend: [],
      },
      human: {
        prs: 0,
        totalMs: 0,
        lowMs: 0,
        outsidePrs: 0,
        outsideTotalMs: 0,
        spark: [],
      },
    },
    repos: [],
    coverage: {
      repos: [],
      stale: [],
      invisible: ["Reading and thinking away from the app."],
    },
  };
}

export default defineGroup({
  fixtures: (base) => {
    const busy = Fixture.from(base("typical"), "factory-busy", "Factory with completed and still-open human requests, plus merges");
    busy.answer("metrics_get", undefined, busyMetrics(projectsOf(busy)));

    const empty = Fixture.from(base("empty"), "factory-empty", "Factory with no completed requests, no open requests, and no merges");
    empty.answer("metrics_get", undefined, emptyMetrics());

    return [busy, empty];
  },
});
