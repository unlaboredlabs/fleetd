import { Database } from "bun:sqlite";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KEY_SHAPES } from "../../shared/session_copy.ts";

// Never let SQLite create a journal or follow a link in the running program's home. Copy a stable
// database and WAL into the host's own folder, then let SQLite read committed transactions there.
async function stamp(path: string, program: string) {
  const s = await lstat(path, { bigint: true }).catch(e => {
    if (e.code !== "ENOENT") throw e;
  });
  if (!s) return;
  if (!s.isFile() || s.nlink !== 1n) throw new Error(`unexpected ${program} database file`);
  return `${s.ino}:${s.size}:${s.ctimeNs}`;
}

export async function snapshot(program: string, source: string, dir: string, ready: (db: Database) => boolean, mask: (text: string) => string, maskBytes: (bytes: Uint8Array) => boolean) {
  const temp = await mkdtemp(join(dir, "conversation-"));
  const file = join(temp, "copy.db");
  try {
    const files = [source, source + "-wal"];
    const before = await Promise.all(files.map(path => stamp(path, program)));
    if (!before[0]) return;
    for (const [i, path] of files.entries()) {
      if (!before[i]) continue;
      const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const actual = await realpath(process.platform === "linux" ? `/proc/self/fd/${f.fd}` : path);
        if (actual !== path || !(await f.stat()).isFile()) throw new Error(`unexpected ${program} database path`);
        await writeFile(i ? file + "-wal" : file, await f.readFile());
      } finally {
        await f.close();
      }
    }
    const after = await Promise.all(files.map(path => stamp(path, program)));
    if (before.some((s, i) => after[i] !== s)) return;
    const db = new Database(file, { readwrite: true, create: false });
    try {
      db.run("PRAGMA trusted_schema = OFF");
      if (!ready(db)) return;
      db.run("PRAGMA journal_mode = DELETE");
      db.transaction(() => scrub(db, mask, maskBytes))();
      db.run("VACUUM");
      return db.serialize();
    } finally {
      db.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// A failed mask aborts the checkpoint. The programs' protobuf fields must keep their exact byte length.
function scrub(db: Database, mask: (text: string) => string, maskBytes: (bytes: Uint8Array) => boolean) {
  const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
  for (const { name } of db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    const table = quote(name);
    for (const { name } of db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all()) {
      const column = quote(name);
      const query = db.query<{ id: number; v: string | Uint8Array }, []>(`SELECT rowid AS id, ${column} AS v FROM ${table} WHERE typeof(${column}) IN ('text','blob')`);
      for (const { id, v } of query.all()) {
        let next: string | Uint8Array;
        if (typeof v === "string") {
          next = mask(v);
          if (next === v) continue;
        } else {
          const blob = Buffer.from(v);
          const text = blob.toString("latin1");
          let changed = maskBytes(blob);
          for (const shape of KEY_SHAPES) for (const match of text.matchAll(shape)) {
            blob.fill(42, match.index, match.index + match[0].length);
            changed = true;
          }
          if (!changed) continue;
          next = blob;
        }
        db.query(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(next, id);
      }
    }
  }
}
