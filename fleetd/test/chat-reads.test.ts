// A person's read marks (hub/chat_reads) and what they make of the number on their phones' icons (hub/push/unseen.ts).
import { afterAll, afterEach, expect, test } from "bun:test";
import { PHONE_CASES, UNSEEN_CASES, type UnseenCase } from "../../app/desktop/src/shared/chatUnseenCases.ts";
import { eventFor } from "../src/hub/app_ws/visible.ts";
import { chat } from "../src/hub/chat/index.ts";
import { HIDDEN_SECTION } from "../src/hub/chat_sections/rules.ts";
import { people } from "../src/hub/people/store.ts";
import { Follow, type PushPayload, run, sendNumbers, step } from "../src/hub/push/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { ChatRead, HubEvent, PersonRef, ProjectRef, PushChats } from "../src/shared/contracts.ts";
import { openSealed, publicKeyOf } from "../src/shared/sealed_box.ts";
import { tempHome } from "./helpers.ts";
import { eventsOf, refusal, testHub } from "./people-kit.ts";

/** A fake push relay: keeps what it got; `old` answers as one from before a number could go on its own. */
const got: { platform: string; token: string; ciphertext?: string; badge?: number }[] = [];
let old = false;
const relay = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as (typeof got)[number];
    got.push(body);
    if (old && body.ciphertext === undefined) return Response.json({ status: "failed", error: "not a push" }, { status: 400 });
    return Response.json({ status: "sent" });
  },
});
const RELAY = `http://127.0.0.1:${relay.port}`;
const homes: (() => void)[] = [];
afterAll(() => {
  relay.stop(true);
  for (const done of homes) done();
});

const NOTHING: PushChats = { muted: [], unread: [] };
const ref = (projectId: string, machineId = "devbox"): ProjectRef => ({ machineId, projectId });

function setup() {
  got.length = 0;
  old = false;
  const home = tempHome();
  homes.push(home.done);
  const kit = testHub({ home: home.dir, url: "http://devbox:4790" });
  const { hub, call } = kit;
  const owner: PersonRef = { personId: people(hub).list(false)[0]!.personId, name: "Ada" };
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_bobobobo', 'Bo', 'member', 2)");
  const bo: PersonRef = { personId: "p_bobobobo", name: "Bo" };
  const phone = kit.device(undefined, owner.personId, "phone");
  const laptop = kit.device(undefined, owner.personId, "laptop");
  const bots = (...ids: string[]) =>
    ids.map((projectId) => {
      store(hub).projectsUpsertMany("devbox", [
        ...store(hub).projectsShown("devbox"),
        { ...ref(projectId), title: projectId, workspaceRoot: `/srv/${projectId}`, lastActivityAt: "2026-11-08T10:00:00.000Z" } as never,
      ]);
      return ref(projectId);
    });
  const says = (r: ProjectRef, text: string) => chat(hub).add(r, { author: "lead", text }).message;
  let cards = 0;
  const card = (r: ProjectRef, whose: PersonRef = owner) => {
    const item = { kind: "command_approval", requestId: `R${++cards}`, state: "open", command: "ls", reason: "to look" };
    return { message: chat(hub).item(r, item as never, whose), answer: () => chat(hub).updateItem(item.requestId, { ...item, state: "answered" } as never) };
  };
  const read = async (caller: typeof phone, ...reads: [ProjectRef, number][]) =>
    (await call<{ reads: ChatRead[] }>(caller, "chat_reads_set", { reads: reads.map(([projectRef, seq]) => ({ projectRef, seq })) })).reads;
  const marks = async (caller: typeof phone) => (await call<{ reads: ChatRead[] }>(caller, "chat_reads_get")).reads.map((r) => [r.projectRef.projectId, r.seq]);
  const number = async (chats: PushChats = NOTHING, caller = phone) => (await call<{ badge: number }>(caller, "push_badge", { chats })).badge;
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const register = (chats?: PushChats, more: object = {}) =>
    call(phone, "push_device_register", {
      platform: "ios",
      token: "phone",
      publicKey: Buffer.from(publicKeyOf(secret)).toString("base64"),
      name: "iPhone",
      ...(chats ? { chats } : {}),
      ...more,
    });
  const opened = (p: (typeof got)[number]) =>
    JSON.parse(new TextDecoder().decode(openSealed(secret, Buffer.from(p.ciphertext!, "base64")) as Uint8Array)) as PushPayload;
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
  };
  return { ...kit, owner, bo, phone, laptop, bots, says, card, read, marks, number, register, opened, until };
}

/** The phone's push of a number alone. */
const only = (badge: number) => ({ platform: "ios", token: "phone", badge });

/** Longer than the wait before numbers go on their own, twice: what was to be sent is. */
const quiet = (follow: Follow) => Bun.sleep(follow.numberWaitMs * 4 + 40);

/** A hub sending to Ada's phone, whose number has been sent once. */
async function following(device: object = {}) {
  const kit = setup();
  await kit.call(kit.phone, "push_relay_set", { url: RELAY });
  await kit.register(NOTHING, device);
  const follow = new Follow(RELAY, 15);
  run(kit.hub, follow);
  stops.push(() => kit.hub.shutdown.abort());
  await kit.until(() => got.length === 1);
  got.length = 0;
  return { ...kit, follow };
}
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

test("with every chat read and no card open the number is gone, however many old questions were never answered", async () => {
  const { bots, says, read, number, phone, call } = setup();
  const mine = bots("shop", "site", "docs");
  for (const r of mine) for (const text of ["Hi.", "Shall I ship it?"]) says(r, text);
  await read(phone, ...mine.map((r): [ProjectRef, number] => [r, 2]));
  expect(await number()).toBe(0);
  // An app from before the read marks keeps the number it had.
  expect(await call(phone, "push_badge")).toEqual({ badge: 3 });
});

test("each case counts here as in the apps, on its own and all together", async () => {
  const { hub, call, phone, owner, bo, bots, says, card, read, number } = setup();
  const cases: readonly UnseenCase[] = [...UNSEEN_CASES, ...PHONE_CASES];
  const chats = { muted: [] as ProjectRef[], unread: [] as ProjectRef[] };
  const hidden: ProjectRef[] = [];
  const wrong: string[] = [];
  let sum = 0;
  for (const [i, c] of cases.entries()) {
    const [r] = bots(`bot-${i}`) as [ProjectRef];
    for (let n = 1; n <= c.messages; n++) says(r, n === c.messages && c.question ? "Shall I?" : "Done.");
    if (c.card) card(r, c.card === "mine" ? owner : bo);
    const last = c.messages + (c.card ? 1 : 0);
    if (c.seen !== "none known") await read(phone, [r, c.seen === "all" ? last : last - 1]);
    if (c.muted) chats.muted.push(r);
    if (c.markedUnread) chats.unread.push(r);
    if (c.hidden) hidden.push(r);
    await call(phone, "chat_sections_set", { sections: [{ id: HIDDEN_SECTION, name: "Hidden", chats: hidden }] });
    if (c.archived) hub.db.conn.run("INSERT INTO project_settings (machine_id, project_id, archived_ms) VALUES (?, ?, 5)", [r.machineId, r.projectId]);
    const now = await number(chats);
    if (now - sum !== Number(c.counts)) wrong.push(`${c.name}: ${now - sum}`);
    sum = now;
  }
  expect(wrong).toEqual([]);
  expect(sum).toBe(cases.filter((c) => c.counts).length);
});

test("a mark moves forward only, never past the chat, and the person's other devices hear of it", async () => {
  const { hub, bots, says, read, marks, phone, laptop, device, bo } = setup();
  const [shop, site] = bots("shop", "site") as [ProjectRef, ProjectRef];
  for (let i = 0; i < 5; i++) says(shop, "Done.");
  expect(await read(laptop, [shop, 3])).toEqual([{ projectRef: shop, seq: 3 }]);
  expect(await marks(phone)).toEqual([["shop", 3]]);
  expect(eventsOf(hub, "chat.reads").length).toBe(1);
  // An older one from the phone changes nothing, and says what is kept.
  expect(await read(phone, [shop, 2])).toEqual([{ projectRef: shop, seq: 3 }]);
  expect(eventsOf(hub, "chat.reads").length).toBe(1);
  // One from before the hub was restored doesn't hide what comes next; a bot the hub doesn't have is left out.
  expect(await read(phone, [shop, 900], [site, 7], [ref("gone"), 1])).toEqual([
    { projectRef: shop, seq: 5 },
    { projectRef: site, seq: 0 },
  ]);
  expect(eventsOf(hub, "chat.reads").length).toBe(2);

  const [event] = eventsOf(hub, "chat.reads") as [HubEvent];
  const other = device(undefined, bo.personId, "bo");
  expect(eventFor(hub, laptop, event)).toEqual(event);
  expect(eventFor(hub, other, event)).toBeUndefined();
  expect(await marks(other)).toEqual([]);
});

test("a chat marked unread by hand is unread on each of the person's devices until it is opened on one", async () => {
  const { hub, call, owner, bots, says, read, number, phone, laptop, device, bo } = setup();
  const [shop] = bots("shop") as [ProjectRef];
  for (let i = 0; i < 3; i++) says(shop, "Done.");
  await read(phone, [shop, 3]);
  const set = async (caller: typeof phone, seq: number, unread?: boolean) =>
    (await call<{ reads: ChatRead[] }>(caller, "chat_reads_set", { reads: [{ projectRef: shop, seq, ...(unread === undefined ? {} : { unread }) }] })).reads[0];
  const kept = async (caller: typeof phone) => (await call<{ reads: ChatRead[] }>(caller, "chat_reads_get")).reads;
  const heard = () => eventsOf(hub, "chat.reads").length;

  expect(await set(phone, 3, true)).toEqual({ projectRef: shop, seq: 3, unread: true });
  expect(await kept(laptop)).toEqual([{ projectRef: shop, seq: 3, unread: true }]);
  expect(await number()).toBe(1);
  expect(await kept(device(undefined, bo.personId, "bo"))).toEqual([]);
  expect(heard()).toBe(2);
  // Said again, or an app from before this sending the mark it has: nothing changes.
  await set(phone, 3, true);
  expect(await set(laptop, 3)).toEqual({ projectRef: shop, seq: 3, unread: true });
  expect(heard()).toBe(2);
  // Opened on the laptop.
  expect(await set(laptop, 3, false)).toEqual({ projectRef: shop, seq: 3 });
  expect(await number()).toBe(0);
  expect(heard()).toBe(3);

  // Read on from an older app, or written in: read.
  await set(phone, 3, true);
  says(shop, "One more.");
  expect(await set(laptop, 4)).toEqual({ projectRef: shop, seq: 4 });
  await set(phone, 4, true);
  chat(hub).add(shop, { author: "human", text: "Good", person: owner });
  expect(await kept(phone)).toEqual([{ projectRef: shop, seq: 5 }]);
  // A phone back from being offline, whose mark is from before the chat was read on elsewhere.
  expect(await set(phone, 3, true)).toEqual({ projectRef: shop, seq: 5 });
});

test("a chat's questions dismissed by one person stay for the teammate they were asked", async () => {
  const { hub, call, owner, bo, bots, phone, device } = setup();
  const [shop] = bots("shop") as [ProjectRef];
  chat(hub).add(shop, { author: "human", text: "Hi", person: owner });
  const ask = (text: string, whose?: PersonRef) => chat(hub).add(shop, { author: "lead", text, ...(whose ? { for: whose } : {}) }).message;
  ask("Ada, which one?", owner);
  ask("Bo, which one?", bo);
  const last = ask("Shall I go on?");
  const state = () => chat(hub).state(shop, false);
  await call(phone, "chat_ask_dismiss", { projectRef: shop, through: last.seq });
  expect(state()).toMatchObject({ needsYou: true, needsYouFor: [bo.personId] });
  await call(device(undefined, bo.personId, "bo"), "chat_ask_dismiss", { projectRef: shop, through: last.seq });
  expect(state().needsYou).toBe(false);
  // One asked of someone since removed waits on anyone, so anyone may put it away.
  const old = ask("Bo, still there?", bo);
  hub.db.conn.run("UPDATE people SET removed_ms = 5 WHERE person_id = ?", [bo.personId]);
  expect(state()).toMatchObject({ needsYou: true });
  await call(phone, "chat_ask_dismiss", { projectRef: shop, through: old.seq });
  expect(state().needsYou).toBe(false);
});

test("a key with no person has no marks, and a mark goes with its bot", async () => {
  const { hub, bots, says, read, marks, phone, agent, call } = setup();
  const [shop] = bots("shop") as [ProjectRef];
  says(shop, "Done.");
  await read(phone, [shop, 1]);
  const key = agent();
  expect(await marks(key)).toEqual([]);
  expect((await refusal(call(key, "chat_reads_set", { reads: [{ projectRef: shop, seq: 1 }] }))).code).toBe("forbidden");
  store(hub).projectRemove(shop);
  expect(await marks(phone)).toEqual([]);
  expect(hub.db.conn.query("SELECT COUNT(*) AS n FROM chat_reads").get()).toEqual({ n: 0 });
});

test("the person's own message is read on each of their devices, a teammate's isn't, nor one that mentions the bot from another chat", async () => {
  const { hub, owner, bo, bots, says, read, marks, number, phone } = setup();
  const [shop] = bots("shop") as [ProjectRef];
  says(shop, "Shall I ship it?");
  await read(phone, [shop, 1]);
  says(shop, "I went ahead.");
  expect(await number()).toBe(1);
  chat(hub).add(shop, { author: "human", text: "Good", person: owner });
  expect(await marks(phone)).toEqual([["shop", 3]]);
  expect(await number()).toBe(0);
  // Their apps know from the message itself.
  expect(eventsOf(hub, "chat.reads").length).toBe(1);
  chat(hub).add(shop, { author: "human", text: "And the docs?", person: bo });
  expect(await number()).toBe(1);
  await read(phone, [shop, 4]);
  chat(hub).add(shop, { author: "human", text: "@shop look", person: owner, mentionFrom: { projectRef: ref("site"), messageId: "m1", title: "Site" } as never });
  expect(await marks(phone)).toEqual([["shop", 4]]);
});

test("reading a chat on the laptop, or answering a card, lowers the phone's number without a notification", async () => {
  const { hub, bots, says, card, read, laptop, phone, opened, until, follow } = await following();
  const [shop, site] = bots("shop", "site") as [ProjectRef, ProjectRef];
  await read(phone, [shop, 0], [site, 0]);
  // One at a time: a reply that comes while another's push is on its way may be counted in either.
  says(shop, "Done.");
  await until(() => got.length === 1);
  await quiet(follow);
  says(site, "Done too.");
  await until(() => got.length === 2);
  expect(got.map((p) => opened(p).badge)).toEqual([1, 2]);
  await quiet(follow);
  // Two chats read at once are one push, of the number alone.
  got.length = 0;
  await Promise.all([read(laptop, [shop, 1]), read(laptop, [site, 1])]);
  await until(() => got.length === 1);
  await quiet(follow);
  expect(got).toEqual([only(0)]);

  const asked = card(shop);
  chat(hub).tellState(chat(hub).state(shop, false));
  await read(laptop, [shop, asked.message.seq]);
  await quiet(follow);
  got.length = 0;
  asked.answer();
  chat(hub).tellState(chat(hub).state(shop, false));
  await until(() => got.length === 1);
  await quiet(follow);
  expect(got).toEqual([only(0)]);
});

test("an iPhone whose app was stopped before it could set its number is sent it", async () => {
  const { bots, says, read, phone, number, until, follow } = await following();
  const [shop] = bots("shop") as [ProjectRef];
  await read(phone, [shop, 0]);
  says(shop, "Done.");
  await until(() => got.length === 1);
  await quiet(follow);
  got.length = 0;
  // Read here, and the hub's answer to the app on its way out: 0. Its icon may still say 1.
  await read(phone, [shop, 1]);
  expect(await number()).toBe(0);
  await until(() => got.length === 1);
  await quiet(follow);
  expect(got).toEqual([only(0)]);
  // Asked again, it knows.
  expect(await number()).toBe(0);
  await quiet(follow);
  expect(got.length).toBe(1);
});

test("archiving the one unread bot, or hiding it, clears the phone's number", async () => {
  const { call, bots, says, read, phone, laptop, until, follow } = await following();
  const [shop, site] = bots("shop", "site") as [ProjectRef, ProjectRef];
  await read(phone, [shop, 0], [site, 0]);
  says(shop, "Done.");
  await until(() => got.length === 1);
  await quiet(follow);
  got.length = 0;
  await call(laptop, "project_archive", { ...shop, archived: true });
  await until(() => got.length === 1);
  expect(got).toEqual([only(0)]);
  says(site, "Done.");
  await until(() => got.length === 2);
  await quiet(follow);
  got.length = 0;
  await call(laptop, "chat_sections_set", { sections: [{ id: HIDDEN_SECTION, name: "Hidden", chats: [site] }] });
  await until(() => got.length === 1);
  expect(got).toEqual([only(0)]);
});

test("a number that changed as the hub restarted, or whose push failed, is sent as it starts", async () => {
  const { hub, bots, card, read, phone, register, until, call } = setup();
  await call(phone, "push_relay_set", { url: RELAY });
  const [shop] = bots("shop") as [ProjectRef];
  await register(NOTHING);
  const asked = card(shop);
  await read(phone, [shop, asked.message.seq]);
  const everyone = { people: new Set<string>(), anyone: true };
  await sendNumbers(hub, new Follow(RELAY), everyone);
  expect(got).toEqual([only(1)]);
  asked.answer();
  got.length = 0;
  // What the hub kept in memory is gone; what the phone was sent isn't.
  const again = new Follow(RELAY, 10);
  run(hub, again);
  await until(() => got.length === 1);
  await quiet(again);
  expect(got).toEqual([only(0)]);
  hub.shutdown.abort();
});

test("a reply that notifies someone else, or no one, still raises the number", async () => {
  const { hub, bo, call, bots, says, card, read, phone, register, until, follow } = await following();
  const [shop, site] = bots("shop", "site") as [ProjectRef, ProjectRef];
  await read(phone, [shop, 0], [site, 0]);
  // A card for Bo: nothing for Ada but the message.
  card(shop, bo);
  await until(() => got.length === 1);
  await quiet(follow);
  expect(got).toEqual([only(1)]);
  got.length = 0;
  // Hers to hear of, with finished work's notifications off.
  await register(NOTHING, { notify: { finished: false } });
  says(site, "Done.");
  await until(() => got.length >= 1);
  await quiet(follow);
  expect(hub.db.conn.query("SELECT badge FROM push_devices").all()).toEqual([{ badge: 2 }]);
});

test("an Android phone gets its number sealed, for its app to set, and quietly", async () => {
  const { bots, says, read, phone, laptop, opened, until, follow } = await following({ platform: "android" });
  const [shop] = bots("shop") as [ProjectRef];
  await read(phone, [shop, 0]);
  says(shop, "Done.");
  await until(() => got.length === 1);
  await quiet(follow);
  got.length = 0;
  await read(laptop, [shop, 1]);
  await until(() => got.length === 1);
  await quiet(follow);
  expect(got.map(({ ciphertext, ...p }) => p)).toEqual([{ platform: "android", token: "phone", collapseKey: "badge", quiet: true }] as never);
  expect(opened(got[0]!)).toMatchObject({ v: 1, kind: "badge", title: "", body: "", badge: 0 });
});

test("a relay that takes only notifications is asked once and keeps the phone; an older app's phone gets no number on its own", async () => {
  const { hub, call, phone, laptop, bots, says, read, register, until } = setup();
  await call(phone, "push_relay_set", { url: RELAY });
  const [shop] = bots("shop") as [ProjectRef];
  await read(phone, [shop, 0]);
  await register(NOTHING);
  await register(undefined, { token: "older" });
  old = true;
  const follow = new Follow(RELAY, 10);
  run(hub, follow);
  says(shop, "One.");
  await until(() => got.filter((p) => p.ciphertext !== undefined).length === 2);
  await read(laptop, [shop, 1]);
  await until(() => got.some((p) => p.ciphertext === undefined));
  await quiet(follow);
  says(shop, "Two.");
  await until(() => got.filter((p) => p.ciphertext !== undefined).length === 4);
  await read(laptop, [shop, 2]);
  await quiet(follow);
  hub.shutdown.abort();
  expect(got.filter((p) => p.ciphertext === undefined).map((p) => p.token)).toEqual(["phone"]);
  expect((await call<{ devices: unknown[] }>(phone, "push_devices_list")).devices.length).toBe(2);
});

/** More bots than the list used to hold, the first the newest, with the oldest one of them, and the list of whoever asks. */
function many() {
  const kit = setup();
  const all = kit.bots(...Array.from({ length: 60 }, (_, i) => `bot-${i}`));
  for (const [i, r] of all.entries()) kit.hub.db.conn.run("UPDATE projects SET last_activity_at = ? WHERE project_id = ?", [new Date(Date.UTC(2026, 10, 8) - i * 60_000).toISOString(), r.projectId]);
  const listed = async (caller: typeof kit.phone) => {
    const { projects, chats } = await kit.call<{ projects: ProjectRef[]; chats: { projectRef: ProjectRef }[] }>(caller, "fleetd_status");
    expect(chats.map((c) => c.projectRef.projectId)).toEqual(projects.map((p) => p.projectId));
    return projects.map((p) => p.projectId);
  };
  const hide = (...chats: ProjectRef[]) => kit.call(kit.laptop, "chat_sections_set", { sections: chats.length ? [{ id: HIDDEN_SECTION, name: "Hidden", chats }] : [] });
  return { ...kit, all, ids: all.map((r) => r.projectId), oldest: all.at(-1)!, listed, hide };
}

test("a person's list has every bot, whatever is unread, hidden, archived or waiting; an agent's has the newest", async () => {
  const { hub, phone, agent, all, ids, oldest, listed, hide, says, card, read } = many();
  expect(await listed(phone)).toEqual(ids);
  says(oldest, "Done.");
  await read(phone, [oldest, 1]);
  await hide(oldest);
  hub.db.conn.run("INSERT INTO project_settings (machine_id, project_id, archived_ms) VALUES ('devbox', ?, 5)", [all[55]!.projectId]);
  card(all[56]!).answer();
  expect(await listed(phone)).toEqual(ids);
  expect(await listed(agent())).toEqual(ids.slice(0, 50));
});

test("unhiding the oldest bot with an unread message raises the number, and a device that joined meanwhile has its row", async () => {
  const { phone, ids, oldest, listed, hide, says, read, number } = many();
  await read(phone, [oldest, 0]);
  says(oldest, "Done.");
  await hide(oldest);
  expect(await listed(phone)).toEqual(ids);
  expect(await number()).toBe(0);
  await hide();
  expect(await number()).toBe(1);
});

test("the oldest bot marked unread by hand on the phone counts there, after its reply was read", async () => {
  const { phone, oldest, says, read, number } = many();
  await read(phone, [oldest, 0]);
  says(oldest, "Done.");
  expect(await number()).toBe(1);
  await read(phone, [oldest, 1]);
  expect(await number()).toBe(0);
  expect(await number({ muted: [], unread: [oldest] })).toBe(1);
});

test("past the list's limit a bot with an open card stays in it and counts, archived or not, until it is answered", async () => {
  const { hub, phone, bots, card, call, number } = setup();
  const [old, plain] = bots("old", "plain") as [ProjectRef, ProjectRef];
  hub.db.conn.run("INSERT INTO project_settings (machine_id, project_id, archived_ms) VALUES ('devbox', 'old', 5)");
  const newer = Array.from({ length: 1000 }, (_, i) => ({ ...ref(`new-${i}`), title: `new-${i}`, workspaceRoot: `/srv/new-${i}`, lastActivityAt: "2026-11-09T10:00:00.000Z" }));
  store(hub).projectsUpsertMany("devbox", [...store(hub).projectsShown("devbox"), ...newer] as never);
  const older = async () => {
    const { projects, chats } = await call<{ projects: ProjectRef[]; chats: { projectRef: ProjectRef }[] }>(phone, "fleetd_status");
    expect(chats.map((c) => c.projectRef.projectId)).toEqual(projects.map((p) => p.projectId));
    return projects.slice(1000).map((p) => p.projectId);
  };
  expect(await older()).toEqual([]);
  const [first, second] = [card(old), card(plain)];
  expect((await older()).sort()).toEqual(["old", "plain"]);
  expect(await number()).toBe(2);
  second.answer();
  expect(await older()).toEqual(["old"]);
  expect(await number()).toBe(1);
  first.answer();
  expect(await older()).toEqual([]);
  expect(await number()).toBe(0);
});

test("a notification carries each phone's own number: what it muted, and an older app's as before", async () => {
  const { hub, call, phone, bots, says, read, register, opened } = setup();
  await call(phone, "push_relay_set", { url: RELAY });
  const [shop, site] = bots("shop", "site") as [ProjectRef, ProjectRef];
  for (const text of ["Hi.", "Shall I ship it?"]) says(shop, text);
  await read(phone, [shop, 2], [site, 0]);
  await register({ muted: [site], unread: [] });
  await register(undefined, { token: "older" });
  const from = events(hub).head();
  says(site, "Done.");
  await step(hub, new Follow(RELAY), from);
  const byToken = Object.fromEntries(got.map((p) => [p.token, opened(p).badge]));
  // Muted and nothing else new: 0. The older app still counts the question it was asked long ago.
  expect(byToken).toEqual({ phone: 0, older: 1 });
  // What the app says as it goes to the background is what the next push counts by.
  await call(phone, "push_badge", { chats: NOTHING });
  got.length = 0;
  const next = events(hub).head();
  says(site, "Done again.");
  await step(hub, new Follow(RELAY), next);
  expect(Object.fromEntries(got.map((p) => [p.token, opened(p).badge]))).toMatchObject({ phone: 1 });
});
