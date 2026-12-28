// Time, metrics and status (the hub's hub/time, metrics, status, info): the agent time inspector
// (./time/): a machine's spans in and acked, the spans folded out of the event log, and the three reads;
// `hub_info` (./info.ts); `status_get` (./rows.ts) and the freshness of its sources, the `status` loop (./fresh.ts);
// `thread_window` (./window.ts); `metrics_get`, the landed changes folded out of the event log and the host sweep,
// the `metrics` loop (./metrics/); `workspace_usage`, Settings › Workspace › Usage & billing, with the time and spend
// on fleetd's computers (./usage/); the slowest app calls and sections, `timings_report` and `timings_get`, with the
// counts written each beat (./timings.ts).
import timePrune from "../../migrations/202612281300_status_time_prune.sql" with { type: "text" };
import type { SpansFrame } from "fleetd/shared/node_link";
import { type Area, outside, outsideJob, perInstance } from "../area.ts";
import { FRESH_KIND, follow } from "./fresh.ts";
import { hubInfo } from "./info.ts";
import { statusGet } from "./rows.ts";
import { threadWindow } from "./window.ts";
import { timingsGet, timingsReport, writeCounts } from "./timings.ts";
import { heartbeat, nodeSpans } from "./time/ingest.ts";
import { BOT_HOURS_KIND, botHours, HOUR_COMMANDS_KIND } from "./time/hours.ts";
import { HELD_TIME, project, REVIEW_TIME, SPAN_EVENTS } from "./time/project.ts";
import { keptPaths, timeBreakdown, timeInsights, timeSpans } from "./time/reads.ts";
import { PRUNE_KIND, pruneDay, UPKEEP_KIND, upkeep } from "./time/upkeep.ts";
import { METRIC_EVENTS, project as projectMetrics } from "./metrics/project.ts";
import { STEP_KIND, step as metricsStep } from "./metrics/sweep.ts";
import { metricsGet } from "./metrics/tools.ts";
import { backfillRuns, backfillUsage, RUN_BACKFILL_KIND, USAGE_BACKFILL_KIND } from "./usage/fold.ts";
import { workspaceUsage } from "./usage/read.ts";
import { UPKEEP_KIND as METRICS_KIND, upkeep as metricsUpkeep } from "./metrics/upkeep.ts";
import { BACKFILL_KIND, backfill as reviewsBackfill, fold as reviewsFold, FOLD_KIND } from "./metrics/reviews.ts";
import { each, everyBot } from "../seeing.ts";

const noticed = perInstance(() => new Set<string>());

export const area: Area = {
  name: "status",
  migrations: [{ name: "202612281300_status_time_prune", sql: timePrune }],
  abilities: [REVIEW_TIME, HELD_TIME],
  tools: {
    hub_info: (call, input) => hubInfo(call, input),
    status_get: (call, input) => statusGet(call, input),
    thread_window: outside<"thread_window">((call, input) => threadWindow(call, input)),
    time_spans: ({ tx, caller, clock }, input) => timeSpans(tx, caller, input, clock.now()),
    time_breakdown: ({ tx, caller, clock, service, team }, input) => timeBreakdown(tx, caller, input, clock.now(), keptPaths(service, team)),
    time_insights: ({ tx, caller, clock }, input) => timeInsights(tx, caller, input, clock.now()),
    metrics_get: (call, input) => metricsGet(call, input),
    // Folds the counts in steps of their own, then reads in one transaction.
    workspace_usage: outside<"workspace_usage">((call, input) => workspaceUsage(call, input)),
    // Keeps the slow ones in transactions of their own, past the call.
    timings_report: outside<"timings_report">((call, input) => timingsReport(call, input)),
    timings_get: (call, input) => timingsGet(call, input),
  },
  // What this instance counted, written once a minute, and once more as it stops.
  beat: (service) => writeCounts(service),
  drain: (service) => writeCounts(service, true),
  node: each(everyBot("what a computer did is timed for every bot on it"), {
    spans: async (from, frame, service) => {
      const f = frame as unknown as SpansFrame;
      await nodeSpans(service, from.team, from.machine, { fromRid: f.fromRid, toRid: f.toRid, spans: Array.isArray(f.spans) ? f.spans : [] });
    },
    hb: (from, frame, service) => {
      const at = (frame as { at?: unknown }).at;
      if (typeof at === "string") heartbeat(service, from.team, from.machine, at);
    },
  }),
  sends: ["spans_ack"],
  jobs: each(everyBot("the workspace's time, costs and counts are added up over every bot"), {
    [UPKEEP_KIND]: (run) => upkeep(run),
    [PRUNE_KIND]: (run, job) => pruneDay(run, job.data),
    [BOT_HOURS_KIND]: (run) => botHours(run),
    [HOUR_COMMANDS_KIND]: (run) => botHours(run, HOUR_COMMANDS_KIND),
    [FRESH_KIND]: (run, job) => follow(run, job),
    [METRICS_KIND]: (run, job) => metricsUpkeep(run, job),
    [STEP_KIND]: outsideJob((run, job) => metricsStep(run, job)),
    // Each merge's review figures, read from GitHub with no transaction open: one merge's at a time.
    [FOLD_KIND]: outsideJob((run, job) => reviewsFold(run, job), { key: (job) => `review_fold:${String((job.data as { repo?: unknown }).repo)}:${String((job.data as { unitKey?: unknown }).unitKey)}` }),
    [BACKFILL_KIND]: (run, job) => reviewsBackfill(run, job),
    [RUN_BACKFILL_KIND]: backfillRuns,
    [USAGE_BACKFILL_KIND]: (run) => backfillUsage(run),
  }),
  loops: ["time", "status", "metrics", "workspace_usage"],
  events: (service, team, types) => {
    const seen = noticed(service);
    if (team === undefined) return seen.clear();
    const catchUp = !seen.has(team) || types === undefined;
    seen.add(team);
    if (catchUp || [...types].some((type) => SPAN_EVENTS.has(type))) void project(service, team);
    if (catchUp || [...types].some((type) => METRIC_EVENTS.has(type))) void projectMetrics(service, team);
  },
};
