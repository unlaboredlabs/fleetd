// A made-up OpenCode conversation in the tables OpenCode 1.19.6 keeps it in (those fleetd reads or empties). Run as a
// script with a home, it writes messages there until it is stopped, as an OpenCode at work does.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATABASE } from "../../src/node/runner/opencode_spec.ts";

export function conversation(home: string, session = "ses_1", directory = "/repo") {
  const path = join(home, DATABASE);
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE IF NOT EXISTS event (id text PRIMARY KEY, aggregate_id text NOT NULL, seq integer NOT NULL, type text NOT NULL, data text NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS session (id text PRIMARY KEY, parent_id text, directory text NOT NULL, path text, title text NOT NULL, time_updated integer NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");
  db.query("INSERT OR IGNORE INTO session VALUES (?, NULL, ?, 'repo', 'New session', 1)").run(session, directory);
  let n = db.query<{ n: number }, []>("SELECT count(*) AS n FROM message").get()!.n;
  /** A message with its one part; the message's id. */
  const add = (message: object, part: object): string => {
    const id = `msg_${String(++n).padStart(6, "0")}`;
    db.transaction(() => {
      db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(id, session, n, n, JSON.stringify(message));
      db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(id.replace("msg", "prt"), id, session, n, n, JSON.stringify(part));
      db.query("INSERT INTO event VALUES (?, ?, ?, 'message.part.updated.1', ?)").run(`evt_${n}`, session, n, JSON.stringify(part));
    })();
    return id;
  };
  return { session, add, say: (role: "user" | "assistant", text: string) => add({ role }, { type: "text", text }), close: () => db.close() };
}

if (import.meta.main) {
  const c = conversation(process.argv[2]!);
  for (;;) {
    c.say("assistant", `written ${"x".repeat(2_000)}`);
    if (Math.random() < 0.02) console.log("writing");
    await Bun.sleep(1);
  }
}
