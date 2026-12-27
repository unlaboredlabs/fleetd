// An OpenCode session's database as it is copied, masked and put into another home. On made-up conversations in the
// pinned version's tables, and 1.x's; the real OpenCode resuming one is in opencode_live.test.ts.
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mask, place, snapshot } from "../../src/node/runner/opencode_db.ts";
import { DATABASE } from "../../src/node/runner/opencode_spec.ts";
import { isDatabase, KEY_HIDDEN } from "../../src/shared/session_copy.ts";
import { conversation, oldConversation } from "./opencode-tables.ts";

const root = mkdtempSync(join(tmpdir(), "opencode-db-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const dir = join(root, String(n++));
  mkdirSync(dir);
  return dir;
};
const texts = (path: string) => {
  const db = new Database(path, { readonly: true });
  try {
    const old = db.query("SELECT 1 FROM sqlite_master WHERE name = 'part'").get();
    const rows = old ? "SELECT data, NULL AS parts FROM part ORDER BY time_created, id" : "SELECT m.data, (SELECT json_group_array(json(p.data)) FROM session_part p WHERE p.message_id = m.id) AS parts FROM session_message m ORDER BY m.seq";
    return db.query<{ data: string; parts: string | null }, []>(rows).all().flatMap(({ data, parts }) => {
      const m = JSON.parse(data);
      return (m.content ? [...m.content, ...JSON.parse(parts!)] : [m]).map((p) => p.text ?? p.summary ?? p.type ?? p.status);
    });
  } finally {
    db.close();
  }
};
const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/main.ts"), ...args], { stdout: "pipe", stderr: "pipe" });
const cli = (...args: string[]) => run("opencode-snapshot", ...args);

test("a copy taken while another process writes is one whole file, each message with its part", async () => {
  const home = fresh();
  const writer = Bun.spawn([process.execPath, join(import.meta.dir, "opencode-tables.ts"), home], { stdout: "pipe", stderr: "inherit" });
  const out = join(fresh(), "copy.db");
  let last = 0;
  try {
    const reader = writer.stdout.getReader();
    await reader.read();
    for (let i = 0; i < 5; i++) {
      const ran = cli("--home", home, "--out", out);
      expect(ran.stderr.toString()).toBe("");
      expect(ran.exitCode).toBe(0);
      expect(readdirSync(dirname(out))).toEqual(["copy.db"]);
      expect(isDatabase(readFileSync(out))).toBe(true);
      const db = new Database(out, { readonly: true });
      expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      const count = (of: string) => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${of}`).get()!.n;
      expect(count("session_part")).toBe(count("session_message"));
      expect(count("session_message")).toBeGreaterThan(last);
      expect(count("event")).toBe(0);
      last = count("session_message");
      db.close();
    }
  } finally {
    writer.kill();
    await writer.exited;
  }
}, 60_000);

test("no conversation yet, or none that can be read, is one plain line and exit 1", () => {
  const home = fresh();
  const out = join(root, "none.db");
  expect(cli("--home", home, "--out", out)).toMatchObject({ exitCode: 1 });
  expect(cli("--home", home, "--out", out).stderr.toString()).toBe(`There is no OpenCode conversation in ${home} yet.\n`);
  mkdirSync(dirname(join(home, DATABASE)), { recursive: true });
  writeFileSync(join(home, DATABASE), "not a database, though it is long enough to be looked at as one".repeat(20));
  const broken = cli("--home", home, "--out", out);
  expect([broken.exitCode, broken.stderr.toString()]).toEqual([1, expect.stringContaining("couldn't be copied: ")]);
  expect(cli("--home", home)).toMatchObject({ exitCode: 2 });
  expect(readdirSync(root).filter((f) => f.startsWith("none.db"))).toEqual([]);
});

test("a copy leaves out what a shrunk conversation no longer reads", () => {
  for (const keeps of [true, false]) {
    const home = fresh();
    const c = conversation(home);
    c.say("user", "FIRST");
    c.say("assistant", "one");
    const tail = c.say("user", "KEPT");
    c.say("assistant", "two");
    c.add("compaction", { status: "completed", summary: "SUMMARY", metadata: keeps ? { keepID: tail } : {} });
    c.say("user", "after");
    // One that failed changes nothing.
    c.add("compaction", { status: "failed", error: { message: "x" } });
    c.close();
    const out = join(fresh(), "copy.db");
    expect(snapshot(home, out)).toBe(true);
    expect(texts(out)).toEqual([...(keeps ? ["KEPT", "two"] : []), "SUMMARY", "after", "failed"]);
    expect(readFileSync(out).includes("FIRST")).toBe(false);
  }
});

test("what OpenCode 2 has taken over from a 1.x is copied from its own tables, and from the old ones until then", () => {
  const home = fresh();
  const before = oldConversation(home);
  before.say("user", "OLD-WORDS");
  before.close();
  const c = conversation(home);
  c.say("user", "TAKEN-OVER");
  c.close();
  const out = join(fresh(), "copy.db");
  const db = new Database(join(home, DATABASE));
  db.run("CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL)");
  db.run(`INSERT INTO kv VALUES ('migration.v1-v2', '{"phase":"sessions"}')`);
  snapshot(home, out);
  expect(readFileSync(out).includes("OLD-WORDS")).toBe(true);
  db.run(`UPDATE kv SET value = '{"phase":"completed"}'`);
  db.close();
  snapshot(home, out);
  expect(readFileSync(out).includes("OLD-WORDS")).toBe(false);
  expect(readFileSync(out).includes("TAKEN-OVER")).toBe(true);
});

test("a copy of a 1.x conversation leaves out what it no longer reads once shrunk", () => {
  const home = fresh();
  const c = oldConversation(home);
  c.say("user", "FIRST");
  c.say("assistant", "one");
  const tail = c.say("user", "KEPT");
  c.say("assistant", "two");
  const asked = c.add({ role: "user" }, { type: "compaction", auto: true, tail_start_id: tail });
  c.add({ role: "assistant", parentID: asked, summary: true, finish: "stop" }, { type: "text", text: "SUMMARY" });
  c.say("user", "after");
  // One that failed changes nothing.
  const failed = c.add({ role: "user" }, { type: "compaction", auto: true });
  c.add({ role: "assistant", parentID: failed, summary: true, finish: "error", error: { name: "x" } }, { type: "text", text: "broken" });
  c.close();
  const out = join(fresh(), "copy.db");
  expect(snapshot(home, out)).toBe(true);
  expect(texts(out)).toEqual(["KEPT", "two", "compaction", "SUMMARY", "after", "compaction", "broken"]);
  expect(readFileSync(out).includes("FIRST")).toBe(false);
});

test("secrets, values filled into a page and well-known keys are in no table, a thought holding one goes whole, and it resumes elsewhere", () => {
  const home = fresh();
  const c = conversation(home);
  const [secret, filled, key] = ['made-up "quoted" secret-91', "filled in-page 4417", `ghp_${"MadeUp0NotAToken".repeat(3)}`];
  c.say("user", `${secret}\n${key} and ${filled.replaceAll(" ", "+")}`);
  // What it took over from a 1.x is in the message itself, its own beside it.
  const thought = (text: string) => ({ type: "reasoning", text, native: { signature: "abc" } });
  c.add("assistant", { content: [thought(`It is ${secret}`), thought("Nothing in it")] });
  c.add("assistant", { content: [] }, [thought(`Still ${secret}`), thought("Nor here")]);
  c.close();
  const out = join(fresh(), "copy.db");
  snapshot(home, out);
  mask(out, [["TOKEN", secret]], [["page", filled]], true);
  const bytes = readFileSync(out);
  for (const found of ["secret-91", "4417", key]) expect(bytes.includes(found)).toBe(false);
  const left = texts(out);
  expect(left).toEqual([expect.stringContaining(KEY_HIDDEN), "Nothing in it", "Nor here"]);

  const next = fresh();
  mkdirSync(dirname(join(next, DATABASE)), { recursive: true });
  for (const end of ["", "-wal", "-shm"]) writeFileSync(join(next, DATABASE) + end, "an older one");
  expect(place(out, next, next)).toBe(c.session);
  expect(texts(join(next, DATABASE))).toEqual(left);
  expect(existsSync(`${join(next, DATABASE)}-wal`) && readFileSync(`${join(next, DATABASE)}-wal`, "utf8").includes("older")).toBe(false);
});

test("a picture whose base64 holds a secret's letters by chance stays as it is, and the secret beside it is masked", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  // As OpenCode 2.6.7 keeps one sent with a message, and one its tool read.
  const message = (pin: string, data = png) => ({ text: `the pin is ${pin}`, files: [{ data, mime: "image/png", name: `${pin}.png`, source: { type: "uri", uri: `https://devbox.test/${pin}.png` } }] });
  const part = (pin: string, data = png) => ({ type: "tool", state: { input: { path: `/repo/${pin}.png` }, content: [{ type: "text", text: `read ${pin}` }, { type: "file", uri: `data:image/png;base64,${data}`, mime: "image/png" }] } });
  const cleaned = (pin: string, data?: string) => clean(message(pin, data), part(pin, data));
  const clean = (sent: object, tool: { type: string }) => {
    const home = fresh();
    const c = conversation(home);
    c.add("user", sent);
    c.add("assistant", { content: [] }, [tool]);
    c.close();
    const path = join(home, DATABASE);
    mask(path, [["PIN", "R42m"]], [], true);
    const db = new Database(path, { readonly: true });
    try {
      return ["session_message ORDER BY seq LIMIT 1", "session_part"].map((from) => JSON.parse(db.query<{ data: string }, []>(`SELECT data FROM ${from}`).get()!.data));
    } finally {
      db.close();
    }
  };
  expect(png).toContain("R42m");
  expect(cleaned("none")).toEqual([message("none"), part("none")]);
  expect(cleaned("R42m")).toEqual([message("***PIN***"), part("***PIN***")]);
  // What only claims to be a picture, or shows the secret in its own bytes, is masked.
  const shows = Buffer.concat([Buffer.from(png, "base64"), Buffer.from("the pin is R42m")]).toString("base64");
  for (const data of ["the pin is R42m", `see ${png}`, shows]) {
    const masked = data.replaceAll("R42m", "***PIN***");
    expect(cleaned("none", data)).toEqual([message("none", masked), part("none", masked)]);
  }
  // So is a name or a path that only starts like one, wherever it is, a copy of the picture beside it, and its type.
  const named = (pin: string) => ({ text: png.replace("R42m", pin), files: [{ data: png, mime: "image/png", name: `SUQzDocumentExport${pin}20261227` }, { data: png, mime: "image/png", name: png.replace("R42m", pin) }] });
  const typed = (pin: string) => {
    const path = `/9j/projects/screenshots/${pin}/output`;
    return { type: "tool", state: { input: { path, data: path, mime: "image/jpeg" }, content: [{ type: "file", uri: `data:image/x-${pin};base64,${png}`, mime: `image/x-${pin}` }, { type: "file", uri: path, mime: "image/png" }, { type: "text", text: path }] } };
  };
  expect(clean(named("R42m"), typed("R42m"))).toEqual([named("***PIN***"), typed("***PIN***")]);
});

test("the program puts a copy into a home and writes the conversation's id, or says in one line why not", () => {
  const home = fresh();
  const c = conversation(home);
  c.say("user", "FIRST");
  c.close();
  const [out, next, state] = [join(fresh(), "copy.db"), fresh(), join(fresh(), "opencode-session")];
  snapshot(home, out);
  const put = (from: string) => run("opencode-place", "--from", from, "--home", next, "--cwd", "/work", "--state", state);
  expect(put(out)).toMatchObject({ exitCode: 0 });
  expect(readFileSync(state, "utf8")).toBe(c.session);
  expect(texts(join(next, DATABASE))).toEqual(["FIRST"]);
  const none = put(`${out}-none`);
  expect([none.exitCode, none.stderr.toString()]).toEqual([1, expect.stringMatching(/^The OpenCode conversation in .* couldn't be put in .*\n$/)]);
  expect(run("opencode-place", "--from", out)).toMatchObject({ exitCode: 2 });
});
