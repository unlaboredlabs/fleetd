// Claude's own copy of a session's conversation (`<config dir>/projects/<cwd>/<id>.jsonl`, what `--resume` reads)
// keeps what its commands printed as they printed it: the node masks only what it stores and sends. Once the
// session's claude has exited, each line holding a secret's value or a piece of one, or a private key's PEM block, is
// written again masked (../mask.ts), so the file keeps none either. Every other line stays byte for byte, and a session
// resumes from it as before. The model itself saw what a command printed: that can't be taken back.
import { Database } from "bun:sqlite";
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { open, readFile, rename, rm, stat } from "node:fs/promises";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { Masker } from "../mask.ts";

/** Scrubs secrets in-place from every text and BLOB column of a SQLite database (e.g. Antigravity's `conversations/<conv>.db`),
 * preserving exact byte length in BLOBs so protobuf wire framing stays valid. */
export function scrubSqliteDb(dbPath: string, masker: Masker): boolean {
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
                const masked = masker.text(v);
                if (masked !== v) {
                  db.query(`UPDATE ${qTable} SET ${qCol} = ? WHERE ${whereClause}`).run(masked, ...keyParams);
                  updated = true;
                }
              } else if (v instanceof Uint8Array) {
                const copy = new Uint8Array(v);
                if (masker.maskBytesInPlace(copy)) {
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

const PIECE_BYTES = 1024 * 1024;

/** `scrubTranscript` for a session nothing resumes: whole lines about 1 MB at a time, the node's other work in between,
 * as a long conversation's file (hundreds of MB) otherwise holds up every session of the node for a second or more. */
export async function scrubTranscriptInPieces(file: string, secrets: [name: string, value: string][], filled: [name: string, value: string][] = []): Promise<boolean> {
  const whole = await readFile(file).catch(() => undefined);
  if (!whole) return false;
  const mask = transcriptMasker(secrets, filled);
  const pieces: Buffer[] = [];
  let changed = false;
  for (let from = 0; from < whole.length; ) {
    const newline = whole.indexOf(10, from + PIECE_BYTES);
    const to = newline < 0 ? whole.length : newline + 1;
    const piece = whole.subarray(from, to);
    const text = piece.toString("utf8");
    const next = mask(text);
    if (next !== text) changed = true;
    pieces.push(next === text ? piece : Buffer.from(next));
    from = to;
    await yieldTurn();
  }
  if (!changed) return false;
  const tmp = `${file}.scrub`;
  try {
    const out = await open(tmp, "w", (await stat(file)).mode & 0o777);
    try {
      for (const piece of pieces) await out.appendFile(piece);
    } finally {
      await out.close();
    }
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return true;
}

/** `text` (a transcript's lines) with each line that holds one of `secrets` or `filled` (in any form claude's JSON may
 * write it) or a private key masked: its JSON's strings, or its text when it isn't JSON. Every other line stays byte
 * for byte; `text` itself when none changed. */
export function maskTranscript(text: string, secrets: [name: string, value: string][], filled: [name: string, value: string][] = []): string {
  return transcriptMasker(secrets, filled)(text);
}

/** `maskTranscript` for these secrets, for a transcript taken in pieces of whole lines. */
function transcriptMasker(secrets: [name: string, value: string][], filled: [name: string, value: string][]): (text: string) => string {
  // The thorough masker's forms include each value JSON-escaped: they find a line, the plain masker masks its strings.
  const finder = Masker.thorough([...secrets, ...filled]);
  const hit = (s: string) => finder.finds(s);
  const masker = filled.length ? new Masker(secrets).and(Masker.thorough(filled)) : new Masker(secrets);
  return (text) => (hit(text) ? maskLines(text, hit, masker) : text);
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
