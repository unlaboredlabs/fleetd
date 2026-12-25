// The time tables: span writes (idempotent on `(src, src_key)`), labels, per-day
// roll-ups, retention and reads. Every write runs inside the caller's transaction, so a batch's spans, labels,
// roll-ups and cursor commit together.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { Category, SpanExtra, SpanKind } from "../../shared/contracts.ts";
import { runCountingRows } from "../store/db.ts";
import { categoryCode, categoryOf, categoryOfCode, kindCode, kindOf, statusCode, statusOf } from "./kinds.ts";
import { isDetail, type Row } from "./model.ts";
import { DAY, DEFAULT_RETENTION_DAYS, family, type Filter, HOUR, type Meta, type NewSpan, normalize, PRUNE_BATCH, ROLLUP_DAYS, type Share, type Wrote } from "./spans.ts";

export { DAY, DEFAULT_RETENTION_DAYS, family, type Filter, headUtf16, HOUR, type Ids, type Meta, type NewSpan, normalize, program, PRUNE_BATCH, ROLLUP_DAYS, type Share, type Wrote } from "./spans.ts";

/** How many days spans are kept. */
export function retentionDays(c: Database): number {
  return c.query<{ value: number }, []>("SELECT value FROM time_settings WHERE key = 'retention_days'").get()?.value ?? DEFAULT_RETENTION_DAYS;
}

export function cursor(c: Database, source: string): number | undefined {
  return c.query<{ value: number }, [string]>("SELECT value FROM time_cursors WHERE source = ?1").get(source)?.value ?? undefined;
}

export function setCursor(c: Database, source: string, value: number): void {
  c.query(
    `INSERT INTO time_cursors (source, value) VALUES (?1, ?2)
     ON CONFLICT(source) DO UPDATE SET value = MAX(value, excluded.value)`,
  ).run(source, value);
}

function labelId(c: Database, fam: string, text: string): number {
  const hash = new Bun.CryptoHasher("sha256").update(fam).update(new Uint8Array([0])).update(text).digest().subarray(0, 16);
  const found = c.query<{ id: number }, [Uint8Array]>("SELECT id FROM time_labels WHERE hash = ?1").get(hash);
  if (found) return found.id;
  return Number(c.query("INSERT INTO time_labels (hash, family, text) VALUES (?1, ?2, ?3)").run(hash, fam, text).lastInsertRowid);
}

/** A span was written into its hour: that hour's digest (hours.ts) reads it live until it is built again. */
function touch(c: Database, startMs: number): void {
  c.query("INSERT INTO time_hours (hour, version) VALUES (?1, 1) ON CONFLICT(hour) DO UPDATE SET version = version + 1").run(
    Math.floor(startMs / HOUR),
  );
}

/**
 * Spans already digested changed in place (a task named its early spans, a project was erased): the hours' digests
 * are not read again until they are built anew. Without hours, every hour.
 */
export function resetHours(c: Database, hours?: number[]): void {
  if (hours === undefined) {
    c.run("UPDATE time_hours SET built_version = NULL, reset = reset + 1, version = version + 1");
    c.run("DELETE FROM time_digests");
    return;
  }
  const reset = c.query(
    `INSERT INTO time_hours (hour, version, reset) VALUES (?1, 1, 1)
     ON CONFLICT(hour) DO UPDATE SET built_version = NULL, reset = reset + 1, version = version + 1`,
  );
  const drop = c.query("DELETE FROM time_digests WHERE hour = ?1");
  for (const h of hours) {
    reset.run(h);
    drop.run(h);
  }
}

/** Writes one span; counts it in the roll-ups when it is new and closed, or when this write closes it. */
export function write(c: Database, span: NewSpan, shares: Share[] = []): Wrote {
  const existing = c
    .query<{ id: number; end_ms: number | null }, [string, string]>("SELECT id, end_ms FROM time_spans WHERE src = ?1 AND src_key = ?2")
    .get(span.src, span.srcKey);
  let label: number | null = null;
  if (span.label !== undefined) {
    const text = normalize(span.label);
    label = labelId(c, family(span.kind, span.extra?.tool, text), text);
  }
  const excl =
    span.endMs === undefined
      ? null
      : isDetail(span.kind)
        ? 0
        : Math.min(Math.max(span.exclMs ?? span.endMs - span.startMs, 0), Math.max(span.endMs - span.startMs, 0));
  const extra = span.extra === undefined ? null : JSON.stringify(span.extra);
  const parent =
    span.parentKey === undefined
      ? null
      : (c.query<{ id: number }, [string, string]>("SELECT id FROM time_spans WHERE src = ?1 AND src_key = ?2").get(span.src, span.parentKey)
          ?.id ?? null);
  let id: number;
  if (existing) {
    if (existing.end_ms !== null || span.endMs === undefined) return { kind: "unchanged" };
    id = existing.id;
    touch(c, span.startMs);
    c.query(
      `UPDATE time_spans SET end_ms = ?2, excl_ms = ?3, status = ?4,
         extra = COALESCE(?5, extra), label_id = COALESCE(?6, label_id),
         exit_code = COALESCE(?7, exit_code), workstream_id = COALESCE(workstream_id, ?8),
         task_id = COALESCE(task_id, ?9), profile = COALESCE(profile, ?10)
       WHERE id = ?1`,
    ).run(
      id,
      span.endMs,
      excl,
      statusCode(span.status),
      extra,
      label,
      span.exitCode ?? null,
      span.ids.workstreamId ?? null,
      span.ids.taskId ?? null,
      span.ids.profile ?? null,
    );
  } else {
    const i = span.ids;
    id = Number(
      c
        .query(
          `INSERT INTO time_spans (src, src_key, kind, cat, start_ms, end_ms, excl_ms, machine_id, project_id,
             workstream_id, task_id, thread_id, run_id, role, lane, parent_id, label_id, exit_code, out_bytes,
             status, extra, profile)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)`,
        )
        .run(
          span.src,
          span.srcKey,
          kindCode(span.kind),
          categoryCode(categoryOf(span.kind)),
          span.startMs,
          span.endMs ?? null,
          excl,
          i.machineId ?? null,
          i.projectId ?? null,
          i.workstreamId ?? null,
          i.taskId ?? null,
          i.threadId ?? null,
          i.runId ?? null,
          i.role ?? null,
          span.lane,
          parent,
          label,
          span.exitCode ?? null,
          span.outBytes ?? null,
          statusCode(span.status),
          extra,
          i.profile ?? null,
        ).lastInsertRowid,
    );
    touch(c, span.startMs);
    if (span.endMs === undefined) return { kind: "opened", id };
  }
  const owners = c
    .query<{ machine_id: string | null; project_id: string | null; workstream_id: string | null; task_id: string | null; role: string | null }, [number]>(
      "SELECT machine_id, project_id, workstream_id, task_id, role FROM time_spans WHERE id = ?1",
    )
    .get(id);
  const ms = excl ?? 0;
  const day = Math.floor(span.startMs / DAY);
  const targets: [string, string, number][] = [["fleet", "", 1]];
  if (owners?.machine_id) {
    const m = owners.machine_id;
    targets.push(["machine", m, 1]);
    if (owners.project_id) {
      targets.push(["project", `${m}/${owners.project_id}`, 1]);
      if (owners.role === "lead") targets.push(["lead", `${m}/${owners.project_id}`, 1]);
    }
  }
  if (owners?.workstream_id) targets.push(["order", owners.workstream_id, 1]);
  if (owners?.task_id) targets.push(["task", owners.task_id, 1]);
  for (const s of shares) targets.push([s.scope, s.id, Math.max(s.of, 1)]);
  const stmt = c.query(
    `INSERT INTO time_rollups (day, scope, scope_id, cat, kind, ms, n) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1)
     ON CONFLICT(day, scope, scope_id, cat, kind) DO UPDATE SET ms = ms + excluded.ms, n = n + 1`,
  );
  for (const [scope, scopeId, of] of targets) {
    // Integer division, as the Rust hub's i64 roll-ups do.
    stmt.run(day, scope, scopeId, categoryCode(categoryOf(span.kind)), kindCode(span.kind), Math.trunc(ms / of));
  }
  // A finished run's tokens join the Usage page's sums at its next fold (workspace_usage/fold.ts).
  if (span.kind === "run") c.query("INSERT OR IGNORE INTO usage_runs_new (span_id) VALUES (?1)").run(id);
  return { kind: "counted", id };
}

/** Resolves parents written later in the same batch. */
export function linkParents(c: Database, src: string, pairs: [child: string, parent: string][]): void {
  const stmt = c.query(
    `UPDATE time_spans SET parent_id = (SELECT id FROM time_spans WHERE src = ?1 AND src_key = ?3)
     WHERE src = ?1 AND src_key = ?2 AND parent_id IS NULL`,
  );
  for (const [child, parent] of pairs) stmt.run(src, child, parent);
}

/** Deletes spans past retention and roll-ups past ROLLUP_DAYS, one batch per call; true while more remain. */
export function prune(c: Database, nowMs: number): boolean {
  const cutoff = nowMs - retentionDays(c) * DAY;
  // Hours whose spans all go take their digests along; the hour the cutoff falls in is built again from what stays.
  const cutHour = Math.floor(cutoff / HOUR);
  c.query("DELETE FROM time_digests WHERE hour < ?1").run(cutHour);
  c.query("DELETE FROM time_hours WHERE hour < ?1").run(cutHour);
  if (c.query("SELECT 1 FROM time_spans WHERE start_ms >= ?1 AND start_ms < ?2 LIMIT 1").get(cutHour * HOUR, cutoff)) resetHours(c, [cutHour]);
  const n = runCountingRows(c,
    "DELETE FROM time_spans WHERE id IN (SELECT id FROM time_spans WHERE start_ms < ?1 ORDER BY start_ms LIMIT ?2)",
    cutoff, PRUNE_BATCH);
  c.query(
    `DELETE FROM time_labels WHERE id IN (SELECT l.id FROM time_labels l
       WHERE NOT EXISTS (SELECT 1 FROM time_spans s WHERE s.label_id = l.id) LIMIT ?1)`,
  ).run(PRUNE_BATCH);
  c.query("DELETE FROM time_rollups WHERE day < ?1").run(Math.floor((nowMs - ROLLUP_DAYS * DAY) / DAY));
  c.query("DELETE FROM time_paths WHERE computed_ms < ?1").run(nowMs - ROLLUP_DAYS * DAY);
  c.query("DELETE FROM time_wakes WHERE at_ms < ?1").run(cutoff);
  c.query("DELETE FROM time_lead_runs WHERE at_ms < ?1").run(cutoff);
  // An order's bounds give its wall time, read with its roll-ups, so they last as long.
  c.query("DELETE FROM time_orders WHERE COALESCE(end_ms, start_ms) < ?1").run(nowMs - ROLLUP_DAYS * DAY);
  return n === PRUNE_BATCH;
}

/** The bytes the time tables take on disk (SQLite's `dbstat`); 0 where this SQLite has no dbstat. */
export function storedBytes(c: Database): number {
  try {
    return (
      c
        .query<{ bytes: number | null }, []>(
          `SELECT SUM(pgsize) AS bytes FROM dbstat WHERE aggregate = TRUE AND name IN (
             SELECT name FROM sqlite_schema WHERE name LIKE 'time\\_%' ESCAPE '\\' OR name LIKE 'sqlite_autoindex_time\\_%' ESCAPE '\\'
           )`,
        )
        .get()?.bytes ?? 0
    );
  } catch {
    return 0;
  }
}

/** An order's own spans and its share of lead turns (runs whose wake served it); `?3` is the order. */
const ORDER_SPANS = `(SELECT * FROM time_spans WHERE workstream_id = ?3
          UNION ALL
          SELECT t.* FROM time_lead_runs lr JOIN time_spans t ON t.run_id = lr.run_id
            AND +t.machine_id = lr.machine_id AND +t.thread_id = lr.thread_id
          WHERE lr.workstream_id = ?3 AND t.role = 'lead' AND t.workstream_id IS NOT ?3)`;

type SpanRow = {
  id: number;
  kind: number;
  start_ms: number;
  end_ms: number | null;
  excl_ms: number | null;
  lane: string;
  parent_id: number | null;
  label_id: number | null;
  text: string | null;
  family: string | null;
  exit_code: number | null;
  out_bytes: number | null;
  status: number;
  machine_id: string | null;
  project_id: string | null;
  workstream_id: string | null;
  task_id: string | null;
  thread_id: string | null;
  extra: string | null;
  src_key: string;
  role: string | null;
  run_id: string | null;
  profile: string | null;
};

export const read = (c: Database, f: Filter, limit: number): Row[] => readMeta(c, f, limit).map(([r]) => r);

const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v);

/** The labels that read exactly `text`: one per program it was run by. */
export const labelIdsOf = (c: Database, text: string): number[] =>
  c.query<{ id: number }, [string]>("SELECT id FROM time_labels WHERE text = ?1").all(text).map((r) => r.id);

/** Spans overlapping `[since, until)` that match, by id after `afterId`, at most `limit`. Open spans are cut at `until`. */
export function readMeta(c: Database, f: Filter, limit: number, seek?: "end" | "kind" | "first"): [Row, Meta][] {
  const args: SQLQueryBindings[] = [f.untilMs, f.sinceMs];
  let from = "time_spans";
  if (f.workstreamId !== undefined) {
    args.push(f.workstreamId);
    from = ORDER_SPANS;
  }
  const index = seek === "kind" ? " INDEXED BY time_spans_by_kind" : "";
  let sql = `SELECT s.id, s.kind, s.start_ms, s.end_ms, s.excl_ms, s.lane, s.parent_id, s.label_id, l.text, l.family,
       s.exit_code, s.out_bytes, s.status, s.machine_id, s.project_id, s.workstream_id, s.task_id, s.thread_id,
       s.extra, s.src_key, s.role, s.run_id, s.profile
     FROM ${from} s${index} LEFT JOIN time_labels l ON l.id = s.label_id
     WHERE s.start_ms < ?1 AND COALESCE(s.end_ms, ?1) >= ?2`;
  if (seek === "end") sql += ` AND s.id IN (SELECT id FROM time_spans WHERE end_ms >= ?2 UNION ALL SELECT id FROM time_spans WHERE end_ms IS NULL)`;
  if (seek === "first") sql += ` AND s.id >= (SELECT MIN(id) FROM (
    SELECT MIN(id) AS id FROM time_spans INDEXED BY time_spans_by_end WHERE end_ms >= ?2
    UNION ALL SELECT MIN(id) FROM time_spans WHERE end_ms IS NULL))`;
  if (seek === "kind") sql += ` AND s.kind >= 20`;
  // Each `?` in a clause numbered after the parameters bound so far.
  const add = (clause: string, values: SQLQueryBindings[]) => {
    const parts = clause.split("?");
    let out = parts[0] as string;
    for (let i = 1; i < parts.length; i++) {
      args.push(values[i - 1] as SQLQueryBindings);
      out += `?${args.length}${parts[i]}`;
    }
    sql += ` AND ${out}`;
  };
  const seekGapsOrLabels = f.kind === "gap" || f.labelIds !== undefined;
  const noScopeIdx = seek === "end" || seekGapsOrLabels;
  if (f.machineId !== undefined) add(noScopeIdx ? "+s.machine_id = ?" : "s.machine_id = ?", [f.machineId]);
  if (f.project) add(noScopeIdx ? "+s.machine_id = ? AND s.project_id = ?" : "s.machine_id = ? AND s.project_id = ?", f.project);
  if (f.lead) add(noScopeIdx ? "+s.machine_id = ? AND s.project_id = ? AND s.role = 'lead'" : "s.machine_id = ? AND s.project_id = ? AND s.role = 'lead'", f.lead);
  if (f.startFrom !== undefined) add("s.start_ms >= ?", [f.startFrom]);
  if (f.startBefore !== undefined) add("s.start_ms < ?", [f.startBefore]);
  if (f.ids) add("s.id IN (SELECT value FROM json_each(?))", [JSON.stringify(f.ids)]);
  if (f.labelIds) add("s.label_id IN (SELECT value FROM json_each(?))", [JSON.stringify(f.labelIds)]);
  if (f.kind !== undefined) sql += ` AND s.kind = ${kindCode(f.kind)}`;
  if (f.taskIds) add("s.task_id IN (SELECT value FROM json_each(?))", [JSON.stringify(f.taskIds)]);
  if (f.thread) add("s.machine_id = ? AND s.thread_id = ?", f.thread);
  if (f.threadId !== undefined) add("s.thread_id = ?", [f.threadId]);
  if (f.role !== undefined) add("s.role = ?", [f.role]);
  if (f.check !== undefined) add("CASE WHEN json_valid(s.extra) THEN json_extract(s.extra, '$.check') END = ?", [f.check]);
  if (f.kinds) add("s.kind IN (SELECT value FROM json_each(?))", [JSON.stringify(f.kinds.map(kindCode))]);
  if (f.afterId !== undefined) add("s.id > ?", [f.afterId]);
  sql += ` ORDER BY s.id ${f.newest ? "DESC" : ""} LIMIT ${Math.trunc(limit)}`;
  const until = f.untilMs;
  const out = c
    .query<SpanRow, SQLQueryBindings[]>(sql)
    .all(...args)
    .map((r): [Row, Meta] => {
      const kind = kindOf(r.kind) ?? "runner.other";
      let extra: SpanExtra = {};
      if (r.extra !== null) {
        try {
          extra = JSON.parse(r.extra) as SpanExtra;
        } catch {
          extra = {};
        }
      }
      const row: Row = {
        id: r.id,
        kind,
        startMs: r.start_ms,
        endMs: r.end_ms ?? Math.max(until, r.start_ms),
        exclMs: r.excl_ms ?? (isDetail(kind) ? 0 : Math.max(until, r.start_ms) - r.start_ms),
        lane: r.lane,
        parentId: opt(r.parent_id),
        labelId: opt(r.label_id),
        label: opt(r.text),
        family: opt(r.family),
        exitCode: opt(r.exit_code),
        outBytes: opt(r.out_bytes),
        status: statusOf(r.status),
        machineId: opt(r.machine_id),
        projectId: opt(r.project_id),
        workstreamId: opt(r.workstream_id),
        taskId: opt(r.task_id),
        threadId: opt(r.thread_id),
        role: opt(r.role),
        profile: opt(r.profile),
        extra,
      };
      return [row, { srcKey: r.src_key, role: opt(r.role), runId: opt(r.run_id), open: r.end_ms === null }];
    });
  if (f.newest) out.reverse();
  return out;
}

const BASH_CODE = kindCode("tool.bash");
const GIT_CODE = kindCode("git");
const EDIT_CODE = kindCode("tool.edit");
const CI_CHECK_CODE = kindCode("ci.check");
const WAIT_REQ_CODE = kindCode("wait.request");
const WAIT_PERM_CODE = kindCode("wait.permission");

type SpansRevCache = { dbRev: string; spansRev: string };
const spansRevCache = new WeakMap<Database, SpansRevCache>();

/**
 * Lightweight revision token for `time_spans` + `time_hours` resets, so per-connection caches survive
 * unrelated hub writes (like `chat.message` events) while invalidating on any span insert, close, prune or reset.
 */
export function spansRevision(c: Database): string {
  const dbRev = c.inTransaction
    ? undefined
    : c.query<{ rev: string }, []>("SELECT data_version || '/' || total_changes() AS rev FROM pragma_data_version").get()?.rev;
  const cached = spansRevCache.get(c);
  if (dbRev !== undefined && cached && cached.dbRev === dbRev) return cached.spansRev;
  const row = c
    .query<{ min_id: number; max_id: number; first_start: string | null; open_n: number; hours_rev: string }, []>(
      `SELECT
         (SELECT COALESCE(MIN(id), 0) FROM time_spans) AS min_id,
         (SELECT COALESCE(MAX(id), 0) FROM time_spans) AS max_id,
         (SELECT start_ms || ',' || id FROM time_spans ORDER BY start_ms ASC, id ASC LIMIT 1) AS first_start,
         (SELECT COUNT(*) FROM time_spans WHERE end_ms IS NULL) AS open_n,
         (SELECT COUNT(*) || ',' || COALESCE(SUM(version), 0) || ',' || COALESCE(SUM(reset), 0) FROM time_hours) AS hours_rev`,
    )
    .get();
  const spansRev = `${row?.min_id ?? 0}:${row?.max_id ?? 0}:${row?.first_start ?? ""}:${row?.open_n ?? 0}:${row?.hours_rev ?? "0,0,0"}`;
  if (dbRev !== undefined) spansRevCache.set(c, { dbRev, spansRev });
  return spansRev;
}

type RawCmdRow = {
  id: number;
  kind: number;
  start_ms: number;
  end_ms: number | null;
  excl_ms: number | null;
  label_id: number;
  exit_code: number | null;
  status: number;
  machine_id: string | null;
  project_id: string | null;
  task_id: string | null;
  thread_id: string | null;
};

type LabelCacheEntry = {
  since: number;
  until: number;
  /** Closed spans with `end_ms >= start_ms`, sorted by `startMs` ascending. */
  closed: Row[];
  /** Open spans (`end_ms IS NULL`) or spans with `end_ms < start_ms` whose bounds/filter depend on `[since, until)`. */
  variable: { raw: RawCmdRow; text: string; family: string }[];
};

type LabelCache = { rev: string; entries: Map<string, LabelCacheEntry>; totalRows: number };
const labelCaches = new WeakMap<Database, LabelCache>();
const MAX_LABEL_CACHE_ENTRIES = 64;
const MAX_LABEL_CACHE_ROWS = 120_000;

const EMPTY_EXTRA: SpanExtra = Object.freeze({});

type RawCmdTuple = [
  id: number,
  kind: number,
  start_ms: number,
  end_ms: number | null,
  excl_ms: number | null,
  label_id: number,
  exit_code: number | null,
  status: number,
  machine_id: string | null,
  project_id: string | null,
  task_id: string | null,
  thread_id: string | null,
];

function toCmdRowFromTuple(r: RawCmdTuple, text: string, family: string, until: number): Row {
  const kind = kindOf(r[1]) ?? "runner.other";
  const startMs = r[2];
  const endMs = r[3] ?? Math.max(until, startMs);
  return {
    id: r[0],
    kind,
    startMs,
    endMs,
    exclMs: r[4] ?? (isDetail(kind) ? 0 : Math.max(until, startMs) - startMs),
    lane: "",
    labelId: r[5],
    label: text,
    family,
    exitCode: opt(r[6]),
    status: statusOf(r[7]),
    machineId: opt(r[8]),
    projectId: opt(r[9]),
    taskId: opt(r[10]),
    threadId: opt(r[11]),
    extra: EMPTY_EXTRA,
  };
}

function toCmdRow(r: RawCmdRow, text: string, family: string, until: number): Row {
  const kind = kindOf(r.kind) ?? "runner.other";
  return {
    id: r.id,
    kind,
    startMs: r.start_ms,
    endMs: r.end_ms ?? Math.max(until, r.start_ms),
    exclMs: r.excl_ms ?? (isDetail(kind) ? 0 : Math.max(until, r.start_ms) - r.start_ms),
    lane: "",
    labelId: r.label_id,
    label: text,
    family,
    exitCode: opt(r.exit_code),
    status: statusOf(r.status),
    machineId: opt(r.machine_id),
    projectId: opt(r.project_id),
    taskId: opt(r.task_id),
    threadId: opt(r.thread_id),
    extra: EMPTY_EXTRA,
  };
}

function lowerBoundStart(rows: Row[], target: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((rows[mid] as Row).startMs < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Lightweight command-span reader for `topCommands` and `digestRuleInput`: skips `LEFT JOIN time_labels`,
 * `ORDER BY s.id`, and `extra` JSON parsing, and caches per `(connection, cacheKey, labelId)` snapped to
 * hour boundaries so companion `time_insights` calls and shifted ranges binary-search in memory.
 */
export function readCommandLabels(
  c: Database,
  f: Pick<Filter, "machineId" | "project" | "lead" | "role">,
  mayRead: (machineId: string | undefined, projectId: string | undefined) => boolean,
  ids: number[],
  since: number,
  until: number,
  cacheKey?: string,
  preferStartIndex = false,
  skipCache = false,
): Row[] {
  if (ids.length === 0) return [];
  const canCache = !skipCache && cacheKey !== undefined && !c.inTransaction;
  let cache: LabelCache | undefined;
  if (canCache) {
    const rev = spansRevision(c);
    cache = labelCaches.get(c);
    if (!cache || cache.rev !== rev) {
      cache = { rev, entries: new Map(), totalRows: 0 };
      labelCaches.set(c, cache);
    }
  }

  const out: Row[] = [];
  const missing: number[] = [];
  const pushEntry = (entry: LabelCacheEntry) => {
    const startIdx = lowerBoundStart(entry.closed, since);
    for (let i = startIdx; i < entry.closed.length; i++) {
      const r = entry.closed[i] as Row;
      if (r.startMs >= until) break;
      out.push(r);
    }
    for (let i = 0; i < entry.variable.length; i++) {
      const v = entry.variable[i] as { raw: RawCmdRow; text: string; family: string };
      if (v.raw.start_ms < since || v.raw.start_ms >= until) continue;
      if ((v.raw.end_ms ?? until) < since) continue;
      out.push(toCmdRow(v.raw, v.text, v.family, until));
    }
  };

  if (cache) {
    for (const id of ids) {
      const hit = cache.entries.get(`${cacheKey}\0${id}`);
      if (hit && since >= hit.since && until <= hit.until) pushEntry(hit);
      else missing.push(id);
    }
  } else {
    missing.push(...ids);
  }

  if (missing.length === 0) return out;

  // Fetch label text/family once for the uncached label ids (at most ~20–100 rows).
  const labels = new Map<number, { text: string; family: string }>();
  for (let i = 0; i < missing.length; i += 500) {
    const chunk = missing.slice(i, i + 500);
    const ph = chunk.map((_, idx) => `?${idx + 1}`).join(", ");
    for (const l of c.query<{ id: number; text: string; family: string }, number[]>(`SELECT id, text, family FROM time_labels WHERE id IN (${ph})`).all(...chunk)) {
      labels.set(l.id, { text: l.text, family: l.family });
    }
  }

  // Snap fetch window to hour boundaries when caching so 10ms/1s range shifts stay inside the cached slice.
  const fetchSince = canCache ? Math.floor(since / HOUR) * HOUR : since;
  const fetchUntil = canCache ? Math.ceil(until / HOUR) * HOUR : until;

  // Build scope clauses once.
  const scopeArgs: SQLQueryBindings[] = [];
  let scopeSql = "";
  const addScope = (clause: string, values: SQLQueryBindings[]) => {
    const parts = clause.split("?");
    let s = parts[0] as string;
    for (let i = 1; i < parts.length; i++) {
      scopeArgs.push(values[i - 1] as SQLQueryBindings);
      s += `?${2 + scopeArgs.length}${parts[i]}`;
    }
    scopeSql += ` AND ${s}`;
  };
  if (f.machineId !== undefined) addScope("+machine_id = ?", [f.machineId]);
  if (f.project) addScope("+machine_id = ? AND project_id = ?", f.project);
  if (f.lead) addScope("+machine_id = ? AND project_id = ? AND role = 'lead'", f.lead);
  if (f.role !== undefined) addScope("role = ?", [f.role]);

  // Always force a time-ordered index (`time_spans_by_start` when reading many rows sequentially,
  // else `time_spans_by_label`) so SQLite never scans all 90 days of `time_spans_by_project`.
  const idxHint = preferStartIndex ? " INDEXED BY time_spans_by_start" : " INDEXED BY time_spans_by_label";
  const baseParamCount = 2 + scopeArgs.length;

  // Fast uncached path (e.g. 30-day windows exceeding MAX_LABEL_CACHE_ROWS): push straight into `out`
  // without per-label bucketing, sorting, or cache eviction churn.
  if (!canCache) {
    for (let i = 0; i < missing.length; i += 500) {
      const chunk = missing.slice(i, i + 500);
      const ph = chunk.map((_, idx) => `?${baseParamCount + idx + 1}`).join(", ");
      const sql = `SELECT id, kind, start_ms, end_ms, excl_ms, label_id, exit_code, status, machine_id, project_id, task_id, thread_id
        FROM time_spans${idxHint}
        WHERE start_ms >= ?1 AND start_ms < ?2
          AND kind IN (${BASH_CODE}, ${GIT_CODE})${scopeSql}
          AND label_id IN (${ph})`;
      const rawRows = c.query<RawCmdRow, SQLQueryBindings[]>(sql).values(since, until, ...scopeArgs, ...chunk) as unknown as RawCmdTuple[];
      for (let j = 0; j < rawRows.length; j++) {
        const r = rawRows[j] as RawCmdTuple;
        if (!mayRead(r[8] ?? undefined, r[9] ?? undefined)) continue;
        const lab = labels.get(r[5]);
        if (!lab) continue;
        const endMs = r[3];
        if (endMs !== null && endMs < since) continue;
        out.push(toCmdRowFromTuple(r, lab.text, lab.family, until));
      }
    }
    return out;
  }

  const byLabel = new Map<
    number,
    { closed: Row[]; variable: { raw: RawCmdRow; text: string; family: string }[]; sorted: boolean; lastStart: number; lastId: number }
  >();
  for (const id of missing) {
    if (labels.has(id)) byLabel.set(id, { closed: [], variable: [], sorted: true, lastStart: -Infinity, lastId: -Infinity });
  }
  let fetchedTotal = 0;
  for (let i = 0; i < missing.length; i += 500) {
    const chunk = missing.slice(i, i + 500);
    const ph = chunk.map((_, idx) => `?${baseParamCount + idx + 1}`).join(", ");
    const sql = `SELECT id, kind, start_ms, end_ms, excl_ms, label_id, exit_code, status, machine_id, project_id, task_id, thread_id
      FROM time_spans${idxHint}
      WHERE start_ms >= ?1 AND start_ms < ?2
        AND kind IN (${BASH_CODE}, ${GIT_CODE})${scopeSql}
        AND label_id IN (${ph})`;
    const rawRows = c.query<RawCmdRow, SQLQueryBindings[]>(sql).values(fetchSince, fetchUntil, ...scopeArgs, ...chunk) as unknown as RawCmdTuple[];
    for (let j = 0; j < rawRows.length; j++) {
      const r = rawRows[j] as RawCmdTuple;
      if (!mayRead(r[8] ?? undefined, r[9] ?? undefined)) continue;
      const bucket = byLabel.get(r[5]);
      const lab = labels.get(r[5]);
      if (!bucket || !lab) continue;
      fetchedTotal += 1;
      const endMs = r[3];
      const startMs = r[2];
      if (endMs === null || endMs < startMs) {
        const raw: RawCmdRow = {
          id: r[0],
          kind: r[1],
          start_ms: startMs,
          end_ms: endMs,
          excl_ms: r[4],
          label_id: r[5],
          exit_code: r[6],
          status: r[7],
          machine_id: r[8],
          project_id: r[9],
          task_id: r[10],
          thread_id: r[11],
        };
        bucket.variable.push({ raw, text: lab.text, family: lab.family });
      } else {
        if (bucket.sorted && (startMs < bucket.lastStart || (startMs === bucket.lastStart && r[0] < bucket.lastId))) {
          bucket.sorted = false;
        }
        bucket.lastStart = startMs;
        bucket.lastId = r[0];
        bucket.closed.push(toCmdRowFromTuple(r, lab.text, lab.family, fetchUntil));
      }
    }
  }

  const storeInCache = cache !== undefined && fetchedTotal <= MAX_LABEL_CACHE_ROWS;
  for (const [id, bucket] of byLabel) {
    if (!bucket.sorted && bucket.closed.length > 1) bucket.closed.sort((a, b) => a.startMs - b.startMs || a.id - b.id);
    const entry: LabelCacheEntry = { since: fetchSince, until: fetchUntil, closed: bucket.closed, variable: bucket.variable };
    pushEntry(entry);
    if (storeInCache && cache) {
      const key = `${cacheKey}\0${id}`;
      const prev = cache.entries.get(key);
      if (prev) cache.totalRows -= prev.closed.length + prev.variable.length;
      const sz = bucket.closed.length + bucket.variable.length;
      if (sz <= MAX_LABEL_CACHE_ROWS) {
        if (cache.entries.size >= MAX_LABEL_CACHE_ENTRIES || cache.totalRows + sz > MAX_LABEL_CACHE_ROWS) {
          cache.entries.clear();
          cache.totalRows = 0;
        }
        cache.entries.set(key, entry);
        cache.totalRows += sz;
      }
    }
  }
  return out;
}

type LiveDigestRow = {
  id: number;
  kind: number;
  start_ms: number;
  end_ms: number | null;
  excl_ms: number | null;
  label_id: number | null;
  machine_id: string | null;
  project_id: string | null;
  workstream_id: string | null;
  task_id: string | null;
  thread_id: string | null;
  profile: string | null;
  extra: string | null;
};

/**
 * Lightweight live-span reader for `digestRead`: skips `LEFT JOIN time_labels`, `ORDER BY s.id`, and
 * skips fetching/parsing `extra` except for spans that use it (`profile`, `ci.check`, `wait.*`).
 * In `insightsOnly` mode, reads only labelled commands and threaded edits.
 */
export function readLiveDigestSpans(
  c: Database,
  f: Filter,
  mayRead: (machineId: string | undefined, projectId: string | undefined) => boolean,
  mode: "full" | "insights" | "totals" = "full",
): { rows: Row[]; hasVariable: boolean } {
  const insightsOnly = mode === "insights";
  const totalsOnly = mode === "totals";
  const args: SQLQueryBindings[] = [f.untilMs, f.sinceMs];
  const extraCol =
    insightsOnly || totalsOnly
      ? "NULL AS extra"
      : `CASE WHEN profile IS NOT NULL OR kind IN (${CI_CHECK_CODE}, ${WAIT_REQ_CODE}, ${WAIT_PERM_CODE}) THEN extra END AS extra`;
  let sql = `SELECT id, kind, start_ms, end_ms, excl_ms, label_id, machine_id, project_id, workstream_id, task_id, thread_id, profile, ${extraCol}
    FROM time_spans
    WHERE start_ms < ?1 AND COALESCE(end_ms, ?1) >= ?2`;
  const add = (clause: string, values: SQLQueryBindings[]) => {
    const parts = clause.split("?");
    let out = parts[0] as string;
    for (let i = 1; i < parts.length; i++) {
      args.push(values[i - 1] as SQLQueryBindings);
      out += `?${args.length}${parts[i]}`;
    }
    sql += ` AND ${out}`;
  };
  const window = (f.startBefore ?? f.untilMs) - (f.startFrom ?? f.sinceMs);
  const narrowWindow = window <= DAY;
  if (f.machineId !== undefined) add(narrowWindow ? "+machine_id = ?" : "machine_id = ?", [f.machineId]);
  if (f.project) add(narrowWindow ? "+machine_id = ? AND project_id = ?" : "machine_id = ? AND project_id = ?", f.project);
  if (f.lead) add(narrowWindow ? "+machine_id = ? AND project_id = ? AND role = 'lead'" : "machine_id = ? AND project_id = ? AND role = 'lead'", f.lead);
  if (f.startFrom !== undefined) add("start_ms >= ?", [f.startFrom]);
  if (f.startBefore !== undefined) add("start_ms < ?", [f.startBefore]);
  if (f.ids) add("id IN (SELECT value FROM json_each(?))", [JSON.stringify(f.ids)]);
  if (f.role !== undefined) add("role = ?", [f.role]);
  if (f.afterId !== undefined) add("id > ?", [f.afterId]);
  if (insightsOnly) {
    sql += ` AND ((kind IN (${BASH_CODE}, ${GIT_CODE}) AND label_id IS NOT NULL) OR (kind = ${EDIT_CODE} AND thread_id IS NOT NULL))`;
  }
  const until = f.untilMs;
  const rawRows = c.query<LiveDigestRow, SQLQueryBindings[]>(sql).all(...args);
  const rows: Row[] = [];
  let hasVariable = false;
  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i] as LiveDigestRow;
    if (!mayRead(r.machine_id ?? undefined, r.project_id ?? undefined)) continue;
    if (r.end_ms === null || r.end_ms < r.start_ms) hasVariable = true;
    const kind = kindOf(r.kind) ?? "runner.other";
    let extra: SpanExtra = EMPTY_EXTRA;
    if (r.extra !== null) {
      try {
        extra = JSON.parse(r.extra) as SpanExtra;
      } catch {
        extra = EMPTY_EXTRA;
      }
    }
    rows.push({
      id: r.id,
      kind,
      startMs: r.start_ms,
      endMs: r.end_ms ?? Math.max(until, r.start_ms),
      exclMs: r.excl_ms ?? (isDetail(kind) ? 0 : Math.max(until, r.start_ms) - r.start_ms),
      lane: "",
      labelId: opt(r.label_id),
      // `digestOf` only checks `label !== undefined` alongside `labelId !== undefined`.
      label: r.label_id !== null ? "" : undefined,
      status: "ok",
      machineId: opt(r.machine_id),
      projectId: opt(r.project_id),
      workstreamId: opt(r.workstream_id),
      taskId: opt(r.task_id),
      threadId: opt(r.thread_id),
      profile: opt(r.profile),
      extra,
    });
  }
  return { rows, hasVariable };
}

/** Per category and kind, exclusive ms and count, from the roll-ups for whole UTC days in `[fromDay, toDay)`. */
export function rollupTotals(c: Database, scope: string, scopeId: string, fromDay: number, toDay: number): [Category, SpanKind, number, number][] {
  const out: [Category, SpanKind, number, number][] = [];
  for (const r of c
    .query<{ cat: number; kind: number; ms: number; n: number }, [string, string, number, number]>(
      `SELECT cat, kind, SUM(ms) AS ms, SUM(n) AS n FROM time_rollups
       WHERE scope = ?1 AND scope_id = ?2 AND day >= ?3 AND day < ?4 GROUP BY cat, kind`,
    )
    .all(scope, scopeId, fromDay, toDay)) {
    const cat = categoryOfCode(r.cat);
    const kind = kindOf(r.kind);
    if (cat && kind) out.push([cat, kind, r.ms, r.n]);
  }
  return out;
}
