// A person's chat search (chat_find over the chats' index, hub/chat/find.ts), chat_history around a message, and the
// chat's pinned messages (chat_message_pins, chat_message_pin): the index kept as messages are written, edited,
// streamed and removed, filled for the messages from before it, the filters, paging and count; pins the same for every
// app, live, and a pinned message that is later gone.
import { afterAll, expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { fillStep, unfilled } from "../src/hub/chat/find.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { build } from "../src/hub/serve/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { sha256 } from "../src/hub/auth/allows.ts";
import type { HubDb } from "../src/hub/store/db.ts";
import type { NewMessage } from "../src/hub/chat/rules.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { events } from "../src/hub/store/events.ts";
import { FakeApp } from "./fake-app.ts";
import { hubHome } from "./helpers.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const ADA = { personId: "p_aaaaaaaa", name: "Ada" };
const BEN = { personId: "p_bbbbbbbb", name: "Ben" };

function setup() {
  const t = testHub();
  const tools = new Registry();
  registerAll(tools);
  for (const p of [ADA, BEN]) {
    t.hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, 'member', 0)").run(p.personId, p.name);
  }
  const call = async (key: ReturnType<typeof caller>, tool: string, input: unknown) => {
    const out = (await tools.call(t.hub, key, tool, input)) as { output?: any; error?: { kind: string; error?: { code: string; message: string }; message?: string } };
    if (out.error) throw new Error(`${out.error.error?.code ?? out.error.kind}: ${out.error.error?.message ?? out.error.message}`);
    return out.output;
  };
  let minute = 0;
  const say = (text: string, o: NewMessage & { r?: ProjectRef; at?: string } = {}) => {
    const { r, at, ...rest } = o;
    const createdMs = at ? Date.parse(at) : Date.parse("2026-10-01T00:00:00Z") + 60_000 * minute++;
    return chat(t.hub).add(r ?? PROJECT, { author: "human", text, createdMs, ...rest }).message;
  };
  return { ...t, call, say };
}

const reader = caller("read");
const find = (call: ReturnType<typeof setup>["call"], input: Record<string, unknown>) => call(reader, "chat_find", { projectRef: PROJECT, ...input });
const texts = (out: { hits: { text: string }[] }) => out.hits.map((h) => h.text);

test("search finds a message far older than the loaded page, newest first, a page at a time with a count", async () => {
  const { call, say, done } = setup();
  const old = say("The staging password rotates on Fridays");
  for (let i = 0; i < 300; i++) say(`daily standup ${i}`, { author: "lead" });
  const page = await call(reader, "chat_history", { projectRef: PROJECT, limit: 100 });
  expect(page.messages.some((m: { messageId: string }) => m.messageId === old.messageId)).toBe(false);
  const out = await find(call, { words: "FRIDAY staging" });
  expect(out.hits.map((h: { messageId: string }) => h.messageId)).toEqual([old.messageId]);
  expect(out).toMatchObject({ more: false, count: 1 });
  expect(out.hits[0]).toMatchObject({ seq: old.seq, author: "human", text: "The staging password rotates on Fridays", marks: [[4, 11], [32, 38]] });
  // Pages of 20, newest first; the count is on the first page only.
  const first = await find(call, { words: "standup" });
  expect([first.hits.length, first.hits[0].text, first.more, first.count]).toEqual([20, "daily standup 299", true, 300]);
  const second = await find(call, { words: "standup", before: first.hits[19].messageId });
  expect([second.hits[0].text, second.count]).toEqual(["daily standup 279", undefined]);
  const small = await find(call, { words: "standup", limit: 5 });
  expect(texts(small)).toEqual([299, 298, 297, 296, 295].map((i) => `daily standup ${i}`));
  done();
});

test("words match a word's start in any order, case and accent; a quoted phrase matches exactly", async () => {
  const { call, say, done } = setup();
  say("We redeployed the café's hub");
  const deploy = say("Deploying the new hub now");
  say("hub deploy notes");
  expect(texts(await find(call, { words: "deplo" }))).toEqual(["hub deploy notes", "Deploying the new hub now"]);
  expect(texts(await find(call, { words: "HUB deploy" }))).toEqual(["hub deploy notes", "Deploying the new hub now"]);
  expect(texts(await find(call, { words: "cafe" }))).toEqual(["We redeployed the café's hub"]);
  expect(texts(await find(call, { words: '"the new hub"' }))).toEqual(["Deploying the new hub now"]);
  expect(texts(await find(call, { words: '"new hu"' }))).toEqual([]);
  expect(texts(await find(call, { words: '"hub deploy" notes' }))).toEqual(["hub deploy notes"]);
  // Inside a word is no hit.
  expect(texts(await find(call, { words: "ployed" }))).toEqual([]);
  const hit = (await find(call, { words: '"the new" HUB' })).hits[0];
  expect(hit.messageId).toBe(deploy.messageId);
  expect(hit.marks.map(([s, e]: [number, number]) => hit.text.slice(s, e))).toEqual(["the new", "hub"]);
  done();
});

test("the index follows the chat: a streamed message once final, an edit, a removal; and fills what came before it", async () => {
  const { hub, call, say, done } = setup();
  const { message } = chat(hub).add(PROJECT, { author: "lead", text: "", streaming: true, createdMs: Date.parse("2026-10-01T00:00:00Z") });
  chat(hub).append(message, "half a ");
  expect(texts(await find(call, { words: "half" }))).toEqual([]);
  chat(hub).finish(chat(hub).byId(message.messageId)!, "half a migration plan");
  expect(texts(await find(call, { words: "migration" }))).toEqual(["half a migration plan"]);
  const gone = say("a typo thta stays");
  hub.db.conn.query("UPDATE chat_messages SET data = json_set(data, '$.text', 'a typo fixed') WHERE n = ?").run(Number(gone.messageId.slice(1)));
  expect(texts(await find(call, { words: "thta" }))).toEqual([]);
  expect(texts(await find(call, { words: "fixed" }))).toEqual(["a typo fixed"]);
  hub.db.conn.query("DELETE FROM chat_messages WHERE n = ?").run(Number(gone.messageId.slice(1)));
  expect(texts(await find(call, { words: "typo" }))).toEqual([]);
  // A chat from before the index: it fills from the newest down, saying so until it is done.
  for (let i = 0; i < 25; i++) say(`archived note ${i}`);
  emptyIndex(hub.db);
  const during = await find(call, { words: "archived" });
  expect([during.hits.length, during.indexing]).toEqual([0, true]);
  expect(fillStep(hub.db.conn, 10)).toBe(true);
  const part = await find(call, { words: "archived" });
  expect([part.hits[0].text, part.count, part.indexing]).toEqual(["archived note 24", 10, true]);
  while (fillStep(hub.db.conn, 10));
  expect(unfilled(hub.db.conn)).toBe(1);
  const all = await find(call, { words: "archived" });
  expect([all.count, all.indexing]).toEqual([25, undefined]);
  expect(texts(await find(call, { words: "migration" }))).toEqual(["half a migration plan"]);
  done();
});

/** The index as a hub from before it has it: empty, every message still to fill. */
function emptyIndex(db: HubDb) {
  db.conn.run("DELETE FROM chat_find");
  db.conn.run("UPDATE chat_find_built SET below = (SELECT MAX(n) + 1 FROM chat_messages)");
}

// Two apps of the bot over the real socket: one pins, the other hears it and reads the same list; a key without the
// bot's machine hears nothing and is refused.
const home = hubHome();
const served = build(home.dir, { host: "127.0.0.1", port: 0 });
const server = serve(served.hub, served.tools, 0);
const url = `ws://127.0.0.1:${server.port}/app`;
afterAll(async () => {
  served.hub.shutdown.abort();
  await stop(server);
  served.hub.db.close();
  home.done();
});

function humanKey(hub: Hub, person: { personId: string; name: string }, machines: "*" | string[]): string {
  const key = `fld_${person.personId.replace(/[^a-z]/g, "").padEnd(52, "a").slice(0, 52)}`;
  hub.db.conn.query("INSERT OR IGNORE INTO people (person_id, name, role, created_ms) VALUES (?, ?, 'member', 0)").run(person.personId, person.name);
  hub.db.conn
    .query("INSERT INTO agent_keys (key_id, hash, prefix, name, grants, created_ms, kind, person_id) VALUES (?, ?, ?, ?, ?, 0, 'human', ?)")
    .run(`key_${person.personId}`, sha256(key), key.slice(0, 10), `${person.name}'s phone`, JSON.stringify([{ role: "operate", machines }]), person.personId);
  return key;
}

async function open(key: string) {
  const app = new FakeApp(url);
  await app.send({ t: "auth", key });
  const ready = await app.tag("ready");
  return { app, ready };
}

test("a pin reaches every open app of the bot live; a person without the bot is refused and hears nothing", async () => {
  const hub = served.hub;
  const r: ProjectRef = { machineId: "devbox", projectId: "shop" };
  const m = chat(hub).add(r, { author: "lead", text: "the launch checklist", createdMs: Date.parse("2026-10-01T00:00:00Z") }).message;
  const one = await open(humanKey(hub, { personId: "p_cccccccc", name: "Ann" }, "*"));
  const two = await open(humanKey(hub, { personId: "p_dddddddd", name: "Bob" }, ["devbox"]));
  const out = await open(humanKey(hub, { personId: "p_eeeeeeee", name: "Cy" }, ["other-box"]));
  expect(one.ready.features).toContain("chat_find_pins");
  const cursor = events(hub).head();
  for (const { app } of [two, out]) await app.send({ t: "events", cursor });
  await one.app.send({ t: "call", id: "p", tool: "chat_message_pin", input: { projectRef: r, messageId: m.messageId, pinned: true } });
  expect(await one.app.next((f) => f.id === "p")).toMatchObject({ t: "result", output: { pins: [{ messageId: m.messageId, pinnedBy: { name: "Ann" } }] } });
  const heard = await two.app.next((f) => f.t === "event" && f.type === "chat.message_pins");
  expect(heard).toMatchObject({ machineId: "devbox", projectId: "shop", data: { projectRef: r, messageId: m.messageId, pinned: true, by: { personId: "p_cccccccc", name: "Ann" } } });
  await two.app.send({ t: "call", id: "l", tool: "chat_message_pins", input: { projectRef: r } });
  expect(await two.app.next((f) => f.id === "l")).toMatchObject({ output: { pins: [{ messageId: m.messageId, text: "the launch checklist" }] } });
  await two.app.send({ t: "call", id: "u", tool: "chat_message_pin", input: { projectRef: r, messageId: m.messageId, pinned: false } });
  await two.app.next((f) => f.id === "u");
  // Ann's app, which didn't subscribe to events before, reads the list empty again.
  await one.app.send({ t: "call", id: "l2", tool: "chat_message_pins", input: { projectRef: r } });
  expect(await one.app.next((f) => f.id === "l2")).toMatchObject({ output: { pins: [] } });
  for (const [id, tool, input] of [
    ["x1", "chat_message_pins", { projectRef: r }],
    ["x2", "chat_find", { projectRef: r, words: "launch" }],
    ["x3", "chat_message_pin", { projectRef: r, messageId: m.messageId, pinned: true }],
  ] as const) {
    await out.app.send({ t: "call", id, tool, input });
    expect(await out.app.next((f) => f.id === id)).toMatchObject({ t: "error", code: "forbidden" });
  }
  expect(out.app.frames.some((f) => f.t === "event" && f.type === "chat.message_pins")).toBe(false);
  for (const { app } of [one, two, out]) app.close();
});
