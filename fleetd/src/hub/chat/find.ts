// The chats' search engine: the full-text index `chat_find` (its migration says what it holds) and the one search that
// reads it, for a person's chat_find and the lead's chat_search alike. find_rules.ts has the rules a hit follows.
//
// The index is kept by temporary triggers on this connection (a trigger in the schema would need a place in an
// export's import), so a message is indexed as it is written, again when its text changes, and once a streamed one is
// final; a message still being written is in no search. SQL can't read a message as the chat shows it (a block by its
// words, a link by its label: find_rules' `indexedText`), so the triggers put its stored text and its tags, and the
// chat's own writes (`showIndexed`) and `fillStep` then put the words it shows in place of that text. A plain FTS5 table, which every SQLite a hub runs on has
// (macOS 12's 3.37 among them): it keeps its own copy of the text, so a row goes by its rowid alone. The messages written before the index, or by an import, are filled in by `fill` from the newest down, a batch
// at a time between the hub's other work; until it is done a search says `indexing` and finds in what is filled.
import type { Database } from "bun:sqlite";
import type { ChatAuthor, ChatFindHas, ChatMessage, PersonId, ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { FIND_COUNT_CAP, indexed as isIndexed, indexedText, phraseOf, type Term } from "./find_rules.ts";
import { visibleChatSql } from "./rules.ts";
import { readStored } from "./stored_answers.ts";

/** A search: its terms and filters, newest first from before message number `beforeN`. */
export type FindQuery = {
  terms: Term[];
  author?: ChatAuthor;
  personId?: PersonId;
  sinceMs?: number;
  /** Exclusive. */
  untilMs?: number;
  has?: ChatFindHas[];
  beforeN?: number;
  limit: number;
  /** Count every hit too, up to FIND_COUNT_CAP. */
  count?: boolean;
};

export type Found = { messages: ChatMessage[]; more: boolean; count?: number; countMore?: true; indexing?: true };

/** A tag word: a letter, then a value as hex, so any id is one word of letters and numbers. */
const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");
const HAS_TAG: Record<string, string> = { link: "hlink", image: "himage", file: "hfile", pr: "hpr" };

/** Whether a row's message is in the index: a whole message (not the row's first, empty write) once it is final. */
const indexed = (data: string) => `(json_extract(${data}, '$.messageId') IS NOT NULL AND json_extract(${data}, '$.state') IS NOT 'streaming')`;

/**
 * What the triggers put in `chat_find` for a message row: its stored text, which `showIndexed` then replaces with
 * find_rules' `indexedText`, and its tags by find_rules' `holds` (the same rules, in SQL): its bot, author and person, what it holds, and its UTC day and month, which a date filter narrows by.
 */
const textOf = (data: string) => `COALESCE(json_extract(${data}, '$.text'), '')`;
const tagsOf = (row: string) => {
  const data = `${row}.data`;
  const text = `json_extract(${data}, '$.text')`;
  const files = (cond: string) => `EXISTS (SELECT 1 FROM json_each(${data}, '$.attachments') WHERE json_extract(value, '$.mime') ${cond})`;
  const at = `${row}.created_ms / 1000, 'unixepoch'`;
  return `'p' || lower(hex(${row}.machine_id || '/' || ${row}.project_id))
    || ' a' || lower(hex(COALESCE(json_extract(${data}, '$.author'), '')))
    || COALESCE(' w' || lower(hex(json_extract(${data}, '$.person.personId'))), '')
    || CASE WHEN ${text} LIKE '%http://%' OR ${text} LIKE '%https://%' THEN ' hlink' ELSE '' END
    || CASE WHEN ${files("GLOB 'image/*'")} THEN ' himage' ELSE '' END
    || CASE WHEN ${files("NOT GLOB 'image/*'")} THEN ' hfile' ELSE '' END
    || CASE WHEN ${text} GLOB '*/pull/[0-9]*' OR ${text} GLOB '*#[0-9]*' THEN ' hpr' ELSE '' END
    || ' d' || strftime('%Y%m%d', ${at}) || ' u' || strftime('%Y%m', ${at})`;
};

const PUT = (row: string) => `INSERT OR REPLACE INTO chat_find (rowid, text, tags) VALUES (${row}.n, ${textOf(`${row}.data`)}, ${tagsOf(row)})`;
const CHANGED = ["text", "attachments", "author", "person"].map((f) => `json_extract(OLD.data, '$.${f}') IS NOT json_extract(NEW.data, '$.${f}')`).join(" OR ");
const TRIGGERS = `
  CREATE TEMP TRIGGER IF NOT EXISTS chat_find_insert AFTER INSERT ON main.chat_messages WHEN ${indexed("NEW.data")} BEGIN
    ${PUT("NEW")}; END;
  CREATE TEMP TRIGGER IF NOT EXISTS chat_find_update AFTER UPDATE OF data ON main.chat_messages
    WHEN ${indexed("NEW.data")} AND (NOT ${indexed("OLD.data")} OR ${CHANGED}) BEGIN
    ${PUT("NEW")}; END;
  CREATE TEMP TRIGGER IF NOT EXISTS chat_find_unindex AFTER UPDATE OF data ON main.chat_messages
    WHEN NOT ${indexed("NEW.data")} AND ${indexed("OLD.data")} BEGIN
    DELETE FROM chat_find WHERE rowid = OLD.n; END;
  CREATE TEMP TRIGGER IF NOT EXISTS chat_find_delete AFTER DELETE ON main.chat_messages BEGIN
    DELETE FROM chat_find WHERE rowid = OLD.n; END;`;

/** After the chat writes message row `n`: the index holds the words the chat shows of it, not its stored text. */
export function showIndexed(conn: Database, n: number, message: { text: string; state: string }): void {
  if (!isIndexed(message)) return;
  conn.query("UPDATE chat_find SET text = ?1 WHERE rowid = ?2").run(indexedText(message), n);
}

/** The messages filled per step, and the pause between steps. */
export const FILL_BATCH = 1000;
const FILL_PAUSE_MS = 5;

/** Sets up the index's upkeep on `conn`; a read-only connection writes nothing, so it only reads. */
export function keepIndex(conn: Database, readonly: boolean): void {
  if (readonly) return;
  conn.run(TRIGGERS);
}

/** The first message number not yet filled into the index from below (1 when it is all filled). */
export function unfilled(conn: Database): number {
  return conn.query<{ below: number }, []>("SELECT below FROM chat_find_built").get()?.below ?? 1;
}

/** Fills one batch below the mark; false when nothing is left. */
export function fillStep(conn: Database, batch = FILL_BATCH): boolean {
  const below = unfilled(conn);
  if (below <= 1) return false;
  const lo = Math.max(1, below - batch);
  conn.transaction(() => {
    conn
      .query(
        `INSERT OR REPLACE INTO chat_find (rowid, text, tags) SELECT m.n, ${textOf("m.data")}, ${tagsOf("m")}
         FROM chat_messages m WHERE m.n >= ?1 AND m.n < ?2 AND ${indexed("m.data")}`,
      )
      .run(lo, below);
    const rows = conn.query<{ n: number; data: string }, [number, number]>(`SELECT n, data FROM chat_messages m WHERE m.n >= ?1 AND m.n < ?2 AND ${indexed("m.data")}`).all(lo, below);
    for (const row of rows) {
      const text = (JSON.parse(row.data) as { text?: unknown }).text;
      showIndexed(conn, row.n, { text: typeof text === "string" ? text : "", state: "final" });
    }
    conn.query("UPDATE chat_find_built SET below = ?1").run(lo);
  })();
  return lo > 1;
}

/** Fills the index below its mark, a batch at a time with a pause between, until it is done or the hub stops. */
export async function fill(hub: Hub): Promise<void> {
  const conn = hub.db.conn;
  if (hub.db.readonly) return;
  while (!hub.shutdown.signal.aborted) {
    let more: boolean;
    try {
      more = fillStep(conn);
    } catch (error) {
      console.error(`chat search: filling the index failed: ${(error as Error).message}`);
      return;
    }
    if (!more) return;
    await Bun.sleep(FILL_PAUSE_MS);
  }
}

/** The other end of a date filter given only one: the chat's first moment, or one past its last (chat_by_time). */
function bounded(conn: Database, r: ProjectRef, q: FindQuery): FindQuery {
  if ((q.sinceMs === undefined) === (q.untilMs === undefined)) return q;
  const edge = conn
    .query<{ at: number | null }, [string, string]>(
      `SELECT ${q.sinceMs === undefined ? "MIN" : "MAX"}(created_ms) AS at FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2`,
    )
    .get(r.machineId, r.projectId);
  return q.sinceMs === undefined ? { ...q, sinceMs: edge?.at ?? 0 } : { ...q, untilMs: (edge?.at ?? q.sinceMs) + 1 };
}

/** The MATCH expression of `q` in `r`'s chat. */
function matchOf(r: ProjectRef, q: FindQuery): string {
  const parts = [`tags : p${hex(`${r.machineId}/${r.projectId}`)}`];
  if (q.author !== undefined) parts.push(`tags : a${hex(q.author)}`);
  if (q.personId !== undefined) parts.push(`tags : w${hex(q.personId)}`);
  for (const h of q.has ?? []) if (HAS_TAG[h]) parts.push(`tags : ${HAS_TAG[h]}`);
  const times = timeTags(q.sinceMs, q.untilMs);
  if (times !== undefined) parts.push(`tags : (${times.join(" OR ")})`);
  // Tokens are letters and numbers only (find_rules' tokensOf), so a quoted string needs no escaping.
  for (const t of q.terms) parts.push(`text : "${t.tokens.join(" ")}"${t.prefix ? "*" : ""}`);
  return parts.join(" AND ");
}

const DAY_MS = 86_400_000;
/** Past these many days a date filter narrows by month, past these many months by nothing but the time itself. */
const DAYS_MAX = 62;
const MONTHS_MAX = 240;

/**
 * The index's words for the UTC days (or months) that hold every moment from `sinceMs` up to `untilMs`: the time
 * itself is checked on each message too, so a message written late with an early time (an old order read in) is found
 * by its own time, never by where it sits in the chat.
 */
export function timeTags(sinceMs: number | undefined, untilMs: number | undefined): string[] | undefined {
  if (sinceMs === undefined || untilMs === undefined || untilMs <= sinceMs) return undefined;
  const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10).replaceAll("-", "");
  const first = Math.floor(sinceMs / DAY_MS);
  const last = Math.floor((untilMs - 1) / DAY_MS);
  if (last - first < DAYS_MAX) return Array.from({ length: last - first + 1 }, (_, i) => `d${ymd((first + i) * DAY_MS)}`);
  const month = (ms: number) => {
    const d = new Date(ms);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  };
  const [m0, m1] = [month(sinceMs), month(untilMs - 1)];
  if (m1 - m0 >= MONTHS_MAX) return undefined;
  return Array.from({ length: m1 - m0 + 1 }, (_, i) => `u${String(Math.floor((m0 + i) / 12))}${String(((m0 + i) % 12) + 1).padStart(2, "0")}`);
}

/** The bots a search over several covers, and the workspace's others, which it leaves out. */
export type Across = { bots: readonly ProjectRef[]; away: readonly ProjectRef[]; near?: ProjectRef | undefined };

/**
 * The messages holding every term in any of the chats of `bots`: the workspace's search (hub/find). Those holding them
 * in a row first, then those of the bot `near`, then the newest. Each is read by its number: the index `find` reads by
 * starts at one bot, and would be walked whole here.
 */
export function findAcross(conn: Database, { bots, away, near }: Across, terms: Term[], limit: number): Pick<Found, "messages" | "indexing"> {
  const tagsOfBots = (of: readonly ProjectRef[]) => `tags : (${of.map((r) => `p${hex(`${r.machineId}/${r.projectId}`)}`).join(" OR ")})`;
  const keys = JSON.stringify(bots.map((r) => `${r.machineId}/${r.projectId}`));
  const query = conn.query<{ n: number; near: number; data: string }, [string, number, string, string]>(
    `SELECT n, machine_id || '/' || project_id = ?4 AS near, data FROM chat_messages WHERE n IN (
       SELECT f.rowid FROM chat_find f CROSS JOIN chat_messages m NOT INDEXED ON m.n = CAST(f.rowid AS INTEGER)
       WHERE chat_find MATCH ?1 AND m.machine_id || '/' || m.project_id IN (SELECT value FROM json_each(?3)) AND ${visibleChatSql("m.data")}
       ORDER BY f.rowid DESC LIMIT ?2) ORDER BY n DESC`,
  );
  const look = (words: Term[], only?: ProjectRef) => {
    const text = words.map((t) => `text : "${t.tokens.join(" ")}"${t.prefix ? "*" : ""}`).join(" AND ");
    // Each bot named costs the index a look of its own, so the shorter list is named; the row itself says its bot.
    const match = only ? `${tagsOfBots([only])} AND ${text}` : away.length === 0 ? text : away.length < bots.length ? `(${text}) NOT ${tagsOfBots(away)}` : `${tagsOfBots(bots)} AND ${text}`;
    return query.all(match, limit, keys, near ? `${near.machineId}/${near.projectId}` : "");
  };
  const rows = new Map<number, string>();
  const add = (found: ReturnType<typeof look>) => {
    for (const row of found) if (rows.size < limit) rows.set(row.n, row.data);
  };
  const phrase = phraseOf(terms);
  if (phrase) {
    const all = look([phrase]);
    // Fewer than asked for are all there are, the open bot's among them: a phrase is mostly rare, its words are not.
    if (near) add(all.length < limit ? all.filter((row) => row.near === 1) : look([phrase], near));
    add(all);
  }
  if (rows.size < limit && near) add(look(terms, near));
  if (rows.size < limit) add(look(terms));
  return { messages: [...rows.values()].map((data) => readStored(conn, data)), ...(unfilled(conn) > 1 ? { indexing: true } : {}) };
}

function seekPins(conn: Database, r: ProjectRef, q: FindQuery): boolean {
  if (!q.has?.includes("pinned")) return false;
  if (!q.terms.length) return true;
  const [term] = q.terms;
  if (q.terms.length === 1 && term?.prefix && term.tokens.length === 1 && [2, 3].includes(term.tokens[0]!.length)) return true;
  return !conn.query("SELECT 1 FROM chat_message_pins WHERE machine_id = ?1 AND project_id = ?2 LIMIT 1 OFFSET 7").get(r.machineId, r.projectId);
}

/** The messages of `r`'s chat that `q` finds, newest first, and whether more are past them. */
export function find(conn: Database, r: ProjectRef, asked: FindQuery): Found {
  const q = bounded(conn, r, asked);
  const indexing = unfilled(conn) > 1 ? ({ indexing: true } as const) : {};
  let where = `chat_find MATCH ?1 AND f.rowid < ?2 AND m.machine_id = ?3 AND m.project_id = ?4 AND ${visibleChatSql("m.data")}`;
  const args: (string | number)[] = [matchOf(r, q), q.beforeN ?? Number.MAX_SAFE_INTEGER, r.machineId, r.projectId];
  if (q.sinceMs !== undefined) {
    args.push(q.sinceMs);
    where += ` AND m.created_ms >= ?${args.length}`;
  }
  if (q.untilMs !== undefined) {
    args.push(q.untilMs);
    where += ` AND m.created_ms < ?${args.length}`;
  }
  const pinsFirst = seekPins(conn, r, q);
  if (pinsFirst) where += " AND p.machine_id = ?3 AND p.project_id = ?4 AND p.message_n = f.rowid";
  else if (q.has?.includes("pinned")) where += " AND +f.rowid IN (SELECT message_n FROM chat_message_pins p WHERE p.machine_id = ?3 AND p.project_id = ?4)";
  const source = pinsFirst ? "chat_message_pins p CROSS JOIN chat_find f" : "chat_find f";
  const from = `FROM ${source} CROSS JOIN chat_messages m INDEXED BY chat_search_visible ON m.n = CAST(f.rowid AS INTEGER) WHERE ${where}`;
  const hits = `SELECT f.rowid AS id ${from} ORDER BY ${pinsFirst ? "p.message_n" : "f.rowid"} DESC LIMIT ?${args.length + 1}`;
  let sql: string;
  if (!q.count) {
    sql = `SELECT data FROM chat_messages WHERE n IN (${hits}) ORDER BY n DESC`;
  } else if (!indexing.indexing && !q.terms.length && !q.has?.length && q.author === undefined && q.personId === undefined &&
             q.sinceMs !== undefined && q.untilMs !== undefined) {
    sql = `SELECT data, (SELECT COUNT(*) FROM (
         SELECT 1 FROM chat_messages INDEXED BY chat_search_date
         WHERE machine_id = ?3 AND project_id = ?4 AND created_ms >= ?5 AND created_ms < ?6 AND n < ?2
           AND json_extract(data, '$.messageId') IS NOT NULL AND COALESCE(json_extract(data, '$.state'), '') <> 'streaming'
           AND ${visibleChatSql()} LIMIT ${FIND_COUNT_CAP + 1}
       )) AS total FROM chat_messages WHERE n IN (${hits}) ORDER BY n DESC`;
  } else {
    sql = `WITH hits AS MATERIALIZED (${hits})
       SELECT data, (SELECT COUNT(*) FROM hits) AS total FROM chat_messages
       WHERE n IN (SELECT id FROM hits ORDER BY id DESC LIMIT ?${args.length + 2}) ORDER BY n DESC`;
    args.push(Math.max(FIND_COUNT_CAP, q.limit) + 1);
  }
  const rows = conn.query<{ data: string; total?: number }, (string | number)[]>(sql).all(...args, q.limit + 1);
  const more = rows.length > q.limit;
  const out: Found = { messages: rows.slice(0, q.limit).map((row) => readStored(conn, row.data)), more, ...indexing };
  if (q.count) {
    const n = rows[0]?.total ?? 0;
    out.count = Math.min(n, FIND_COUNT_CAP);
    if (n > FIND_COUNT_CAP) out.countMore = true;
  }
  return out;
}
