import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { FakeApp } from "fleetd/fakes/app";
import { PHONE_CASES, UNSEEN_CASES } from "fleetd/apps/chat_unseen_cases";
import { cardOpen } from "fleetd/apps/chat_unseen";
import { isWaitingChatItem } from "fleetd/hub/chat/rules";
import type { ChatHistoryOutput, ChatRead, ChatReadsGetOutput, EventsListOutput, FleetdStatusOutput, ProjectChatState, ProjectRef, PushBadgeOutput, PushChats } from "fleetd/contracts";
import { badge, type BadgeDevice } from "../../src/automations/badge.ts";
import { fetchSeam } from "../../src/artifacts/fetch.ts";
import { openSealed, publicKeyOf } from "../../src/automations/hub.ts";
import { BADGES, followsSettled } from "../../src/automations/push.ts";
import { follow } from "./stand_ins.ts";
import { seams } from "../../src/automations/seams.ts";
import type { Tx } from "../../src/db.ts";
import { ensureChat } from "../../src/chat/flow.ts";
import { ports } from "../../src/chat/ports.ts";
import { closeOpen, create } from "../../src/chat/requests.ts";
import { add, chatStates, type NewMessage } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { BASE_DOMAIN, instance, key, mcpClient, project, type TestDb, team, stopCluster, startPair } from "../harness.ts";

const clock = { now: () => Date.UTC(2031, 4, 6) };
type Client = Awaited<ReturnType<typeof mcpClient>>;
const normal: PushChats = { muted: [], unread: [] };
const all: BadgeDevice = { chats: normal, grants: [{ role: "read", machines: "*" }] };
const count = async (tx: Tx) => (await badge(tx, "p_aaaaaaaa"))(all);
const icon = async (device: Client, chats = normal) => (await device.call<PushBadgeOutput>("push_badge", { chats })).badge;
const put = (device: Client, reads: ChatRead[]) => device.call<ChatReadsGetOutput>("chat_reads_set", { reads });
const get = (device: Client) => device.call<ChatReadsGetOutput>("chat_reads_get");
let db: TestDb;
let one: Instance;
let two: Instance;

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
afterAll(() => stopCluster(db, one, two));

async function workspace(name: string) {
  const id = await team(db, name);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${id}, 'p_aaaaaaaa', 'Sam', 'owner', 0)`;
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${id}, 'p_bbbbbbbb', 'Bo', 'member', 1)`;
  const device = async (on: Instance, label: string, person = "p_aaaaaaaa") =>
    mcpClient([on.httpPort], name, await key(db, id, label, { role: "admin", human: true, person }));
  return { id, desk: await device(one, "desk"), phone: await device(two, "phone"), bo: await device(two, "bo", "p_bbbbbbbb") };
}

async function message(id: string, projectRef: ProjectRef, input: NewMessage) {
  return one.service.db.transaction(id, async (tx) => {
    await ensureChat(tx, clock, projectRef);
    return (await add(tx, clock, projectRef, input)).message;
  });
}

test("old unanswered questions still wait in the chat list but leave a read badge clear", async () => {
  const { id, desk, phone } = await workspace("questions");
  const refs: ProjectRef[] = [];
  for (const bot of ["one", "two", "three"]) {
    const { projectRef } = await project(db, id, "m", bot);
    // A bot's first message is its hello, which waits on no one.
    await message(id, projectRef, { author: "lead", text: "Hello.", createdMs: Date.UTC(2030, 0, 1) });
    await message(id, projectRef, { author: "lead", text: "Which option should I use?", createdMs: Date.UTC(2030, 0, 1) });
    refs.push(projectRef);
  }
  expect(await phone.call<PushBadgeOutput>("push_badge")).toEqual({ badge: 3 }); // old phone
  expect(await icon(phone)).toBe(0); // upgrade, before any device has sent its marks
  await put(desk, refs.map((projectRef) => ({ projectRef, seq: 2 })));
  const states = await one.service.db.transaction(id, (tx) => chatStates(tx, clock, refs));
  expect(states.map((s) => s.needsYou)).toEqual([true, true, true]);
  expect(await icon(phone)).toBe(0);
});

test("the service gives the same number as the apps and self-hosted hub, per chat and together", async () => {
  const { id, desk, phone } = await workspace("shared");
  const cases = [...UNSEEN_CASES, ...PHONE_CASES];
  const chats: PushChats = { muted: [], unread: [] };
  const hidden: ProjectRef[] = [];
  const reads: ChatRead[] = [];
  for (const [i, c] of cases.entries()) {
    const { projectRef } = await project(db, id, `m${i}`, "bot");
    for (let n = 1; n <= c.messages; n++) {
      await message(id, projectRef, { author: "lead", text: n === c.messages && c.question ? "Ready?" : "Done." });
    }
    if (c.card) await message(id, projectRef, {
      author: "system",
      for: c.card === "mine" ? { personId: "p_aaaaaaaa", name: "Sam" } : { personId: "p_bbbbbbbb", name: "Bo" },
      item: { kind: "command_approval", requestId: `Q${i}`, machineId: projectRef.machineId, state: "open",
        gated: { argv: ["deploy"], class: "irreversible", timeoutSec: 60, reason: "Deploy the update" } },
    });
    const last = c.messages + Number(!!c.card);
    if (c.seen !== "none known") reads.push({ projectRef, seq: c.seen === "all" ? last : last - 1 });
    if (c.hidden) hidden.push(projectRef);
    if (c.muted) chats.muted.push(projectRef);
    if (c.markedUnread) chats.unread.push(projectRef);
    if (c.archived) await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${id}, ${projectRef.machineId}, 'bot', 1)`;
  }
  await put(desk, reads);
  await desk.call("chat_sections_set", { sections: [{ id: "~hidden", name: "Hidden", chats: hidden }] });
  const counter = await one.service.db.transaction(id, (tx) => badge(tx, "p_aaaaaaaa"));
  for (const [i, c] of cases.entries()) {
    expect(counter({ chats, grants: [{ role: "read", machines: [`m${i}`] }] }), c.name).toBe(Number(c.counts));
  }
  expect(await icon(phone, chats)).toBe(cases.filter((c) => c.counts).length);
});

test("a chat marked unread by hand is so on each of the person's devices, until one of them reads it", async () => {
  const { id, desk, phone, bo } = await workspace("by-hand");
  const { projectRef } = await project(db, id, "m", "bot");
  for (const text of ["Hello.", "Done.", "And done."]) await message(id, projectRef, { author: "lead", text });
  const events = async () => (await db.admin`select 1 from events where team_id = ${id} and type = 'chat.reads'`).length;
  await put(desk, [{ projectRef, seq: 3 }]);
  expect(await icon(phone)).toBe(0);

  expect(await put(phone, [{ projectRef, seq: 3, unread: true }])).toEqual({ reads: [{ projectRef, seq: 3, unread: true }] });
  expect(await get(desk)).toEqual({ reads: [{ projectRef, seq: 3, unread: true }] });
  expect(await get(bo)).toEqual({ reads: [] });
  expect([await icon(phone), await icon(desk)]).toEqual([1, 1]);
  const told = await events();
  // Said again, by an older mark, or by a device from before it: as it was, and nobody is told.
  for (const read of [{ projectRef, seq: 3, unread: true }, { projectRef, seq: 2, unread: false }, { projectRef, seq: 3 }]) {
    expect(await put(desk, [read])).toEqual({ reads: [{ projectRef, seq: 3, unread: true }] });
  }
  expect(await events()).toBe(told);

  expect(await put(desk, [{ projectRef, seq: 3, unread: false }])).toEqual({ reads: [{ projectRef, seq: 3 }] });
  expect(await get(phone)).toEqual({ reads: [{ projectRef, seq: 3 }] });
  expect(await icon(phone)).toBe(0);

  // Reading on clears it, and so does what the person writes there; the last of one chat's marks in a batch counts.
  await put(phone, [{ projectRef, seq: 1, unread: true }, { projectRef, seq: 3, unread: true }]);
  await message(id, projectRef, { author: "lead", text: "More." });
  expect(await put(desk, [{ projectRef, seq: 4 }])).toEqual({ reads: [{ projectRef, seq: 4 }] });
  await put(phone, [{ projectRef, seq: 4, unread: false }, { projectRef, seq: 4, unread: true }]);
  expect(await icon(desk)).toBe(1);
  await message(id, projectRef, { author: "human", text: "Thanks", person: { personId: "p_aaaaaaaa", name: "Sam" } });
  expect(await get(phone)).toEqual({ reads: [{ projectRef, seq: 5 }] });
});

test("open cards count once per chat, including a sign-in and a memory line held for an admin", async () => {
  const { id, phone, bo } = await workspace("cards");
  const a = await project(db, id, "m", "a");
  const b = await project(db, id, "m", "b");
  const c = await project(db, id, "m", "c");
  await one.service.db.transaction(id, async (tx) => {
    const p = ports(one.service);
    await create(tx, clock, p, { ...a, kind: "approval", text: "Ship?", gated: { argv: ["deploy"], class: "irreversible", reason: "ship", timeoutSec: 60 } });
    await create(tx, clock, p, { ...a, kind: "secret", text: "Key", secret: { key: "test.key", sink: "env:m:/work/a/.env" } });
    await create(tx, clock, p, { ...b, kind: "secret", text: "Sign in", secret: { key: "browser.sign_in", sink: "fill:m:session" },
      secureInput: { site: { domain: "app.example", name: "App" }, target: "#email", label: "Sign in", why: "deploy", sessionId: "session", signIn: { fields: ["username", "password"] } } });
  });
  await message(id, c.projectRef, { author: "system", remembered: { scope: "project", hold: "waiting", text: "Ask before shipping." } });
  const { chats } = await phone.call<FleetdStatusOutput>("fleetd_status");
  for (const [bot, kinds] of [[a, ["command_approval", "secret_request"]], [b, ["secret_request"]], [c, ["memory_hold"]]] as const) {
    const { projectRef } = bot;
    const { messages } = await phone.call<ChatHistoryOutput>("chat_history", { projectRef, waiting: true });
    const waiting = messages.filter(isWaitingChatItem);
    expect(waiting).toHaveLength(kinds.length);
    const chat = chats?.find((s) => s.projectRef.projectId === projectRef.projectId);
    expect(chat?.openItems?.map((i) => i.messageId)).toEqual(waiting.map((m) => m.messageId));
    expect(chat?.openItems?.map((i) => i.kind)).toEqual([...kinds]);
    await put(phone, [{ projectRef, seq: waiting.at(-1)!.seq }]);
  }
  expect(await icon(phone)).toBe(3);
  expect(await icon(bo)).toBe(0);
  await one.service.db.transaction(id, (tx) => closeOpen(tx, clock, one.service, a.projectRef, undefined, "Expired"));
  expect(await icon(phone)).toBe(2);
  await one.service.db.transaction(id, (tx) => closeOpen(tx, clock, one.service, b.projectRef, undefined, "Expired"));
  expect(await icon(phone)).toBe(1);
  await db.admin`insert into project_erases (team_id, machine_id, project_id, asked_ms) values (${id}, 'm', 'c', 1)`;
  expect(await icon(phone)).toBe(0);
  await db.admin`delete from projects where team_id = ${id} and project_id = 'c'`;
  await db.admin`delete from project_erases where team_id = ${id}`;
  expect(await icon(phone)).toBe(0);
  await message(id, a.projectRef, { author: "system", remembered: { scope: "project", hold: "waiting", text: "Check." } });
  expect(await icon(phone)).toBe(1);
  await db.admin`update people set removed_ms = 1 where team_id = ${id}`;
  expect(await one.service.db.transaction(id, (tx) => count(tx))).toBe(0);
});

test("an archived chat keeps the reader's card after 20 approvals for someone else", async () => {
  const { id, bo, desk } = await workspace("many-cards");
  const { projectRef, workstreamId } = await project(db, id, "m", "card");
  const reader = { personId: "p_bbbbbbbb", name: "Bo" };
  await db.admin`update workstreams set data = data || ${{ startedBy: reader }}::jsonb where team_id = ${id}`;
  await one.service.db.transaction(id, async (tx) => {
    for (let i = 1; i <= 21; i++) await create(tx, clock, ports(one.service), {
      projectRef, ...(i === 21 ? { workstreamId } : {}), kind: "approval", text: `Ship ${i}?`,
      gated: { argv: ["deploy", String(i)], class: "irreversible", reason: "Ship", timeoutSec: 60 },
    });
  });
  await put(bo, [{ projectRef, seq: 21 }]);
  await desk.call("project_archive", { ...projectRef, archived: true });
  expect(await icon(bo)).toBe(1);
  const snapshot = await bo.call<FleetdStatusOutput>("fleetd_status");
  expect(snapshot.projects[0]?.archivedAt).toBeDefined();
  const history = await bo.call<ChatHistoryOutput>("chat_history", { projectRef });
  const waiting = await bo.call<EventsListOutput>("events_list", { projectRef, types: ["chat.waiting"], limit: 1 });
  for (const chat of [snapshot.chats?.[0], history.state, waiting.events[0]?.data as ProjectChatState]) {
    expect(chat?.openItems).toHaveLength(20);
    expect(cardOpen(chat, reader.personId)).toBe(true);
  }
  const owner = await desk.call<FleetdStatusOutput>("fleetd_status");
  expect(owner.chats?.[0]?.openItems?.every((i) => i.for === "p_aaaaaaaa")).toBe(true);
});

/** `count` bots newer than the rest; put past the triggers, so past any limit the service has on a workspace's bots. */
async function newerBots(id: string, count: number) {
  await db.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into projects(team_id, machine_id, project_id, search, last_activity_at, data)
      select team_id, 'new', 'bot'||i, '', '2030-01-01T00:00:00.000Z',
        data || jsonb_build_object('machineId','new','projectId','bot'||i,'lastActivityAt','2030-01-01T00:00:00.000Z')
      from projects cross join generate_series(1,${count}::int) i where team_id = ${id} and project_id = 'card'`;
  });
}

test("the snapshot and badge keep open cards and unread replies past 50 readable bots", async () => {
  const { id, desk, bo } = await workspace("many");
  const a = (await project(db, id, "old", "card")).projectRef;
  const b = (await project(db, id, "old", "reply")).projectRef;
  await put(desk, [{ projectRef: b, seq: 0 }]);
  await message(id, a, { author: "system", remembered: { scope: "project", hold: "waiting", text: "Check." } });
  await newerBots(id, 50);
  const listed = async () => (await desk.call<FleetdStatusOutput>("fleetd_status")).projects;
  expect(await listed()).toHaveLength(52);
  const agent = await mcpClient([one.httpPort], "many", await key(db, id, "agent", { role: "read" }));
  const text = await agent.call<FleetdStatusOutput>("fleetd_status");
  expect(text.projects).toHaveLength(50);
  expect(text.chats).toHaveLength(50);
  expect(text.truncated).toBe(true);
  expect(await icon(desk)).toBe(1);
  await message(id, b, { author: "lead", text: "Ready." });
  expect(await icon(desk)).toBe(2);
  expect((await bo.call<FleetdStatusOutput>("fleetd_status")).projects).toHaveLength(52);
  const narrow = await mcpClient([two.httpPort], "many", await key(db, id, "old", { role: "read", machines: ["old"], human: true, person: "p_aaaaaaaa" }));
  expect((await narrow.call<FleetdStatusOutput>("fleetd_status")).chats).toHaveLength(2);
  expect(await icon(narrow)).toBe(2);
  expect(await icon(desk, { muted: [b], unread: [] })).toBe(1);
  await desk.call("chat_sections_set", { sections: [{ id: "~hidden", name: "Hidden", chats: [a, b] }] });
  expect(await listed()).toHaveLength(52);
  expect(await icon(desk)).toBe(1);
  await desk.call("chat_sections_set", { sections: [] });
  await put(desk, [{ projectRef: b, seq: 1 }]);
  expect(await icon(desk)).toBe(1);
  expect(await icon(desk, { muted: [], unread: [b] })).toBe(2);
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms)
    values (${id}, 'old', 'reply', 1), (${id}, 'old', 'card', 1)`;
  const archived = await desk.call<FleetdStatusOutput>("fleetd_status");
  expect(archived.projects.filter((p) => p.archivedAt)).toHaveLength(2);
  expect(archived.chats?.map((c) => c.projectRef)).toContainEqual(a);
  expect(archived.chats?.map((c) => c.projectRef)).toContainEqual(b);
  expect(await icon(desk, { muted: [], unread: [b] })).toBe(1);
});

test("an active bot past the app limit stays reachable for a new reply", async () => {
  const { id, phone, desk, bo } = await workspace("old-reply");
  const { projectRef } = await project(db, id, "old", "card");
  await put(desk, [{ projectRef, seq: 0 }]);
  await newerBots(id, 1000);
  // A connected app needs the row before the reply arrives to apply chat.message.
  expect((await phone.call<FleetdStatusOutput>("fleetd_status")).projects.at(-1)).toMatchObject(projectRef);
  await message(id, projectRef, { author: "lead", text: "Done." });
  expect(await icon(phone)).toBe(1);
  const status = await desk.call<FleetdStatusOutput>("fleetd_status");
  expect(status.projects.at(-1)).toMatchObject(projectRef);
  expect(status.chats?.at(-1)).toMatchObject({ projectRef, lastSeq: 1 });
  expect(await icon(bo)).toBe(0);
  expect((await bo.call<FleetdStatusOutput>("fleetd_status")).projects).toHaveLength(1000);
  await put(desk, [{ projectRef, seq: 1 }]);
  expect(await icon(phone)).toBe(0);
});

test("the oldest archived bot stays reachable past the app limit until its approval closes", async () => {
  const { id, phone } = await workspace("overflow");
  const { projectRef } = await project(db, id, "old", "card");
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${id}, 'old', 'card', 1)`;
  await newerBots(id, 1000);
  const secret = await key(db, id, "app", { role: "read", human: true, person: "p_aaaaaaaa" });
  const app = new FakeApp(`ws://127.0.0.1:${two.httpPort}/app`, { Host: `overflow.${BASE_DOMAIN}`, Authorization: `Bearer ${secret}` });
  try {
    await app.tag("ready");
    const first = await app.tag("snapshot");
    expect(first.projects).toHaveLength(1000);
    await app.send({ t: "events", cursor: first.cursor });
    await one.service.db.transaction(id, (tx) => create(tx, clock, ports(one.service), {
      projectRef, kind: "approval", text: "Ship?", gated: { argv: ["deploy"], class: "irreversible", reason: "ship", timeoutSec: 60 },
    }));
    // A connected phone learns a missing bot needs a fresh snapshot through chat.waiting.
    const waiting = await app.next((f) => f.t === "event" && f.type === "chat.waiting");
    expect(waiting).toMatchObject({ ...projectRef, data: { projectRef, openItems: [{ kind: "command_approval" }] } });
    expect(await icon(phone)).toBe(1);
    await app.send({ t: "snapshot" });
    const open = await app.tag("snapshot");
    expect(open.projects).toHaveLength(1001);
    expect((open.chats as FleetdStatusOutput["chats"])?.at(-1)?.projectRef).toEqual(projectRef);
    await message(id, projectRef, { author: "lead", text: "[reply:card] Can you approve the card?" });
    await one.service.db.transaction(id, (tx) => closeOpen(tx, clock, one.service, projectRef, undefined, "Expired"));
    const expired = await app.next((f) => f.t === "event" && f.type === "chat.waiting");
    expect(expired).toMatchObject({ ...projectRef, data: { projectRef, needsYou: false } });
  } finally {
    app.close();
  }
  expect(await icon(phone)).toBe(0);
  const closed = await phone.call<FleetdStatusOutput>("fleetd_status");
  expect(closed.projects).toHaveLength(1000);
  expect(closed.chats?.map((c) => c.projectRef)).not.toContainEqual(projectRef);
});

test("the badge skips long history, including hidden lines newer than the last visible message", async () => {
  const { id } = await workspace("history");
  await project(db, id, "m", "bot");
  await db.admin`insert into chat_messages (team_id, n, machine_id, project_id, seq, created_ms, data)
    select ${id}, n, 'm', 'bot', n, n, jsonb_build_object('author', case when n <= 1000 then 'lead' else 'system' end)
    from generate_series(1, 2000) n`;
  await db.admin`insert into chat_reads (team_id, person_id, machine_id, project_id, seq) values (${id}, 'p_aaaaaaaa', 'm', 'bot', 999)`;
  await db.admin`analyze chat_messages`;
  await one.service.db.transaction(id, async (tx) => {
    const reads = async () => Number((await tx`select seq_tup_read + idx_tup_fetch as rows from pg_stat_xact_user_tables where relname = 'chat_messages'`)[0]?.rows);
    const before = await reads();
    expect(await count(tx)).toBe(1);
    await tx`update chat_reads set seq = 1000`;
    expect(await count(tx)).toBe(0);
    expect(await reads() - before).toBeLessThan(20);
  });
});

test("two devices advance the same marks, with one private event per changed batch and none on retry", async () => {
  const { id, desk, phone, bo } = await workspace("devices");
  const a = (await project(db, id, "m", "a")).projectRef;
  const b = (await project(db, id, "m", "b")).projectRef;
  const other = await workspace("different");
  await project(db, other.id, "m", "a");
  for (const ref of [a, b]) await message(id, ref, { author: "lead", text: "Ready." });
  const events = async (device: typeof desk) =>
    (await device.call<EventsListOutput>("events_list", { projectRef: a, hubWide: true, types: ["chat.reads"] })).events;
  const both = [{ projectRef: a, seq: 1 }, { projectRef: b, seq: 1 }];
  expect(await put(desk, [{ projectRef: a, seq: 999 }, ...both])).toEqual({ reads: both });
  expect(await get(phone)).toEqual({ reads: both });
  expect(await events(phone)).toHaveLength(1);
  expect(await events(bo)).toHaveLength(0);
  expect(await get(bo)).toEqual({ reads: [] });
  expect(await get(other.phone)).toEqual({ reads: [] });
  for (const ref of [a, b]) await message(id, ref, { author: "lead", text: "Finished." });
  expect(await icon(phone)).toBe(2);
  expect(await icon(phone, { muted: [a], unread: [] })).toBe(1);
  await Promise.all([put(desk, [{ projectRef: a, seq: 2 }, ...both]), put(phone, [{ projectRef: b, seq: 2 }, { projectRef: a, seq: 1 }])]);
  expect(await put(desk, [both[0]!])).toEqual({ reads: [{ projectRef: a, seq: 2 }] });
  expect(await get(phone)).toEqual({ reads: [{ projectRef: a, seq: 2 }, { projectRef: b, seq: 2 }] });
  expect(await events(desk)).toHaveLength(3);
  expect(await icon(phone)).toBe(0);
});

test("an archived or muted chat counts only for a card, even when the chat is read", async () => {
  const { id, desk, phone } = await workspace("quiet");
  const { projectRef } = await project(db, id, "m", "bot");
  const muted = { muted: [projectRef], unread: [] };
  await message(id, projectRef, { author: "human", text: "Go.", person: { personId: "p_aaaaaaaa", name: "Sam" } });
  expect(await get(phone)).toEqual({ reads: [{ projectRef, seq: 1 }] });
  expect(await icon(phone)).toBe(0);
  expect(await icon(phone, { muted: [], unread: [projectRef] })).toBe(1);
  await message(id, projectRef, { author: "lead", text: "Done." });
  expect(await icon(phone)).toBe(1);
  expect(await icon(phone, muted)).toBe(0);
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${id}, 'm', 'bot', 1)`;
  expect(await icon(phone)).toBe(0);
  await one.service.db.transaction(id, (tx) => create(tx, clock, ports(one.service), {
    projectRef, kind: "approval", text: "Ship?", gated: { argv: ["deploy"], class: "irreversible", reason: "ship", timeoutSec: 60 },
  }));
  expect(await icon(phone)).toBe(1);
  await put(desk, [{ projectRef, seq: 3 }]);
  expect(await icon(phone)).toBe(1);
  expect(await icon(phone, muted)).toBe(1);
  await one.service.db.transaction(id, (tx) => closeOpen(tx, clock, one.service, projectRef, undefined, "Expired"));
  expect(await icon(phone)).toBe(0);
});

test("restricted devices cannot see or advance other machines, and agents have no read marks", async () => {
  const { id, desk } = await workspace("limited");
  const ref = (await project(db, id, "m", "bot")).projectRef;
  const limited = await mcpClient([two.httpPort], "limited", await key(db, id, "reader", { role: "read", machines: ["elsewhere"], human: true, person: "p_aaaaaaaa" }));
  const agent = await mcpClient([two.httpPort], "limited", await key(db, id, "agent", { role: "admin" }));
  await put(desk, [{ projectRef: ref, seq: 0 }]);
  await message(id, ref, { author: "human", text: "A teammate.", person: { personId: "p_bbbbbbbb", name: "Bo" } });
  const reads = [{ projectRef: ref, seq: 1 }];
  expect(await get(limited)).toEqual({ reads: [] });
  expect(await put(limited, reads)).toEqual({ reads: [] });
  expect(await get(agent)).toEqual({ reads: [] });
  expect(await put(agent, reads)).toMatchObject({ refused: { code: "forbidden" } });
  expect(await icon(limited)).toBe(0);
  expect(await icon(desk)).toBe(1);
  await desk.call("chat_sections_set", { sections: [{ id: "~hidden", name: "Hidden", chats: [ref] }] });
  expect(await icon(desk)).toBe(0);
});

async function withRelay(name: string, exercise: (setup: {
  id: string; desk: Client; phone: Client; projectRef: ProjectRef; secret: Uint8Array;
  posted: { platform: string; token: string; ciphertext?: string; badge?: number }[];
  mode: { oldRelay: boolean; throttle: number };
  register(client: Client, token: string, chats?: PushChats, platform?: string): Promise<unknown>;
  flush(): Promise<void>;
  due(): Promise<void>;
}) => Promise<void>) {
  const { id, desk, phone } = await workspace(name);
  const { projectRef } = await project(db, id, "m", "bot");
  const posted: { platform: string; token: string; ciphertext?: string; badge?: number }[] = [];
  const mode = { oldRelay: false, throttle: 0 };
  const relay = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json() as typeof posted[number];
      posted.push(body);
      if (body.badge !== undefined && mode.throttle > 0) {
        mode.throttle--;
        return Response.json({ status: "failed", error: "too many pushes to this device" }, { status: 429 });
      }
      if (mode.oldRelay && body.badge !== undefined) return Response.json({ status: "failed", error: "not a push" }, { status: 400 });
      return Response.json({ status: "sent" });
    },
  });
  const flush = async () => {
    await Promise.all([one, two].map((on) => followsSettled(on.service)));
    await follow(one.service, id, seams);
    await Promise.all([one, two].map((on) => followsSettled(on.service)));
  };
  try {
    for (const on of [one, two]) fetchSeam(on.service).allow = (address) => address === "127.0.0.1";
    const url = `http://127.0.0.1:${relay.port}`;
    expect(await desk.call<{ url: string }>("push_relay_set", { url })).toMatchObject({ url });
    await put(desk, [{ projectRef, seq: 0 }]);
    await flush();
    const secret = randomBytes(32);
    const register = (client: Client, token: string, chats?: PushChats, platform = "ios") => client.call("push_device_register", {
      platform, token, publicKey: Buffer.from(publicKeyOf(secret)).toString("base64"), name: "Phone", chats,
    });
    const due = async () => {
      expect(await db.admin`update jobs set due_at = now() where team_id = ${id} and kind = ${BADGES} returning 1`).toHaveLength(1);
    };
    await exercise({ id, desk, phone, projectRef, secret, posted, mode, register, flush, due });
  } finally {
    relay.stop(true);
  }
}

test("a teammate's message raises the number without an alert, hiding the chat clears it on iOS and Android", () =>
  withRelay("quiet-phones", async ({ id, desk, phone, projectRef, secret, posted, register, flush, due }) => {
    await register(phone, "phone", normal);
    await register(desk, "android", normal, "android");
    const delivered = async (count: number) => {
      await flush();
      await due();
      await two.jobs();
      expect(posted).toHaveLength(2);
      expect(posted).toContainEqual({ platform: "ios", token: "phone", badge: count });
      const android = posted.find((p) => p.platform === "android");
      expect(android).toMatchObject({ token: "android", quiet: true, collapseKey: "badge" });
      const plain = openSealed(secret, Buffer.from(android!.ciphertext!, "base64"));
      expect(JSON.parse(new TextDecoder().decode(plain!))).toMatchObject({ kind: "badge", title: "", body: "", badge: count });
      posted.length = 0;
    };
    await message(id, projectRef, { author: "human", text: "Ready.", person: { personId: "p_bbbbbbbb", name: "Bo" } });
    await delivered(1);
    await desk.call("chat_sections_set", { sections: [{ id: "~hidden", name: "Hidden", chats: [projectRef] }] });
    await delivered(0);
    // When the person a card was for leaves, it waits on the owner instead.
    await message(id, projectRef, {
      author: "system", for: { personId: "p_bbbbbbbb", name: "Bo" },
      item: { kind: "command_approval", requestId: "Q1", machineId: projectRef.machineId, state: "open",
        gated: { argv: ["deploy"], class: "irreversible", timeoutSec: 60, reason: "Deploy the update" } },
    });
    await flush();
    await due();
    await one.jobs();
    expect(posted).toHaveLength(0);
    await desk.call("person_remove", { personId: "p_bbbbbbbb" });
    await delivered(1);
  }));

async function retryDue(id: string) {
  expect(await db.admin`update jobs set leased_until = now() - interval '1 second'
    where team_id = ${id} and kind = ${BADGES} and leased_until is not null returning 1`).toHaveLength(1);
}

test("a throttled silent zero retries on another instance without another event", () =>
  withRelay("throttle", async ({ id, desk, phone, projectRef, posted, mode, register, flush, due }) => {
    await register(phone, "phone", normal);
    await message(id, projectRef, { author: "lead", text: "Done." });
    await flush();
    await put(desk, [{ projectRef, seq: 1 }]);
    await flush();
    mode.throttle = 1;
    await due();
    await one.jobs();
    const delivered = async () => Number((await db.admin`select badge from push_devices where team_id = ${id}`)[0]?.badge);
    expect(await delivered()).toBe(1);
    await retryDue(id);
    await two.jobs();
    expect(posted.filter((p) => p.badge === 0)).toHaveLength(2);
    expect(await delivered()).toBe(0);
    expect(await db.admin`select 1 from jobs where team_id = ${id} and kind = ${BADGES}`).toHaveLength(0);
  }));

test("silent retries use the latest preferences and stop after three attempts", () =>
  withRelay("retry-limit", async ({ id, phone, projectRef, posted, mode, register, due }) => {
    await register(phone, "phone", normal);
    mode.throttle = 3;
    expect(await icon(phone)).toBe(0);
    await due();
    await one.jobs();
    await register(phone, "phone", { muted: [], unread: [projectRef] });
    await retryDue(id);
    await two.jobs();
    await retryDue(id);
    await one.jobs();
    expect(posted.map((p) => p.badge)).toEqual([0, 1, 1]);
    expect(await db.admin`select 1 from jobs where team_id = ${id} and kind = ${BADGES}`).toHaveLength(0);
  }));

test("ordinary pushes count per phone and a desktop read sends just the changed iPhone a silent zero", () =>
  withRelay("phones", async ({ id, desk, phone, projectRef, secret, posted, mode, register, flush, due }) => {
    await register(phone, "phone", normal);
    await register(desk, "muted", normal);
    await icon(desk, { muted: [projectRef], unread: [] });
    await register(desk, "legacy");
    await message(id, projectRef, { author: "lead", text: "Finished." });
    await flush();
    const counts = Object.fromEntries(posted.map(({ token, ciphertext }) => {
      const plain = openSealed(secret, Buffer.from(ciphertext!, "base64"));
      return [token, JSON.parse(new TextDecoder().decode(plain!)).badge];
    }));
    expect(counts).toEqual({ phone: 1, muted: 0, legacy: 0 });
    posted.length = 0;
    await put(desk, [{ projectRef, seq: 1 }]);
    await put(desk, [{ projectRef, seq: 1 }]);
    // iOS may suspend the phone before it applies the reply. A query isn't a delivery.
    expect(await icon(phone)).toBe(0);
    await flush();
    await due();
    await Promise.all([one.jobs(), two.jobs()]);
    expect(posted).toEqual([{ platform: "ios", token: "phone", badge: 0 }]);

    // Marking unread by hand has no read event. The phone can still be suspended.
    posted.length = 0;
    expect(await icon(phone, { muted: [], unread: [projectRef] })).toBe(1);
    await due();
    await two.jobs();
    expect(posted).toEqual([{ platform: "ios", token: "phone", badge: 1 }]);
    expect(await icon(phone)).toBe(0);
    await due();
    await one.jobs();
    expect(posted.at(-1)).toEqual({ platform: "ios", token: "phone", badge: 0 });

    // Both changes fall in one burst. If the OS applied only the first answer, the
    // last push (also zero) no longer tells us what the phone shows.
    posted.length = 0;
    expect(await icon(phone, { muted: [], unread: [projectRef] })).toBe(1);
    expect(await icon(phone)).toBe(0);
    await due();
    await one.jobs();
    expect(posted).toEqual([{ platform: "ios", token: "phone", badge: 0 }]);

    // A card waits on both new phones. The old relay refuses the first silent update
    // after it closes. Keep every phone and stop sending these until the relay catches up.
    await one.service.db.transaction(id, (tx) => create(tx, clock, ports(one.service), {
      projectRef, kind: "approval", text: "Ship?", gated: { argv: ["deploy"], class: "irreversible", reason: "ship", timeoutSec: 60 },
    }));
    await flush();
    posted.length = 0;
    mode.oldRelay = true;
    await one.service.db.transaction(id, (tx) => closeOpen(tx, clock, one.service, projectRef, undefined, "Expired"));
    await flush();
    await due();
    await one.jobs();
    expect(posted.filter((p) => p.badge === 0)).toHaveLength(1);
    await put(desk, [{ projectRef, seq: 2 }]);
    await flush();
    await due();
    await one.jobs();
    expect(posted.filter((p) => p.badge === 0)).toHaveLength(1);
    expect(await db.admin`select device_id from push_devices where team_id = ${id}`).toHaveLength(3);
  }));
