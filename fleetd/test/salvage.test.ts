// A really damaged database: pages of a workspace's hub.sqlite written over with noise. What `fleetd export` takes out
// of it, what it says it couldn't, and that the file never passes for a whole one; and where `fleetd doctor` and
// `fleetd init` look, what they say is wrong and how to mend it.
import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { unreachable } from "../src/cli/setup/doctor.ts";
import { installHub } from "../src/cli/setup/index.ts";
import { refusal } from "../src/cli/setup/why_down.ts";
import { exportCommand } from "../src/cli/transfer.ts";
import { backups } from "../src/hub/backup/index.ts";
import { backupDir } from "../src/hub/backup/trouble.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { doctor } from "../src/hub/doctor/index.ts";
import { checkExport } from "../src/hub/transfer/import.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { importInto, place, type Place } from "./transfer-kit.ts";

// Each writes, damages, exports and imports a whole database: a second or more alone, several on a busy machine.
setDefaultTimeout(30_000);

const places: Place[] = [];
afterEach(() => {
  for (const p of places.splice(0)) p.done();
});

const MESSAGES = 3_000;
const LINES = 2_000;
const body = (n: number) => `message ${n} `.padEnd(200, "x");

/** A stopped workspace with a few thousand rows in a numbered table and in one kept by its key. */
function filled(): Place {
  const p = place();
  places.push(p);
  const db = HubDb.open(p.home);
  db.conn.run("PRAGMA synchronous = OFF");
  db.transaction((conn) => {
    const say = conn.query("INSERT INTO chat_messages (machine_id, project_id, seq, created_ms, data) VALUES ('devbox', 'p1', ?, ?, ?)");
    for (let n = 1; n <= MESSAGES; n++) say.run(n, n, JSON.stringify({ text: body(n) }));
    const note = conn.query("INSERT INTO memory_lines (machine_id, project_id, topic, text, at_ms) VALUES ('devbox', 'p1', 'memory', ?, 1)");
    for (let n = 1; n <= LINES; n++) note.run(`${String(n).padStart(5, "0")} ${body(n)}`);
    conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('ada', 'Ada', 'owner', 1)");
  });
  db.conn.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  return p;
}

/** The pages of `name` (a table, or an index), leaves in their order. */
function leaves(p: Place, name: string): number[] {
  const conn = new Database(join(p.home, "hub.sqlite"), { readonly: true });
  try {
    return conn.query<{ pageno: number }, [string]>("SELECT pageno FROM dbstat WHERE name = ? AND pagetype = 'leaf' ORDER BY path").all(name).map((r) => r.pageno);
  } finally {
    conn.close();
  }
}

function spoil(p: Place, pages: number[]) {
  const fd = openSync(join(p.home, "hub.sqlite"), "r+");
  try {
    // Noise that is the same each run: a page of it reads as no kind of page.
    for (const page of pages) writeSync(fd, Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 151 + page * 31 + 7) & 0xff)), 0, 4096, (page - 1) * 4096);
  } finally {
    closeSync(fd);
  }
}

const out = (p: Place) => join(p.dir, "backup.tar");
const incomplete = (p: Place) => join(p.dir, "backup.incomplete.tar");

test("export takes out what is around the damage, says what it couldn't, and never looks whole", async () => {
  const p = filled();
  const chat = leaves(p, "chat_messages");
  // Two in the middle, apart, and the last one.
  spoil(p, [chat[20]!, chat[60]!, chat.at(-1)!, leaves(p, "memory_lines")[40]!]);
  // It still starts: nothing at start reads those pages.
  HubDb.open(p.home).close();

  const said = await exportCommand(["--home", p.home, "--out", out(p), "--no-secrets"]);
  expect(said).toMatchObject({ code: 1, stderr: "" });
  expect(said.stdout).toStartWith("This export is INCOMPLETE. The workspace's database is damaged (");
  expect(existsSync(out(p))).toBe(false);
  expect(existsSync(`${incomplete(p)}.sqlite`)).toBe(false);

  const { manifest } = await checkExport(incomplete(p));
  const rows = manifest.tables.find((t) => t.name === "chat_messages")!.rows;
  const lost = MESSAGES - rows;
  // Three pages of some 15 messages each.
  expect(lost).toBeGreaterThan(0);
  expect(lost).toBeLessThan(80);
  expect(manifest.incomplete).toContain(`${lost} of the ${MESSAGES} rows of chat_messages`);
  expect(manifest.incomplete).toHaveLength(2);
  expect(manifest.incomplete![1]).toMatch(/^some rows of memory_lines \(\d+ were read\)$/);
  expect(manifest.tables.find((t) => t.name === "memory_lines")!.rows).toBeGreaterThan(LINES - 40);
  for (const line of manifest.incomplete!) expect(said.stdout).toContain(line);

  const into = place();
  places.push(into);
  await importInto(into, incomplete(p), { secrets: false });
  const db = HubDb.open(into.home);
  try {
    const kept = db.all<{ n: number; data: string }>("SELECT n, data FROM chat_messages ORDER BY n");
    expect(kept).toHaveLength(rows);
    for (const m of kept) expect(JSON.parse(m.data)).toEqual({ text: body(m.n) });
    expect(db.all("SELECT name FROM people WHERE person_id = 'ada'")).toEqual([{ name: "Ada" }]);
    // The next message gets a number no lost one had.
    expect(db.all("SELECT seq FROM sqlite_sequence WHERE name = 'chat_messages'")).toEqual([{ seq: MESSAGES }]);
  } finally {
    db.close();
  }
});

test("a workspace too damaged to start still gives up its rows; one with nothing readable says so and writes nothing", async () => {
  const p = filled();
  spoil(p, [...leaves(p, "migrations_applied"), leaves(p, "sqlite_schema")[3]!]);
  expect(() => HubDb.open(p.home)).toThrow();
  expect(await exportCommand(["--home", p.home, "--out", out(p), "--no-secrets"])).toMatchObject({ code: 1, stderr: "" });
  const { manifest } = await checkExport(incomplete(p));
  expect(manifest.tables.reduce((sum, t) => sum + t.rows, 0)).toBeGreaterThan(MESSAGES);
  expect(manifest.incomplete!.some((line) => line.startsWith("the whole of "))).toBe(true);

  const gone = filled();
  spoil(gone, [1]);
  mkdirSync(backupDir(join(gone.home, "hub.sqlite")));
  const copy = join(backupDir(join(gone.home, "hub.sqlite")), "hub-2026-11-19.sqlite");
  writeFileSync(copy, "the good copy");
  const said = await exportCommand(["--home", gone.home, "--out", out(gone), "--no-secrets"]);
  expect(said).toMatchObject({ code: 1, stdout: "" });
  expect(said.stderr).toContain(`nothing was exported. Put its newest daily copy in place: fleetd workspace stop; cd ${gone.home} && `);
  expect(readdirSync(gone.dir).sort()).toEqual(["hub"]);
});

test("a sound workspace's export is whole, as before", async () => {
  const p = filled();
  expect(await exportCommand(["--home", p.home, "--out", out(p), "--no-secrets"])).toMatchObject({ code: 0 });
  expect((await checkExport(out(p))).manifest.incomplete).toBeUndefined();
});

test("doctor says what is wrong with a stopped workspace's database and gives the commands, which mend it", async () => {
  const p = filled();
  const file = join(p.home, "hub.sqlite");
  mkdirSync(backupDir(file));
  const copy = join(backupDir(file), "hub-2026-11-19.sqlite");
  copyFileSync(file, copy);
  spoil(p, leaves(p, "migrations_applied"));
  const f = unreachable("http://127.0.0.1:4790", "Unable to connect", p.home);
  expect(f.message).toStartWith(`the workspace isn't running: the workspace's database ${file} is damaged (`);
  const command = f.fix.slice(f.fix.indexOf("fleetd workspace stop"));
  expect(command).toBe(
    `fleetd workspace stop; cd ${p.home} && mv hub.sqlite hub.sqlite.damaged && rm -f hub.sqlite-wal hub.sqlite-shm && cp ${copy} hub.sqlite && fleetd workspace restart`,
  );
  // fleetd init too, before it writes or waits for anything.
  const plan = { home: p.home, listen: "127.0.0.1:1", url: "http://127.0.0.1:1", withService: false, restart: false };
  expect(await installHub(plan, () => {}).then(String, (e) => e)).toEqual({ message: f.message.replace("the workspace isn't running: ", ""), fix: f.fix });
  // The commands as pasted, with a stand-in for the fleetd that stops and starts the service.
  expect(Bun.spawnSync(["sh", "-c", `fleetd() { :; }; ${command}`]).exitCode).toBe(0);
  HubDb.open(p.home).close();
  expect(unreachable("http://127.0.0.1:4790", "Unable to connect", p.home).message).toBe("nothing answers at http://127.0.0.1:4790: the workspace isn't running");
});

test("what the log says as the workspace gives up is the reason, until it has started since", () => {
  const p = filled();
  const log = join(p.home, "hub.log");
  writeFileSync(log, "2026-11-20T08:00:00Z INFO fleetd workspace: home /h, listening on 127.0.0.1:4790\nfleetd: port 4790 is taken. Fix: stop the other one\n    at more\n");
  expect(unreachable("http://127.0.0.1:4790", "Unable to connect", p.home)).toEqual({ message: "the workspace isn't running: port 4790 is taken", fix: "stop the other one" });
  expect(refusal(log, readFileSync(log).length)).toBeUndefined();
  appendFileSync(log, "2026-11-20T08:01:00Z INFO fleetd workspace: home /h, listening on 127.0.0.1:4790\n");
  expect(refusal(log)).toBeUndefined();
});

test("doctor run now finds the damage of a workspace that still runs", async () => {
  const p = filled();
  spoil(p, [leaves(p, "chat_messages")[20]!]);
  const hub = new Hub({ home: p.home, listen: { host: "127.0.0.1", port: 0 } }, HubDb.open(p.home), { now: () => Date.parse("2026-11-20T08:00:00Z") });
  Object.assign(doctor(hub), { health: async () => true, runCmd: async () => ({ ran: true, exitCode: 0, stdout: "", stderr: "" }) });
  try {
    expect(backups(hub).state.checked).toBeUndefined();
    const { checks } = await doctor(hub).list(true);
    expect(checks.find((c) => c.id.endsWith("database"))).toMatchObject({ status: "fail", fix: { command: "fleetd export" } });
  } finally {
    hub.shutdown.abort();
    hub.db.close();
  }
});
