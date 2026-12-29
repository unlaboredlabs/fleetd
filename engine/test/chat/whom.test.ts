// Whom a chat message is for (src/chat/whom.ts, the hub's chat/about.ts and whom.ts): a lead message for its turn's
// order's starter, else the person its turn answered; a card for its order's starter, else the owner; needs-you per
// person; a lead bubble's `[m12]` marker, quoting the person's message it answers only when that isn't their latest.
// No message is about an order. Two teams on one database, with the same machine and project names, see none of each
// other's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { HumanRequest } from "fleetd/contracts";
import { add, chatStates, page, setAddressed, showItem, state, update, waitingPage } from "../../src/chat/messages.ts";
import { messageFor, requestFor, touched } from "../../src/chat/whom.ts";
import type { Instance } from "../../src/instance.ts";
import { removePerson } from "../../src/people/store.ts";
import { bySystem, viewing } from "../../src/viewer.ts";
import { database, limitBot, project, team, type TestDb, stopCluster, startOne } from "../harness.ts";
import { clock, NOW } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
});
afterAll(() => stopCluster(db, one));

const ADA = { personId: "p_ada00001", name: "Ada" };
const BEA = { personId: "p_bea00001", name: "Bea" };
const OWNER = { personId: "p_own00001", name: "Olu" };

/** A team with Ada, Bea and its owner Olu, project `p` on m1 with its lead and an order Ada started. */
async function a(name: string, p = "p1") {
  const id = await team(db, name);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values
    (${id}, ${OWNER.personId}, ${OWNER.name}, 'owner', 0), (${id}, ${ADA.personId}, ${ADA.name}, 'member', 1), (${id}, ${BEA.personId}, ${BEA.name}, 'member', 2)`;
  const { projectRef: r, workstreamId } = await project(db, id, "m1", p, "Ship the login page");
  await db.admin`update workstreams set data = data || ${{ startedBy: ADA }}::jsonb where team_id = ${id}`;
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${id}, 'm1', ${p}, ${`th-lead-${p}`}, '', 1)`;
  const tx = <T>(f: (tx: Parameters<Parameters<typeof one.service.db.transaction>[1]>[0]) => Promise<T>) =>
    viewing(bySystem("who asks is not what these tests hold"), () => one.service.db.transaction(id, f));
  const say = (author: "lead" | "human", text: string, extra: Partial<Parameters<typeof add>[3]> = {}) =>
    tx(async (t) => (await add(t, clock, r, { author, text, ...(author === "human" ? { delivery: "delivered" } : {}), ...extra })).message);
  return { id, r, workstreamId, tx, say };
}

test("a lead reply belongs to the starter of the order that woke that run, not the next one", async () => {
  const bot = await a("boundaries");
  await bot.tx(async (tx) => {
    for (const [offset, type, threadId, order] of [
      [1, "thread.failed", "th-lead-p1"], [3, "thread.completed", "other"],
      [4, "lead.woken", "th-lead-p1", bot.workstreamId], [5, "thread.interrupted", "th-lead-p1"],
      [6, "lead.woken", "th-lead-p1", "W99"],
    ] as const) {
      const data = { projectId: "p1", threadId, data: { workstreamIds: order ? [order] : [] } };
      await tx`insert into events (machine_id, created_ms, type, data) values ('m1', ${NOW + offset}, ${type}, ${data}::jsonb)`;
    }
    expect(await messageFor(tx, clock, bot.r, NOW + 2)).toEqual(ADA);
    expect(await messageFor(tx, clock, bot.r, NOW + 7)).toBeUndefined();
  });
});

test("the live and batched sidebar follow the waiting page when work lands after the intro question", async () => {
  const bot = await a("intro");
  await bot.say("human", "Draft a launch note.", { person: ADA });
  const intro = await bot.say("lead", "What would you like to work on?", { for: ADA });
  await bot.tx((tx) => setAddressed(tx, clock, intro, []));
  const check = () => bot.tx(async (tx) => {
    const waiting = (await waitingPage(tx, bot.r, undefined, undefined, 10)).messages.length > 0;
    expect((await state(tx, clock, bot.r, false)).needsYou).toBe(waiting);
    expect((await chatStates(tx, clock, [bot.r]))[0]?.needsYou).toBe(waiting);
    return waiting;
  });
  expect(await check()).toBe(true);
  const delivery = await bot.say("lead", "The launch note is ready.", { for: ADA });
  await bot.tx((tx) => setAddressed(tx, clock, delivery, []));
  expect(await check()).toBe(true);
  await bot.tx((tx) => update(tx, delivery.messageId, (message) => {
    message.closed = { workstreamId: bot.workstreamId, agents: 1, ms: 100, since: intro.createdAt, until: delivery.createdAt };
    return true;
  }));
  await check();
});

test("what waits on a removed person goes to the owner: their open card and unanswered question, and what their order says next", async () => {
  const t = await a("removed");
  await t.tx((tx) => touched(tx, t.r, t.workstreamId, NOW + 10));
  clock.at = NOW + 1000;
  const answered = await t.say("lead", "Which logo should the login page use?");
  clock.at = NOW + 1500;
  await t.say("human", "The blue one.", { person: ADA });
  clock.at = NOW + 2000;
  const asked = await t.say("lead", "Shall I ship the login page?");
  const request = { requestId: "R9", projectRef: t.r, kind: "secret", state: "open", workstreamId: t.workstreamId, createdAt: new Date(NOW + 2000).toISOString() } as HumanRequest;
  const card = await t.tx((tx) => showItem(tx, clock, t.r, { kind: "secret_request", requestId: "R9", state: "open", label: "Stripe key" } as never, request));
  expect([asked.for, card.for]).toEqual([ADA, ADA]);
  // Removed earlier, the rows still hers: the chat's state names the owner anyway.
  await db.admin`update people set removed_ms = 1 where team_id = ${t.id} and person_id = ${ADA.personId}`;
  expect(await t.tx((tx) => state(tx, clock, t.r, false))).toMatchObject({ needsYouFor: [OWNER.personId], openItems: [{ messageId: card.messageId, for: OWNER.personId }] });
  await db.admin`update people set removed_ms = null where team_id = ${t.id} and person_id = ${ADA.personId}`;

  clock.at = NOW + 3000;
  await t.tx((tx) => removePerson(tx, ADA.personId, OWNER, NOW + 3000));
  const rows = (await t.tx((tx) => page(tx, t.r, undefined, undefined, 50))).messages;
  const byId = (id: string) => rows.find((m) => m.messageId === id);
  // The card and the open question are the owner's now; the question Ada answered stays hers.
  expect(byId(card.messageId)?.for).toEqual(OWNER);
  expect(byId(asked.messageId)?.for).toEqual(OWNER);
  expect(byId(answered.messageId)?.for).toEqual(ADA);
  expect(await t.tx((tx) => state(tx, clock, t.r, false))).toMatchObject({ needsYou: true, needsYouFor: [OWNER.personId] });
  // Told live, as the apps hear any message change.
  const told = await db.admin<{ n: string }[]>`select count(*) as n from events where team_id = ${t.id} and type = 'chat.message' and data #>> '{data,message,for,personId}' = ${OWNER.personId}`;
  expect(Number(told[0]?.n)).toBe(2);
  // Her order's next card and message are the owner's too.
  expect(await t.tx((tx) => requestFor(tx, clock, { ...request, requestId: "R10" }))).toEqual(OWNER);
  clock.at = NOW + 4000;
  expect((await t.say("lead", "Done?")).for).toEqual(OWNER);
});

test("what waits on a removed person in a bot of chosen people goes to one of them, never to an owner who isn't on it", async () => {
  const t = await a("removed-limited");
  const open = (await project(db, t.id, "m1", "p2")).projectRef;
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${t.id}, 'm1', 'p2', 'th-lead-p2', '', 1)`;
  await limitBot(db, t.id, t.r, [ADA.personId, BEA.personId]);
  clock.at = NOW + 1000;
  const cards = await t.tx(async (tx) => {
    const at = new Date(NOW + 1000).toISOString();
    const show = (r: typeof t.r, requestId: string) =>
      showItem(tx, clock, r, { kind: "secret_request", requestId, state: "open", label: "Stripe key" } as never, { requestId, projectRef: r, kind: "secret", state: "open", createdAt: at } as HumanRequest);
    return [await show(t.r, "R1"), await show(open as never, "R2")];
  });
  expect(cards.map((c) => c.for)).toEqual([ADA, OWNER]);
  await db.admin`update people set removed_ms = 1 where team_id = ${t.id} and person_id = ${ADA.personId}`;
  expect((await t.tx((tx) => chatStates(tx, clock, [t.r, open as never]))).map((s) => s.needsYouFor)).toEqual([[BEA.personId], [OWNER.personId]]);
  expect(await t.tx((tx) => state(tx, clock, t.r, false))).toMatchObject({ needsYouFor: [BEA.personId] });
  await db.admin`update people set removed_ms = null where team_id = ${t.id} and person_id = ${ADA.personId}`;
  await t.tx((tx) => removePerson(tx, ADA.personId, OWNER, NOW + 3000));
  const now = (await t.tx((tx) => page(tx, t.r, undefined, undefined, 50))).messages.find((m) => m.messageId === cards[0]!.messageId);
  expect(now?.for).toEqual(BEA);
});

test("the batched sidebar sees edits and removals in a previously read tail", async () => {
  const bot = await a("tail");
  const reply = await bot.say("lead", "The draft is ready.", { for: ADA });
  const waiting = () => bot.tx(async (tx) => (await chatStates(tx, clock, [bot.r]))[0]?.needsYou);
  expect(await waiting()).toBe(false);
  await bot.tx((tx) => update(tx, reply.messageId, (message) => {
    message.text = "Should I send the draft?";
    return true;
  }));
  expect(await waiting()).toBe(true);
  await db.admin`delete from chat_messages where team_id = ${bot.id}`;
  expect(await waiting()).toBe(false);
});
