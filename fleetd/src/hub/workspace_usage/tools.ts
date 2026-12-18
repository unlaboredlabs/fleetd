// `workspace_usage`: Settings › Workspace › Usage, for the workspace's owners and admins only (anyone else is refused,
// as Workspace's other pages are). It folds what is new first, so the answer counts what just happened; the loop
// (loops.ts) keeps the rest folded, so that is little.
import type { Database } from "bun:sqlite";
import type { WorkspaceUsageOutput } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { Registry } from "../api/registry.ts";
import { metricsVersion } from "../metrics/store.ts";
import { dateText, localDate, zone } from "../metrics/zone.ts";
import { administrator } from "../people/tools.ts";
import { people } from "../people/store.ts";
import { isoMs } from "../store/time.ts";
import { fold } from "./fold.ts";
import { KEY_FALLBACK_DAYS, read } from "./read.ts";

const DAY_MS = 86_400_000;
type CachedUsage = {
  sig: string;
  now: number;
  maxFactAt: number;
  maxMergeAt: number;
  maxSpanAt: number;
  oldestFallbackAt: number | undefined;
  out: WorkspaceUsageOutput;
};
const usageCache = new WeakMap<Hub, Map<string, CachedUsage>>();

/** Each bot's name by "<machine>/<project>", as the projects list reads it. */
export function botNames(c: Database): Map<string, string> {
  const rows = c
    .query<{ m: string; p: string; title: string | null }, []>(
      "SELECT machine_id AS m, project_id AS p, json_extract(data, '$.title') AS title FROM projects",
    )
    .all();
  return new Map(rows.map((r) => [`${r.m}/${r.p}`, r.title ?? r.p]));
}

export function register(tools: Registry): void {
  tools.add("workspace_usage", async (hub: Hub, caller, input) => {
    if (administrator(hub, caller) === undefined) {
      throw new ToolError(
        "forbidden",
        "Usage is for the workspace's owners and admins.",
        "Ask an owner or admin of the workspace: it is on the Workspace pages of the app's Settings.",
      );
    }
    // Whatever the loop hasn't folded yet (a year of history, the first time), a batch at a time between other work.
    while (hub.db.transaction((c) => fold(c))) await Bun.sleep(0);
    const now = hub.clock.now();
    const tz = zone(input.tz);
    const days = input.days;
    const c = hub.db.conn;
    const peopleList = people(hub).list(true);
    const bots = botNames(c);
    const stats = c
      .query<
        {
          f: string;
          mf: number;
          m: string;
          mm: number;
          r: string;
          s: string;
          ms: number;
          q: number;
          run: number;
          w: number;
          fb: number;
          pr: string;
        },
        []
      >(
        `SELECT
           (SELECT COUNT(*) || ',' || COALESCE(MAX(at_ms), 0) || ',' || COUNT(person_id) FROM usage_facts) AS f,
           (SELECT COALESCE(MAX(at_ms), -1) FROM usage_facts) AS mf,
           (SELECT COUNT(*) || ',' || COALESCE(MAX(merged_ms), 0) || ',' || COALESCE(SUM(requested_ms), 0) FROM metric_merges) AS m,
           (SELECT COALESCE(MAX(merged_ms), -1) FROM metric_merges) AS mm,
           (SELECT COUNT(*) || ',' || COALESCE(SUM(ms), 0) FROM time_rollups) AS r,
           (SELECT COUNT(*) || ',' || COALESCE(MAX(id), 0) || ',' || COALESCE(SUM(CASE WHEN end_ms IS NULL THEN 1 ELSE 0 END), 0)
              || ',' || COALESCE(SUM(end_ms), 0) FROM time_spans WHERE role = 'reviewer' AND kind = 1) AS s,
           (SELECT COALESCE(MAX(start_ms), -1) FROM time_spans WHERE role = 'reviewer' AND kind = 1) AS ms,
           (SELECT COUNT(*) FROM tasks WHERE state = 'queued') AS q,
           (SELECT COUNT(*) FROM tasks WHERE state = 'running') AS run,
           (SELECT COUNT(*) FROM requests WHERE state IN ('open', 'approved') AND state = 'open') AS w,
           (SELECT COALESCE(MAX(seq), 0) FROM events WHERE type = 'usage.key_fallback') AS fb,
           (SELECT COUNT(*) || ',' || COALESCE(GROUP_CONCAT(name || ':' || COALESCE(model, ''), ','), '') FROM profiles) AS pr`,
      )
      .get()!;
    const peopleSig = peopleList.map((p) => `${p.personId}:${p.name}:${p.role}:${p.removedAt ?? ""}`).join("|");
    const botsSig = [...bots.entries()].map(([k, v]) => `${k}:${v}`).join("|");
    const sig = `v${metricsVersion(c)}|${dateText(localDate(now, tz))}|${stats.f}|${stats.m}|${stats.r}|${stats.s}|${stats.q}|${stats.run}|${stats.w}|${stats.fb}|${stats.pr}|${peopleSig}|${botsSig}`;
    const cacheKey = `${days}\u0000${tz}`;
    let map = usageCache.get(hub);
    const cached = map?.get(cacheKey);
    const fbCutoff = now - KEY_FALLBACK_DAYS * DAY_MS;
    if (
      cached &&
      cached.sig === sig &&
      now >= cached.now &&
      cached.maxFactAt < cached.now &&
      cached.maxMergeAt < cached.now &&
      cached.maxSpanAt < cached.now &&
      (cached.oldestFallbackAt === undefined || cached.oldestFallbackAt >= fbCutoff)
    ) {
      return { ...cached.out, until: isoMs(now) };
    }
    const out = await read(<T>(sql: string, params: (string | number)[]) => hub.db.read<T>(sql, params), {
      now,
      tz,
      days,
      people: peopleList,
      bots,
    });
    if (!map) {
      map = new Map();
      usageCache.set(hub, map);
    }
    if (map.size >= 16) map.clear();
    const oldestFallbackAt = out.keyFallbacks?.reduce<number | undefined>((min, line) => {
      const t = Date.parse(line.at);
      return Number.isFinite(t) && (min === undefined || t < min) ? t : min;
    }, undefined);
    map.set(cacheKey, { sig, now, maxFactAt: stats.mf, maxMergeAt: stats.mm, maxSpanAt: stats.ms, oldestFallbackAt, out });
    return out;
  });
}
