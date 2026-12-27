// The saved conversation copies from before a fresh start dropped its bot's: the update drops those whose lead is known
// to have started fresh since, and keeps the ones a moved lead was started from.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { migrate } from "../src/hub/store/migrations.ts";

test("the migration drops only the copy of a conversation its bot's lead started fresh after", () => {
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith("_lead_copies_of_their_own"));
  expect(at).toBeGreaterThan(0);
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS.slice(0, at));
  const bot = (id: string, copyOf: string, started?: Record<string, unknown>) => {
    conn.run("INSERT INTO leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) VALUES ('devbox', ?, 'now', 'beta', '', 2)", [id]);
    conn.run("INSERT INTO lead_transcript_copies VALUES ('devbox', ?, ?, 'alpha', 1, 1, '', 1)", [id, copyOf]);
    const event = (threadId: string, data: Record<string, unknown>) =>
      conn.run("INSERT INTO events (created_ms, type, machine_id, data) VALUES (1, 'lead.started', 'devbox', ?)", [JSON.stringify({ projectId: id, threadId, data })]);
    event("before", {});
    if (started) event("now", started);
  };
  bot("own", "now", {});
  bot("moved", "before", { restored: true });
  bot("restarted", "before", {});
  bot("longago", "before");
  migrate(conn, MIGRATIONS);
  expect(conn.query("SELECT project_id FROM lead_transcript_copies ORDER BY 1").values().flat()).toEqual(["longago", "moved", "own"]);
});
