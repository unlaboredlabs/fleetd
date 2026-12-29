// Messages-only chat & transient activity: legacy system rows and answered cards are hidden from chat_history,
// chat_find and chat_message_pins while DB rows stay untouched; open approval/secret/import/held-memory cards stay
// visible until answered; events_list("chat.activity") merges new chat.activity events (< 2 KB) with legacy system
// lines; memory_get.changes & memory_undo cover both new chat_activity and legacy chat_messages; chat_stop sets
// waitEndedAt with no chat_messages row; handOn reassigns waiting items and wakes the lead instead of posting a
// templated line.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatStopOutput, EventsListOutput, MemoryGetOutput, MemoryUndoOutput } from "fleetd/contracts";
import { MERGE_READY_SOURCE } from "fleetd/hub/chat/rules";
import { add, chatStates, state } from "../../src/chat/messages.ts";
import { type ChatActivityEventData, type MemoryChange, recordActivity } from "../../src/chat/activity.ts";
import { ensureChat } from "../../src/chat/flow.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, key, mcpClient, project, type TestDb, team, stopCluster, personKey as makePersonKey } from "../harness.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };

type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let ada: Client;

const personKey = (teamId: string, name: string, personId: string, role: "owner" | "admin" | "member" = "owner") => makePersonKey(db, teamId, name, personId, { role });

beforeAll(async () => {
  db = await database();
  a = await team(db, "act-a");
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  const ports = [one.httpPort, two.httpPort];
  ada = await mcpClient(ports, "act-a", await personKey(a, "Ada", "p_ada", "owner"));
  await db.admin`insert into machines (team_id, machine_id, data) values (${a}, 'm1', ${{ machineId: "m1", name: "m1" }}::jsonb)`;
});

afterAll(() => stopCluster(db, one, two));

test("memory_get.changes lists both new chat_activity and legacy chat_messages remembers, and memory_undo undoes both", async () => {
  const r = (await project(db, a, "m1", "mem", "Memory")).projectRef;
  await ada.call("memory_set", { scope: "project", projectRef: r, text: "- Legacy fact\n- New fact\n" });

  const ids = await one.service.db.transaction(a, async (tx) => {
    await ensureChat(tx, clock, r);
    // Legacy remember row in chat_messages.
    const legacy = (
      await add(tx, clock, r, {
        author: "system",
        text: "Remembered: Legacy fact",
        remembered: { scope: "project", text: "Legacy fact" },
      })
    ).message;
    now += 1_000;
    // New remember record in chat_activity.
    const fresh = (
      await recordActivity(tx, clock, r, {
        kind: "memory",
        label: "Remembered: New fact",
        text: "Remembered: New fact",
        remembered: { scope: "project", text: "New fact" },
      })
    ).message;
    return { legacy, fresh };
  });

  const got = (await ada.call<MemoryGetOutput>("memory_get", { projectRef: r })) as MemoryGetOutput & { changes?: MemoryChange[] };
  expect(got.changes?.map((c) => c.messageId)).toEqual([ids.fresh.messageId, ids.legacy.messageId]);

  // Undo the new chat_activity record.
  expect(await ada.call<MemoryUndoOutput>("memory_undo", { projectRef: r, messageId: ids.fresh.messageId })).toEqual({ ok: true });
  // Undo the legacy chat_messages record too.
  expect(await ada.call<MemoryUndoOutput>("memory_undo", { projectRef: r, messageId: ids.legacy.messageId })).toEqual({ ok: true });

  const after = (await ada.call<MemoryGetOutput>("memory_get", { projectRef: r })) as MemoryGetOutput & { changes?: MemoryChange[] };
  expect(after.files?.[0]?.text).toBe("");
  expect(after.changes?.every((c) => c.remembered?.undone === true)).toBe(true);

  // Undo emitted chat.activity events with undone: true and matching memoryId.
  const events = await ada.call<EventsListOutput>("events_list", { projectRef: r, types: ["chat.activity" as never], limit: 20 });
  const undoneEvents = events.events.filter((e) => e.type === "chat.activity" && (e.data as ChatActivityEventData).undone === true);
  expect(undoneEvents.map((e) => (e.data as ChatActivityEventData).memoryId).sort()).toEqual([ids.fresh.messageId, ids.legacy.messageId].sort());
});

test("chat_stop writes no chat_messages row, emits chat.activity with endsWait, updates waitEndedAt, and is idempotent", async () => {
  const r = (await project(db, a, "m1", "stop", "Stop")).projectRef;
  await ada.call("chat_send", { projectRef: r, text: "Run something", clientRequestId: "s-1" });
  now += 5_000;

  const first = (await ada.call<ChatStopOutput>("chat_stop", { projectRef: r, clientRequestId: "stop-1" })) as ChatStopOutput & { summary?: string };
  const second = (await ada.call<ChatStopOutput>("chat_stop", { projectRef: r, clientRequestId: "stop-1" })) as ChatStopOutput & { summary?: string };
  expect(first.summary).toBe("Nothing was running.");
  expect(second.message?.messageId).toBe(first.message?.messageId);
  expect(second.summary).toBe(first.summary);

  // No system row written to chat_messages.
  const sysRows = await db.admin`select 1 from chat_messages where team_id = ${a} and project_id = 'stop' and data ->> 'author' = 'system'`;
  expect(sysRows).toHaveLength(0);

  // ProjectChatState carries waitEndedAt matching the stop timestamp.
  const st = (await one.service.db.transaction(a, (tx) => state(tx, clock, r, false))) as { waitEndedAt?: string };
  expect(st.waitEndedAt).toBe(new Date(now).toISOString());

  // Exactly one stop chat.activity event emitted with endsWait: true.
  const evs = await ada.call<EventsListOutput>("events_list", { projectRef: r, types: ["chat.activity" as never], limit: 20 });
  const stops = evs.events.filter((e) => e.type === "chat.activity" && (e.data as ChatActivityEventData).kind === "stop");
  expect(stops).toHaveLength(1);
  expect((stops[0]?.data as ChatActivityEventData).endsWait).toBe(true);
});

test("a warning stays shown when fleetd says a change is ready to merge, and goes once the lead replies", async () => {
  const r = (await project(db, a, "m1", "warned", "Warned")).projectRef;
  const labels = () =>
    one.service.db.transaction(a, async (tx) => [await state(tx, clock, r, false), ...(await chatStates(tx, clock, [r, { ...r, projectId: "stop" }])).slice(0, 1)].map((s) => s.waitEndedNotice?.label));
  await one.service.db.transaction(a, (tx) => recordActivity(tx, clock, r, { kind: "wait", label: "Lead couldn't start", tone: "warning", endsWait: true }));
  now += 1_000;
  await one.service.db.transaction(a, (tx) => add(tx, clock, r, { author: "lead", text: "“Add search” is ready to merge.", source: `${MERGE_READY_SOURCE}X1:p1` }));
  expect(await labels()).toEqual(["Lead couldn't start", "Lead couldn't start"]);
  now += 1_000;
  await one.service.db.transaction(a, (tx) => add(tx, clock, r, { author: "lead", text: "Back at it." }));
  expect(await labels()).toEqual([undefined, undefined]);
});
