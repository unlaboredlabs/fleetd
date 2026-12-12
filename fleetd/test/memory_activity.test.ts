import { expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { answer } from "../src/hub/memory/calls.ts";
import { putMemoryChange } from "../src/hub/memory/changes_store.ts";
import { Memory, userTarget } from "../src/hub/memory/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { EventsListOutput, MemoryChange } from "../src/shared/contracts.ts";
import { FakeApp } from "./fake-app.ts";
import { insertKey } from "./helpers.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const projectRef = { machineId: "devbox", projectId: "p1" };
const ada = { personId: "p_aaaaaaaa", name: "Ada" };
const ben = { personId: "p_bbbbbbbb", name: "Ben" };
const lead = { projectRef, by: "lead:devbox/p1", agent: { kind: "lead" as const } };
const shared = "Ordinary bot rule";
const personal = "Synthetic preference";

function fixture() {
  const { hub, done } = testHub();
  store(hub).projectsUpsertMany(projectRef.machineId, [{ ...store(hub).projectGet(PROJECT)!, ...projectRef }]);
  const tools = new Registry();
  registerAll(tools);
  const server = serve(hub, tools);
  const apps: FakeApp[] = [];
  const human = (p: typeof ada) => {
    hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, 'admin', 0)", [p.personId, p.name]);
    const key = insertKey(hub.db, [{ role: "admin", machines: "*" }], p.name);
    hub.db.conn.run("UPDATE agent_keys SET kind = 'human', person_id = ? WHERE name = ?", [p.personId, p.name]);
    return key;
  };
  const connect = async (key: string) => {
    const app = new FakeApp(`ws://127.0.0.1:${server.port}/app`);
    apps.push(app);
    await app.send({ t: "auth", key });
    await app.tag("ready");
    await app.send({ t: "events", cursor: 0 });
    return app;
  };
  const close = async () => {
    for (const app of apps) app.close();
    await stop(server);
    done();
  };
  return { hub, connect, close, owner: human(ada), other: human(ben), agent: insertKey(hub.db, [{ role: "read", machines: ["devbox"] }]) };
}

async function call(app: FakeApp, tool: string, input: unknown) {
  await app.send({ t: "call", id: tool, tool, input });
  const frame = await app.next((f) => f.id === tool);
  expect(frame.t).toBe("result");
  return frame.output;
}

const until = (app: FakeApp, seq: number) => app.next((f) => f.t === "event" && f.seq === seq);
const stream = (app: FakeApp) => JSON.stringify(app.frames.filter((f) => f.t === "event"));

test("personal changes and Undo stay with their owner on live, replay and Activity reads", async () => {
  const { hub, connect, close, owner, other, agent } = fixture();
  try {
    const log = events(hub);
    new LeadRecords(hub.db).leadPut({ projectRef, threadId: "lead", startedAt: new Date(hub.clock.now()).toISOString(), sessionGeneration: 1 });
    chat(hub).add(projectRef, { author: "human", person: ada, delivery: "turn", text: "Update memory" });
    const [mine, theirs, reader] = await Promise.all([connect(owner), connect(other), connect(agent)]);
    await Promise.all([mine, theirs, reader].map((app) => until(app, log.head())));
    answer(hub, lead, { op: "remember", scope: "user", topic: "personal-topic", text: personal });
    const saved = await call(mine, "memory_get", {}) as { changes: MemoryChange[] };
    expect(JSON.stringify(saved)).toContain(personal);
    const id = saved.changes[0]!.messageId;
    answer(hub, lead, { op: "forget", scope: "user", topic: "personal-topic", entry: personal, reason: "personal-reason" });
    const forgot = await call(mine, "memory_get", {}) as { changes: MemoryChange[] };
    const undo = { projectRef, messageId: forgot.changes[0]!.messageId };
    await theirs.send({ t: "call", id: "denied", tool: "memory_undo", input: undo });
    expect(await theirs.next((f) => f.id === "denied")).toMatchObject({ t: "error", code: "forbidden" });
    expect(await call(mine, "memory_undo", undo)).toEqual({ ok: true });
    expect(JSON.stringify(await call(mine, "memory_get", {}))).toContain(`- ${personal}`);
    answer(hub, lead, { op: "remember", scope: "project", effect: "none", text: shared });
    const replay = await connect(other);
    for (const app of [theirs, reader, replay, mine]) {
      await until(app, log.head());
      expect(stream(app)).toContain(shared);
    }
    expect(stream(mine)).toContain(personal);
    expect(stream(mine)).toContain(`"memoryId":"${id}"`);
    for (const app of [theirs, reader, replay]) {
      const history = await call(app, "events_list", { projectRef, types: ["chat.activity"] });
      expect(JSON.stringify(history)).toContain(shared);
      const wait = await call(app, "events_wait", { cursor: 0, timeoutSec: 0 });
      const memory = await call(app, "memory_get", { projectRef });
      for (const response of [stream(app), JSON.stringify(history), JSON.stringify(wait), JSON.stringify(memory)]) {
        for (const denied of [personal, "personal-topic", "personal-reason", `"${id}"`, `"${undo.messageId}"`]) expect(response).not.toContain(denied);
      }
    }
    const recorded = JSON.stringify(log.page(0).events);
    for (const denied of [personal, "personal-topic", "personal-reason"]) expect(recorded).not.toContain(denied);
  } finally {
    await close();
  }
});

test("legacy Activity authorizes stored links, inline and hydrated messages, not old labels", async () => {
  const { hub, connect, close, owner, other, agent } = fixture();
  try {
    const log = events(hub);
    const at = new Date(hub.clock.now()).toISOString();
    const base = { ...projectRef, at, summary: personal };
    const item = { scope: "user" as const, person: ada.personId, text: personal };
    const change = { projectRef, createdAt: at, messageId: "m800", text: personal, remembered: item };
    putMemoryChange(hub.db, change, hub.clock.now(), ada.personId);
    putMemoryChange(hub.db, { ...change, messageId: "m801", remembered: { scope: "user", text: personal } }, hub.clock.now());
    const publicLine = chat(hub).add(projectRef, { author: "system", text: shared, remembered: { scope: "project", text: shared, hold: "dropped" } }).message;
    // Older unlinked activities aren't trusted, but must not suppress the authorized project line either.
    log.append({ ...base, type: "chat.activity", summary: shared, data: { projectRef, kind: "memory", label: shared } });
    const legacy = chat(hub).add(projectRef, { author: "system", text: personal, remembered: item }).message;
    const messageId = legacy.messageId;
    hub.db.conn.run("INSERT INTO chat_message_pins VALUES (?, ?, ?, 0, ?, ?)", [projectRef.machineId, projectRef.projectId, Number(messageId.slice(1)), ada.personId, ada.name]);
    for (const message of [legacy, undefined]) {
      log.append({ ...base, type: "chat.message", data: { projectRef, author: "system", messageId, message } });
    }
    log.append({ ...base, type: "memory.changed", data: { scope: "user", topic: personal } });
    for (const memoryId of [change.messageId, "m801", "m999", undefined]) {
      log.append({ ...base, type: "chat.activity", data: { projectRef, kind: "memory", memoryId, label: personal, detail: personal } });
    }
    const mine = await connect(owner);
    const activity = { projectRef, types: ["chat.activity"] };
    const page = (await call(mine, "events_list", activity)) as EventsListOutput;
    const history = JSON.stringify(page);
    expect(history).toContain(change.messageId);
    expect(history).toContain(personal);
    expect(history).not.toContain("m999");
    expect(history).not.toContain("m801");
    expect(page.events.filter((e) => (e.data as { message?: unknown }).message)).toHaveLength(3);
    for (const app of [await connect(other), await connect(agent)]) {
      const page = await call(app, "events_list", { ...activity, limit: 1 });
      expect(JSON.stringify(page)).toContain(publicLine.messageId);
      const results = [
        await call(app, "events_list", activity), await call(app, "events_list", { projectRef, hubWide: true }),
        await call(app, "events_wait", { cursor: 0, timeoutSec: 0 }), await call(app, "memory_get", { projectRef }),
        await call(app, "chat_history", { projectRef, around: messageId }), await call(app, "chat_find", { projectRef, words: personal }),
        await call(app, "chat_message_pins", { projectRef }),
      ];
      for (const text of [stream(app), JSON.stringify(results)]) {
        expect(text).not.toContain(personal);
        expect(text).not.toContain(`"${messageId}"`);
        expect(text).not.toContain(change.messageId);
        expect(text).toContain(shared);
      }
    }
    Memory.of(hub).set(userTarget(ada.personId), `- ${personal}\n`);
    const before = log.head();
    expect(await call(mine, "memory_undo", { projectRef, messageId })).toEqual({ ok: true });
    expect(JSON.stringify(log.page(before))).not.toContain(personal);
    expect(Memory.of(hub).read(userTarget(ada.personId))).toBe("");
  } finally {
    await close();
  }
});

test("Undo of a personal refresh item never publishes its words; shared refresh items remain available", async () => {
  const { hub, connect, close, owner, other } = fixture();
  try {
    const log = events(hub);
    const mine = await connect(owner);
    const theirs = await connect(other);
    chat(hub).add(projectRef, { author: "human", text: "Refresh" });
    await Promise.all([until(mine, log.head()), until(theirs, log.head())]);
    const messageId = "m100";
    const item = { scope: "user" as const, person: ada.personId, text: personal };
    const memoryRefreshed = { items: [item, { scope: "project" as const, text: shared }] };
    putMemoryChange(hub.db, { messageId, projectRef, createdAt: new Date(hub.clock.now()).toISOString(), text: personal, memoryRefreshed }, hub.clock.now());
    Memory.of(hub).set(userTarget(ada.personId), `- ${personal}\n`);
    chat(hub).activity(projectRef, { kind: "memory_refreshed", memoryId: messageId, label: personal });
    const before = log.head();
    await until(theirs, before);
    expect(await call(mine, "memory_undo", { projectRef, messageId, item: 0 })).toEqual({ ok: true });
    expect(Memory.of(hub).read(userTarget(ada.personId))).toBe("");
    expect(JSON.stringify(log.page(before))).not.toContain(personal);
    const changes = JSON.stringify(await call(theirs, "memory_get", { projectRef }));
    expect(changes).toContain(shared);
    for (const response of [changes, stream(theirs), JSON.stringify(await call(theirs, "events_list", { projectRef }))]) {
      expect(response).not.toContain(personal);
      expect(response).toContain("Memory refreshed: +1");
    }
  } finally {
    await close();
  }
});
