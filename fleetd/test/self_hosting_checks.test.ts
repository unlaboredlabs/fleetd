// What a self-hosted workspace's own machine says about itself: gh new enough for the merge train, the disk the
// database is on, the database's daily check and copy (hub/backup), and the error line a full disk or a damaged
// database gives; the install lines setup prints; a node started by hand, which `fleetd uninstall` stops.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { backupDir, Backups, copies, KEEP } from "../src/hub/backup/index.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import { openHubDb } from "./helpers.ts";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-selfhost-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});


/** A hub on a real file, as far as Backups reads one: its database (from the run's migrated copy) and clock. */
function fileHub(home: string, now: { ms: number }): Hub {
  const db = openHubDb(home);
  return { db, clock: { now: () => now.ms } } as unknown as Hub;
}

test("the daily copy: checked first, copied whole for this user only, the newest few kept", async () => {
  const home = scratch();
  const now = { ms: Date.parse("2026-11-20T08:00:00Z") };
  const hub = fileHub(home, now);
  hub.db.conn.run("CREATE TABLE kept (x TEXT)");
  hub.db.conn.run("INSERT INTO kept VALUES ('hello')");
  const b = new Backups(hub);
  await b.run();
  expect(b.state.checked).toMatchObject({ ok: true, detail: "ok" });
  const dir = backupDir(hub.db.path!);
  const first = copies(dir);
  expect(first.map((x) => x.file)).toEqual([join(dir, "hub-2026-11-20.sqlite")]);
  expect(statSync(first[0]!.file).mode & 0o777).toBe(0o600);
  const copy = new Database(first[0]!.file, { readonly: true });
  expect(copy.query("SELECT x FROM kept").all()).toEqual([{ x: "hello" }]);
  copy.close();
  // Not due again within the day; a check at start still checks, and makes no second copy.
  now.ms += 3_600_000;
  await b.runIfDue();
  expect(copies(dir).length).toBe(1);
  await b.run();
  expect(b.state.checked?.at).toBe(now.ms);
  expect(copies(dir).length).toBe(1);
  // A copy a day, the oldest past KEEP gone.
  for (let i = 1; i <= KEEP + 1; i++) {
    now.ms += 24 * 3_600_000;
    await b.runIfDue();
  }
  expect(copies(dir).length).toBe(KEEP);
  expect(copies(dir)[0]!.file).toBe(join(dir, "hub-2026-11-24.sqlite"));
  expect(b.state.problem).toBeUndefined();
  hub.db.close();
});

test("a damaged database is never copied over the good copies", async () => {
  const home = scratch();
  const path = join(home, "hub.sqlite");
  writeFileSync(path, "");
  mkdirSync(backupDir(path));
  writeFileSync(join(backupDir(path), "hub-2026-11-19.sqlite"), "the good copy");
  const hub = {
    db: { path, readonly: false, read: async () => [{ quick_check: "row 3 missing from index i1" }, { quick_check: "wrong # of entries in index i1" }] },
    clock: { now: () => Date.parse("2026-11-20T08:00:00Z") },
  } as unknown as Hub;
  const b = new Backups(hub);
  await b.run();
  expect(b.state.checked).toMatchObject({ ok: false, detail: "row 3 missing from index i1; wrong # of entries in index i1" });
  expect(b.state.problem?.why).toBe("the database is damaged, so the copies from before stay as they are");
  expect(copies(backupDir(path)).map((x) => x.file)).toEqual([join(backupDir(path), "hub-2026-11-19.sqlite")]);
});
