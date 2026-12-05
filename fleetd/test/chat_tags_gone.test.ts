// The tagged chat is gone: the chat is one plain conversation. A lead's words stay as written, no message
// says which order it is about, nothing moves a message between orders, the lead's prompt asks for no per-order
// bubbles, and the migration leaves a chat tagged before as plain as any other.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { touched } from "../src/hub/chat/about.ts";
import { chat } from "../src/hub/chat/index.ts";
import { forLead } from "../src/hub/chat/lead_text.ts";
import { renderLeadStart } from "../src/hub/leads/prompt.ts";
import { PromptSet } from "../src/hub/prompts/set.ts";
import { prompts } from "../src/hub/prompts/store.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import type { ChatMessage } from "../src/shared/contracts.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const SAM = { personId: "p_ssssssss", name: "Sam Rivera" };

test("a lead's message stays as written, about no order, and nothing moves it to one", async () => {
  const { hub, done } = testHub();
  const c = hub.db.conn;
  c.run("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES (?1, ?2, 'lead-1', 'x', 1)", [PROJECT.machineId, PROJECT.projectId]);
  c.run("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (3, ?1, ?2, 'open', ?3)", [
    PROJECT.machineId,
    PROJECT.projectId,
    JSON.stringify({ workstreamId: "W3", projectRef: PROJECT, title: "Search speed", state: "open" }),
  ]);
  touched(hub, PROJECT, "W3");
  const reply = chat(hub).add(PROJECT, { author: "lead", text: "Found it: product images are 2 MB each.", source: "lead:lead-1:a" }).message;
  const marked = chat(hub).add(PROJECT, { author: "lead", text: "[W3] Search is faster.\n\n[W4] The filter is in review.", source: "lead:lead-1:b" }).message;
  expect(marked.text).toBe("[W3] Search is faster.\n\n[W4] The filter is in review.");
  for (const m of [reply, marked]) expect(JSON.stringify(chat(hub).byId(m.messageId))).not.toContain('"about"');

  const tools = new Registry();
  registerAll(tools);
  const call = (tool: string, input: unknown) => tools.call(hub, caller("operate", true, SAM), tool, input) as Promise<{ output?: unknown; error?: unknown }>;
  expect((await call("chat_about_set", { projectRef: PROJECT, messageId: reply.messageId, workstreamId: "W3" })).error).toBeDefined();
  // An older app's switch is dropped as the call is decoded: it changes nothing and announces nothing.
  await call("project_settings_set", { ...PROJECT, chatTags: true });
  expect(events(hub).page(0).events.filter((e) => e.type === "project.settings")).toEqual([]);
  done();
});

test("the lead's prompt asks for no order ids on bubbles, and reads a person's message about no order", () => {
  const { hub, done } = testHub();
  const set = prompts(hub.db).current(PROJECT);
  const start = renderLeadStart(set, PROJECT, "Shop", [], "", "", "", undefined);
  for (const gone of ["[W12]", "bubble per order", "moved a message", "{{tags}}"]) expect(start.system).not.toContain(gone);
  expect(start.system).toContain("Batch landings into one short line per wake");
  const human = { messageId: "m9", author: "human", text: "hi", createdAt: "2026-11-08T10:00:00Z" } as ChatMessage;
  expect(forLead(set, human, undefined, "", "Dana Park", "Sun 8 Nov")).toStartWith("A person (Dana Park) writes in your chat (Sun 8 Nov, m9):");
  done();
});

test("a lead started before the upgrade, or a custom text, still holding {{about}} and {{tags}} reads no placeholder", () => {
  const shipped = PromptSet.defaults();
  const older = (id: string, text: string) => ({ ...shipped.get(id), text });
  const set = new PromptSet(
    new Map([
      ...shipped.entries,
      ["chat.human", older("chat.human", "A person ({{writer}}) writes in your chat{{about}} ({{when}}, {{id}}):\n\n{{text}}{{files}}")],
      ["lead.start", older("lead.start", `${shipped.get("lead.start").text}{{tags}}`)],
    ]),
    [],
  );
  const human = { messageId: "m9", author: "human", text: "hi", createdAt: "2026-11-08T10:00:00Z" } as ChatMessage;
  expect(forLead(set, human, undefined, "", "Dana Park", "Sun 8 Nov")).toBe("A person (Dana Park) writes in your chat (Sun 8 Nov, m9):\n\nhi");
  const start = renderLeadStart(set, PROJECT, "Shop", [], "", "", "", undefined);
  expect(start.system).not.toContain("{{tags}}");
});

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
