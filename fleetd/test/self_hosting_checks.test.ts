// What a self-hosted workspace's own machine says about itself: gh new enough for the merge train, the disk the
// database is on, the database's daily check and copy (hub/backup), and the error line a full disk or a damaged
// database gives; the install lines setup prints; a node started by hand, which `fleetd uninstall` stops.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import * as c from "../src/hub/doctor/checks.ts";
import { GH_APT, installCommand } from "../src/cli/setup/detect.ts";
import { handStartedNodes } from "../src/cli/setup/index.ts";
import { internalError } from "../src/shared/errors.ts";
import { backupDir, Backups, copies, KEEP } from "../src/hub/backup/index.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import { HubDb } from "../src/hub/store/db.ts";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-selfhost-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ran = (stdout: string, exitCode = 0) => ({ ran: true as const, exitCode, stdout, stderr: "" });

test("doctor fails a gh older than the merge train needs, with GitHub's own install line", () => {
  const authed = ran("github.com\n  ✓ Logged in to github.com account ada (keyring)\n");
  const old = c.ghAuth(authed, ran("gh version 2.45.0 (2024-03-04)\nhttps://github.com/cli/cli/releases/tag/v2.45.0\n"), GH_APT);
  expect(old.status).toBe("fail");
  expect(old.message).toBe(
    "On the workspace's machine, gh 2.45.0 is too old for the merge train, which needs gh 2.53 or newer (gh pr update-branch): PRs wait to land and never merge.",
  );
  expect(old.fix?.command).toBe(GH_APT);
  const fine = c.ghAuth(authed, ran("gh version 2.102.0 (2026-09-30)\n"));
  expect(fine).toMatchObject({ status: "ok", message: "gh is logged in on the workspace's machine as ada (gh 2.102.0)." });
  // Unread, the version doesn't stand in the way.
  expect(c.ghAuth(authed, { ran: false, error: "timed out" }).status).toBe("ok");
  expect(c.ghTooOld([2, 53, 0])).toBe(false);
  expect(c.ghTooOld([2, 4, 1])).toBe(true);
  expect(c.ghTooOld([3, 0, 0])).toBe(false);
});

test("Ubuntu and Debian get gh from GitHub's own apt repository; the other tools by their package names", () => {
  const ubuntu = "ID=ubuntu\nID_LIKE=debian\n";
  expect(installCommand("gh", "linux", ubuntu)).toBe(GH_APT);
  expect(GH_APT).toContain("https://cli.github.com/packages stable main");
  expect(GH_APT.endsWith("sudo apt install -y gh")).toBe(true);
  expect(installCommand("gh", "macos")).toBe("brew install gh");
  expect(installCommand("xz", "linux", ubuntu)).toBe("sudo apt install xz-utils");
  expect(installCommand("ip", "linux", "ID=fedora\n")).toBe("sudo dnf install iproute");
  expect(installCommand("git", "macos")).toBe("xcode-select --install");
});

test("doctor reads the disk the database is on, and the database's daily check and copy", () => {
  expect(c.hubDisk("/srv/fleetd", undefined)).toBeUndefined();
  expect(c.hubDisk("/srv/fleetd", 40e9)?.status).toBe("ok");
  expect(c.hubDisk("/srv/fleetd", 1e9)?.status).toBe("warn");
  const full = c.hubDisk("/srv/fleetd", 1e6)!;
  expect(full.status).toBe("fail");
  expect(full.message).toContain("the workspace can't save chats or work once the disk is full");
  const now = Date.parse("2026-11-28T12:00:00Z");
  const newest = { file: "/srv/fleetd/backups/hub-2026-11-28.sqlite", at: now - 3_600_000 };
  const good = c.hubDatabase({ dir: "/srv/fleetd/backups", checked: { at: now - 3_600_000, ok: true, detail: "ok" }, newest }, now);
  expect(good.status).toBe("ok");
  expect(good.message).toBe(
    "The workspace's database checked fine at 2026-11-28 11:00 UTC; its newest copy is /srv/fleetd/backups/hub-2026-11-28.sqlite, from 2026-11-28 11:00 UTC; copies go in /srv/fleetd/backups.",
  );
  const damaged = c.hubDatabase({ dir: "/srv/fleetd/backups", checked: { at: now, ok: false, detail: "database disk image is malformed" }, newest }, now);
  expect(damaged.status).toBe("fail");
  expect(damaged.message).toContain("The workspace's database is damaged (database disk image is malformed)");
  expect(damaged.fix?.label).toContain("put the newest copy in place of hub.sqlite");
  expect(damaged.fix?.command).toBe(
    "cd /srv/fleetd && mv hub.sqlite hub.sqlite.damaged && rm -f hub.sqlite-wal hub.sqlite-shm && cp /srv/fleetd/backups/hub-2026-11-28.sqlite hub.sqlite",
  );
  const none = c.hubDatabase({ dir: "/d", checked: { at: now, ok: false, detail: "file is not a database" } }, now);
  expect(none.fix?.command).toBe("fleetd export");
  expect(c.hubDatabase({ dir: "/d", newest, problem: { why: "no room" } }, now).status).toBe("warn");
  expect(c.hubDatabase({ dir: "/d", newest: { ...newest, at: now - 3 * 86_400_000 } }, now).status).toBe("warn");
});

test("a full disk and a damaged database say so where the generic line would", () => {
  expect(internalError({ code: "SQLITE_FULL" }).message).toBe("The workspace's disk is full, so it can't save anything.");
  expect(internalError({ code: "SQLITE_CORRUPT_INDEX" }).message).toBe("The workspace's database is damaged.");
  expect(internalError({ code: "SQLITE_NOTADB" }).fix).toContain("fleetd doctor");
  expect(internalError(new Error("boom")).message).toBe("The workspace failed to answer that request.");
  expect(internalError().message).toBe("The workspace failed to answer that request.");
});

test("a node started by hand is found by its command line: its --home, or none for the default home", () => {
  const proc = scratch();
  const put = (pid: number, ...args: string[]) => {
    mkdirSync(join(proc, String(pid)));
    writeFileSync(join(proc, String(pid), "cmdline"), `${args.join("\0")}\0`);
  };
  put(11, "/home/a/.fleetd/bin/fleetd", "node", "run", "--home", "/home/a/.fleetd/node");
  put(12, "/home/a/.fleetd/bin/fleetd", "node", "run");
  put(13, "/home/a/.fleetd/bin/fleetd", "node", "run", "--home", "/srv/other/node");
  put(14, "/home/a/.fleetd/bin/fleetd", "workspace", "start");
  put(15, "/home/a/.fleetd/bin/fleetd", "node", "run", "--home=/home/a/.fleetd/node");
  expect(handStartedNodes("/home/a/.fleetd/node", true, proc).sort()).toEqual([11, 12, 15]);
  expect(handStartedNodes("/srv/other/node", false, proc)).toEqual([13]);
});

/** A hub on a real file, as far as Backups reads one: its database and clock. */
function fileHub(home: string, now: { ms: number }): Hub {
  const db = HubDb.open(home);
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

test("a sound database with a chat search index written to since the last check is not called damaged", async () => {
  // The read workers' connections live as long as the workspace. On one that had read the chats' search index, FTS5's
  // part of the check said "checksum mismatch" once the chat had written a message since, and no copy was made.
  const home = scratch();
  const now = { ms: Date.now() };
  const hub = fileHub(home, now);
  const dir = backupDir(hub.db.path!);
  const day = (ms: number) => join(dir, `hub-${new Date(ms).toISOString().slice(0, 10)}.sqlite`);
  // Today's copy is made: the check at start checks, and copies nothing.
  mkdirSync(dir);
  writeFileSync(day(now.ms), "today's copy");
  const say = hub.db.conn.query("INSERT INTO chat_find (rowid, text, tags) VALUES (?1, ?2, 'bot:b1')");
  say.run(1, "the first message");
  const b = new Backups(hub);
  await b.run();
  expect(b.state.checked).toMatchObject({ ok: true, detail: "ok" });
  say.run(2, "a message written after the check");
  // A day on, the next copy is due.
  now.ms += 25 * 3_600_000;
  await b.runIfDue();
  expect(b.state.checked).toMatchObject({ at: now.ms, ok: true, detail: "ok" });
  expect(b.state.problem).toBeUndefined();
  expect(copies(dir).map((x) => x.file)).toEqual([day(now.ms), day(now.ms - 25 * 3_600_000)]);
  // The copy holds both messages, and is sound itself.
  const copy = new Database(day(now.ms), { readonly: true });
  expect(copy.query("SELECT rowid AS n FROM chat_find ORDER BY rowid").all()).toEqual([{ n: 1 }, { n: 2 }]);
  expect(copy.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  copy.close();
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
