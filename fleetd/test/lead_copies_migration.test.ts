// The saved conversation copies from before a fresh start dropped its bot's: the update drops those whose lead started
// fresh since, by its start's event or its session's pinned first message, and keeps the ones a moved lead was, or may have been, started from.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { leadMovedPrompt, withMoved } from "../src/hub/leads/moved.ts";
import { whole } from "../src/hub/leads/prompt.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { trim } from "../src/hub/store/new_event.ts";

test("the migration drops only the copy of a conversation its bot's lead started fresh after, whatever is left of the start's event", () => {
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith("_lead_copies_of_their_own"));
  expect(at).toBeGreaterThan(0);
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS.slice(0, at));
  const bot = (id: string, copyOf: string, first?: string, started?: Record<string, unknown>) => {
    const now = `now-${id}`;
    conn.run("INSERT INTO leads (machine_id, project_id, thread_id, thread_machine, started_at, session_generation) VALUES ('devbox', ?, ?, 'beta', '', 2)", [id, now]);
    conn.run("INSERT INTO lead_transcript_copies VALUES ('devbox', ?, ?, 'alpha', 1, 1, '', 1)", [id, copyOf]);
    if (first !== undefined) {
      conn.run("INSERT INTO session_prompts (machine_id, thread_id, project_id, started_at, refs, text_sha, text) VALUES ('beta', ?, ?, '', '[]', '', ?)", [now, id, whole({ system: "You lead a bot.", first })]);
    }
    if (!started) return;
    const event = trim({ at: "", type: "lead.started", machineId: "devbox", projectId: id, threadId: now, summary: "", data: { sessionGeneration: 2, ...started } });
    conn.run("INSERT INTO events (created_ms, type, machine_id, data) VALUES (1, 'lead.started', 'devbox', ?)", [JSON.stringify(event)]);
    return event.data;
  };
  const fresh = "The state: no orders.";
  const moved = withMoved(leadMovedPrompt(), "And now?");
  const repos = Array.from({ length: 24 }, (_, i) => `service-backend-${i}: https://github.com/example/service-backend-${i}, checked out beside the bot's folder`);
  bot("own", "now-own", fresh, {});
  bot("restored", "before", moved, { restored: true });
  bot("restored-no-repo", "before", leadMovedPrompt({ noRepo: true }), { restored: true });
  expect(bot("restored-24-repos", "before", moved, { restored: true, shape: JSON.stringify({ repos }) })).toEqual({ truncated: true });
  bot("restored-start-pruned", "before", moved);
  // A lead that moved without its copy was told the same until now: only its start's event, whole, tells it apart.
  const without = `${fresh}\n\n${leadMovedPrompt()}`;
  bot("moved-without", "before", without, {});
  bot("moved-without-24-repos", "before", without, { shape: JSON.stringify({ repos }) });
  bot("moved-without-no-event", "before", without);
  bot("no-prompt-no-event", "before");
  bot("fresh", "before", fresh, {});
  expect(bot("fresh-24-repos", "before", fresh, { shape: JSON.stringify({ repos }) })).toEqual({ truncated: true });
  // Its start's event was never written, or is older than the events kept.
  bot("fresh-no-event", "before", fresh);
  migrate(conn, MIGRATIONS);
  expect(conn.query("SELECT project_id FROM lead_transcript_copies ORDER BY 1").values().flat()).toEqual([
    "moved-without-24-repos", "moved-without-no-event", "no-prompt-no-event", "own", "restored", "restored-24-repos", "restored-no-repo", "restored-start-pruned",
  ]);
});
