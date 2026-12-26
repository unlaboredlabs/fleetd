import { Database } from "bun:sqlite";
import { afterAll, beforeAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { sha256 } from "../src/hub/auth/index.ts";
import { Deflater } from "../src/hub/link/deflate.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import type { Grant } from "../src/shared/contracts.ts";

/**
 * Leaves PLAYWRIGHT_BROWSERS_PATH unset while a file's tests run, as on a machine with no shared Playwright install.
 * A sandbox box names its own (/opt/ms-playwright, Chrome and ffmpeg in it), which tests of a node's own install and
 * of "no ffmpeg here" mustn't find. Call it at the top of the file.
 */
export function noSharedPlaywright(): void {
  const was = process.env.PLAYWRIGHT_BROWSERS_PATH;
  beforeAll(() => {
    delete process.env.PLAYWRIGHT_BROWSERS_PATH;
  });
  afterAll(() => {
    if (was !== undefined) process.env.PLAYWRIGHT_BROWSERS_PATH = was;
  });
}

/** A fresh directory under $TMPDIR, removed by the returned function. Never the live hub's home. */
export function tempHome(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-bun-test-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

let migrated: Uint8Array | undefined;

/** SHA-256 of the shipped migrations list, so a cached template file is never stale across migration edits. */
function migrationsKey(): string {
  const h = new Bun.CryptoHasher("sha256");
  for (const m of MIGRATIONS) h.update(m.name).update("\0").update(m.sql).update("\0");
  return h.digest("hex").slice(0, 16);
}

/**
 * Bytes of an empty migrated SQLite database (in DELETE journal mode so it works both on disk and with
 * `Database.deserialize`), cached per test run across parallel workers in FLEETD_TEST_TMPDIR.
 */
export function seedHubBytes(): Uint8Array {
  if (!migrated) {
    const cacheDir = process.env.FLEETD_TEST_TMPDIR;
    const cached = cacheDir ? join(cacheDir, `fleetd-migrated-${migrationsKey()}.sqlite`) : undefined;
    if (cached && existsSync(cached)) {
      try {
        migrated = readFileSync(cached);
      } catch {}
    }
    if (!migrated) {
      const build = tempHome();
      const path = join(build.dir, "hub.sqlite");
      const conn = new Database(path, { create: true, strict: true });
      conn.run("PRAGMA synchronous = OFF");
      conn.run("PRAGMA journal_mode = DELETE");
      migrate(conn, MIGRATIONS);
      conn.close();
      migrated = readFileSync(path);
      build.done();
      if (cached) {
        const tmp = `${cached}.${process.pid}.${Math.random().toString(36).slice(2)}`;
        try {
          writeFileSync(tmp, migrated, { mode: 0o600 });
          renameSync(tmp, cached);
        } catch {
          try {
            rmSync(tmp, { force: true });
          } catch {}
        }
      }
    }
  }
  return migrated;
}

/**
 * Writes `<dir>/hub.sqlite` already migrated, so `HubDb.open(dir)` (or a hub built on `dir`) only finds every migration
 * applied. Migrating a fresh file commits each of its migrations on its own and waits on fsync, which takes seconds on
 * a busy disk; this copies one database migrated once per test run (shared across parallel workers in FLEETD_TEST_TMPDIR),
 * by the hub's own runner, with fsync off. Not for the tests of migrating itself (store.test.ts).
 */
export function seedHubDb(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "hub.sqlite"), seedHubBytes(), { flag: "wx" });
  return dir;
}

/** A private in-memory `HubDb`, primed from the test run's shared migrated database bytes. */
export function memoryHubDb(): HubDb {
  HubDb.primeMemory(seedHubBytes());
  return HubDb.memory();
}

/**
 * `HubDb.open` on `dir`, a fresh home, from the run's migrated copy (`seedHubDb`), and `noSync`: a test's database
 * outlives no crash.
 */
export const openHubDb = (dir: string): HubDb => noSync(HubDb.open(seedHubDb(dir)));

/**
 * Turns fsync off on the database's connection: the WAL checkpoints a close or a long test runs fsync twice each, and a
 * busy disk takes up to seconds per fsync. Nothing a test checks reads durability.
 */
export function noSync<T extends { conn: Database } | { db: Database }>(store: T): T {
  ("conn" in store ? store.conn : store.db).run("PRAGMA synchronous = OFF");
  return store;
}

/** A fresh home under $TMPDIR, as `tempHome`, whose hub.sqlite is already migrated (`seedHubDb`). */
export function hubHome(): { dir: string; done: () => void } {
  const home = tempHome();
  seedHubDb(home.dir);
  return home;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Inserts an agent key the way the Rust hub stores one (its SHA-256), and returns the key. */
export function insertKey(db: HubDb, grants: Grant[], name = "test"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(52));
  const key = `fld_${[...bytes].map((b) => BASE32[b % 32]).join("")}`;
  db.conn
    .query("INSERT INTO agent_keys (key_id, hash, prefix, name, grants, created_ms, kind) VALUES (?, ?, ?, ?, ?, ?, 'agent')")
    .run(`key_${name}`, sha256(key), key.slice(0, 10), name, JSON.stringify(grants), Date.now());
  return key;
}

/**
 * A deflate bomb as one link message: `mib` MiB of zeros through a Deflater, a MiB a message, joined into one with each
 * message's cut `00 00 ff ff` put back between them. A few KiB that inflate to `mib` MiB.
 */
export async function deflateBomb(mib: number): Promise<Buffer> {
  const d = new Deflater();
  const zeros = "\0".repeat(1 << 20);
  const tail = Buffer.from([0x00, 0x00, 0xff, 0xff]);
  const parts: Buffer[] = [];
  for (let i = 0; i < mib; i++) parts.push(...(i ? [tail] : []), await d.deflate(zeros));
  d.close();
  return Buffer.concat(parts);
}

/** How `promise` failed, for `expect(…).toThrow(…)`. The runner's own `rejects` holds the thread while it waits, and what
 * a worker posts back (the node's database thread, src/node/sessions/disk.ts) doesn't arrive meanwhile. */
export async function refusal(promise: Promise<unknown>): Promise<() => void> {
  const [error] = await promise.then(() => [], (error: unknown) => [error]);
  return () => {
    if (error) throw error;
  };
}

/** Polls `check` every `intervalMs` until it returns true, or throws after `ms`. */
export async function waitFor(check: () => boolean, ms: number, what = "condition", intervalMs = 10): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(intervalMs);
  }
}

/** Whether `pid` exists as a live process (`EPERM` counts as alive). */
export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
