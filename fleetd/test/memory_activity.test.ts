import { expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { chat } from "../src/hub/chat/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { answer } from "../src/hub/memory/calls.ts";
import { putMemoryChange } from "../src/hub/memory/changes_store.ts";
import { finish } from "../src/hub/memory/refresh.ts";
import { putRun } from "../src/hub/memory/refresh_store.ts";
import { Memory, projectTarget, userTarget } from "../src/hub/memory/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { slots } from "../src/hub/slots/index.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { EventsListOutput, MemoryChange } from "../src/shared/contracts.ts";
import { FakeApp } from "./fake-app.ts";
import { insertKey } from "./helpers.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
import { answering } from "./lead-input.ts";
import { FakePorts, GIB } from "./tasks-kit.ts";
import { workstream } from "./work-kit.ts";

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
    const { message } = chat(hub).add(projectRef, { author: "human", person: ada, delivery: "turn", text: "Update memory" });
    answering(hub, projectRef, message);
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

test("legacy refresh warnings reach live and replay readers without unlinked Undo text", async () => {
  const { hub, connect, close, owner, agent } = fixture();
  try {
    const log = events(hub);
    chat(hub).activity(projectRef, { kind: "lead", label: "Start" });
    const live = await connect(owner);
    await until(live, log.head());
    const warning = "Memory refresh skipped: update devbox to let it run";
    chat(hub).activity(projectRef, { kind: "memory", tone: "warning", label: warning });
    chat(hub).activity(projectRef, { kind: "memory", label: `Undid: ${personal}` });
    chat(hub).activity(projectRef, { kind: "lead", label: "End" });
    for (const app of [live, await connect(agent)]) {
      await until(app, log.head());
      const history = await call(app, "events_list", { projectRef, types: ["chat.activity"] });
      const wait = await call(app, "events_wait", { cursor: 0, timeoutSec: 0 });
      for (const text of [stream(app), JSON.stringify(history), JSON.stringify(wait)]) {
        expect(text).toContain(warning);
        expect(text).not.toContain(personal);
      }
    }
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

for (const personalFirst of [true, false]) {
  test(`mixed refresh Undo follows each returned list (personal first: ${personalFirst})`, async () => {
    const { hub, connect, close, owner, other } = fixture();
    try {
      const mine = await connect(owner);
      const theirs = await connect(other);
      const { seq } = chat(hub).add(projectRef, { author: "human", person: ada, text: "Refresh" }).message;
      putRun(hub.db, projectRef, { watermark: 0, readTo: seq, threadId: "refresh", items: [] });
      const refresh = { ...lead, agent: { kind: "memory_refresh" as const } };
      for (const scope of personalFirst ? ["user", "project"] : ["project", "user"]) {
        for (const n of [1, 2, 3]) answer(hub, refresh, { op: "remember", scope, effect: "none", text: `${scope} sample ${n}` });
      }
      finish(hub, projectRef, true);
      const view = async (app: FakeApp, input: unknown) => ((await call(app, "memory_get", input)) as { changes: MemoryChange[] }).changes[0]!;
      const own = await view(mine, {});
      const bot = await view(theirs, { projectRef });
      expect(own.memoryRefreshed!.items.map((i) => i.scope)).toEqual(["user", "user", "user"]);
      expect(bot.memoryRefreshed!.items.map((i) => i.scope)).toEqual(["project", "project", "project"]);
      const undo = (app: FakeApp, c: MemoryChange, item?: number) => call(app, "memory_undo", { projectRef, messageId: c.messageId, item });
      const memory = Memory.of(hub);
      const readOwn = () => memory.read(userTarget(ada.personId));
      const readBot = () => memory.read(projectTarget(projectRef));
      await undo(mine, own, 0);
      expect(readOwn()).not.toContain("user sample 1");
      expect(readBot()).toContain("project sample 1");
      await undo(theirs, bot, 1);
      expect(readBot()).not.toContain("project sample 2");
      expect(readOwn()).toContain("user sample 2");
      await undo(mine, own);
      expect(readOwn()).toBe("");
      expect(readBot()).toContain("project sample 3");
      await undo(theirs, bot);
      expect(readBot()).toBe("");
    } finally {
      await close();
    }
  });
}

test("legacy mixed refresh preserves the shared Activity link and Undo without original text", async () => {
  const { hub, connect, close, other } = fixture();
  try {
    const memory = Memory.of(hub);
    memory.set(userTarget(ada.personId), `- ${personal}\n`);
    memory.set(projectTarget(projectRef), `- ${shared}\n`);
    const memoryRefreshed = { items: [{ scope: "user" as const, person: ada.personId, text: personal }, { scope: "project" as const, text: shared }] };
    const message = chat(hub).add(projectRef, { author: "system", text: personal, memoryRefreshed }).message;
    const { messageId, seq, author, state, createdAt: at } = message;
    for (const embedded of [message, undefined]) {
      events(hub).append({ ...projectRef, at, type: "chat.message", summary: personal, data: { projectRef, messageId, seq, author, state, message: embedded } });
    }
    const app = await connect(other);
    const page = (await call(app, "events_list", { projectRef, types: ["chat.activity"] })) as EventsListOutput;
    expect(page.events).toHaveLength(2);
    for (const e of page.events) {
      expect(JSON.stringify(e)).toContain(messageId);
      expect(JSON.stringify(e)).toContain("Memory refreshed: +1");
    }
    for (const text of [JSON.stringify(page), stream(app)]) {
      expect(text).not.toContain(personal);
      expect(text).toContain("Memory refreshed: +1");
    }
    await call(app, "memory_undo", { projectRef, messageId, item: 0 });
    expect(memory.read(projectTarget(projectRef))).toBe("");
    expect(memory.read(userTarget(ada.personId))).toContain(personal);
  } finally {
    await close();
  }
});

test("saved prompts separate the launch owner's memory from the shared prompt and withhold unscoped old text", async () => {
  const { hub, connect, close, owner, other, agent } = fixture();
  try {
    hub.db.conn.run("UPDATE people SET removed_ms = 1 WHERE person_id = ?", [ben.personId]);
    start(hub);
    const systems: string[] = [];
    Object.assign(leadWiring(hub).ports, {
      launch: async (_machine: string, input: { systemPrompt: string }) => `lead-${systems.push(input.systemPrompt)}`,
      send: async () => false,
    });
    const memory = Memory.of(hub);
    memory.set(userTarget(ada.personId), `- ${personal}\n`);
    memory.set(projectTarget(projectRef), `- ${shared}\n`);
    await leads(hub).start(projectRef);
    expect(systems[0]!.includes(personal)).toBe(true);
    const ports = new FakePorts();
    const order = workstream(hub, projectRef, "Synthetic order");
    order.source.text = order.title;
    hub.db.conn.run("UPDATE workstreams SET data = ? WHERE n = 1", [JSON.stringify(order)]);
    ports.workstreamOf = () => order;
    ports.link(projectRef.machineId);
    slots(hub).observeMachine(projectRef.machineId, "devbox", { cpus: 16, load1: 0.5, memTotalBytes: 32 * GIB });
    const task = await new Tasks(hub, ports).spawn(lead, { workstreamId: order.workstreamId, title: "Synthetic writer", kind: "write", prompt: "Check the fixtures." });
    expect(ports.launches[0]?.request.systemPrompt?.includes(personal)).toBe(true);
    const writer = task.threadRef!.threadId;
    hub.db.conn.run("UPDATE people SET removed_ms = NULL WHERE person_id = ?", [ben.personId]);
    chat(hub).add(projectRef, { author: "system", text: personal, remembered: { scope: "user", person: ada.personId, text: personal } });
    await leads(hub).restart(projectRef);
    hub.db.conn.run(`INSERT INTO session_prompts (machine_id,thread_id,project_id,started_at,refs,text_sha,text)
      VALUES (?, 'older', ?, ?, '[]', 'old', ?)`, [projectRef.machineId, projectRef.projectId, new Date(hub.clock.now()).toISOString(), personal]);
    const read = async (app: FakeApp, threadId: string) => {
      const out = await call(app, "session_prompt_get", { machineId: projectRef.machineId, threadId }) as { session: { text: string } };
      return out.session.text;
    };
    const mine = await connect(owner);
    for (const id of ["lead-1", writer]) expect((await read(mine, id)).includes(personal)).toBe(true);
    for (const app of [await connect(other), await connect(agent)]) {
      for (const thread of ["lead-1", "lead-2", writer, "older"]) {
        const shown = await read(app, thread);
        expect(shown.includes(personal)).toBe(false);
        if (thread !== "older") expect(shown.includes(shared)).toBe(true);
      }
    }
  } finally {
    await close();
  }
});
