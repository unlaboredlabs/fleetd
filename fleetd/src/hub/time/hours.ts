// Hourly digests of the spans (digest.ts), so a Time breakdown over a month reads a few thousand digests where it read
// every span (three seconds and more for 200k spans). An hour's digests are built from its spans in one snapshot, on
// a read worker (upkeep.ts), and stay exact without being built on each write: a read takes beside them, live, every
// span written into the hour since (ids past `upto`), the spans the build left out (`live`), and the hours no build
// covers yet, such as the edges of the period. A change to spans already digested (`resetHours`) unbuilds the hour.
import type { Database } from "bun:sqlite";
import { addDigest, addWire, decodeWire, digestOf, type Digest, emptyDigest, encode, fold, inSeq, type Seq, seqOf } from "./digest.ts";
import { kindCode } from "./kinds.ts";
import { dur, type Row } from "./model.ts";
import { DAY, type Filter, HOUR, readLiveDigestSpans, readMeta, retentionDays, spansRevision } from "./store.ts";

/** Every span of the read: an hour or a period's edge holds a few thousand. */
const ALL = 10_000_000;

/** An hour's build: its digests, and what a read takes live beside them. */
export type Built = {
  hour: number;
  /** `time_hours.version` and `reset` in the snapshot. */
  version: number;
  reset: number;
  /** The newest span id in the snapshot. */
  upto: number;
  /** Spans of the hour left out: open, or ending before they start. */
  live: number[];
  minStart: number | null;
  maxStart: number | null;
  digests: [machine: string, project: string, role: string, data: string][];
};

/** The digest of every role. */
export const ANY_ROLE = "*";

/** Builds hour `hour`'s digests from one snapshot of its spans. */
export function buildHour(c: Database, hour: number): Built {
  return c.transaction(() => {
    const h = c.query<{ version: number; reset: number }, [number]>("SELECT version, reset FROM time_hours WHERE hour = ?1").get(hour);
    const upto = c.query<{ m: number }, []>("SELECT COALESCE(MAX(id), 0) AS m FROM time_spans").get()?.m ?? 0;
    const got = readMeta(c, { sinceMs: Number.MIN_SAFE_INTEGER, untilMs: (hour + 1) * HOUR, startFrom: hour * HOUR }, ALL);
    const groups = new Map<string, Row[]>();
    const into = (key: string, r: Row) => {
      const list = groups.get(key);
      if (list) list.push(r);
      else groups.set(key, [r]);
    };
    const live: number[] = [];
    let minStart: number | null = null;
    let maxStart: number | null = null;
    for (const [r, m] of got) {
      minStart = minStart === null ? r.startMs : Math.min(minStart, r.startMs);
      maxStart = maxStart === null ? r.startMs : Math.max(maxStart, r.startMs);
      // An open span's time grows until it closes, and one that ends before it starts counts or not by the period.
      if (m.open || r.endMs < r.startMs) {
        live.push(r.id);
        continue;
      }
      const where = `${r.machineId ?? ""}\u0000${r.projectId ?? ""}`;
      into(`${where}\u0000${ANY_ROLE}`, r);
      if (r.role !== undefined) into(`${where}\u0000${r.role}`, r);
    }
    const digests = [...groups].map(([key, rows]): Built["digests"][number] => {
      const [machine, project, role] = key.split("\u0000") as [string, string, string];
      return [machine, project, role, encode(digestOf(rows))];
    });
    return { hour, version: h?.version ?? 0, reset: h?.reset ?? 0, upto, live, minStart, maxStart, digests };
  })();
}

/** Stores a build, unless its hour was reset or pruned since its snapshot; true when stored. */
export function saveHour(c: Database, b: Built, nowMs: number): boolean {
  if (b.hour < Math.floor((nowMs - retentionDays(c) * DAY) / HOUR)) return false;
  const reset = c.query<{ reset: number }, [number]>("SELECT reset FROM time_hours WHERE hour = ?1").get(b.hour)?.reset ?? 0;
  if (reset !== b.reset) return false;
  c.query("DELETE FROM time_digests WHERE hour = ?1").run(b.hour);
  const put = c.query("INSERT INTO time_digests (hour, machine_id, project_id, role, data) VALUES (?1, ?2, ?3, ?4, ?5)");
  for (const [m, p, role, data] of b.digests) put.run(b.hour, m, p, role, data);
  c.query(
    `INSERT INTO time_hours (hour, version, reset, built_version, built_ms, upto, live, min_start, max_start)
     VALUES (?1, ?2, ?3, ?2, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(hour) DO UPDATE SET built_version = excluded.built_version, built_ms = excluded.built_ms,
       upto = excluded.upto, live = excluded.live, min_start = excluded.min_start, max_start = excluded.max_start`,
  ).run(b.hour, b.version, b.reset, nowMs, b.upto, JSON.stringify(b.live), b.minStart, b.maxStart);
  return true;
}

/** Hours a digest read takes span by span at most; past that it is history not built yet (upkeep.ts). */
const UNBUILT_MAX = 24;

/**
 * Whether `[since, until)` is built but for UNBUILT_MAX hours, those past retention not counted (they hold no spans).
 * Until it is, as on a hub's first start, a read takes the spans as before: at most reads.ts MAX_ROWS of them.
 */
export function built(c: Database, since: number, until: number, nowMs: number): boolean {
  const from = Math.max(Math.floor(since / HOUR), Math.floor((nowMs - retentionDays(c) * DAY) / HOUR));
  const to = Math.floor((until - 1) / HOUR);
  if (to < from) return true;
  const n =
    c
      .query<{ n: number }, [number, number]>("SELECT COUNT(*) AS n FROM time_hours WHERE hour >= ?1 AND hour <= ?2 AND built_version IS NOT NULL")
      .get(from, to)?.n ?? 0;
  return to - from + 1 - n <= UNBUILT_MAX;
}

/** Which digests and spans a read takes: a machine, a project, a role (`ANY_ROLE` for all), and what it may read. */
export type Selection = {
  machineId?: string;
  projectId?: string;
  role: string;
  /** The same spans as a span read: the scope's and role's clauses of `Filter`. */
  filter: Pick<Filter, "machineId" | "project" | "lead" | "role">;
  /** Whether the key may read a project's spans; digests are kept per project. */
  mayRead: (machineId: string | undefined, projectId: string | undefined) => boolean;
  /** Stable cache key for `(caller, scope, role)`; omit when `mayRead` has unkeyed dynamic state. */
  cacheKey?: string;
};

export type DigestMode = "breakdown" | "insights" | "totals";

/** A period's spans, digested: the sums and rows, and each thread's commands folded over the period. */
export type Merged = { d: Digest; seqs: Map<string, Seq>; edits?: Map<string, number[]> };

type HourRow = { hour: number; version: number; reset: number; built_version: number; upto: number; live: string; min_start: number | null; max_start: number | null };

/** Whether every span the hour's digests hold starts inside `[since, until)`. */
const inside = (h: HourRow, since: number, until: number) =>
  h.min_start === null || h.max_start === null
    ? true
    : (h.hour * HOUR >= since || h.min_start >= since) && ((h.hour + 1) * HOUR <= until || h.max_start < until);

type SeqPart = { seq: Seq; machines: Set<string>; parts: number };
type InteriorEntry = { d: Digest; folded: Map<string, Seq>; edits?: Map<string, number[]> };
type LiveHourEntry = { d: Digest; seqs: Map<string, Seq>; machines: Map<string, Set<string>>; edits?: Map<string, number[]> };

const interiorCaches = new WeakMap<Database, Map<string, InteriorEntry>>();
const liveHourCaches = new WeakMap<Database, { rev: string; entries: Map<string, LiveHourEntry> }>();

function pushEdit(edits: Map<string, number[]>, thread: string, startMs: number): void {
  let list = edits.get(thread);
  if (!list) edits.set(thread, (list = []));
  list.push(startMs);
}

function mergeEdits(into: Map<string, number[]>, from: Map<string, number[]>, since?: number, until?: number): void {
  for (const [thread, list] of from) {
    let dst = into.get(thread);
    if (since === undefined || until === undefined) {
      if (!dst) into.set(thread, list.slice());
      else for (let i = 0; i < list.length; i++) dst.push(list[i] as number);
    } else {
      for (let i = 0; i < list.length; i++) {
        const ms = list[i] as number;
        if (ms >= since && ms < until) {
          if (!dst) into.set(thread, (dst = []));
          dst.push(ms);
        }
      }
    }
  }
}

function insightsDigestOf(rows: Row[]): { d: Digest; edits: Map<string, number[]> } {
  const d = emptyDigest();
  const edits = new Map<string, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Row;
    if ((r.kind === "tool.bash" || r.kind === "git") && r.labelId !== undefined) {
      const v = d.labels.get(r.labelId);
      if (v) {
        v[0] += 1;
        v[1] += dur(r);
      } else d.labels.set(r.labelId, [1, dur(r)]);
    } else if (r.kind === "tool.edit" && r.threadId !== undefined) {
      pushEdit(edits, r.threadId, r.startMs);
    }
  }
  return { d, edits };
}

function totalsDigestOf(rows: Row[]): Digest {
  const d = emptyDigest();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Row;
    const code = kindCode(r.kind);
    const v = d.kinds.get(code);
    if (v) {
      v[0] += r.exclMs;
      v[1] += 1;
    } else d.kinds.set(code, [r.exclMs, 1]);
  }
  return d;
}

function resolveSeqs(
  c: Database,
  pick: Selection,
  base: Filter,
  since: number,
  until: number,
  seqs: Map<string, Map<number, SeqPart>>,
): Map<string, Seq> {
  const folded = new Map<string, Seq>();
  for (const [t, byH] of seqs) {
    let acc: Seq | undefined;
    const sortedHours = byH.size === 1 ? [...byH.keys()] : [...byH.keys()].sort((a, b) => a - b);
    for (let i = 0; i < sortedHours.length; i++) {
      const h = sortedHours[i] as number;
      const at = byH.get(h) as SeqPart;
      let s = at.seq;
      if (at.parts > 1) {
        const rows: Row[] = [];
        const span = { ...base, startFrom: Math.max(since, h * HOUR), startBefore: Math.min(until, (h + 1) * HOUR), kinds: ["tool.bash", "git", "tool.edit"] } satisfies Filter;
        for (const m of at.machines) {
          for (const [r] of readMeta(c, m === "" ? { ...span, threadId: t } : { ...span, thread: [m, t] }, ALL)) {
            if (r.threadId === t && inSeq(r) && pick.mayRead(r.machineId, r.projectId)) rows.push(r);
          }
        }
        s = seqOf(rows);
      }
      acc = acc === undefined ? s : fold(acc, s);
    }
    if (acc) folded.set(t, acc);
  }
  return folded;
}

function addSeqPart(seqs: Map<string, Map<number, SeqPart>>, hour: number, thread: string, s: Seq, machine: string): void {
  let byHour = seqs.get(thread);
  if (!byHour) seqs.set(thread, (byHour = new Map()));
  const at = byHour.get(hour);
  if (at) {
    at.parts += 1;
    at.machines.add(machine);
  } else byHour.set(hour, { seq: s, machines: new Set([machine]), parts: 1 });
}

function queryDigestRows(c: Database, pick: Selection, fromHour: number, toHour: number) {
  let sql = "SELECT hour, machine_id, project_id, data FROM time_digests WHERE hour >= ?1 AND hour <= ?2 AND role = ?3";
  const args: (string | number)[] = [fromHour, toHour, pick.role];
  if (pick.machineId !== undefined) {
    sql += " AND machine_id = ?4";
    args.push(pick.machineId);
    if (pick.projectId !== undefined) {
      sql += " AND project_id = ?5";
      args.push(pick.projectId);
    }
  }
  return c.query<{ hour: number; machine_id: string; project_id: string; data: string }, (string | number)[]>(sql).all(...args);
}

/**
 * Every span `pick` takes that starts in `[since, until)`, digested: built hours from their digests and the rest from
 * spans. Kinds of spans that start in `skip` (whole UTC days the caller reads from the daily roll-ups) are left out.
 */
export function digestRead(
  c: Database,
  pick: Selection,
  since: number,
  until: number,
  skip?: [number, number],
  mode: DigestMode = "breakdown",
  period?: [number, number],
): Merged {
  const insightsOnly = mode === "insights";
  const totalsOnly = mode === "totals";
  const breakdownMode = mode === "breakdown";
  const rowFilter = totalsOnly ? ("none" as const) : insightsOnly ? ("editsOnly" as const) : ("nonEdits" as const);
  const liveMode = totalsOnly ? "totals" : insightsOnly ? "insights" : "full";
  const h0 = Math.floor(since / HOUR);
  const h1 = Math.floor((until - 1) / HOUR);
  if (until <= since) return { d: emptyDigest(), seqs: new Map(), ...(insightsOnly ? { edits: new Map() } : {}) };
  const skipped = (ms: number) => skip !== undefined && ms >= skip[0] && ms < skip[1];
  const hourRows = c
    .query<HourRow, [number, number]>(
      `SELECT hour, version, reset, built_version, upto, live, min_start, max_start FROM time_hours
       WHERE hour >= ?1 AND hour <= ?2 AND built_version IS NOT NULL ORDER BY hour`,
    )
    .all(h0, h1);
  const hours = new Map<number, HourRow>();
  for (let i = 0; i < hourRows.length; i++) {
    const h = hourRows[i] as HourRow;
    if (inside(h, since, until)) hours.set(h.hour, h);
  }

  // Detect a contiguous block of clean built interior hours (strictly between h0 and h1, no dirty/live tail)
  // so shifted ranges and companion calls reuse their merged digest and folded sequences directly.
  const canCache = pick.cacheKey !== undefined && !c.inTransaction;
  let interiorStart = -1;
  let interiorEnd = -1;
  let interiorSet: Set<number> | undefined;
  let interiorHash = 2166136261;
  let interiorCount = 0;
  if (canCache && h1 - h0 >= 2) {
    let clean = true;
    for (let h = h0 + 1; h <= h1 - 1; h++) {
      const hr = hours.get(h);
      if (!hr) {
        clean = false;
        break;
      }
      if (hr.version !== hr.built_version || hr.live !== "[]") {
        clean = false;
        break;
      }
      interiorHash = Math.imul(interiorHash ^ hr.hour, 16777619);
      interiorHash = Math.imul(interiorHash ^ hr.built_version, 16777619);
      interiorHash = Math.imul(interiorHash ^ hr.reset, 16777619);
      interiorCount += 1;
    }
    if (clean && interiorCount > 0) {
      interiorStart = h0 + 1;
      interiorEnd = h1 - 1;
      interiorSet = new Set<number>();
      for (let h = interiorStart; h <= interiorEnd; h++) interiorSet.add(h);
    }
  }

  const base = { ...pick.filter, sinceMs: period ? period[0] : since, untilMs: period ? period[1] : until };
  let interiorEntry: InteriorEntry | undefined;
  if (interiorSet) {
    const skipKey = skip ? `${skip[0]}:${skip[1]}` : "";
    const cacheKey = `${pick.cacheKey}|${mode}|${skipKey}|${interiorStart}:${interiorEnd}:${interiorCount}:${interiorHash >>> 0}`;
    let cache = interiorCaches.get(c);
    interiorEntry = cache?.get(cacheKey);
    if (!interiorEntry) {
      const intD = emptyDigest();
      const intSeqs = new Map<string, Map<number, SeqPart>>();
      const intEdits = insightsOnly ? new Map<string, number[]>() : undefined;
      for (const row of queryDigestRows(c, pick, interiorStart, interiorEnd)) {
        if (!pick.mayRead(row.machine_id || undefined, row.project_id || undefined)) continue;
        const w = decodeWire(row.data);
        addWire(intD, w, !insightsOnly && !skipped(row.hour * HOUR), {
          profiles: breakdownMode,
          labels: !totalsOnly,
          rows: rowFilter,
          onEdit: intEdits ? (t, ms) => pushEdit(intEdits, t, ms) : undefined,
          onSeq: breakdownMode ? (t, s) => addSeqPart(intSeqs, row.hour, t, s, row.machine_id) : undefined,
        });
      }
      if (intD.rows.length > 1) intD.rows.sort((a, b) => a.id - b.id);
      if (intEdits) {
        for (const list of intEdits.values()) if (list.length > 1) list.sort((a, b) => a - b);
      }
      const folded = breakdownMode ? resolveSeqs(c, pick, base, interiorStart * HOUR, (interiorEnd + 1) * HOUR, intSeqs) : new Map<string, Seq>();
      interiorEntry = { d: intD, folded, ...(intEdits ? { edits: intEdits } : {}) };
      if (!cache) interiorCaches.set(c, (cache = new Map()));
      if (cache.size >= 16) cache.clear();
      cache.set(cacheKey, interiorEntry);
    }
  }

  const d = emptyDigest();
  let edits: Map<string, number[]> | undefined;
  let sharedEdits = false;
  const ensureMutableEdits = () => {
    if (!edits) edits = new Map();
    else if (sharedEdits) {
      const copy = new Map<string, number[]>();
      for (const [t, list] of edits) copy.set(t, list.slice());
      edits = copy;
      sharedEdits = false;
    }
    return edits;
  };
  if (interiorEntry) {
    addDigest(d, interiorEntry.d, !insightsOnly, { profiles: breakdownMode, labels: !totalsOnly, rows: rowFilter });
    if (insightsOnly && interiorEntry.edits) {
      edits = interiorEntry.edits;
      sharedEdits = true;
    }
  }

  const seqs = new Map<string, Map<number, SeqPart>>();
  const addSeqs = (hour: number, from: Map<string, Seq>, machine: (t: string) => Iterable<string>) => {
    for (const [t, s] of from) {
      let byHour = seqs.get(t);
      if (!byHour) seqs.set(t, (byHour = new Map()));
      const at = byHour.get(hour);
      if (at) {
        at.parts += 1;
        for (const m of machine(t)) at.machines.add(m);
      } else byHour.set(hour, { seq: s, machines: new Set(machine(t)), parts: 1 });
    }
  };

  const wireOpts = (hour: number, machineId: string) => ({
    profiles: breakdownMode,
    labels: !totalsOnly,
    rows: rowFilter,
    onEdit: insightsOnly
      ? (t: string, ms: number) => {
          if (ms >= since && ms < until) pushEdit(ensureMutableEdits(), t, ms);
        }
      : undefined,
    onSeq: breakdownMode ? (t: string, s: Seq) => addSeqPart(seqs, hour, t, s, machineId) : undefined,
  });

  // Built hours not covered by the cached interior block.
  if (!interiorSet) {
    if (hours.size > 0) {
      for (const row of queryDigestRows(c, pick, h0, h1)) {
        if (!hours.has(row.hour)) continue;
        if (!pick.mayRead(row.machine_id || undefined, row.project_id || undefined)) continue;
        addWire(d, decodeWire(row.data), !insightsOnly && !skipped(row.hour * HOUR), wireOpts(row.hour, row.machine_id));
      }
    }
  } else {
    for (const edgeH of [h0, h1]) {
      if (!hours.has(edgeH)) continue;
      for (const row of queryDigestRows(c, pick, edgeH, edgeH)) {
        if (!pick.mayRead(row.machine_id || undefined, row.project_id || undefined)) continue;
        addWire(d, decodeWire(row.data), !insightsOnly && !skipped(row.hour * HOUR), wireOpts(row.hour, row.machine_id));
      }
    }
  }

  // Spans read live: hours no build covers, spans written into built hours since, and those the builds left out.
  const live: Row[] = [];
  const take = (f: Filter) => {
    const res = readLiveDigestSpans(c, f, pick.mayRead, liveMode);
    for (let i = 0; i < res.rows.length; i++) live.push(res.rows[i] as Row);
  };

  let liveCache: { rev: string; entries: Map<string, LiveHourEntry> } | undefined;
  const getLiveCache = () => {
    if (!canCache) return undefined;
    if (!liveCache) {
      const rev = spansRevision(c);
      liveCache = liveHourCaches.get(c);
      if (!liveCache || liveCache.rev !== rev) {
        liveCache = { rev, entries: new Map() };
        liveHourCaches.set(c, liveCache);
      }
    }
    return liveCache;
  };

  const buildLiveEntry = (rows: Row[]): LiveHourEntry => {
    if (totalsOnly) return { d: totalsDigestOf(rows), seqs: new Map(), machines: new Map() };
    if (insightsOnly) {
      const ins = insightsDigestOf(rows);
      return { d: ins.d, seqs: new Map(), machines: new Map(), edits: ins.edits };
    }
    const hourD = digestOf(rows);
    const machines = new Map<string, Set<string>>();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] as Row;
      if (r.threadId === undefined) continue;
      let set = machines.get(r.threadId);
      if (!set) machines.set(r.threadId, (set = new Set()));
      set.add(r.machineId ?? "");
    }
    return { d: hourD, seqs: hourD.seqs, machines };
  };

  // Hours with no built digest: short runs (up to 4 hours, e.g. the live tail) use the per-hour cache;
  // long gaps (such as days before spans began) read in a single range query instead of one query per hour.
  for (let h = h0; h <= h1; h++) {
    if (hours.has(h)) continue;
    let end = h;
    while (end < h1 && !hours.has(end + 1)) end++;
    if (canCache && end - h < 4) {
      let from: number | undefined;
      for (let g = h; g <= end + 1; g++) {
        const whole = g <= end && g * HOUR >= since && (g + 1) * HOUR <= until;
        if (whole) {
          if (from !== undefined) {
            take({ ...base, startFrom: from, startBefore: Math.min(until, g * HOUR) });
            from = undefined;
          }
          const cache = getLiveCache()!;
          const lkey = `${pick.cacheKey}|${mode}|${g}`;
          let entry = cache.entries.get(lkey);
          if (!entry) {
            const res = readLiveDigestSpans(c, { ...base, startFrom: g * HOUR, startBefore: (g + 1) * HOUR }, pick.mayRead, liveMode);
            entry = buildLiveEntry(res.rows);
            if (!res.hasVariable) {
              if (cache.entries.size >= 16) cache.entries.clear();
              cache.entries.set(lkey, entry);
            }
          }
          addDigest(d, entry.d, !insightsOnly && !skipped(g * HOUR), { profiles: breakdownMode, labels: !totalsOnly, rows: rowFilter });
          if (insightsOnly && entry.edits && entry.edits.size > 0) mergeEdits(ensureMutableEdits(), entry.edits, since, until);
          if (breakdownMode) addSeqs(g, entry.seqs, (thread) => entry!.machines.get(thread) ?? []);
          continue;
        }
        if (g <= end) from ??= Math.max(since, g * HOUR);
        else if (from !== undefined) {
          take({ ...base, startFrom: from, startBefore: Math.min(until, g * HOUR) });
          from = undefined;
        }
      }
    } else {
      take({ ...base, startFrom: Math.max(since, h * HOUR), startBefore: Math.min(until, (end + 1) * HOUR) });
    }
    h = end;
  }
  const leftOut: number[] = [];
  for (const h of hours.values()) {
    if (h.version > h.built_version) {
      const wholeDirty = canCache && h.hour * HOUR >= since && (h.hour + 1) * HOUR <= until;
      if (wholeDirty) {
        const cache = getLiveCache()!;
        const dkey = `${pick.cacheKey}|${mode}|dirty:${h.hour}:${h.upto}`;
        let entry = cache.entries.get(dkey);
        if (!entry) {
          const res = readLiveDigestSpans(
            c,
            { ...base, startFrom: h.hour * HOUR, startBefore: (h.hour + 1) * HOUR, afterId: h.upto },
            pick.mayRead,
            liveMode,
          );
          entry = buildLiveEntry(res.rows);
          if (!res.hasVariable) {
            if (cache.entries.size >= 16) cache.entries.clear();
            cache.entries.set(dkey, entry);
          }
        }
        addDigest(d, entry.d, !insightsOnly && !skipped(h.hour * HOUR), { profiles: breakdownMode, labels: !totalsOnly, rows: rowFilter });
        if (insightsOnly && entry.edits && entry.edits.size > 0) mergeEdits(ensureMutableEdits(), entry.edits, since, until);
        if (breakdownMode) addSeqs(h.hour, entry.seqs, (thread) => entry!.machines.get(thread) ?? []);
      } else {
        take({ ...base, startFrom: Math.max(since, h.hour * HOUR), startBefore: Math.min(until, (h.hour + 1) * HOUR), afterId: h.upto });
      }
    }
    if (h.live !== "[]") for (const id of JSON.parse(h.live) as number[]) leftOut.push(id);
  }
  if (leftOut.length > 0) take({ ...base, startFrom: since, startBefore: until, ids: leftOut });

  if (live.length > 0) {
    const byHour = new Map<number, Row[]>();
    for (let i = 0; i < live.length; i++) {
      const r = live[i] as Row;
      const h = Math.floor(r.startMs / HOUR);
      let list = byHour.get(h);
      if (!list) byHour.set(h, (list = []));
      list.push(r);
    }
    for (const [h, rows] of byHour) {
      if (totalsOnly) {
        addDigest(d, totalsDigestOf(rows), !skipped(h * HOUR), { profiles: false, labels: false, rows: "none" });
      } else if (insightsOnly) {
        const ins = insightsDigestOf(rows);
        addDigest(d, ins.d, false, { profiles: false, labels: true, rows: "none" });
        if (ins.edits.size > 0) mergeEdits(ensureMutableEdits(), ins.edits, since, until);
      } else {
        const one = digestOf(rows);
        addDigest(d, one, !skipped(h * HOUR), { profiles: true, labels: true, rows: "nonEdits" });
        const machines = new Map<string, Set<string>>();
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i] as Row;
          if (r.threadId === undefined) continue;
          let set = machines.get(r.threadId);
          if (!set) machines.set(r.threadId, (set = new Set()));
          set.add(r.machineId ?? "");
        }
        addSeqs(h, one.seqs, (thread) => machines.get(thread) ?? []);
      }
    }
  }
  if (d.rows.length > 1) d.rows.sort((a, b) => a.id - b.id);

  if (totalsOnly) return { d, seqs: new Map() };
  if (insightsOnly) return { d, seqs: new Map(), edits: edits ?? new Map() };

  // Fold sequences: if we reused a clean contiguous interior block, fold h0 -> interior -> h1 cleanly.
  if (interiorEntry) {
    if (seqs.size === 0) return { d, seqs: interiorEntry.folded };
    const folded = new Map(interiorEntry.folded);
    for (const [t, byH] of seqs) {
      const mid = folded.get(t);
      const h0Part = byH.get(h0);
      const h1Part = byH.get(h1);
      const resolvePart = (h: number, at: SeqPart): Seq => {
        if (at.parts <= 1) return at.seq;
        const rows: Row[] = [];
        const span = { ...base, startFrom: Math.max(since, h * HOUR), startBefore: Math.min(until, (h + 1) * HOUR), kinds: ["tool.bash", "git", "tool.edit"] } satisfies Filter;
        for (const m of at.machines) {
          for (const [r] of readMeta(c, m === "" ? { ...span, threadId: t } : { ...span, thread: [m, t] }, ALL)) {
            if (r.threadId === t && inSeq(r) && pick.mayRead(r.machineId, r.projectId)) rows.push(r);
          }
        }
        return seqOf(rows);
      };
      let acc: Seq | undefined = h0Part ? resolvePart(h0, h0Part) : undefined;
      if (mid) acc = acc === undefined ? mid : fold(acc, mid);
      if (h1Part) {
        const s1 = resolvePart(h1, h1Part);
        acc = acc === undefined ? s1 : fold(acc, s1);
      }
      if (acc) folded.set(t, acc);
    }
    return { d, seqs: folded };
  }

  return { d, seqs: resolveSeqs(c, pick, base, since, until, seqs) };
}
