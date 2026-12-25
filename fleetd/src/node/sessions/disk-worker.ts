// The threads that read and write `sessions.sqlite`: one writes, one reads and moves the log into the database. The
// first message opens the file; each later one is a batch to store in one transaction, or a read (./disk-ops.ts).
import { Database } from "bun:sqlite";
import { reads, SCHEMA, SCHEMA_VERSION, seqOf, writes, type Write } from "./disk-ops.ts";

export type DiskRequest = { open: string; writes: boolean } | { seq: number; batch: Write[] } | { id: number; read: string; args: unknown[] } | { close: true };
export type DiskReply =
  | { opened: true }
  | { failed: string }
  | { stored: number }
  /** The disk is full, or the database damaged: tried again until it goes through, which `stored` tells. */
  | { refused: { code: string; message: string } }
  | { id: number; value: unknown }
  | { id: number; error: string }
  | { closed: true };

declare const self: Worker;

const RETRY_MS = 250;
/** Refusals that pass, or that only a person can end: the write is kept and tried again. Any other is the write's own. */
const PASSES = /^SQLITE_(BUSY|FULL|IOERR|CORRUPT|NOTADB|READONLY|CANTOPEN|LOCKED|NOMEM)/;

let db: Database;
const queue: { seq: number; batch: Write[] }[] = [];
let storing = false;
/** The newest event as the file was opened, until a newer one is on the disk itself: every commit waits for the disk
 * until then, as the next start counts on from it (`SEQ_GAP` in ./store.ts). */
let openedSeq: number | undefined;

const reply = (message: DiskReply) => postMessage(message);
const codeOf = (error: unknown) => String((error as { code?: unknown }).code ?? "");

function store(batches: Write[][]): void {
  db
    .transaction(() => {
      for (const batch of batches)
        for (const write of batch) {
          if (Array.isArray(write)) db.query(write[0]).run(...write[1]);
          else (writes[write.op] as (db: Database, ...args: unknown[]) => void)(db, ...write.args);
        }
    })
    .immediate();
  if (openedSeq === undefined || seqOf(db, "machine_events") === openedSeq) return;
  openedSeq = undefined;
  db.run("PRAGMA synchronous = NORMAL");
}

/** Stores everything that came, as one transaction. False: refused for now. */
function step(): boolean {
  const taken = queue.slice();
  try {
    store(taken.map((q) => q.batch));
  } catch (error) {
    if (refused(error)) return false;
    // One of them can't be stored whatever is tried: the others are.
    for (const one of taken) {
      try {
        store([one.batch]);
      } catch (inner) {
        if (refused(inner)) return false;
        console.error(`${new Date().toISOString()} ERROR a change the node's database can't hold was left out: ${inner}`);
      }
      queue.shift();
      reply({ stored: one.seq });
    }
    return true;
  }
  queue.splice(0, taken.length);
  reply({ stored: taken.at(-1)!.seq });
  return true;
}

function refused(error: unknown): boolean {
  const code = codeOf(error);
  if (!PASSES.test(code)) return false;
  // Another program that holds it for a while lets go by itself.
  if (!/^SQLITE_(BUSY|LOCKED)/.test(code)) reply({ refused: { code, message: (error as Error).message } });
  return true;
}

function run(): void {
  storing = false;
  if (!queue.length) return;
  const wait = step() ? 0 : RETRY_MS;
  if (!queue.length) return;
  storing = true;
  setTimeout(run, wait);
}

self.onmessage = ({ data }: MessageEvent<DiskRequest>) => {
  if ("batch" in data) {
    queue.push(data);
    if (!storing) {
      storing = true;
      setImmediate(run);
    }
  } else if ("read" in data) {
    try {
      const read = () => (reads[data.read as keyof typeof reads] as (db: Database, ...args: unknown[]) => unknown)(db, ...data.args);
      // In a transaction, so all it reads is of one moment; a checkpoint can't run inside one.
      reply({ id: data.id, value: data.read === "checkpoint" ? read() : db.transaction(read)() });
    } catch (error) {
      reply({ id: data.id, error: (error as Error).message });
    }
  } else if ("open" in data) {
    try {
      db = new Database(data.open, { create: true, strict: true });
      db.run("PRAGMA busy_timeout = 5000");
      // Without it a Mac's disk may still hold a write in its own memory. On both threads: the log is written over once
      // the other one has moved it into the database.
      db.run("PRAGMA fullfsync = ON");
      if (data.writes) {
        if (db.query("PRAGMA page_count").values()[0]?.[0] === 0) db.run("PRAGMA auto_vacuum = INCREMENTAL");
        db.run("PRAGMA journal_mode = WAL");
        // NORMAL, which it soon has (`openedSeq`), syncs at checkpoints, not on every commit. The other thread makes them.
        db.run("PRAGMA synchronous = FULL");
        db.run("PRAGMA wal_autocheckpoint = 0");
        // Writes nothing to a file that has it all.
        db.transaction(() => {
          db.run(SCHEMA);
          if (db.query("PRAGMA user_version").values()[0]?.[0] !== SCHEMA_VERSION) db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        }).immediate();
        openedSeq = seqOf(db, "machine_events");
      } else db.run("PRAGMA synchronous = NORMAL");
      reply({ opened: true });
    } catch (error) {
      reply({ failed: (error as Error).message });
    }
  } else {
    db.close();
    reply({ closed: true });
  }
};
