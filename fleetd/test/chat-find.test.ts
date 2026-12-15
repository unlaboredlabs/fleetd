import { afterAll, expect, test } from "bun:test";
import { chat } from "../src/hub/chat/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { build } from "../src/hub/serve/index.ts";
import { sha256 } from "../src/hub/auth/allows.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { events } from "../src/hub/store/events.ts";
import { FakeApp } from "./fake-app.ts";
import { hubHome } from "./helpers.ts";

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
