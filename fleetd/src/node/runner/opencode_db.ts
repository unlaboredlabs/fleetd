// An OpenCode session's conversation: one SQLite database in its home (./opencode_spec.ts `DATABASE`). Copied whole
// while OpenCode writes it (`snapshot`, also `fleetd opencode-snapshot` in a box), masked (`mask`), and put into another
// home, where OpenCode resumes it (`place`, also `fleetd opencode-place`). OpenCode 2 keeps it in tables of its own and
// takes over what a 1.x left in the old ones when it first starts, so a copy may hold either, or both.
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { maskKeyText } from "../../shared/session_copy.ts";
import { Masker, type PicturePlaces } from "../mask.ts";
import { DATABASE } from "./opencode_spec.ts";

type Text = { r: number; v: string };
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const drop = (path: string) => ["", "-wal", "-shm", "-journal"].forEach((end) => rmSync(path + end, { force: true }));

function on<T>(path: string, use: (db: Database) => T): T {
  const db = new Database(path, { readwrite: true, create: false });
  try {
    db.run("PRAGMA busy_timeout = 10000");
    return use(db);
  } finally {
    db.close();
  }
}

const has = (db: Database, table: string): boolean => db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;

/** Whether OpenCode 2 has taken over all that a 1.x left here: until then the old tables are the conversation. */
const takenOver = (db: Database): boolean =>
  has(db, "session_v2") && (!has(db, "session") || !db.query("SELECT 1 FROM session LIMIT 1").get() || !!db.query("SELECT 1 FROM kv WHERE key = 'migration.v1-v2' AND json_extract(value, '$.phase') = 'completed'").get());

/** OpenCode 2 imports 1.x sessions in the background. Until it commits this one, ACP reports it missing. */
export function importing(home: string, id: string): boolean {
  const path = join(home, DATABASE);
  if (!existsSync(path)) return false;
  try {
    using db = new Database(path, { readonly: true });
    return has(db, "session") && !!db.query("SELECT 1 FROM session WHERE id = ?").get(id) &&
      !takenOver(db) && (!has(db, "session_v2") || !db.query("SELECT 1 FROM session_v2 WHERE id = ?").get(id));
  } catch {
    return false;
  }
}

/** Deletes what a shrunk conversation no longer reads: all before its last summary, but the messages that one keeps. */
function shorten(db: Database): void {
  for (const { id } of db.query<{ id: string }, []>("SELECT id FROM session_v2").all()) {
    const summary = db.query<{ seq: number; kept: string | null }, [string]>("SELECT seq, json_extract(data, '$.metadata.keepID') AS kept FROM session_message WHERE session_id = ? AND type = 'compaction' AND json_extract(data, '$.status') = 'completed' ORDER BY seq DESC LIMIT 1").get(id);
    if (!summary) continue;
    const first = db.query<{ seq: number }, [string, string | null]>("SELECT seq FROM session_message WHERE session_id = ? AND id = ?").get(id, summary.kept)?.seq ?? summary.seq;
    db.query("DELETE FROM session_part WHERE message_id IN (SELECT id FROM session_message WHERE session_id = ?1 AND seq < ?2)").run(id, first);
    db.query("DELETE FROM session_message WHERE session_id = ?1 AND seq < ?2").run(id, first);
  }
}

/** The same of a 1.x's tables. */
function shortenOld(db: Database): void {
  for (const { id } of db.query<{ id: string }, []>("SELECT id FROM session").all()) {
    const first = firstRead(db, id);
    if (!first) continue;
    const before = "SELECT id FROM message WHERE session_id = ?1 AND (time_created < ?2 OR (time_created = ?2 AND id < ?3))";
    db.query(`DELETE FROM part WHERE message_id IN (${before})`).run(id, first.t, first.id);
    db.query(`DELETE FROM message WHERE id IN (${before})`).run(id, first.t, first.id);
  }
}

/** The first message a shrunk 1.x conversation still sends the model: OpenCode keeps all before it, and never reads it. */
function firstRead(db: Database, session: string): { t: number; id: string } | undefined {
  const messages = db.query<{ id: string; t: number; data: string }, [string]>("SELECT id, time_created AS t, data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC").all(session);
  for (const { data } of messages) {
    const summary = JSON.parse(data) as { role?: string; summary?: unknown; finish?: string; error?: unknown; parentID?: string };
    if (summary.role !== "assistant" || !summary.summary || !summary.finish || summary.error) continue;
    const asked = db.query<{ data: string }, [string]>("SELECT data FROM part WHERE message_id = ?").all(summary.parentID ?? "").map((p) => JSON.parse(p.data) as { type?: string; tail_start_id?: string }).find((p) => p.type === "compaction");
    if (asked) return messages.find((m) => m.id === (asked.tail_start_id ?? summary.parentID));
  }
  return undefined;
}

/** Writes the conversation in `home` to `out`, one file, whole as of now, while OpenCode may be writing on: what the
 * model still reads of it, without OpenCode's own log of every change. False when there is none yet. */
export function snapshot(home: string, out: string): boolean {
  const from = join(home, DATABASE);
  if (!existsSync(from)) return false;
  const beside = `${out}.${process.pid}-${crypto.randomUUID()}`;
  try {
    // A read alone would do, but the last OpenCode may have left its latest writes in the file beside it.
    on(from, (db) => db.run("VACUUM INTO ?", [beside]));
    on(beside, (db) => {
      db.run("DELETE FROM event");
      if (takenOver(db)) {
        for (const table of ["part", "message", "session"]) if (has(db, table)) db.run(`DELETE FROM ${table}`);
        shorten(db);
      } else shortenOld(db);
      // What was deleted leaves the file too, and the file stands alone.
      db.run("PRAGMA journal_mode = DELETE");
      db.run("VACUUM");
    });
    renameSync(beside, out);
    return true;
  } finally {
    drop(beside);
  }
}

/** A stored message without its thoughts that `hold` one: OpenCode 2 keeps some in the message itself. */
function withoutThoughts(message: string, hold: (text: string) => boolean): string {
  const data = JSON.parse(message) as { content?: { type?: string }[] };
  if (!Array.isArray(data.content)) return message;
  return JSON.stringify({ ...data, content: data.content.filter((part) => part?.type !== "reasoning" || !hold(JSON.stringify(part))) });
}

/** Where OpenCode keeps pictures, by table and column: one sent with a message and one a tool answered, in 2.6.7 and then
 * in 1.19.6. */
const PICTURES: Readonly<Record<string, PicturePlaces>> = {
  "session_message.data": [["files", "*", "data"]],
  "session_part.data": [["state", "content", "*", "uri"]],
  "part.data": [["url"], ["state", "attachments", "*", "url"]],
};

/** Masks `secrets` in the database at `path`, and in every form a page shows them those `filled` into the session's
 * browsers; `shapes`: well-known keys as well, whoever's they are. A thought that holds one goes whole: masked, the
 * endpoint would refuse it for its signature. Throws when it can't. */
export function mask(path: string, secrets: [string, string][], filled: [string, string][], shapes = false): void {
  const finder = Masker.thorough([...secrets, ...filled]);
  const masker = new Masker(secrets).and(Masker.thorough(filled));
  const maskedCell = (text: string, pictures?: PicturePlaces) => {
    const shown = finder.finds(text) ? masker.cell(text, pictures) : text;
    return shapes ? maskKeyText(shown) : shown;
  };
  on(path, (db) => {
    db.run("PRAGMA secure_delete = ON");
    db.transaction(() => {
      for (const { name } of db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
        for (const column of db.query<{ name: string }, []>(`PRAGMA table_info(${quoted(name)})`).all()) {
          const [table, col] = [quoted(name), quoted(column.name)];
          const masked = (text: string) => maskedCell(text, PICTURES[`${name}.${column.name}`]);
          for (const { r, v } of db.query<Text, []>(`SELECT rowid AS r, ${col} AS v FROM ${table} WHERE typeof(${col}) = 'text'`).all()) {
            if (masked(v) === v) continue;
            const next = masked(name === "session_message" ? withoutThoughts(v, (text) => masked(text) !== text) : v);
            if ((name === "part" || name === "session_part") && v.includes('"type":"reasoning"')) db.query(`DELETE FROM ${table} WHERE rowid = ?`).run(r);
            else db.query(`UPDATE ${table} SET ${col} = ? WHERE rowid = ?`).run(next, r);
          }
        }
      }
    })();
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  });
}

/** Puts the copy at `from` where the OpenCode in `home` keeps its conversation, which goes on in the folder `cwd`; the
 * session's id there. */
export function place(from: string, home: string, cwd: string): string {
  const to = join(home, DATABASE);
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  const beside = `${to}.new`;
  drop(beside);
  copyFileSync(from, beside);
  const id = on(beside, (db) => {
    const tables = ["session_v2", "session"].filter((table) => has(db, table));
    // It works in the folder kept here, whatever folder it is resumed with.
    for (const table of tables) db.query(`UPDATE ${table} SET directory = ?, path = NULL`).run(cwd);
    return tables.map((table) => db.query<{ id: string }, []>(`SELECT id FROM ${table} WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT 1`).get()?.id).find((found) => found !== undefined);
  });
  if (id === undefined) throw new Error("the copy holds no conversation");
  drop(to);
  renameSync(beside, to);
  return id;
}

/** For a computer only this program reads and writes a database on:
 * `fleetd opencode-snapshot --home <OpenCode's home> --out <file>` (`snapshot`), and
 * `fleetd opencode-place --from <file> --home <OpenCode's home> --cwd <folder> --state <file>` (`place`, the
 * conversation's id written to the last). */
export function main(command: "opencode-snapshot" | "opencode-place", argv: string[]): number {
  const flags = command === "opencode-snapshot" ? ["--home", "--out"] : ["--from", "--home", "--cwd", "--state"];
  const given = flags.map((flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined)).filter((v) => v !== undefined && v !== "") as string[];
  if (given.length < flags.length) {
    console.error(`usage: fleetd ${command} ${flags.map((flag) => `${flag} <${flag === "--home" || flag === "--cwd" ? "folder" : "file"}>`).join(" ")}`);
    return 2;
  }
  if (command === "opencode-place") {
    const [from, home, cwd, state] = given as [string, string, string, string];
    try {
      writeFileSync(state, place(from, home, cwd), { mode: 0o600 });
      return 0;
    } catch (error) {
      console.error(`The OpenCode conversation in ${from} couldn't be put in ${home}: ${(error as Error).message}`);
      return 1;
    }
  }
  const [home, out] = given as [string, string];
  try {
    if (snapshot(home, out)) return 0;
    console.error(`There is no OpenCode conversation in ${home} yet.`);
  } catch (error) {
    console.error(`The OpenCode conversation in ${home} couldn't be copied: ${(error as Error).message}`);
  }
  return 1;
}
