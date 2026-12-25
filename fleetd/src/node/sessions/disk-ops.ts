// What runs on the threads that own `sessions.sqlite` (./disk-worker.ts), and the schema both the file and the node's
// memory have. The node's own thread never reads or writes the file: on a busy disk one page of it can take seconds.
import type { Database } from "bun:sqlite";
import { STORAGE_SCHEMA } from "../storage_schema.ts";
import type { MachineEvent, MachineEventFrame, ThreadItem, ThreadMessage, WindowEntry } from "./types.ts";

/** The span outbox keeps at most this many rows, and none older than SPANS_KEPT_MS, while the hub is away. Past either
 * bound the oldest rows go and one `gap` span says how many, so the loss shows in coverage. The gap spans these drops
 * add have keys under `node/gap/`. */
export const SPANS_KEPT = 500_000;
export const SPANS_KEPT_MS = 7 * 24 * 3600 * 1000;
const SPANS_DROP_BATCH = 5_000;
/** Rows the items prune looks at per read. */
export const ITEMS_PRUNE_BATCH = 500;
/** Of a session's messages and of its steps, the newest this many are in the node's memory while it's loaded. */
export const IN_MEMORY = 200;
/** Of a session's messages, the newest this many are shown or read again; past them, only what each run was asked. */
export const SHOWN_MESSAGES = 500;
/** Sessions the daily prune looks at per read. */
export const SESSIONS_PRUNE_BATCH = 100;

export const TURN_HISTORY = `json_extract(json, '$.status') IS NOT 'completed'
  OR json_extract(json, '$.joinedTo') IS NOT NULL OR json_extract(json, '$.supersededBy') IS NOT NULL
  OR json_array_length(json, '$.carriedRunIds') > 0 OR json_extract(json, '$.failure.class') = 'sandbox'`;

/** Of `messages`: neither what a run not over yet was asked, nor its session's first, which are read whatever their age. */
export const ASKED_NOW = `NOT EXISTS (SELECT 1 FROM runs WHERE runs.session_id = messages.session_id AND runs.id = messages.id
  AND (ordinal = 1 OR json_extract(runs.json, '$.status') IN ('queued', 'starting', 'running', 'waiting')))`;

/** The sessions a starting node has something to do for: a host or run of theirs may go on, or others share what they
 * keep. Indexed, as reading every session a machine ever had takes minutes on a busy disk; a change here needs a new
 * name for the index, or a node that has the old one can't use it. */
export const UNSETTLED = `json_extract(local, '$.pid') IS NOT NULL OR json_extract(local, '$.scratchOf') IS NOT NULL
  OR json_extract(local, '$.legacyWaiting') IS NOT NULL OR json_array_length(local, '$.monitors') > 0
  OR json_extract(summary, '$.activeRunId') IS NOT NULL OR json_extract(summary, '$.pendingPermission') IS NOT NULL`;
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, summary TEXT NOT NULL, local TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_unsettled ON sessions (id) WHERE ${UNSETTLED};
CREATE TABLE IF NOT EXISTS prompts (hash TEXT PRIMARY KEY, text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  session_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL, json TEXT NOT NULL,
  PRIMARY KEY (session_id, id));
CREATE INDEX IF NOT EXISTS runs_by_ordinal ON runs (session_id, ordinal);
CREATE INDEX IF NOT EXISTS runs_turn_history ON runs (session_id, ordinal) WHERE ${TURN_HISTORY};
CREATE TABLE IF NOT EXISTS messages (
  rid INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL,
  UNIQUE (session_id, id));
CREATE INDEX IF NOT EXISTS messages_by_session ON messages (session_id, rid);
CREATE TABLE IF NOT EXISTS items (
  rid INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL,
  UNIQUE (session_id, id));
CREATE INDEX IF NOT EXISTS items_by_session ON items (session_id, rid);
CREATE TABLE IF NOT EXISTS machine_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS spans (
  rid INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, at_ms INTEGER NOT NULL, json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS spans_by_at ON spans (at_ms);
CREATE TABLE IF NOT EXISTS bench_checkouts (session TEXT PRIMARY KEY, project TEXT NOT NULL, checkout TEXT NOT NULL);
${STORAGE_SCHEMA}
`;
/** The schema a file has, in its `user_version`. */
export const SCHEMA_VERSION = 2;

export type Value = string | number | bigint | null | Uint8Array<ArrayBuffer>;
/** A write as it goes to the file: a statement, or one of `writes`. */
export type Write = [sql: string, params: Value[]] | { [K in keyof Writes]: { op: K; args: Args<Writes[K]> } }[keyof Writes];
export type Args<F> = F extends (db: Database, ...rest: infer A) => unknown ? A : never;

type Row = [rid: number, id: string, json: string];
/** A session as the file has it: its row, its runs, its newest messages and steps, and the ids of the older ones. */
export type Kept = {
  row: [id: string, project: string, summary: string, local: string];
  runs: [id: string, ordinal: number, json: string][];
  messages: Row[];
  items: Row[];
  older: { messages: string[]; items: string[] };
};

/** The tables the node keeps whole in memory. */
export const WHOLE = ["projects", "bench_checkouts", "storage_paths", "storage_leases", "storage_ended", "storage_deferred", "storage_pending", "storage_ignored"] as const;

const hashOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** A session's `local` as its row was written, its prompt back in it if `sharePrompt` took it out. */
function whole(db: Database, local: string): string {
  const { promptHash, ...rest } = local.includes('"promptHash":') ? (JSON.parse(local) as Record<string, unknown>) : {};
  if (typeof promptHash !== "string") return local;
  return JSON.stringify({ ...rest, systemPrompt: db.query<{ text: string }, [string]>("SELECT text FROM prompts WHERE hash = ?").get(promptHash)?.text });
}

function kept(db: Database, id: string): Kept | undefined {
  const row = db.query<{ project_id: string; summary: string; local: string }, [string]>("SELECT project_id, summary, local FROM sessions WHERE id = ?").get(id);
  if (!row) return undefined;
  const part = (table: "messages" | "items", also = "") => {
    const from = db.query<{ rid: number }, [string]>(`SELECT rid FROM ${table} WHERE session_id = ? ORDER BY rid DESC LIMIT 1 OFFSET ${IN_MEMORY - 1}`).get(id)?.rid ?? 0;
    const rows = db.query<{ rid: number; id: string; json: string }, [string, number]>(`SELECT rid, id, json FROM ${table} WHERE session_id = ?1 AND (rid >= ?2 ${also}) ORDER BY rid`).all(id, from);
    const here = new Set(rows.map((r) => r.id));
    const older = from === 0 ? [] : db.query<{ id: string }, [string]>(`SELECT id FROM ${table} WHERE session_id = ?`).all(id).flatMap((r) => (here.has(r.id) ? [] : [r.id]));
    return { rows: rows.map((r): Row => [r.rid, r.id, r.json]), older };
  };
  const messages = part("messages", `OR NOT (${ASKED_NOW})`);
  const items = part("items");
  return {
    row: [id, row.project_id, row.summary, whole(db, row.local)],
    runs: db.query<{ id: string; ordinal: number; json: string }, [string]>("SELECT id, ordinal, json FROM runs WHERE session_id = ? ORDER BY ordinal").all(id).map((r) => [r.id, r.ordinal, r.json]),
    messages: messages.rows,
    items: items.rows,
    older: { messages: messages.older, items: items.older },
  };
}

export const seqOf = (db: Database, table: string) => db.query<{ seq: number }, [string]>("SELECT seq FROM sqlite_sequence WHERE name = ?").get(table)?.seq ?? 0;

function row(db: Database, table: "messages" | "items", sessionId: string, id: string): Row | undefined {
  const row = db.query<{ rid: number; json: string }, [string, string]>(`SELECT rid, json FROM ${table} WHERE session_id = ? AND id = ?`).get(sessionId, id);
  return row ? [row.rid, id, row.json] : undefined;
}

type EventRow = { seq: number; at: string; json: string };
const event = (r: EventRow): MachineEventFrame => ({ seq: r.seq, at: r.at, event: JSON.parse(r.json) as MachineEvent });

export const reads = {
  /** What a starting node needs: the tables kept whole, the sessions it has something to do for and the last numbers
   * given out. */
  start(db: Database): { tables: Record<string, Record<string, Value>[]>; unsettled: Kept[]; seqs: Record<"messages" | "items" | "machine_events", number> } {
    return {
      tables: Object.fromEntries(WHOLE.map((table) => [table, db.query<Record<string, Value>, []>(`SELECT * FROM ${table}`).all()])),
      unsettled: db.query<{ id: string }, []>(`SELECT id FROM sessions INDEXED BY sessions_unsettled WHERE ${UNSETTLED} ORDER BY rowid`).all().map((r) => kept(db, r.id)!),
      seqs: { messages: seqOf(db, "messages"), items: seqOf(db, "items"), machine_events: seqOf(db, "machine_events") },
    };
  },
  /** The ids of the next sessions after `after`. */
  sessionIds: (db: Database, after: string, limit: number) => db.query<{ id: string }, [string, number]>("SELECT id FROM sessions WHERE id > ? ORDER BY id LIMIT ?").all(after, limit).map((r) => r.id),
  /** Those of `ids` there is a session of. */
  known: (db: Database, ids: string[]) => ids.filter((id) => db.query("SELECT 1 FROM sessions WHERE id = ?").get(id) !== null),
  kept,
  row,
  /** A session's newest `limit` messages or steps, oldest first. */
  newest(db: Database, table: "messages" | "items", sessionId: string, limit: number): string[] {
    return db.query<{ json: string }, [string, number]>(`SELECT json FROM ${table} WHERE session_id = ? ORDER BY rid DESC LIMIT ?`).all(sessionId, limit).map((r) => r.json).reverse();
  },
  /** Sessions after row `after`, a project's if it names one, with `local` when it is asked for. */
  sessions(db: Database, after: number, limit: number, local: boolean, projectId: string | null): { rowid: number; summary: string; local?: string }[] {
    return db.query<{ rowid: number; summary: string; local?: string }, [number, number, string | null]>(`SELECT rowid, summary${local ? ", local" : ""} FROM sessions WHERE rowid > ?1 AND (?3 IS NULL OR project_id = ?3) ORDER BY rowid LIMIT ?2`).all(after, limit, projectId)
      .map((r) => (r.local === undefined ? r : { ...r, local: whole(db, r.local) }));
  },
  /** The items around `itemId` and the messages between them, in time order; with the index of the item. */
  window(db: Database, sessionId: string, itemId: string, before: number, after: number): [WindowEntry[], number | undefined] {
    const rid = db.query<{ rid: number }, [string, string]>("SELECT rid FROM items WHERE session_id = ? AND id = ?").get(sessionId, itemId)?.rid;
    if (rid === undefined) {
      const message = row(db, "messages", sessionId, itemId);
      return message ? [[{ kind: "message", ...(JSON.parse(message[2]) as ThreadMessage) }], 0] : [[], undefined];
    }
    const read = (sql: string, limit: number) =>
      db
        .query<{ json: string }, [string, number, number]>(sql)
        .all(sessionId, rid, limit)
        .map((r) => JSON.parse(r.json) as ThreadItem);
    const older = read("SELECT json FROM items WHERE session_id = ? AND rid < ? ORDER BY rid DESC LIMIT ?", before).reverse();
    const newer = read("SELECT json FROM items WHERE session_id = ? AND rid > ? ORDER BY rid LIMIT ?", after);
    const focus = JSON.parse(db.query<{ json: string }, [number]>("SELECT json FROM items WHERE rid = ?").get(rid)!.json) as ThreadItem;
    const first = (older[0] ?? focus).startedAt;
    const last = (newer[newer.length - 1] ?? focus).updatedAt;
    const messages = db
      .query<{ json: string }, [string]>(`SELECT json FROM messages WHERE session_id = ? ORDER BY rid DESC LIMIT ${SHOWN_MESSAGES}`)
      .all(sessionId)
      .map((r) => JSON.parse(r.json) as ThreadMessage)
      .filter((m) => m.createdAt >= first && m.createdAt <= last)
      .slice(0, before + after + 1);
    const entries: [string, WindowEntry][] = [
      ...[...older, focus, ...newer].map((i): [string, WindowEntry] => [i.startedAt, Object.assign({ kind: "item" }, i)]),
      ...messages.map((m): [string, WindowEntry] => [m.createdAt, { kind: "message", ...m }]),
    ];
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const at = entries.findIndex(([, e]) => e.kind !== "message" && e.id === focus.id);
    return [entries.map(([, e]) => e), at < 0 ? undefined : at];
  },
  /** The events after `after`; undefined when neither it nor the next is there: some are no longer kept, or it was lost
   * with the computer's power, with others a subscriber was told. */
  eventsAfter(db: Database, after: number): MachineEventFrame[] | undefined {
    if (!db.query("SELECT 1 FROM machine_events WHERE seq IN (?, ?)").get(after, after + 1)) return undefined;
    return db.query<EventRow, [number]>("SELECT seq, at, json FROM machine_events WHERE seq > ? ORDER BY seq").all(after).map(event);
  },
  /** The steer receipts stored past `after` that are still kept, oldest first. */
  steerEventsAfter(db: Database, after: number): MachineEventFrame[] {
    return db.query<EventRow, [number]>("SELECT seq, at, json FROM machine_events WHERE seq > ? AND json_extract(json, '$.type') = 'steer' ORDER BY seq").all(after).map(event);
  },
  /** The newest outbox row ever written (0 when none). */
  spansHead: (db: Database) => seqOf(db, "spans"),
  spansAfter(db: Database, after: number, limit: number): [number, unknown][] {
    return db.query<{ rid: number; json: string }, [number, number]>("SELECT rid, json FROM spans WHERE rid > ? ORDER BY rid LIMIT ?").all(after, limit).map((r) => [r.rid, JSON.parse(r.json)]);
  },
  outputs: (db: Database, root: string) => db.query<{ files: Uint8Array<ArrayBuffer> }, [string]>("SELECT files FROM storage_outputs WHERE root = ?").get(root)?.files,
  /** Of the ITEMS_PRUNE_BATCH steps after row `after`, those last updated before `before`; and the row to go on after,
   * or undefined once the rest is newer: rows are numbered as they are first stored, so the oldest come first. */
  oldItems(db: Database, after: number, before: string): { old: [rid: number, session: string, id: string][]; next: number | undefined } {
    const rows = db
      .query<{ rid: number; session: string; id: string; at: string | null }, [number, number]>(
        "SELECT rid, session_id AS session, id, json_extract(json, '$.updatedAt') AS at FROM items WHERE rid > ? ORDER BY rid LIMIT ?",
      )
      .all(after, ITEMS_PRUNE_BATCH);
    const old = rows.filter((r) => r.at !== null && r.at < before);
    return { old: old.map((r) => [r.rid, r.session, r.id]), next: old.length ? rows.at(-1)!.rid : undefined };
  },
  /** Of the SESSIONS_PRUNE_BATCH sessions after row `after`: the messages nothing shows or reads any more, the prompts
   * still in the row of one last changed before `before`, and those kept in `prompts`; and the row to go on after, or
   * undefined at the end. */
  spare(db: Database, after: number, before: string): { messages: [rid: number, session: string, id: string][]; own: [id: string, hash: string][]; shared: string[]; next: number | undefined } {
    const rows = db
      .query<{ rowid: number; id: string; own: string | null; shared: string | null }, [number, string, number]>(
        `SELECT rowid, id, IIF(json_extract(summary, '$.updatedAt') < ?2, json_extract(local, '$.systemPrompt'), NULL) AS own,
           json_extract(local, '$.promptHash') AS shared FROM sessions WHERE rowid > ?1 ORDER BY rowid LIMIT ?3`,
      )
      .all(after, before, SESSIONS_PRUNE_BATCH);
    const unseen = db.query<{ rid: number; id: string }, [string]>(
      `SELECT rid, id FROM messages WHERE session_id = ?1
         AND rid < (SELECT rid FROM messages WHERE session_id = ?1 ORDER BY rid DESC LIMIT 1 OFFSET ${SHOWN_MESSAGES - 1})
         AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.session_id = ?1 AND runs.id = messages.id)`,
    );
    return {
      messages: rows.flatMap((r) => unseen.all(r.id).map((m): [number, string, string] => [m.rid, r.id, m.id])),
      own: rows.flatMap((r) => (r.own ? [[r.id, hashOf(r.own)] as [string, string]] : [])),
      shared: rows.flatMap((r) => r.shared ?? []),
      next: rows.length < SESSIONS_PRUNE_BATCH ? undefined : rows.at(-1)!.rowid,
    };
  },
  promptHashes: (db: Database) => db.query<{ hash: string }, []>("SELECT hash FROM prompts").all().map((r) => r.hash),
  /** Moves the log into the database, on a thread nothing the node sends waits for: its syncs take seconds on a busy disk. */
  checkpoint(db: Database): void {
    db.run("PRAGMA wal_checkpoint(PASSIVE)");
  },
};
export type Reads = typeof reads;

/** The rid of the last gap span the outbox's drops added, by connection: later drops raise its count while it's still
 * in the outbox and not sent yet. */
const openGap = new WeakMap<Database, number>();

export const writes = {
  /** Appends spans to the outbox, then holds the outbox to its bounds. `sent` is the newest row sent to the hub: a gap
   * span past it may still take a later drop's count. */
  spans(db: Database, spans: { sessionId: string; endMs: number }[], nowMs: number, kept: number, sent: number): void {
    const put = db.query("INSERT INTO spans (session_id, at_ms, json) VALUES (?, ?, ?)");
    for (const span of spans) put.run(span.sessionId, span.endMs, JSON.stringify(span));
    boundSpans(db, nowMs, kept, sent);
  },
  /** Moves a session's prompt to `prompts`, where all that have the same one share it, unless it has another by now. A
   * session that changes again gets its own back in its row. */
  sharePrompt(db: Database, sessionId: string, hash: string): void {
    const { systemPrompt, ...rest } = JSON.parse(db.query<{ local: string }, [string]>("SELECT local FROM sessions WHERE id = ?").get(sessionId)?.local ?? "{}") as Record<string, unknown>;
    if (typeof systemPrompt !== "string" || hashOf(systemPrompt) !== hash) return;
    db.query("INSERT OR IGNORE INTO prompts VALUES (?, ?)").run(hash, systemPrompt);
    db.query("UPDATE sessions SET local = ? WHERE id = ?").run(JSON.stringify({ ...rest, promptHash: hash }), sessionId);
  },
  /** Gives back a few pages at a time what a file that can shrink has free. */
  shrink(db: Database): void {
    db.run("PRAGMA incremental_vacuum(128)");
  },
};
export type Writes = typeof writes;

/** Rows go only from the oldest end (acks and drops), so the row count is `max - min + 1`. A drop raises the count of
 * the last gap span the drops added while it's still here and not sent (the hub ignores a span it has already), so a
 * long outage costs one gap row, not one per span; else it adds a gap span, and leaves room for it. A gap span
 * dropped in turn passes its count on, unless it was sent. As store.rs. */
function boundSpans(db: Database, nowMs: number, kept: number, sent: number): void {
  for (;;) {
    // Each bound a lookup, as a full outbox takes this on every put: one MIN and one MAX in the same SELECT scan the
    // table, and so does the first young row's scan unless the oldest row is young.
    const { min, max } = db
      .query<{ min: number | null; max: number | null }, []>("SELECT (SELECT MIN(rid) FROM spans) AS min, (SELECT MAX(rid) FROM spans) AS max")
      .get()!;
    if (min === null || max === null) return;
    const cutoff = nowMs - SPANS_KEPT_MS;
    const oldest = db.query<{ at: number }, [number]>("SELECT at_ms AS at FROM spans WHERE rid = ?").get(min)!.at;
    const firstYoung = oldest >= cutoff ? min : db.query<{ r: number | null }, [number]>("SELECT MIN(rid) AS r FROM spans WHERE at_ms >= ?").get(cutoff)!.r;
    const byAge = firstYoung === null ? max : firstYoung - 1;
    const uptoWith = (room: number) => Math.min(Math.max(byAge, max - min + 1 > kept ? max - kept + room : min - 1), min + SPANS_DROP_BATCH - 1);
    const rid = openGap.get(db) ?? 0;
    const open = rid > uptoWith(0) && rid > sent ? db.query<{ json: string }, [number]>("SELECT json FROM spans WHERE rid = ?").get(rid) : null;
    const upto = open ? uptoWith(0) : uptoWith(1);
    if (upto < min) return;
    const dropped = db
      .query<{ n: number; first: number; last: number; session: string }, [number, number]>(
        `WITH d AS (SELECT session_id, at_ms, json, rid > ?2 AND json_extract(json, '$.key') LIKE 'node/gap/%' AS gap
           FROM spans WHERE rid <= ?1)
         SELECT SUM(IIF(gap, COALESCE(json_extract(json, '$.extra.count'), 1), 1)) AS n,
           MIN(IIF(gap, json_extract(json, '$.startMs'), at_ms)) AS first,
           MAX(IIF(gap, json_extract(json, '$.endMs'), at_ms)) AS last, MIN(session_id) AS session FROM d`,
      )
      .get(upto, sent)!;
    db.query("DELETE FROM spans WHERE rid <= ?").run(upto);
    if (open) {
      const gap = JSON.parse(open.json) as { startMs?: number; endMs?: number; extra?: { count?: number } };
      gap.startMs = Math.max(0, Math.min(gap.startMs ?? dropped.first, dropped.first));
      gap.endMs = Math.max(0, gap.endMs ?? dropped.last, dropped.last);
      gap.extra = { ...gap.extra, count: (gap.extra?.count ?? 0) + dropped.n };
      db.query("UPDATE spans SET at_ms = ?, json = ? WHERE rid = ?").run(nowMs, JSON.stringify(gap), rid);
      continue;
    }
    const gap = {
      key: `node/gap/${upto}`,
      kind: "gap",
      sessionId: dropped.session,
      startMs: Math.max(0, dropped.first),
      endMs: Math.max(0, dropped.last, dropped.first),
      status: "incomplete",
      extra: { count: dropped.n, reason: "the node's span outbox was full while the workspace was away" },
    };
    openGap.set(db, Number(db.query("INSERT INTO spans (session_id, at_ms, json) VALUES (?, ?, ?)").run(dropped.session, nowMs, JSON.stringify(gap)).lastInsertRowid));
    console.warn(`${new Date().toISOString()} WARN span outbox full: dropped the oldest spans {"dropped":${dropped.n}}`);
  }
}
