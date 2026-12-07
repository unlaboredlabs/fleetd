// The tagged chat is gone: the chat is one plain conversation. A lead's words stay as written, no message
// says which order it is about, nothing moves a message between orders, the lead's prompt asks for no per-order
// bubbles, and the migration leaves a chat tagged before as plain as any other.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { migrate } from "../src/hub/store/migrations.ts";

const SAM = { personId: "p_ssssssss", name: "Sam Rivera" };

test("the migration drops the trial's switch and every stored tag, from messages and their chat events", () => {
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith("_chat_tags_gone"));
  expect(at).toBeGreaterThan(0);
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS.slice(0, at));
  conn.run("INSERT INTO project_settings (machine_id, project_id, chat_tags) VALUES ('devbox', 'shop', 1)");
  const about = { workstreamId: "W3", title: "Search speed" };
  const whole = { messageId: "m1", author: "lead", text: "Search is faster.", about, for: SAM };
  const split = {
    messageId: "m2",
    author: "lead",
    text: "Search is faster.\n\nThe filter is in review.",
    parts: [
      { start: 0, end: 17, about },
      { start: 19, end: 43, about: { workstreamId: "W4", title: "Price filter" }, answers: { messageId: "m1", quote: "hi" } },
    ],
  };
  const plain = { messageId: "m3", author: "human", text: "Thanks", parts: [{ start: 0, end: 6 }] };
  conn.run(
    `INSERT INTO chat_messages (n, machine_id, project_id, seq, created_ms, held, data) VALUES
       (1, 'devbox', 'shop', 1, 1, 0, ?1), (2, 'devbox', 'shop', 2, 2, 0, ?2), (3, 'devbox', 'shop', 3, 3, 0, ?3)`,
    [JSON.stringify(whole), JSON.stringify(split), JSON.stringify(plain)],
  );
  conn.run(
    `INSERT INTO events (created_ms, type, machine_id, data) VALUES (1, 'chat.message', 'devbox', ?1), (2, 'chat.message', 'devbox', ?2), (3, 'workstream.done', 'devbox', ?3)`,
    [JSON.stringify({ message: whole }), JSON.stringify({ message: split }), JSON.stringify({ workstreamId: "W3", about: "kept" })],
  );
  migrate(conn, MIGRATIONS);

  const { about: _a, ...wholePlain } = whole;
  const splitPlain = { ...split, parts: [{ start: 0, end: 17 }, { start: 19, end: 43, answers: { messageId: "m1", quote: "hi" } }] };
  const messages = conn.query<{ data: string }, []>("SELECT data FROM chat_messages ORDER BY n").all().map((r) => JSON.parse(r.data) as unknown);
  expect(messages).toEqual([wholePlain, splitPlain, plain]);
  const stored = conn.query<{ data: string }, []>("SELECT data FROM events ORDER BY created_ms").all().map((r) => JSON.parse(r.data) as unknown);
  // Only a chat event's message loses it.
  expect(stored).toEqual([{ message: wholePlain }, { message: splitPlain }, { workstreamId: "W3", about: "kept" }]);
  const columns = conn.query<{ name: string }, []>("SELECT name FROM pragma_table_info('project_settings')").all().map((r) => r.name);
  expect(columns).not.toContain("chat_tags");
});
