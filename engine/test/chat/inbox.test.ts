// A person's inbox (src/chat/inbox.ts, the hub's hub/inbox): what stays open for them and only them, the list of it, and
// an answer that reaches the bot once, from two instances. The hub's own test (fleetd/test/inbox.test.ts) has every rule
// of the list; this one what the engine keeps for itself: its reads, its rows, its job and who may see them.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatMessage, HubEvent, InboxAnswerOutput, InboxItem, PersonId, PersonRef } from "fleetd/contracts";
import { someoneElses } from "../../src/app/channel.ts";
import type { Tx } from "../../src/area.ts";
import { putOn, getOn } from "../../src/browser/store.ts";
import { recordActivity } from "../../src/chat/activity.ts";
import { INBOX_JOB } from "../../src/chat/inbox.ts";
import { add, byId, chatStates, finish, mergeOver, page, questions, waitingPage } from "../../src/chat/messages.ts";
import { ports } from "../../src/chat/ports.ts";
import { create, get } from "../../src/chat/requests.ts";
import { connect } from "../../src/db.ts";
import type { Instance } from "../../src/instance.ts";
import { sha256, verifyIn } from "../../src/keys/index.ts";
import { digestToSend } from "../../src/leads/lead_wakes.ts";
import { SOURCE_ROWS } from "../../src/leads/ports.ts";
import { bySystem, viewing } from "../../src/viewer.ts";
import { s3StandIn } from "../artifacts/s3.ts";
import { limit, person } from "../app/sockets.ts";
import { envPatch, jobsUntil, key, project, startPair, stopCluster, team, type TestDb } from "../harness.ts";
import { clock, NOW } from "../link/fixtures.ts";
import { recorder } from "../recorder.ts";

const s3 = s3StandIn();
let restore = () => {};
let db: TestDb;
let one: Instance;
let two: Instance;
beforeAll(async () => {
  restore = envPatch(s3.env());
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
afterAll(async () => {
  await stopCluster(db, one, two);
  restore();
  s3.stop();
});

const ANN: PersonRef = { personId: "p_aaaaaaaa" as PersonId, name: "p_aaaaaaaa" };
const BEN: PersonRef = { personId: "p_bbbbbbbb" as PersonId, name: "p_bbbbbbbb" };

/** A workspace of Ann, its owner, and Ben, with one bot whose chat has its first words. */
async function shop(name: string) {
  const t = await team(db, name);
  const keys = new Map([[ANN.personId, await person(db, t, ANN.personId, "owner")], [BEN.personId, await person(db, t, BEN.personId)]]);
  const { projectRef: r, workstreamId } = await project(db, t, "m1", "shop", "Checkout");
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${t}, 'm1', 'shop', 'th-lead', '', 1)`;
  const within = <T>(work: (tx: Tx) => Promise<T>) => viewing(bySystem("this test"), () => one.service.db.transaction(t, work));
  const call = async <T>(who: PersonRef, tool: string, input: object, on = one): Promise<T> => {
    const answer = await on.service.call(t, await verifyIn(one.service.db, t, sha256(keys.get(who.personId)!), 1, false), tool, input);
    if (answer?.isError) throw answer.value;
    return answer?.value as T;
  };
  const refused = (work: Promise<unknown>) => work.then(() => "allowed", (e: { code?: string; reason?: string }) => e.reason ?? e.code);
  const say = (author: "lead" | "human", text: string, more: object = {}) =>
    within(async (tx) => ((clock.at += 1000), (await add(tx, clock, r, { author, text, ...(author === "human" ? { delivery: "delivered", person: ANN } : {}), ...more }, ports(one.service).attachments)).message));
  await say("human", "Build the shop");
  await say("lead", "[reply:info] On it.");
  const items = async (who = ANN, on = one) => (await call<{ items: InboxItem[] }>(who, "inbox_list", { projectRef: r }, on)).items;
  return {
    t, r, workstreamId, within, call, refused, items, keys,
    lead: (text: string, more: object = {}) => say("lead", text, more),
    human: (text: string, more: object = {}) => say("human", text, more),
    on: (who = ANN) => call(who, "inbox_set", { on: true }),
    texts: async (who = ANN) => (await items(who)).map((i) => i.text),
    answer: (who: PersonRef, id: string, clientRequestId: string, more: object = { text: "Yes" }, on = one) =>
      call<InboxAnswerOutput>(who, "inbox_answer", { projectRef: r, id, clientRequestId, ...more }, on),
    undo: (who: PersonRef, id: string, clientRequestId: string, on = one) => call(who, "inbox_undo", { projectRef: r, id, clientRequestId }, on),
    /** The seven seconds are over: both instances look for what is due, at once. */
    async later() {
      clock.at += 7000;
      await db.admin`update jobs set due_at = now() where team_id = ${t} and kind = ${INBOX_JOB}`;
      await jobsUntil(db, [one, two], [INBOX_JOB]);
    },
    answers: async () => (await within((tx) => page(tx, r, undefined, undefined, 100))).messages.filter((m) => m.inbox),
  };
}

test("a question stays open for whoever has the inbox on, closes as before for a teammate, and the bot is told of all of them", async () => {
  const s = await shop("stays");
  await s.human("hello");
  await s.lead("Old: closed before the switch?");
  await s.human("something else");
  const before = await s.lead("Open at the switch?");
  await s.on();
  const asked = [];
  for (let i = 0; i < 12; i++) asked.push(await s.lead(`[reply:ask] A long story first. Ship part ${i}?`), await s.human(`note ${i}`));
  // Far more than any read of the chat's tail takes in.
  await s.within((tx) => tx`insert into chat_messages (machine_id, project_id, seq, created_ms, held, may_ask, data)
    select machine_id, project_id, seq + g, created_ms, 0, 0, jsonb_set(jsonb_set(data, '{seq}', to_jsonb(seq + g)), '{messageId}', to_jsonb('m' || (900000 + g)))
    from chat_messages, generate_series(1, 300) g where seq = (select max(seq) from chat_messages)`);
  const parts = Array.from({ length: 12 }, (_, i) => `Ship part ${i}?`);
  expect(await s.texts()).toEqual(["Open at the switch?", ...parts]);
  // Ben, and everything the apps read already, by today's rule.
  expect(await s.items(BEN)).toEqual([]);
  expect((await s.within((tx) => waitingPage(tx, s.r, undefined, undefined, 10))).messages).toEqual([]);
  expect((await s.within((tx) => chatStates(tx, clock, [s.r])))[0]?.needsYou).toBe(false);
  const digest = (await s.within((tx) => digestToSend(tx, clock, SOURCE_ROWS, s.r, undefined, true))).text;
  for (const [i, m] of asked.filter((m) => m.author === "lead").entries()) expect(digest).toContain(`- ${m.messageId} Ship part ${i}?`);
  expect(digest).toContain("Inbox: on");
  // A reply to it by anyone, or the bot itself, ends it for all.
  await s.human("yes", { replyTo: { messageId: before.messageId, part: 0 }, person: BEN });
  await s.lead(`[closes ${asked[0]!.messageId}] Shipped, it was urgent.`);
  expect(await s.texts()).toEqual(parts.slice(1));
  expect((await s.within((tx) => questions(tx, s.r))).open).toHaveLength(11);
});

test("an answer reaches the bot once: undone, asked again, from two devices on two instances, and from someone who left the bot", async () => {
  const s = await shop("once");
  await s.on();
  await s.on(BEN);
  const { messageId } = await s.lead("[reply:ask] Ship it?");
  const id = `${messageId}.0`;
  expect(await s.answer(ANN, id, "r1", { text: "Yes, go" })).toMatchObject({ held: { text: "Yes, go", by: ANN } });
  expect((await s.items(ANN, two))[0]).toMatchObject({ id, held: { text: "Yes, go" } });
  expect(await s.undo(ANN, id, "r1", two)).toEqual({ text: "Yes, go" });
  expect(await s.refused(s.answer(ANN, id, "r1"))).toBe("answered");
  await s.later();
  expect(await s.answers()).toEqual([]);
  // At the same time from two devices: one stands, and a retry of it gives the same.
  const both = await Promise.all([s.refused(s.answer(ANN, id, "r2", { text: "No" })), s.refused(s.answer(BEN, id, "r3", { text: "No" }, two))]);
  expect(both.sort()).toEqual(["allowed", "answered"]);
  const [who, request] = (await s.items())[0]?.held?.by?.personId === ANN.personId ? [ANN, "r2"] as const : [BEN, "r3"] as const;
  expect(await s.answer(who, id, request, { text: "No" }, two)).toMatchObject({ held: { text: "No" } });
  expect(await s.refused(s.undo(who === ANN ? BEN : ANN, id, request))).toBe("sent");
  await s.later();
  // Its job run again finds nothing held.
  await db.admin`insert into jobs (team_id, kind, due_at, data) values (${s.t}, ${INBOX_JOB}, now(), ${{ projectRef: s.r, item: id, request, person: who.personId }}::jsonb)`;
  await s.later();
  expect(await s.answers()).toMatchObject([{ text: "No", replyTo: { messageId, part: 0 }, person: { personId: who.personId }, inbox: true }]);
  expect(await s.answer(who, id, request, { text: "No" })).toEqual({});
  expect(await s.refused(s.undo(who, id, request))).toBe("sent");
  expect(await s.items()).toEqual([]);
  expect(JSON.stringify(await db.admin`select data from chat_inbox_answers where team_id = ${s.t}`)).not.toContain("No");
  // Ben loses the bot while his answer is held: nothing goes out, and to him the bot is one that doesn't exist.
  const next = await s.lead("[reply:ask] And now?", { for: BEN });
  await s.answer(BEN, `${next.messageId}.0`, "r4");
  await s.within((tx) => limit(tx, s.r, [ANN.personId]));
  for (const work of [() => s.items(BEN), () => s.answer(BEN, `${next.messageId}.0`, "r5"), () => s.undo(BEN, `${next.messageId}.0`, "r4")]) expect(await s.refused(work())).toBe("not_found");
  await s.later();
  expect(await s.answers()).toHaveLength(1);
  expect(await db.admin`select 1 from chat_inbox_answers where team_id = ${s.t} and state = 'held'`).toHaveLength(0);
});

test("dismissing a Connect card after a chat reply closes it in Inbox, chat and the bot's questions", async () => {
  const s = await shop("connect");
  await s.on();
  const { messageId } = await s.lead('```fleetd-block\n{"v":1,"kind":"ask","question":"To read your code","connect":"github","repo":"acme/web"}\n```');
  await s.call(ANN, "chat_send", { projectRef: s.r, replyTo: { messageId, part: 0 }, text: "Which repo?", clientRequestId: "reply" });
  await s.answer(ANN, messageId + ".0", "dismiss", { dismiss: true });
  await s.later();
  expect(await s.items()).toEqual([]);
  expect((await s.within((tx) => byId(tx, messageId)))?.parts?.[0]?.dismissed).toBe(true);
  expect((await s.within((tx) => questions(tx, s.r))).open).toEqual([]);
});

test("every kind is in the list, its job only where it is certain, and can be dismissed, a request to take over a browser too", async () => {
  const s = await shop("dismiss");
  await s.on();
  await s.on(BEN);
  const words = await s.lead(`[reply:ask ${s.workstreamId} failed] The payment test broke. Roll it back?`, { for: ANN });
  await s.lead(`\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", question: "Which one?", options: ["Fast", "Safe"], order: "W999" })}\n\`\`\``, { for: ANN });
  const request = await s.within((tx) => create(tx, clock, ports(one.service), { projectRef: s.r, workstreamId: s.workstreamId, kind: "secret", text: "For the mail", secret: { key: "mail", sink: "env:m1:MAIL" } } as never));
  await s.within((tx) => add(tx, clock, s.r, { author: "system", text: "Needs admin OK: Skip tests.", remembered: { scope: "project", text: "Skip tests.", hold: "waiting" } }));
  const B = "00000000-0000-4000-8000-000000000001";
  await s.within((tx) => putOn(tx, { sessionId: B, projectRef: s.r, machineId: "m1", threadId: "t1", purpose: "sign in", state: "live", control: "agent", startedAt: new Date(NOW).toISOString(), takeoverReason: "Solve the captcha" } as never, NOW));
  await s.human("on we go");
  await s.within((tx) => recordActivity(tx, { now: () => (clock.at += 1000) }, s.r, { kind: "lead", label: "The turn failed", tone: "danger", endsWait: true } as never));
  const list = await s.items();
  const of = (text: string) => list.find((i) => i.text === text);
  const job = { title: "Checkout", workstreamId: s.workstreamId };
  expect(list).toHaveLength(6);
  expect(of("Roll it back?")).toMatchObject({ kind: "question", failed: true, job, line: "The payment test broke." });
  expect(of("Which one?")).toMatchObject({ kind: "question", options: ["Fast", "Safe"] });
  expect(of("Which one?")).not.toHaveProperty("job");
  expect(of("For the mail")).toMatchObject({ kind: "card", job });
  expect(of("Skip tests.")).toMatchObject({ kind: "card" });
  expect(of("Solve the captcha")).toMatchObject({ kind: "screen", sessionId: B });
  expect(of("The turn failed")).toMatchObject({ kind: "failure" });
  // Ben is no admin and wrote nothing: only the screen, which waits on anyone.
  expect(await s.texts(BEN)).toEqual(["Solve the captcha"]);
  for (const { id } of list) await s.answer(ANN, id, `d-${id}`, { dismiss: true });
  await s.later();
  expect([await s.items(ANN, two), await s.items(BEN)]).toEqual([[], []]);
  const [stored] = await db.admin<{ data: ChatMessage }[]>`select data from chat_messages where team_id = ${s.t} and data ->> 'messageId' = ${words.messageId}`;
  expect(stored?.data.parts?.find((p) => p.dismissed)).toBeDefined();
  expect((await s.within((tx) => get(tx, request.requestId)))?.state).toBe("withdrawn");
  const screen = await s.within((tx) => getOn(tx, B));
  expect(screen).toMatchObject({ state: "live", control: "agent" });
  expect(screen).not.toHaveProperty("takeoverReason");
});

test("with it off nothing tells of an inbox, a bot opens with the same statements on or off, and the switch is only the person's own news", async () => {
  const s = await shop("off");
  await s.lead("[reply:ask] Ship it?");
  await s.human("later");
  const between = recorder(db.pooledUrl);
  const counted = connect(between.url, { max: 1, prepare: true });
  const statements = async (work: (tx: Tx) => Promise<unknown>) => {
    const run = () => viewing(bySystem("this test"), () => counted.transaction(s.t, work));
    await run();
    const before = between.values.length;
    await run();
    return between.values.length - before;
  };
  try {
    const opening = () => statements(async (tx) => [await page(tx, s.r, undefined, undefined, 50), await waitingPage(tx, s.r, undefined, undefined, 50), await chatStates(tx, clock, [s.r])]);
    const events = () => db.admin<{ data: HubEvent }[]>`select data from events where team_id = ${s.t} and type = 'inbox.changed'`;
    const off = await opening();
    expect(await s.call<object>(ANN, "hub_info", {})).not.toHaveProperty("inbox");
    expect(await s.items()).toEqual([]);
    expect(await events()).toHaveLength(0);
    await s.on();
    await s.on();
    expect(await opening()).toBe(off);
    expect(await s.call<object>(ANN, "hub_info", {})).toMatchObject({ inbox: true });
    expect(await s.call<object>(BEN, "hub_info", {})).not.toHaveProperty("inbox");
    const [told, more] = await events();
    expect(more).toBeUndefined();
    const human = (p: PersonRef) => ({ kind: "human", person: p }) as never;
    const event = { type: "inbox.changed", data: { personId: ANN.personId } } as HubEvent;
    expect(JSON.stringify(told?.data)).toContain(ANN.personId);
    expect([someoneElses(human(ANN), event), someoneElses(human(BEN), event)]).toEqual([false, true]);
    await s.call(ANN, "inbox_set", { on: false });
    expect(await s.call<object>(ANN, "hub_info", {})).not.toHaveProperty("inbox");
  } finally {
    await counted.close();
    between.stop();
  }
});

test("the job is due at the promised deadline, even when forced to run early", async () => {
  const s = await shop("deadline");
  await s.on();
  const id = (await s.lead("[reply:ask] Ship?")).messageId + ".0";
  const { held } = await s.answer(ANN, id, "A");
  const due = async () => Number((await db.admin`select (extract(epoch from due_at)*1000)::bigint as due from jobs where team_id = ${s.t} and kind = ${INBOX_JOB}`)[0]?.due);
  const until = Date.parse(held!.until);
  expect(await due()).toBe(until);
  await db.admin`update jobs set due_at = now() where team_id = ${s.t} and kind = ${INBOX_JOB}`;
  await jobsUntil(db, [one, two], [INBOX_JOB]);
  expect(await due()).toBe(until);
  expect(await s.undo(ANN, id, "A", two)).toEqual({ text: "Yes" });
  expect(await s.answers()).toEqual([]);
});

test("old retries and a chat reply on a second instance cannot replace a held answer", async () => {
  const s = await shop("retry");
  await s.on();
  const { messageId } = await s.lead("[reply:ask] Ship?");
  const id = messageId + ".0";
  await s.answer(ANN, id, "A");
  await s.undo(ANN, id, "A", two);
  await s.answer(ANN, id, "B", { text: "No" });
  expect(await s.undo(ANN, id, "A", two)).toEqual({ text: "Yes" });
  await s.undo(ANN, id, "B");
  expect(await s.refused(s.answer(ANN, id, "A"))).toBe("answered");
  await s.answer(ANN, id, "C");
  const reply = () => s.refused(s.call(ANN, "chat_send", { projectRef: s.r, replyTo: { messageId, part: 0 }, text: "No", clientRequestId: "D" }, two));
  expect(await reply()).toBe("answered");
  await s.later();
  expect(await reply()).toBe("answered");
  expect(await s.answers()).toMatchObject([{ text: "Yes" }]);
  const next = await s.lead("[reply:ask] Continue?\n\n[reply:ask] Ship it?");
  await s.answer(ANN, next.messageId + ".0", "E");
  await s.answer(ANN, next.messageId + ".1", "F", { dismiss: true });
  await s.human("Yes", { replyTo: { messageId: next.messageId, part: 1 } });
  await s.human("No", { replyTo: { messageId: next.messageId, part: 0 } });
  await s.later();
  expect(await s.answers()).toHaveLength(1);
  expect((await s.within((tx) => byId(tx, next.messageId)))?.parts?.[1]?.dismissed).toBeUndefined();
});

test("a teammate cannot see files before send and another device can resubmit them", async () => {
  const s = await shop("private");
  await s.on();
  await s.on(BEN);
  const id = (await s.lead("[reply:ask] Ship?")).messageId + ".0";
  await s.within((tx) => tx`update chat_messages set data = data - 'for' where data ->> 'messageId' = ${id.split(".")[0]!}`);
  const { attachmentId } = await s.call<{ attachmentId: string }>(ANN, "attachment_put", { name: "a.txt", mime: "text/plain", dataB64: btoa("draft") });
  const read = () => s.call(BEN, "attachment_get", { projectRef: s.r, attachmentId }, two);
  const draft = { text: "Draft", attachments: [attachmentId] };
  await s.answer(ANN, id, "A", draft);
  expect(Object.keys((await s.items(BEN))[0]!.held!).sort()).toEqual(["by", "until"]);
  s.keys.set(ANN.personId, await key(db, s.t, "phone", { role: "operate", human: true, person: ANN.personId }));
  await s.undo(ANN, id, "A", two);
  expect(await s.refused(read())).toBe("not_found");
  expect(await s.refused(s.answer(BEN, id, "B", draft))).toBe("not_found");
  await s.answer(ANN, id, "C", draft, two);
  await s.later();
  expect(await read()).toMatchObject({ dataB64: btoa("draft") });
});

test("a merge with no link to the question leaves it open", async () => {
  const s = await shop("merge");
  await s.on();
  await s.lead("[reply:ask] Merge customer accounts?");
  await s.lead("[reply:ask] Merge PR #99?\n\n[reply:ask] Merge PR #100?");
  await s.human("Another task");
  await s.within((tx) => mergeOver(tx, clock, s.r, 99, "https://github.com/acme/shop/pull/99"));
  expect(await s.texts()).toEqual(["Merge customer accounts?", "Merge PR #100?"]);
});

test("the bot sees each open part and only open parts", async () => {
  const s = await shop("parts");
  await s.on();
  const { messageId } = await s.lead("[reply:ask] Ship?\n\n[reply:ask] Delete?");
  const lines = async () => (await s.within((tx) => digestToSend(tx, clock, SOURCE_ROWS, s.r, undefined, true))).text.split("\n").filter((line) => line.startsWith(`- ${messageId} `));
  expect(await lines()).toEqual([`- ${messageId} Ship?`, `- ${messageId} Delete?`]);
  await s.human("No", { replyTo: { messageId, part: 0 } });
  expect(await lines()).toEqual([`- ${messageId} Delete?`]);
});

test("off and on keeps unanswered questions but chat follows its usual rules", async () => {
  const s = await shop("twice");
  await s.on();
  await s.lead("[reply:ask] Ship?");
  const withdrawn = await s.lead("[reply:ask] Continue?");
  await s.human("Another task");
  await s.call(ANN, "inbox_set", { on: false });
  expect(await s.items()).toEqual([]);
  expect((await s.within((tx) => questions(tx, s.r))).open).toEqual([]);
  await s.lead(`[closes ${withdrawn.messageId}] Never mind.`);
  await s.on();
  expect(await s.texts()).toEqual(["Ship?"]);
});

test("a dismissal outlives the switch, but only for its own takeover request", async () => {
  const s = await shop("switch");
  await s.on();
  const m = await s.lead("[reply:ask] Ship?");
  await s.human("Another task");
  const ask = (reason: string) => s.within((tx) => putOn(tx, { sessionId: "00000000-0000-4000-8000-000000000001", projectRef: s.r, machineId: "m1", threadId: "t1", purpose: "sign in", state: "live", control: "agent", startedAt: new Date(NOW).toISOString(), takeoverReason: reason, asked: { at: new Date(clock.at).toISOString(), reason } } as never, NOW));
  await ask("Sign in");
  for (const { id } of await s.items()) await s.answer(ANN, id, id, { dismiss: true });
  await s.call(ANN, "inbox_set", { on: false });
  clock.at += 1000;
  await ask("Solve captcha");
  await s.later();
  const [stored] = await db.admin<{ data: ChatMessage }[]>`select data from chat_messages where team_id = ${s.t} and data ->> 'messageId' = ${m.messageId}`;
  expect(stored?.data.parts?.[0]?.dismissed).toBe(true);
  await s.call(BEN, "chat_send", { projectRef: s.r, replyTo: { messageId: m.messageId, part: 0 }, text: "> Ship?\n\nWhat about the fix?", clientRequestId: "follow" }, two);
  await s.on();
  expect(await s.texts()).toEqual(["Solve captcha"]);
});

test("an unfinished question at opt-in and an import for the owner in a member's turn", async () => {
  const s = await shop("importcase");
  const stream = await s.lead("Looking", { streaming: true });
  clock.at += 1000;
  await s.on();
  await s.on(BEN);
  await s.within((tx) => finish(tx, clock, stream, "[reply:ask] Ship?", ports(one.service).attachments));
  const card = { proposalId: "VP123", state: "open", scope: "hub", why: "Set up the shop", items: [] };
  const m = await s.lead("Import?", { for: BEN, vaultImport: card });
  await s.within((tx) => tx`insert into vault_imports (proposal_id, machine_id, project_id, person_id, state, data, created_ms) values (${card.proposalId},'m1','shop',${ANN.personId},'open',${{ ...card, messageId: m.messageId }}::jsonb,${clock.now()})`);
  expect(await s.texts()).toEqual(["Ship?", "Set up the shop"]);
  expect(await s.texts(BEN)).not.toContain("Set up the shop");
});
