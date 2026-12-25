// `workspace_usage`: Settings › Workspace › Usage, for the workspace's owners and admins. A member's own device gets
// their own counts alone (read.ts `ownUsage`), for "Your spending" on People; anyone else is refused. It folds what is
// new first, so the answer counts what just happened; the loop (loops.ts) keeps the rest folded, so that is little.
import type { Database } from "bun:sqlite";
import type { WorkspaceUsageInput, WorkspaceUsageOutput } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isHuman } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Registry } from "../api/registry.ts";
import { dateText, localDate, zone } from "../metrics/zone.ts";
import { administrator } from "../people/tools.ts";
import { connections } from "../connections/index.ts";
import { people } from "../people/store.ts";
import { isoMs } from "../store/time.ts";
import { catchUp } from "./fold.ts";
import { KEY_FALLBACK_DAYS, ownUsage, period, readWithFacts, type Rows, type WeekCache } from "./read.ts";
import type { TokenRow } from "./tokens.ts";

const DAY_MS = 86_400_000;
type CachedUsage = {
  day: string;
  sig: string;
  reviewSig: string;
  factSig: string;
  historySig: string;
  recentSig: string;
  endedKindHistSig: string;
  endedKindRecSig: string;
  mergesSig: string;
  ordersSig: string;
  rollupsSig: string;
  tokensSig: string;
  counts?: { history: Rows["facts"]; recent: Rows["facts"] };
  perDayHistory?: Rows["perDay"];
  perDayRecent?: Rows["perDay"];
  merges?: Rows["merges"];
  now: number;
  maxFactAt: number;
  maxMergeAt: number;
  maxSpanAt: number;
  oldestFallbackAt: number | undefined;
  out: WorkspaceUsageOutput;
};
type HubWeekCache = {
  dataVersion: number;
  orders: string;
  untracked: number;
  cutoff: number;
  cache: WeekCache;
};
type HubRollupCache = {
  fleet: Map<string, Rows["fleetMs"]>;
  bot: Map<string, Rows["botMs"]>;
  person: Map<string, Rows["personMs"]>;
};
type HubTokenCache = { sig: string; rows: Map<string, { rows: TokenRow[]; since: number | null; billedSince: number | null }> };
type HubFallbackCache = {
  fb: number;
  dataVersion: number;
  now: number;
  oldestAt: number | undefined;
  rows: NonNullable<Rows["keyFallbacks"]>;
};

const usageCache = new WeakMap<Hub, Map<string, CachedUsage>>();
const weekCaches = new WeakMap<Hub, HubWeekCache>();
const rollupCaches = new WeakMap<Hub, HubRollupCache>();
const tokenCaches = new WeakMap<Hub, HubTokenCache>();
const fallbackCaches = new WeakMap<Hub, HubFallbackCache>();
const tracking = new WeakSet<Database>();

function readVersions(c: Database, cutoff: number) {
  if (!tracking.has(c)) {
    c.run(`CREATE TEMP TABLE IF NOT EXISTS usage_counts_version (
        id INTEGER PRIMARY KEY,
        cutoff INTEGER,
        token INTEGER,
        history INTEGER,
        hist_tracked INTEGER,
        recent INTEGER,
        orders INTEGER,
        ended_kind_hist INTEGER,
        ended_kind_rec INTEGER
      );
      INSERT OR IGNORE INTO usage_counts_version VALUES (1, 0, 1, 1, 1, 1, 1, 1, 1);
      CREATE TEMP TABLE IF NOT EXISTS usage_other_version (
        id INTEGER PRIMARY KEY,
        merges INTEGER,
        r_fleet INTEGER,
        r_project INTEGER,
        r_order INTEGER,
        review_spans INTEGER
      );
      INSERT OR IGNORE INTO usage_other_version VALUES (1, 1, 1, 1, 1, 1);
      CREATE TEMP TABLE IF NOT EXISTS usage_dirty_weeks (week INTEGER PRIMARY KEY);
      CREATE TEMP TRIGGER IF NOT EXISTS usage_counts_insert BEFORE INSERT ON main.usage_facts BEGIN
        UPDATE usage_counts_version SET
          token = token + 1,
          history = CASE
            WHEN NEW.at_ms < cutoff OR NEW.kind = 'order' OR EXISTS (SELECT 1 FROM usage_facts WHERE kind = NEW.kind AND key = NEW.key)
            THEN history + 1 ELSE history END,
          hist_tracked = hist_tracked + (NEW.at_ms < cutoff OR NEW.kind = 'order'),
          recent = CASE WHEN NEW.at_ms >= cutoff OR NEW.kind = 'order' THEN recent + 1 ELSE recent END,
          orders = CASE WHEN NEW.kind = 'order' THEN orders + 1 ELSE orders END,
          ended_kind_hist = CASE
            WHEN (NEW.kind = 'order' OR NEW.kind = 'failed' OR NEW.kind = 'stopped') AND NEW.at_ms < cutoff
            THEN ended_kind_hist + 1 ELSE ended_kind_hist END,
          ended_kind_rec = CASE
            WHEN (NEW.kind = 'order' OR NEW.kind = 'failed' OR NEW.kind = 'stopped') AND NEW.at_ms >= cutoff
            THEN ended_kind_rec + 1 ELSE ended_kind_rec END;
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_dirty_insert BEFORE INSERT ON main.usage_facts
      WHEN NEW.at_ms < (SELECT cutoff FROM usage_counts_version WHERE id = 1) BEGIN
        INSERT OR IGNORE INTO usage_dirty_weeks SELECT at_ms / 604800000 FROM usage_facts WHERE kind = NEW.kind AND key = NEW.key;
        INSERT OR IGNORE INTO usage_dirty_weeks VALUES (NEW.at_ms / 604800000);
        UPDATE usage_counts_version SET recent = recent + 1, ended_kind_rec = ended_kind_rec + 1
        WHERE EXISTS (SELECT 1 FROM usage_facts WHERE kind = NEW.kind AND key = NEW.key);
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_counts_update AFTER UPDATE ON main.usage_facts BEGIN
        UPDATE usage_counts_version SET
          token = token + 1,
          history = CASE
            WHEN OLD.at_ms < cutoff OR NEW.at_ms < cutoff OR OLD.kind = 'order' OR NEW.kind = 'order'
            THEN history + 1 ELSE history END,
          hist_tracked = hist_tracked + (OLD.at_ms < cutoff OR NEW.at_ms < cutoff OR OLD.kind = 'order' OR NEW.kind = 'order'),
          recent = CASE
            WHEN OLD.at_ms >= cutoff OR NEW.at_ms >= cutoff OR OLD.kind = 'order' OR NEW.kind = 'order'
            THEN recent + 1 ELSE recent END,
          orders = CASE WHEN OLD.kind = 'order' OR NEW.kind = 'order' THEN orders + 1 ELSE orders END,
          ended_kind_hist = CASE
            WHEN ((OLD.kind = 'order' OR OLD.kind = 'failed' OR OLD.kind = 'stopped') AND OLD.at_ms < cutoff)
              OR ((NEW.kind = 'order' OR NEW.kind = 'failed' OR NEW.kind = 'stopped') AND NEW.at_ms < cutoff)
            THEN ended_kind_hist + 1 ELSE ended_kind_hist END,
          ended_kind_rec = CASE
            WHEN ((OLD.kind = 'order' OR OLD.kind = 'failed' OR OLD.kind = 'stopped') AND OLD.at_ms >= cutoff)
              OR ((NEW.kind = 'order' OR NEW.kind = 'failed' OR NEW.kind = 'stopped') AND NEW.at_ms >= cutoff)
            THEN ended_kind_rec + 1 ELSE ended_kind_rec END;
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_dirty_update AFTER UPDATE ON main.usage_facts
      WHEN OLD.at_ms < (SELECT cutoff FROM usage_counts_version WHERE id = 1)
        OR NEW.at_ms < (SELECT cutoff FROM usage_counts_version WHERE id = 1) BEGIN
        INSERT OR IGNORE INTO usage_dirty_weeks VALUES (OLD.at_ms / 604800000), (NEW.at_ms / 604800000);
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_counts_delete AFTER DELETE ON main.usage_facts BEGIN
        UPDATE usage_counts_version SET
          token = token + 1,
          history = CASE WHEN OLD.at_ms < cutoff OR OLD.kind = 'order' THEN history + 1 ELSE history END,
          hist_tracked = hist_tracked + (OLD.at_ms < cutoff OR OLD.kind = 'order'),
          recent = CASE WHEN OLD.at_ms >= cutoff OR OLD.kind = 'order' THEN recent + 1 ELSE recent END,
          orders = CASE WHEN OLD.kind = 'order' THEN orders + 1 ELSE orders END,
          ended_kind_hist = CASE
            WHEN (OLD.kind = 'order' OR OLD.kind = 'failed' OR OLD.kind = 'stopped') AND OLD.at_ms < cutoff
            THEN ended_kind_hist + 1 ELSE ended_kind_hist END,
          ended_kind_rec = CASE
            WHEN (OLD.kind = 'order' OR OLD.kind = 'failed' OR OLD.kind = 'stopped') AND OLD.at_ms >= cutoff
            THEN ended_kind_rec + 1 ELSE ended_kind_rec END;
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_dirty_delete AFTER DELETE ON main.usage_facts
      WHEN OLD.at_ms < (SELECT cutoff FROM usage_counts_version WHERE id = 1) BEGIN
        INSERT OR IGNORE INTO usage_dirty_weeks VALUES (OLD.at_ms / 604800000);
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_merges_ins AFTER INSERT ON main.metric_merges BEGIN
        UPDATE usage_other_version SET merges = merges + 1;
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_merges_upd AFTER UPDATE ON main.metric_merges BEGIN
        UPDATE usage_other_version SET merges = merges + 1;
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_merges_del AFTER DELETE ON main.metric_merges BEGIN
        UPDATE usage_other_version SET merges = merges + 1;
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_rollups_ins AFTER INSERT ON main.time_rollups
      WHEN (NEW.cat = 0 OR NEW.cat = 1 OR NEW.cat = 2)
        AND NEW.kind <> 1 AND NEW.kind <> 20 AND NEW.kind <> 21 AND NEW.kind <> 25
        AND (NEW.scope = 'fleet' OR NEW.scope = 'project' OR NEW.scope = 'order') BEGIN
        UPDATE usage_other_version SET
          r_fleet = r_fleet + (NEW.scope = 'fleet'),
          r_project = r_project + (NEW.scope = 'project'),
          r_order = r_order + (NEW.scope = 'order');
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_rollups_upd AFTER UPDATE ON main.time_rollups
      WHEN ((OLD.cat = 0 OR OLD.cat = 1 OR OLD.cat = 2) AND OLD.kind <> 1 AND OLD.kind <> 20 AND OLD.kind <> 21 AND OLD.kind <> 25
            AND (OLD.scope = 'fleet' OR OLD.scope = 'project' OR OLD.scope = 'order'))
        OR ((NEW.cat = 0 OR NEW.cat = 1 OR NEW.cat = 2) AND NEW.kind <> 1 AND NEW.kind <> 20 AND NEW.kind <> 21 AND NEW.kind <> 25
            AND (NEW.scope = 'fleet' OR NEW.scope = 'project' OR NEW.scope = 'order')) BEGIN
        UPDATE usage_other_version SET
          r_fleet = r_fleet + (OLD.scope = 'fleet' OR NEW.scope = 'fleet'),
          r_project = r_project + (OLD.scope = 'project' OR NEW.scope = 'project'),
          r_order = r_order + (OLD.scope = 'order' OR NEW.scope = 'order');
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_rollups_del AFTER DELETE ON main.time_rollups
      WHEN (OLD.cat = 0 OR OLD.cat = 1 OR OLD.cat = 2)
        AND OLD.kind <> 1 AND OLD.kind <> 20 AND OLD.kind <> 21 AND OLD.kind <> 25
        AND (OLD.scope = 'fleet' OR OLD.scope = 'project' OR OLD.scope = 'order') BEGIN
        UPDATE usage_other_version SET
          r_fleet = r_fleet + (OLD.scope = 'fleet'),
          r_project = r_project + (OLD.scope = 'project'),
          r_order = r_order + (OLD.scope = 'order');
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_review_spans_ins AFTER INSERT ON main.time_spans
      WHEN NEW.role = 'reviewer' AND NEW.kind = 1 BEGIN
        UPDATE usage_other_version SET review_spans = review_spans + 1;
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_review_spans_upd AFTER UPDATE ON main.time_spans
      WHEN (OLD.role = 'reviewer' AND OLD.kind = 1) OR (NEW.role = 'reviewer' AND NEW.kind = 1) BEGIN
        UPDATE usage_other_version SET review_spans = review_spans + 1;
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS usage_review_spans_del AFTER DELETE ON main.time_spans
      WHEN OLD.role = 'reviewer' AND OLD.kind = 1 BEGIN
        UPDATE usage_other_version SET review_spans = review_spans + 1;
      END;`);
    if (!c.inTransaction) tracking.add(c);
  }
  c.query(
    `UPDATE temp.usage_counts_version
     SET cutoff = ?1, history = history + 1, hist_tracked = hist_tracked + 1,
         recent = recent + 1, ended_kind_hist = ended_kind_hist + 1, ended_kind_rec = ended_kind_rec + 1
     WHERE cutoff <> ?1`,
  ).run(cutoff);
  return c
    .query<
      {
        dv: number;
        token: number;
        history: number;
        histTracked: number;
        recent: number;
        orders: number;
        endedKindHist: number;
        endedKindRec: number;
        merges: number;
        rFleet: number;
        rProject: number;
        rOrder: number;
        reviewSpans: number;
      },
      []
    >(
      `SELECT p.data_version AS dv, c.token, c.history, c.hist_tracked AS histTracked, c.recent, c.orders,
              c.ended_kind_hist AS endedKindHist, c.ended_kind_rec AS endedKindRec,
              o.merges, o.r_fleet AS rFleet, o.r_project AS rProject, o.r_order AS rOrder, o.review_spans AS reviewSpans
       FROM temp.usage_counts_version c, temp.usage_other_version o, pragma_data_version p`,
    )
    .get()!;
}

function getWeekCache(hub: Hub, c: Database, dataVersion: number, ordersSig: string, untracked: number, cutoff: number): WeekCache {
  let entry = weekCaches.get(hub);
  if (!entry || entry.dataVersion !== dataVersion || entry.orders !== ordersSig || entry.untracked !== untracked || cutoff < entry.cutoff) {
    c.run("DELETE FROM temp.usage_dirty_weeks");
    entry = {
      dataVersion,
      orders: ordersSig,
      untracked,
      cutoff,
      cache: { curWeeks: new Map(), prevWeeks: new Map(), curSlivers: new Map(), prevSlivers: new Map() },
    };
    weekCaches.set(hub, entry);
    return entry.cache;
  }
  entry.cutoff = cutoff;
  const dirty = c.query<{ week: number }, []>("SELECT week FROM temp.usage_dirty_weeks").all();
  if (dirty.length > 0) {
    c.run("DELETE FROM temp.usage_dirty_weeks");
    const dirtySet = new Set<number>();
    for (const { week } of dirty) {
      dirtySet.add(week);
      entry.cache.curWeeks.delete(week);
      entry.cache.prevWeeks.delete(week);
    }
    for (const [k, s] of entry.cache.curSlivers) if (dirtySet.has(s.week)) entry.cache.curSlivers.delete(k);
    for (const [k, s] of entry.cache.prevSlivers) if (dirtySet.has(s.week)) entry.cache.prevSlivers.delete(k);
  }
  return entry.cache;
}

function getRollupCache(hub: Hub): HubRollupCache {
  let rc = rollupCaches.get(hub);
  if (!rc) {
    rc = { fleet: new Map(), bot: new Map(), person: new Map() };
    rollupCaches.set(hub, rc);
  }
  return rc;
}

const dayRange = (list: readonly number[]): [number, number] => (list.length === 0 ? [1, 0] : [list[0]!, list[list.length - 1]!]);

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
    if (administrator(hub, caller) !== undefined) return whole(hub, input);
    const member = isHuman(caller) ? caller.person?.personId : undefined;
    if (member === undefined) {
      throw new ToolError(
        "forbidden",
        "Usage is for the workspace's owners and admins.",
        "Ask an owner or admin of the workspace: it is on the Workspace pages of the app's Settings.",
      );
    }
    return ownUsage(await whole(hub, input), member);
  });
}

/** The whole workspace's usage, everyone's counts in it: `register` says who may read how much of it. */
async function whole(hub: Hub, input: WorkspaceUsageInput): Promise<WorkspaceUsageOutput> {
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
        tk: number;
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
         (SELECT COALESCE(MAX(n), 0) FROM usage_cursors WHERE source = 'tokens') AS tk,
         (SELECT COUNT(*) || ',' || COALESCE(GROUP_CONCAT(name || ':' || COALESCE(model, ''), ','), '') FROM profiles)
           || (SELECT COALESCE(GROUP_CONCAT(id || name || tested_at), '') FROM ai_connections) AS pr`,
    )
    .get()!;
  const peopleSig = peopleList.map((p) => `${p.personId}:${p.name}:${p.role}:${p.removedAt ?? ""}`).join("|");
  const botsSig = [...bots.entries()].map(([k, v]) => `${k}:${v}`).join("|");
  const cutoff = Math.floor(now / DAY_MS) * DAY_MS;
  const v = readVersions(c, cutoff);
  const untracked = v.history - v.histTracked;
  const day = dateText(localDate(now, tz));
  const factSig = `${v.token}:${v.dv}`;
  const historySig = `${v.history}:${v.dv}`;
  const recentSig = `${v.recent}:${untracked}:${v.dv}`;
  const ordersSig = `${v.orders}:${v.dv}`;
  const endedKindHistSig = `${v.endedKindHist}:${untracked}:${v.dv}`;
  const endedKindRecSig = `${v.endedKindRec}:${untracked}:${v.dv}`;
  const mergesSig = `${v.merges}:${v.dv}`;
  const rFleetSig = `${v.rFleet}:${v.dv}`;
  const rProjectSig = `${v.rProject}:${v.dv}`;
  const rOrderSig = `${v.rOrder}:${v.dv}`;
  const rollupsSig = `${rFleetSig}|${rProjectSig}|${rOrderSig}|${ordersSig}`;
  const reviewSig = `${v.reviewSpans}:${v.dv}|${stats.pr}`;
  // The fold counts each run it adds up, on whichever connection.
  const tokensSig = String(stats.tk);
  const sig = `${stats.fb}|${peopleSig}|${botsSig}`;
  const cacheKey = `${days}\u0000${tz}`;
  let map = usageCache.get(hub);
  const cached = map?.get(cacheKey);
  const fbCutoff = now - KEY_FALLBACK_DAYS * DAY_MS;
  const sameDay = cached !== undefined && cached.day === day;
  const sameFacts = sameDay && cached.factSig === factSig && now >= cached.now && cached.maxFactAt < cached.now;
  const sameHistory = sameDay && cached.historySig === historySig;
  const sameRecent = sameDay && cached.recentSig === recentSig && now >= cached.now && cached.maxFactAt < cached.now;
  const samePerDayHistory = sameDay && cached.endedKindHistSig === endedKindHistSig;
  const samePerDayRecent = sameDay && cached.endedKindRecSig === endedKindRecSig && now >= cached.now && cached.maxFactAt < cached.now;
  const sameMerges = sameDay && cached.mergesSig === mergesSig && cached.ordersSig === ordersSig && now >= cached.now && cached.maxMergeAt < cached.now;
  const sameReview = sameDay && cached.reviewSig === reviewSig && now >= cached.now && cached.maxSpanAt < cached.now;
  const sameRollups = sameDay && cached.rollupsSig === rollupsSig;
  if (
    sameFacts &&
    sameMerges &&
    sameReview &&
    sameRollups &&
    cached.tokensSig === tokensSig &&
    cached.sig === sig &&
    (cached.oldestFallbackAt === undefined || cached.oldestFallbackAt >= fbCutoff)
  ) {
    return { ...cached.out, until: isoMs(now), now: { queued: stats.q, running: stats.run, waiting: stats.w } };
  }
  const frame = period({ now, tz, days });
  const weekCache = getWeekCache(hub, c, v.dv, ordersSig, untracked, cutoff);
  const rc = getRollupCache(hub);
  const [allMin, allMax] = dayRange(frame.allDays);
  const [perMin, perMax] = dayRange(frame.periodDays);
  const fleetKey = `${rFleetSig}|${allMin}:${allMax}`;
  const botKey = `${rProjectSig}|${perMin}:${perMax}`;
  const personKey = `${rOrderSig}|${ordersSig}|${perMin}:${perMax}`;
  const cachedFleetMs = rc.fleet.get(fleetKey);
  const cachedBotMs = rc.bot.get(botKey);
  const cachedPersonMs = rc.person.get(personKey);
  let tc = tokenCaches.get(hub);
  if (tc?.sig !== tokensSig) tokenCaches.set(hub, (tc = { sig: tokensSig, rows: new Map() }));
  const tokensKey = `${frame.prevSince}:${frame.since}:${frame.end}`;
  const fc = fallbackCaches.get(hub);
  const cachedFallbacks =
    fc && fc.fb === stats.fb && fc.dataVersion === v.dv && now >= fc.now && (fc.oldestAt === undefined || fc.oldestAt >= fbCutoff)
      ? fc.rows
      : undefined;
  const { out, tokens, history, recent, rollups, perDayHistory, perDayRecent, merges, keyFallbacks } = await readWithFacts(
    <T>(sql: string, params: (string | number)[]) => hub.db.read<T>(sql, params),
    { now, tz, days, people: peopleList, bots, endpointModel: (model) => connections(hub).usageOf(model) },
    {
      cutoff,
      frame,
      weekCache,
      history: sameHistory ? cached.counts?.history : undefined,
      recent: sameRecent ? cached.counts?.recent : undefined,
      perDayHistory: samePerDayHistory ? cached.perDayHistory : undefined,
      perDayRecent: samePerDayRecent ? cached.perDayRecent : undefined,
      merges: sameMerges ? cached.merges : undefined,
      keyFallbacks: cachedFallbacks,
      now: [{ queued: stats.q, running: stats.run, waiting: stats.w }],
      review: sameReview ? cached.out.review : undefined,
      rollups: { fleetMs: cachedFleetMs, botMs: cachedBotMs, personMs: cachedPersonMs },
      tokens: tc.rows.get(tokensKey),
    },
  );
  if (tokens.rows.length <= 50_000) {
    if (tc.rows.size >= 8) tc.rows.clear();
    tc.rows.set(tokensKey, tokens);
  }
  if (!cachedFleetMs && rollups.fleetMs.length <= 1_024) {
    if (rc.fleet.size >= 16) rc.fleet.clear();
    rc.fleet.set(fleetKey, rollups.fleetMs);
  }
  if (!cachedBotMs && rollups.botMs.length <= 1_024) {
    if (rc.bot.size >= 16) rc.bot.clear();
    rc.bot.set(botKey, rollups.botMs);
  }
  if (!cachedPersonMs && rollups.personMs.length <= 1_024) {
    if (rc.person.size >= 16) rc.person.clear();
    rc.person.set(personKey, rollups.personMs);
  }
  const oldestFallbackAt = out.keyFallbacks?.reduce<number | undefined>((min, line) => {
    const t = Date.parse(line.at);
    return Number.isFinite(t) && (min === undefined || t < min) ? t : min;
  }, undefined);
  if (!cachedFallbacks) {
    fallbackCaches.set(hub, { fb: stats.fb, dataVersion: v.dv, now, oldestAt: oldestFallbackAt, rows: keyFallbacks });
  }
  if (!map) {
    map = new Map();
    usageCache.set(hub, map);
  }
  if (map.size >= 16) map.clear();
  map.set(cacheKey, {
    day,
    sig,
    reviewSig,
    factSig,
    historySig,
    recentSig,
    endedKindHistSig,
    endedKindRecSig,
    mergesSig,
    ordersSig,
    rollupsSig,
    tokensSig,
    counts: history.length + recent.length <= 1_024 ? { history, recent } : undefined,
    perDayHistory: perDayHistory.length <= 50_000 ? perDayHistory : undefined,
    perDayRecent: perDayRecent.length <= 50_000 ? perDayRecent : undefined,
    merges: merges.length <= 50_000 ? merges : undefined,
    now,
    maxFactAt: stats.mf,
    maxMergeAt: stats.mm,
    maxSpanAt: stats.ms,
    oldestFallbackAt,
    out,
  });
  return out;
}
