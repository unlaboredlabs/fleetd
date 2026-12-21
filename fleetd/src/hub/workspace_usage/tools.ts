// `workspace_usage`: Settings › Workspace › Usage, for the workspace's owners and admins only (anyone else is refused,
// as Workspace's other pages are). It folds what is new first, so the answer counts what just happened; the loop
// (loops.ts) keeps the rest folded, so that is little.
import type { Database } from "bun:sqlite";
import type { WorkspaceUsageOutput } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { Registry } from "../api/registry.ts";
import { dateText, localDate, zone } from "../metrics/zone.ts";
import { administrator } from "../people/tools.ts";
import { people } from "../people/store.ts";
import { tableVersion } from "../store/table_version.ts";
import { isoMs } from "../store/time.ts";
import { catchUp } from "./fold.ts";
import { KEY_FALLBACK_DAYS, readWithFacts, type Rollups, type Rows } from "./read.ts";

const DAY_MS = 86_400_000;
type CachedUsage = {
  sig: string;
  reviewSig: string;
  factSig: string;
  historySig: string;
  counts?: { history: Rows["facts"]; recent: Rows["facts"] };
  rollups?: Rollups;
  now: number;
  maxFactAt: number;
  maxMergeAt: number;
  maxSpanAt: number;
  oldestFallbackAt: number | undefined;
  out: WorkspaceUsageOutput;
};
const usageCache = new WeakMap<Hub, Map<string, CachedUsage>>();
const historyVersion = tableVersion("usage_history", ["metric_merges", "time_rollups", "time_spans"]);
const tracking = new WeakSet<Database>();

function factVersions(c: Database, cutoff: number) {
  if (!tracking.has(c)) {
    c.run(`CREATE TEMP TABLE IF NOT EXISTS usage_counts_version (id INTEGER PRIMARY KEY, cutoff INTEGER, token INTEGER, history INTEGER);
      INSERT OR IGNORE INTO usage_counts_version VALUES (1, 0, random(), random());
      CREATE TEMP TRIGGER IF NOT EXISTS usage_counts_insert BEFORE INSERT ON main.usage_facts BEGIN
        UPDATE usage_counts_version SET token = random(), history = CASE
          WHEN NEW.at_ms < cutoff OR NEW.kind = 'order' OR EXISTS (SELECT 1 FROM usage_facts WHERE kind = NEW.kind AND key = NEW.key)
          THEN random() ELSE history END;
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_counts_update AFTER UPDATE ON main.usage_facts BEGIN
        UPDATE usage_counts_version SET token = random(), history = random();
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_counts_delete AFTER DELETE ON main.usage_facts BEGIN
        UPDATE usage_counts_version SET token = random(), history = random();
      END;`);
    if (!c.inTransaction) tracking.add(c);
  }
  c.query("UPDATE temp.usage_counts_version SET cutoff = ?1, history = random() WHERE cutoff <> ?1").run(cutoff);
  return c.query<{ facts: string; history: string }, []>(
    `SELECT token || ':' || data_version AS facts, history || ':' || data_version AS history FROM temp.usage_counts_version, pragma_data_version`,
  ).get()!;
}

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
    while (catchUp(hub, "read")) await Bun.sleep(0);
    const c = hub.db.conn;
    const now = hub.clock.now();
    const tz = zone(input.tz);
    const days = input.days;
    const peopleList = people(hub).list(true);
    const bots = botNames(c);
    const stats = c
      .query<
        {
          mf: number;
          mm: number;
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
           (SELECT COALESCE(MAX(at_ms), -1) FROM usage_facts) AS mf,
           (SELECT COALESCE(MAX(merged_ms), -1) FROM metric_merges) AS mm,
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
    const cutoff = Math.floor(now / DAY_MS) * DAY_MS;
    const versions = factVersions(c, cutoff);
    const day = dateText(localDate(now, tz));
    const factSig = `${versions.facts}|${day}`;
    const historySig = `${versions.history}|${day}`;
    const reviewSig = `${historyVersion(c)}|${day}|${stats.pr}`;
    const sig = `${stats.fb}|${peopleSig}|${botsSig}`;
    const cacheKey = `${days}\u0000${tz}`;
    let map = usageCache.get(hub);
    const cached = map?.get(cacheKey);
    const fbCutoff = now - KEY_FALLBACK_DAYS * DAY_MS;
    const sameFacts = cached && cached.factSig === factSig && now >= cached.now && cached.maxFactAt < cached.now;
    const sameReview = cached && cached.reviewSig === reviewSig && now >= cached.now && cached.maxSpanAt < cached.now;
    if (
      sameFacts &&
      sameReview &&
      cached.sig === sig &&
      cached.maxMergeAt < cached.now &&
      (cached.oldestFallbackAt === undefined || cached.oldestFallbackAt >= fbCutoff)
    ) {
      return { ...cached.out, until: isoMs(now), now: { queued: stats.q, running: stats.run, waiting: stats.w } };
    }
    const reusable = cached?.historySig === historySig ? cached.counts : undefined;
    const { out, history, recent, rollups } = await readWithFacts(
      <T>(sql: string, params: (string | number)[]) => hub.db.read<T>(sql, params),
      { now, tz, days, people: peopleList, bots },
      {
        cutoff,
        history: reusable?.history,
        recent: sameFacts ? reusable?.recent : undefined,
        review: sameReview ? cached.out.review : undefined,
        rollups: sameReview && cached.historySig === historySig ? cached.rollups : undefined,
      },
    );
    if (!map) {
      map = new Map();
      usageCache.set(hub, map);
    }
    if (map.size >= 16) map.clear();
    const oldestFallbackAt = out.keyFallbacks?.reduce<number | undefined>((min, line) => {
      const t = Date.parse(line.at);
      return Number.isFinite(t) && (min === undefined || t < min) ? t : min;
    }, undefined);
    map.set(cacheKey, {
      sig, reviewSig, factSig, historySig,
      counts: history.length + recent.length <= 1_024 ? { history, recent } : undefined,
      rollups: rollups.fleetMs.length + rollups.botMs.length + rollups.personMs.length <= 1_024 ? rollups : undefined,
      now, maxFactAt: stats.mf, maxMergeAt: stats.mm, maxSpanAt: stats.ms, oldestFallbackAt, out,
    });
    return out;
  });
}
