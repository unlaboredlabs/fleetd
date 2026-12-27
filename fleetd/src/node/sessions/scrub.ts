// Claude's own copy of a session's conversation (`<config dir>/projects/<cwd>/<id>.jsonl`, what `--resume` reads)
// keeps what its commands printed as they printed it: the node masks only what it stores and sends. Once the
// session's claude has exited, each line holding a secret's value or a piece of one, or a private key's PEM block, is
// written again masked (../mask.ts), so the file keeps none either. Every other line stays byte for byte, and a session
// resumes from it as before. The model itself saw what a command printed: that can't be taken back.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Masker, type PicturePlaces } from "../mask.ts";
import { sessionFile } from "../runner/claude.ts";
import * as opencodeDb from "../runner/opencode_db.ts";

/** Where Grok 2.0.25 keeps a picture a tool answered, by table and column. Antigravity's databases have no such place. */
const GROK_PICTURES: Readonly<Record<string, PicturePlaces>> = {
  "cursorDiskKV.value": [["content", "*", "experimental_content", "*", "data"]],
};

/** Scrubs secrets in-place from every text and BLOB column of a SQLite database (e.g. Antigravity's `conversations/<conv>.db`),
 * preserving exact byte length in BLOBs so protobuf wire framing stays valid. `pictures`: where it keeps pictures, by table
 * and column. */
export function scrubSqliteDb(dbPath: string, masker: Masker, pictures: Readonly<Record<string, PicturePlaces>> = {}): boolean {
  if (masker.empty) return false;
  let updated = false;
  try {
    const db = new Database(dbPath);
    try {
      db.run("PRAGMA secure_delete = ON");
      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      for (const { name } of tables) {
        try {
          const qTable = `"${name.replaceAll('"', '""')}"`;
          const cols = db.query<{ name: string; pk: number }, []>(`PRAGMA table_info(${qTable})`).all();
          if (cols.length === 0) continue;
          const pkCols = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
          const colList = cols.map((c) => `"${c.name.replaceAll('"', '""')}"`).join(", ");
          const usePk = pkCols.length > 0;
          const rows = db.query<Record<string, unknown>, []>(usePk ? `SELECT ${colList} FROM ${qTable}` : `SELECT _rowid_ AS _fleetd_rid, ${colList} FROM ${qTable}`).all();
          const whereClause = usePk ? pkCols.map((c) => `"${c.replaceAll('"', '""')}" = ?`).join(" AND ") : "_rowid_ = ?";
          for (const r of rows) {
            const keyParams = usePk ? pkCols.map((c) => r[c] as any) : [r._fleetd_rid as any];
            for (const col of cols) {
              const v = r[col.name];
              const qCol = `"${col.name.replaceAll('"', '""')}"`;
              if (typeof v === "string" && masker.finds(v)) {
                const masked = masker.cell(v, pictures[`${name}.${col.name}`]);
                if (masked !== v) {
                  db.query(`UPDATE ${qTable} SET ${qCol} = ? WHERE ${whereClause}`).run(masked, ...keyParams);
                  updated = true;
                }
              } else if (v instanceof Uint8Array) {
                const copy = new Uint8Array(v);
                if (masker.maskBytesInPlace(copy, pictures[`${name}.${col.name}`])) {
                  db.query(`UPDATE ${qTable} SET ${qCol} = ? WHERE ${whereClause}`).run(copy, ...keyParams);
                  updated = true;
                }
              }
            }
          }
        } catch {}
      }
      if (updated) {
        try {
          db.run("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch {}
      }
    } finally {
      db.close();
    }
  } catch {}
  return updated;
}

/** Masks `file`'s lines that hold one of `secrets` (in any form claude's JSON may write it) or a private key, and the
 * values `filled` into its browsers in every form a page shows them, as its pump masked them. Whether it changed. */
export function scrubTranscript(file: string, secrets: [name: string, value: string][], filled: [name: string, value: string][] = []): boolean {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const next = maskTranscript(text, secrets, filled);
  if (next === text) return false;
  const tmp = `${file}.scrub`;
  writeFileSync(tmp, next, { mode: statSync(file).mode & 0o777 });
  renameSync(tmp, file);
  return true;
}

/** `text` (a transcript's lines) with each line that holds one of `secrets` or `filled` (in any form claude's JSON may
 * write it) or a private key masked: its JSON's strings, or its text when it isn't JSON. Every other line stays byte
 * for byte; `text` itself when none changed. */
export function maskTranscript(text: string, secrets: [name: string, value: string][], filled: [name: string, value: string][] = []): string {
  // The thorough masker's forms include each value JSON-escaped: they find a line, the plain masker masks its strings.
  const finder = Masker.thorough([...secrets, ...filled]);
  const hit = (s: string) => finder.finds(s);
  return hit(text) ? maskLines(text, hit, maskerOf(secrets, filled)) : text;
}

const maskerOf = (secrets: [string, string][], filled: [string, string][]) => (filled.length ? new Masker(secrets).and(Masker.thorough(filled)) : new Masker(secrets));

/** Where a session's harness keeps its conversation. */
export type Conversation =
  | { claude: { configDir: string; cwd: string; id: string } }
  | { opencode: string; shapes?: boolean }
  | { grok: string }
  /** Antigravity's folders it may be in, and the file that names it there, without which the first folder's are all the
   * session's; and its Codex's. */
  | { agy: string[]; named: string; codex: string };

const under = (at: string, match: (name: string) => boolean): string[] =>
  !existsSync(at) ? [] : readdirSync(at, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? under(join(at, e.name), match) : match(e.name) ? [join(at, e.name)] : []));

const foldersIn = (at: string) => (existsSync(at) ? readdirSync(at, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name] : [])) : []);

/** Masks the session's secrets (and the values filled into its browsers) in the harness's own files of its conversation.
 * Seconds of work for a long one, so on a thread of its own (./masking.ts). */
export function scrubConversation(at: Conversation, secrets: [string, string][], filled: [string, string][]): void {
  const files: string[] = [];
  const dbs: string[] = [];
  if ("claude" in at) {
    const file = sessionFile(at.claude.configDir, at.claude.cwd, at.claude.id);
    if (file) files.push(file);
  } else if ("opencode" in at) {
    if (existsSync(at.opencode)) opencodeDb.mask(at.opencode, secrets, filled, at.shapes);
  } else if ("grok" in at) {
    const sessions = join(at.grok, "sessions");
    dbs.push(...foldersIn(sessions).map((name) => join(sessions, name, "session.sqlite")), join(at.grok, "data.sqlite"));
    files.push(...under(sessions, (name) => name.endsWith(".json") || name === "grok-last-turn-summary"));
  } else {
    files.push(...under(at.codex, (name) => name.endsWith(".jsonl")));
    let conversation = "";
    try {
      conversation = readFileSync(at.named, "utf8").trim();
    } catch {}
    for (const [i, root] of at.agy.entries()) {
      const brain = join(root, "antigravity-cli", "brain");
      for (const id of conversation ? [conversation] : i === 0 ? foldersIn(brain) : []) {
        files.push(...under(join(brain, id, ".system_generated"), (name) => name.endsWith(".jsonl") || name.endsWith(".txt")));
        dbs.push(join(root, "antigravity-cli", "conversations", `${id}.db`));
      }
    }
  }
  for (const file of files) scrubTranscript(file, secrets, filled);
  for (const db of dbs) if (existsSync(db)) scrubSqliteDb(db, maskerOf(secrets, filled), "grok" in at ? GROK_PICTURES : {});
}

function maskLines(text: string, hit: (s: string) => boolean, masker: Masker): string {
  const lines = text.split("\n");
  let changed = false;
  for (const [i, line] of lines.entries()) {
    if (!hit(line)) continue;
    let next: string;
    try {
      const entry = JSON.parse(line);
      next = JSON.stringify(masker.value(entry));
      if (next === JSON.stringify(entry)) continue;
    } catch {
      next = masker.text(line);
    }
    if (next === line) continue;
    lines[i] = next;
    changed = true;
  }
  return changed ? lines.join("\n") : text;
}
