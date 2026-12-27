// The hub's tables against the service's. The file carries a table as the hub has it (its columns,
// a BLOB as bytes, JSON as text); the service has the same tables with `team_id` first, a `data` column as jsonb, a
// rowid key counted per team (`fleetd_next('<table>')`), and a few columns of its own (decisions' search vector,
// an artifact version's object, a wake's number). The hub's shape is read from its own migrations (fleetd/gen/
// migrations) run on an empty SQLite database, the service's from information_schema: neither is written down here.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { HubExportMigration } from "fleetd/contracts";
import { MIGRATIONS } from "fleetd/gen/migrations";
import { PEOPLE_DIR, projectDirName, SHARED_TOPICS_DIR, USER_FILE } from "fleetd/hub/memory/target";
import type { Tx } from "../area.ts";

export type HubTable = { columns: string[]; autoincrement: boolean };

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
export { quoted };

/** The hub's migrations that `db` hasn't run, run in order and recorded as the hub records them. */
export function migrateStage(db: Database, migrations: readonly { name: string; sql: string }[]): void {
  db.run("CREATE TABLE IF NOT EXISTS migrations_applied (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL) WITHOUT ROWID");
  const ran = new Set(db.query<{ name: string }, []>("SELECT name FROM migrations_applied").all().map((m) => m.name));
  for (const m of migrations) {
    if (ran.has(m.name)) continue;
    db.transaction(() => {
      db.run(m.sql);
      db.query("INSERT INTO migrations_applied (name, sha256) VALUES (?, ?)").run(m.name, sha256(m.sql));
    })();
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The hub migrations the service's tables are at: every one of the package's (the schema test holds them to it). */
export const schemaAtPin = (): HubExportMigration[] => MIGRATIONS.map((m) => ({ name: m.name, sha256: sha256(m.sql) }));

/** The hub's tables by the package's migrations, each with its columns in order. About 50 ms; made per run, kept nowhere. */
export function hubTables(): Map<string, HubTable> {
  const db = new Database(":memory:");
  try {
    migrateStage(db, MIGRATIONS);
    return tablesOf(db);
  } finally {
    db.close();
  }
}

export function tablesOf(db: Database): Map<string, HubTable> {
  const out = new Map<string, HubTable>();
  for (const t of db.query<{ name: string; sql: string | null }, []>("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
    const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${quoted(t.name)})`).all().map((c) => c.name);
    out.set(t.name, { columns, autoincrement: /\bAUTOINCREMENT\b/i.test(t.sql ?? "") });
  }
  return out;
}

export type CloudColumn = { name: string; type: string; generated: boolean; counter?: string };
export type CloudTable = { columns: Map<string, CloudColumn> };

/** The service's tables among `names`, with their columns but `team_id`: type, generated or not, the counter of its default. */
export async function cloudTables(tx: Tx, names: readonly string[]): Promise<Map<string, CloudTable>> {
  const rows = await tx<{ table_name: string; column_name: string; data_type: string; is_generated: string; column_default: string | null }[]>`
    select table_name, column_name, data_type, is_generated, column_default from information_schema.columns
    where table_schema = current_schema() and table_name = any(string_to_array(${names.join(",")}, ',')) and column_name <> 'team_id'
    order by table_name, ordinal_position`;
  const out = new Map<string, CloudTable>();
  for (const r of rows) {
    let table = out.get(r.table_name);
    if (!table) out.set(r.table_name, (table = { columns: new Map() }));
    const counter = /^fleetd_next\('([a-z_]+)'(::text)?\)$/.exec(r.column_default ?? "")?.[1];
    table.columns.set(r.column_name, { name: r.column_name, type: r.data_type, generated: r.is_generated === "ALWAYS", ...(counter ? { counter } : {}) });
  }
  return out;
}

/**
 * A memory file's path under the hub's `memory/`: `user.md` and `user/<topic>.md`, `people/<person>.md` and
 * `people/<person>/<topic>.md`, or `<machine>/<project dir>/<name>`. A user topic's row is named `topics/<topic>.md`.
 */
export function memoryFile(machineId: string, projectId: string, personId: string, name: string): string {
  if (machineId === "" && projectId === "") {
    const topic = name.startsWith("topics/") ? name.slice("topics/".length) : undefined;
    if (personId === "") return topic === undefined ? USER_FILE : `${SHARED_TOPICS_DIR}/${topic}`;
    return topic === undefined ? `${PEOPLE_DIR}/${personId}.md` : `${PEOPLE_DIR}/${personId}/${topic}`;
  }
  return `${machineId}/${projectDirName({ machineId, projectId })}/${name}`;
}

/** A skill's folder under the hub's `skills/`: `global/<name>`, or `projects/<machine>/<project dir>/<name>`. */
export const skillDir = (machineId: string, projectId: string, name: string) =>
  machineId === "" && projectId === "" ? `global/${name}` : `projects/${machineId}/${projectDirName({ machineId, projectId })}/${name}`;

/** A prompt override's file under the hub's `prompts/`: `<id>.md`, or `projects/<key>/<id>.md` with the hub's hash of the project. */
export const promptFile = (machineId: string, projectId: string, id: string) =>
  machineId === "" && projectId === "" ? `${id}.md` : `projects/${projectKey(machineId, projectId)}/${id}.md`;

/** The hub's prompts/store.ts `projectKey`: its folder's name for a project's overrides. */
export const projectKey = (machineId: string, projectId: string) => sha256(`${machineId}\0${projectId}`).slice(0, 16);

/** An override file as the hub writes one, and back (the hub's prompts/store.ts `parseFile`). */
export const promptText = (text: string, base: string | null) => (base === null ? text : `---\nbase: ${base}\n---\n${text}`);
export function parsePrompt(raw: string): { text: string; base: string | null } {
  if (raw.startsWith("---\n")) {
    const rest = raw.slice(4);
    const end = rest.indexOf("\n---\n");
    if (end >= 0) {
      const front = rest.slice(0, end);
      if (front.split("\n").every((l) => l.includes(":"))) {
        const base = front.split("\n").find((l) => l.startsWith("base:"))?.slice(5).trim();
        return { text: rest.slice(end + 5), base: base || null };
      }
    }
  }
  return { text: raw, base: null };
}
