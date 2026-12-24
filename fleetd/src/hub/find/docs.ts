// The reports' and files' search index (`doc_find`; its migration says what it holds): a report by its newest version, a
// file by its name and, where the workspace can read it, its words. `catchUp` compares the index with what the workspace
// holds and writes the difference, a little at a time between the hub's other work: when the hub starts (the ones from
// before the index, or an import's), and after a file or report comes, changes or goes. A row whose file or report is
// gone finds nothing meanwhile, as every search reads the thing itself too (tools.ts).
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import type { ArtifactFormat, AttachmentMime } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { fileText, hasText, reportText } from "./doc_rules.ts";

const BATCH = 20;
const PAUSE_MS = 5;

type ReportRow = { project: string; name: string; version: number; title: string; format: string; content: string; at_ms: number };
type FileRow = { n: number; sha256: string; name: string; mime: string };

/** The newest version of every report, by its key. */
const NEWEST = "SELECT machine_id, project_id, name, MAX(version) AS version FROM artifact_versions GROUP BY machine_id, project_id, name";

/** Deletes the index rows whose file or report is gone. Returns how many went. */
export function dropGone(conn: Database): number {
  const gone = conn
    .query<{ id: number }, []>(
      `SELECT d.id FROM doc_find_rows d WHERE CASE WHEN d.file_n IS NOT NULL
         THEN NOT EXISTS (SELECT 1 FROM attachments a WHERE a.n = d.file_n)
         ELSE NOT EXISTS (SELECT 1 FROM artifact_versions v WHERE v.machine_id = substr(d.project, 1, instr(d.project, '/') - 1)
           AND v.project_id = substr(d.project, instr(d.project, '/') + 1) AND v.name = d.name) END`,
    )
    .all();
  for (const { id } of gone) {
    conn.query("DELETE FROM doc_find WHERE rowid = ?").run(id);
    conn.query("DELETE FROM doc_find_rows WHERE id = ?").run(id);
  }
  return gone.length;
}

/** Writes one row of the index in place of the one there was. */
function put(conn: Database, id: number, title: string, text: string): void {
  conn.query("DELETE FROM doc_find WHERE rowid = ?").run(id);
  conn.query("INSERT INTO doc_find (rowid, title, text) VALUES (?, ?, ?)").run(id, title, text);
}

function reportsLeft(conn: Database, limit: number): ReportRow[] {
  return conn
    .query<ReportRow, [number]>(
      `SELECT v.machine_id || '/' || v.project_id AS project, v.name, v.version, v.title, v.format, v.content, v.at_ms
       FROM (${NEWEST}) k JOIN artifact_versions v USING (machine_id, project_id, name, version)
       LEFT JOIN doc_find_rows d ON d.project = k.machine_id || '/' || k.project_id AND d.name = k.name
       WHERE d.version IS NOT k.version LIMIT ?1`,
    )
    .all(limit);
}

function filesLeft(conn: Database, limit: number): FileRow[] {
  return conn
    .query<FileRow, [number]>(
      `SELECT n, sha256, name, mime FROM attachments a
       WHERE NOT EXISTS (SELECT 1 FROM doc_find_rows d WHERE d.file_n = a.n) ORDER BY n DESC LIMIT ?1`,
    )
    .all(limit);
}

/** Indexes up to `limit` reports and files that aren't yet; whether any may be left. */
async function step(hub: Hub, limit = BATCH): Promise<boolean> {
  const conn = hub.db.conn;
  const reports = reportsLeft(conn, limit);
  for (const r of reports) {
    const text = reportText(r.format as ArtifactFormat, r.content);
    hub.db.transaction((c) => {
      const { id } = c
        .query<{ id: number }, [string, string, number, number]>(
          `INSERT INTO doc_find_rows (project, name, version, at_ms) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (project, name) DO UPDATE SET version = excluded.version, at_ms = excluded.at_ms RETURNING id`,
        )
        .get(r.project, r.name, r.version, r.at_ms)!;
      put(c, id, r.title, text);
    });
    await Bun.sleep(0);
  }
  const files = filesLeft(conn, limit);
  for (const f of files) {
    const mime = f.mime as AttachmentMime;
    let text = "";
    // A file whose bytes can't be read is found by its name.
    if (hub.config.home !== "" && hasText(mime)) {
      text = await Bun.file(join(hub.config.home, "attachments", f.sha256)).bytes().then((b) => fileText(mime, b)).catch(() => "");
    }
    hub.db.transaction((c) => {
      // Deleted while it was read.
      if (!c.query("SELECT 1 FROM attachments WHERE n = ?").get(f.n)) return;
      const { id } = c
        .query<{ id: number }, [number]>("INSERT INTO doc_find_rows (file_n) VALUES (?1) ON CONFLICT (file_n) DO UPDATE SET file_n = excluded.file_n RETURNING id")
        .get(f.n)!;
      put(c, id, f.name, text);
    });
    await Bun.sleep(0);
  }
  return reports.length === limit || files.length === limit;
}

/** One pass at a time; asked for while one runs, another follows it. */
class Keeper {
  private running: Promise<void> | undefined;
  private again = false;
  /** The first pass since the hub started is done: until then a search says it is still indexing. */
  ready = false;

  constructor(private readonly hub: Hub) {}

  catchUp(): Promise<void> {
    this.again = true;
    this.running ??= this.run().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async run(): Promise<void> {
    if (this.hub.db.readonly) return;
    try {
      // The write that asked for this finishes first.
      await Bun.sleep(0);
      while (this.again && !this.hub.shutdown.signal.aborted) {
        this.again = false;
        this.hub.db.transaction((c) => dropGone(c));
        while (!this.hub.shutdown.signal.aborted && (await step(this.hub))) await Bun.sleep(PAUSE_MS);
        this.ready = true;
      }
    } catch (error) {
      if (!this.hub.shutdown.signal.aborted) console.error(`search: indexing reports and files failed: ${(error as Error).message}`);
    }
  }
}

const keeper = (hub: Hub) => hub.area("find.docs", () => new Keeper(hub));

/** Brings the index up to what the workspace holds, in the background; resolves once it is. */
export const catchUp = (hub: Hub): Promise<void> => keeper(hub).catchUp();
/** Whether reports and files from before this start may still be missing from the index. */
export const stillIndexing = (hub: Hub): boolean => !keeper(hub).ready;
