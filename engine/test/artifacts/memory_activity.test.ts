// Two people on the same bot, across two instances. Inspect the actual app frames and tool results, not just the
// Memory page's permission check. Records in the older shape are seeded by hand, so reading them is tested by itself.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatFindOutput, ChatHistoryOutput, EventsListOutput, EventsWaitOutput, MemoryGetOutput, MemoryUndoOutput } from "fleetd/contracts";
import { append } from "../../src/area.ts";
import { putLineItems } from "../../src/artifacts/memory.ts";
import { LEAD_CALLS } from "../../src/artifacts/memory_calls.ts";
import { add, ensureChat } from "../../src/chat/area.ts";
import { startedAgainText } from "../../src/leads/fresh.ts";
import type { Instance } from "../../src/instance.ts";
import { event, key, mcpClient, project, streaming, type TestDb, team, stopCluster, startPair } from "../harness.ts";
import { turn } from "../leads/turn.ts";
import { personKey } from "./memory_machine.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };
const r = { machineId: "devbox", projectId: "garden" };
const person = { personId: "p_anaanaan", name: "Ana" };
const lead = { threadId: "garden-lead", projectRef: r, by: "lead:devbox/garden", agent: { kind: "lead" as const } };
type Client = Awaited<ReturnType<typeof mcpClient>>;
let db: TestDb;
let one: Instance;
let two: Instance;
let id: string;
let benKey: string;
let ana: Client;
let ben: Client;
let agent: Client;
let elsewhere: Client;

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  id = await team(db, "gardeners");
  const other = await team(db, "elsewhere");
  for (const t of [id, other]) await project(db, t, r.machineId, r.projectId);
  await project(db, id, r.machineId, "orchard");
  const ports = [one.httpPort, two.httpPort];
  benKey = await personKey(db, id, "p_benbenbe", "Ben", "owner");
  ana = await mcpClient(ports, "gardeners", await personKey(db, id, person.personId, person.name, "member"));
  ben = await mcpClient(ports, "gardeners", benKey);
  agent = await mcpClient(ports, "gardeners", await key(db, id, "reader", { role: "read" }));
  elsewhere = await mcpClient(ports, "elsewhere", await personKey(db, other, person.personId, person.name, "owner"));
  await one.service.db.transaction(id, async (tx) => {
    await turn(tx, r, lead.threadId, { kind: "steer", personId: person.personId });
    await ensureChat(tx, clock, r);
    await add(tx, clock, r, { author: "human", person, text: "Please remember", delivery: "queued" });
  });
});
afterAll(() => stopCluster(db, one, two));

const list = (c: Client, extra = {}) => c.call<EventsListOutput>("events_list", { projectRef: r, limit: 100, ...extra });
const get = (c: Client) => c.call<MemoryGetOutput>("memory_get", { projectRef: r });
const clean = (data: unknown, ids: string[]) => {
  const json = JSON.stringify(data);
  expect(json.includes("syntheticprivate")).toBe(false);
  for (const id of ids) expect(json.includes(`"${id}"`)).toBe(false);
};

test("personal save, forget and Undo stay in the person's change list, not shared Activity", async () => {
  const { ws, cursor } = await streaming(two.httpPort, "gardeners", benKey);
  try {
    const scope = { scope: "user", topic: "syntheticprivatetopic" };
    const text = "syntheticprivate preference";
    await LEAD_CALLS.remember(one.service, id, lead, { op: "remember", ...scope, text });
    const saved = (await get(ana)).changes!.find((c) => c.remembered?.text === text)!;
    expect(saved.remembered?.person).toBe(person.personId);
    await LEAD_CALLS.forget(one.service, id, lead, { op: "forget", ...scope, entry: text, reason: "syntheticprivate reason" });
    const forgotten = (await get(ana)).changes!.find((c) => c.remembered?.forgotten)!;
    expect(forgotten.remembered?.text).toBe(text);
    const undo = { projectRef: r, messageId: forgotten.messageId };
    expect(await ben.call("memory_undo", undo)).toMatchObject({ refused: { code: "forbidden" } });
    expect(await ana.call("memory_undo", { ...undo, projectRef: { ...r, projectId: "orchard" } })).toMatchObject({ refused: { code: "not_found" } });
    expect(await ana.call<MemoryUndoOutput>("memory_undo", undo)).toEqual({ ok: true });
    expect((await get(ana)).userFiles?.[0]?.text).toContain(text);
    await LEAD_CALLS.remember(one.service, id, lead, { op: "remember", scope: "project", effect: "none", text: "shared fact" });
    const end = await event(db, id, "test.complete");
    await ws.next((f) => f.seq === end);
    const ids = [saved.messageId, forgotten.messageId];
    for (const c of [ben, agent]) {
      clean(await get(c), ids);
      const activity = await list(c, { types: ["chat.activity"] });
      expect(JSON.stringify(activity)).toContain("shared fact");
      clean(activity, ids);
      clean(await list(c, { hubWide: true }), ids);
      const waited = await c.call<EventsWaitOutput>("events_wait", { cursor, timeoutSec: 1 });
      expect(waited.cursor).toBeGreaterThanOrEqual(end);
      clean(waited, ids);
    }
    clean(ws.frames, ids);
    clean(await get(elsewhere), ids);
    expect((await list(elsewhere)).events).toEqual([]);
    clean(await db.admin`select data from events where team_id = ${id} and seq > ${cursor}`, ids);
  } finally {
    ws.close();
  }
});

test("older-shaped Activity, system rows and partial Undo show a person's items to that person, live, on replay and in search", async () => {
  const { ws, cursor } = await streaming(two.httpPort, "gardeners", benKey);
  const text = "syntheticprivate legacy";
  const item = { scope: "user" as const, person: person.personId, text };
  const at = new Date(clock.now()).toISOString();
  await ana.call("memory_set", { scope: "user", text: `- ${text}\n- syntheticprivate second\n` });
  const { inline, large, refresh, old } = await one.service.db.transaction(id, async (tx) => {
    const write = (type: string, data: object) => append(tx, clock, { at, type, ...r, summary: text, data: { projectRef: r, ...data } });
    const legacy = async (large: boolean) => {
      const { message } = await add(tx, clock, r, { author: "system", text: large ? text.repeat(300) : text, remembered: item });
      await write("chat.message", { messageId: message.messageId, author: "system", seq: message.seq, ...(large ? {} : { message }) });
      return message;
    };
    await append(tx, clock, { at, type: "chat.activity", ...r, summary: "Memory refresh skipped", data: {
      projectRef: r, kind: "memory_refreshed", tone: "warning", label: "Memory refresh skipped", detail: "Update this machine",
    } });
    await add(tx, clock, r, { author: "system", text: "legacy shared", remembered: { scope: "project", text: "legacy shared" } });
    const inline = await legacy(false);
    const large = await legacy(true);
    await tx`insert into chat_message_pins (machine_id, project_id, message_n, pinned_ms, person_id, person_name)
      values (${r.machineId}, ${r.projectId}, ${Number(inline.messageId.slice(1))}, ${clock.now()}, ${person.personId}, ${person.name})`;
    await write("chat.message_pins", { messageId: inline.messageId, pinned: true });
    await tx`insert into chat_find_words (n, machine_id, project_id, seq, created_ms, fts)
      values (${Number(inline.messageId.slice(1))}, ${r.machineId}, ${r.projectId}, ${inline.seq}, ${clock.now()}, to_tsvector('simple', ${text}))`;
    const { message: refresh } = await add(tx, clock, r, {
      author: "system", text, memoryRefreshed: { items: [item, { ...item, text: "syntheticprivate second" }] },
    });
    await write("chat.activity", { kind: "memory_refreshed", label: text, memoryId: refresh.messageId });
    await write("chat.activity", { kind: "memory", label: text }); // unlinked partial Undo
    await write("chat.activity", { kind: "memory", label: text, memoryId: "m99999" });
    const [row] = await tx<{ n: string }[]>`insert into chat_activity (machine_id, project_id, created_ms, kind, data)
      values (${r.machineId}, ${r.projectId}, ${clock.now()}, 'memory', '{}'::jsonb) returning n`;
    const old = `m${row!.n}`;
    await tx`update chat_activity set data = ${{ ...inline, messageId: old }}::jsonb where n = ${row!.n}`;
    await write("chat.activity", { kind: "memory", label: text, detail: text, memoryId: old });
    await append(tx, clock, { at, type: "memory.changed", summary: text, data: { scope: "user", topic: "syntheticprivate" } });
    return { inline, large, refresh, old };
  });
  const ids = [inline.messageId, large.messageId, refresh.messageId, old];
  expect((await get(ana)).changes?.map((c) => c.messageId)).toEqual(expect.arrayContaining(ids));
  const undo = { projectRef: r, messageId: refresh.messageId, item: 1 };
  expect(await ben.call("memory_undo", undo)).toMatchObject({ refused: { code: "forbidden" } });
  expect(await ana.call<MemoryUndoOutput>("memory_undo", undo)).toEqual({ ok: true });
  expect((await get(ana)).user.text).toBe(`- ${text}\n`);
  const end = await event(db, id, "test.replayed");
  const replay = await streaming(one.httpPort, "gardeners", benKey, cursor);
  try {
    for (const app of [ws, replay.ws]) {
      await app.next((f) => f.seq === end);
      expect(JSON.stringify(app.frames)).toContain("legacy shared");
      clean(app.frames, ids);
    }
    for (const c of [ben, agent]) {
      clean(await get(c), ids);
      clean(await list(c, { hubWide: true }), ids);
      const activity = await list(c, { types: ["chat.activity"], limit: 1 });
      expect(JSON.stringify(activity)).toContain("legacy shared");
      const page = await list(c, { types: ["chat.activity"] });
      expect(JSON.stringify(page)).toContain("Update this machine");
      clean(page, ids);
      clean(await c.call<EventsWaitOutput>("events_wait", { cursor, timeoutSec: 1 }), ids);
      const history = await c.call<ChatHistoryOutput>("chat_history", { projectRef: r });
      expect(history.messages).toBeDefined();
      clean(history, ids);
      clean(await c.call("chat_history", { projectRef: r, around: inline.messageId }), ids);
      clean(await c.call("chat_message_pins", { projectRef: r }), ids);
      expect((await c.call<ChatFindOutput>("chat_find", { projectRef: r, words: "syntheticprivate" })).hits).toEqual([]);
    }
    clean(await one.service.db.transaction(id, (tx) => startedAgainText(tx, r)), ids);
  } finally {
    ws.close();
    replay.ws.close();
  }
});

test("an older-shaped refresh lists and undoes the displayed items, with separate personal and bot views", async () => {
  const text = "syntheticprivate mixed";
  const shared = "bot fact";
  await ana.call("memory_set", { scope: "user", text: `- ${text}\n` });
  await ana.call("memory_set", { scope: "project", projectRef: r, text: `- ${shared}\n` });
  const messageId = await one.service.db.transaction(id, async (tx) => {
    // A legacy abbreviated list: the shared change isn't in the inline prefix at all.
    const first = { scope: "user" as const, person: person.personId, text };
    const { message } = await add(tx, clock, r, {
      author: "system", text, memoryRefreshed: { items: [first], total: 2 },
    });
    await putLineItems(tx, r, message.messageId, [first, { scope: "project", text: shared }]);
    await append(tx, clock, {
      at: message.createdAt, type: "chat.message", ...r, summary: text,
      data: { projectRef: r, messageId: message.messageId, author: "system", message },
    });
    await append(tx, clock, {
      at: message.createdAt, type: "chat.activity", ...r, summary: text,
      data: { projectRef: r, kind: "memory_refreshed", label: text, memoryId: message.messageId },
    });
    return message.messageId;
  });
  const theirs = (await get(ben)).changes!.find((c) => c.messageId === messageId)!;
  expect(theirs.memoryRefreshed?.items).toEqual([{ scope: "project", text: shared }]);
  expect(theirs.text).toBe("Memory refreshed: +1");
  expect((await get(ana)).changes!.find((c) => c.messageId === messageId)).toEqual(theirs);
  const legacy = await list(ben, { types: ["chat.message"] });
  clean(legacy, []);
  expect(legacy.events.find((e) => (e.data as { messageId?: string }).messageId === messageId)?.data).toMatchObject({
    message: { text: "Memory refreshed: +1", memoryRefreshed: { items: [{ scope: "project", text: shared }] } },
  });
  const activity = await list(ben, { types: ["chat.activity"] });
  expect(JSON.stringify(activity)).toContain("Memory refreshed: +1");
  clean(activity, []);
  const mine = (await ana.call<MemoryGetOutput>("memory_get", {})).changes!.find((c) => c.memoryRefreshed?.items[0]?.text === text)!;
  expect(mine.messageId).not.toBe(messageId);
  expect(await ana.call<MemoryUndoOutput>("memory_undo", { projectRef: r, messageId: mine.messageId })).toEqual({ ok: true });
  expect((await get(ana)).user.text).toBe("");
  expect((await get(ben)).files?.[0]?.text).toContain(shared);
  expect(await ben.call<MemoryUndoOutput>("memory_undo", { projectRef: r, messageId, item: 0 })).toEqual({ ok: true });
  expect((await get(ben)).files?.[0]?.text).toBe("");
  clean(await list(ben, { hubWide: true }), []);
});

test("the hub's explicitly shared partial Undo and warning survive without leaking the internal marker", async () => {
  const { ws, cursor } = await streaming(two.httpPort, "gardeners", benKey);
  try {
    const labels = ["Undid shared bot item", "Skipped shared refresh"];
    await one.service.db.transaction(id, async (tx) => {
      for (const [i, label] of labels.entries()) {
        await append(tx, clock, {
          at: new Date(clock.now()).toISOString(), type: "chat.activity", ...r, summary: label,
          data: { projectRef: r, kind: "memory", label, sharedMemory: true, ...(i ? { tone: "warning" } : {}) },
        });
      }
    });
    const end = await event(db, id, "test.shared");
    await ws.next((f) => f.seq === end);
    for (const data of [ws.frames, await list(ben, { types: ["chat.activity"] }), await ben.call("events_wait", { cursor, timeoutSec: 1 })]) {
      for (const label of labels) expect(JSON.stringify(data)).toContain(label);
      expect(JSON.stringify(data)).not.toContain("sharedMemory");
    }
  } finally {
    ws.close();
  }
});
