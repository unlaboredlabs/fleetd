// A person's inbox (hub/inbox): what stays open for them and only them, the list of it, and an answer that reaches the
// bot once.
import { afterEach, expect, test } from "bun:test";
import { questionTail } from "../../app/desktop/src/shared/chatQuestions.ts";
import { Requests } from "../src/hub/approvals/store.ts";
import { eventFor } from "../src/hub/app_ws/visible.ts";
import { get as screen, save as saveScreen } from "../src/hub/browser/store.ts";
import { chat } from "../src/hub/chat/index.ts";
import { chatState } from "../src/hub/chat/flow.ts";
import { Inbox, inbox } from "../src/hub/inbox/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { people } from "../src/hub/people/store.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { HubEvent, InboxAnswerOutput, InboxItem, InboxUndoOutput, PersonRef } from "../src/shared/contracts.ts";
import { tempHome } from "./helpers.ts";
import { eventsOf, refusal, testHub } from "./people-kit.ts";

const R = { machineId: "devbox", projectId: "shop" };
let done = () => {};
afterEach(() => done());

function setup() {
  const home = tempHome();
  const kit = testHub({ home: home.dir });
  const { hub, call, clock } = kit;
  done = () => (hub.shutdown.abort(), home.done());
  Object.assign(leadWiring(hub).ports, { launch: async () => "lead-1" });
  leads(hub).wakes.trigger = () => {};
  store(hub).projectsUpsertMany("devbox", [{ ...R, title: "Shop", workspaceRoot: "/srv/shop", lastActivityAt: "2026-11-08T10:00:00.000Z" } as never]);
  const ann: PersonRef = { personId: people(hub).list(false)[0]!.personId, name: "Ann" };
  hub.db.conn.run("UPDATE people SET name = 'Ann'");
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_bobobobo', 'Ben', 'member', 2)");
  const ben: PersonRef = { personId: "p_bobobobo", name: "Ben" };
  const laptop = kit.device(undefined, ann.personId, "laptop");
  const phone = kit.device(undefined, ann.personId, "phone");
  const bens = kit.device(undefined, ben.personId, "bens");
  const c = chat(hub);
  const lead = (text: string, whose?: PersonRef) => (clock.advance(1000), c.add(R, { author: "lead", text, ...(whose ? { for: whose } : {}) }).message);
  const human = (text: string, person = ann) => (clock.advance(1000), c.add(R, { author: "human", text, person }).message);
  // The chat's own first words, which are no question.
  human("Build the shop");
  lead("[reply:info] On it.");
  const on = (caller = laptop) => call(caller, "inbox_set", { on: true });
  const items = async (caller = laptop) => (await call<{ items: InboxItem[] }>(caller, "inbox_list", { projectRef: R })).items;
  const texts = async (caller = laptop) => (await items(caller)).map((i) => i.text);
  const answer = (caller: typeof laptop, id: string, clientRequestId: string, more: object = { text: "Yes" }) =>
    call<InboxAnswerOutput>(caller, "inbox_answer", { projectRef: R, id, clientRequestId, ...more });
  const undo = (caller: typeof laptop, id: string, clientRequestId: string) => call<InboxUndoOutput>(caller, "inbox_undo", { projectRef: R, id, clientRequestId });
  const answers = () => c.page(R, undefined, undefined, 100).messages.filter((m) => m.inbox);
  const later = () => (clock.advance(7000), inbox(hub).due());
  return { ...kit, ann, ben, laptop, phone, bens, c, lead, human, on, items, texts, answer, undo, answers, later };
}

const card = (block: object) => `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", ...block })}\n\`\`\``;

test("a question stays open for whoever has the inbox on, closes as before for a teammate, and the bot is told it is open", async () => {
  const { hub, lead, human, on, texts, c, laptop, bens, call } = setup();
  human("hello");
  lead("Old: closed before the switch?");
  human("something else");
  const before = lead("Open at the switch?");
  await on();
  const asked = lead("[reply:ask] Ship it today?");
  const state = (caller: typeof laptop) => call<{ state: unknown; messages: unknown[] }>(caller, "chat_history", { projectRef: R, waiting: true });
  for (let i = 0; i < 150; i++) (human(`note ${i}`), lead(`[reply:info] fine ${i}`));
  expect(await texts()).toEqual(["Open at the switch?", "Ship it today?"]);
  // Ben, and everything the apps already read, by today's rule.
  expect(await texts(bens)).toEqual([]);
  expect(chatState(hub, R).needsYou).toBe(false);
  expect((await state(bens)).messages).toEqual([]);
  expect(c.questions(R).map((m) => m.messageId)).toEqual([before.messageId, asked.messageId]);
  // A reply to it by anyone, or the bot itself, ends it for all.
  c.add(R, { author: "human", text: "yes", replyTo: { messageId: before.messageId, part: 0 } });
  lead(`[closes ${asked.messageId}] Shipped, it was urgent.`);
  expect(await texts()).toEqual([]);
  expect(c.questions(R)).toEqual([]);
});

test("the list has every question, card, screen and failure for this person, with a job only where it is certain", async () => {
  const { hub, lead, human, on, items, ann, ben, bens, c } = setup();
  await on();
  await on(bens);
  hub.db.conn.run("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (5, 'devbox', 'shop', 'open', ?)", [JSON.stringify({ workstreamId: "W5", projectRef: R, title: "Checkout" })]);
  hub.db.conn.run("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (6, 'devbox', 'other', 'open', ?)", [JSON.stringify({ workstreamId: "W6", projectRef: { ...R, projectId: "other" }, title: "Not ours" })]);
  lead("[reply:ask W5 failed] The payment test broke. Should I roll it back?", ann);
  lead(`Two ways to do it.\n\n${card({ question: "Which one?", options: ["Fast", "Safe"], order: "W6" })}`, ann);
  lead("[reply:ask] For Ben?", ben);
  const request = new Requests(hub.db).create({ projectRef: R, kind: "secret", text: "For the mail service", atMs: 1, workstreamId: "W5", secret: { key: "mail.key", sink: "env:devbox:MAIL" } } as never);
  c.item(R, { kind: "secret_request", requestId: request.requestId, name: "mail.key", text: "For the mail service", sink: "env:devbox:MAIL", state: "open" } as never, ann);
  c.add(R, { author: "system", text: "Needs admin OK: Skip tests.", remembered: { scope: "project", text: "Skip tests.", hold: "waiting" } });
  saveScreen(hub, { sessionId: "B1", projectRef: R, threadId: "t1", purpose: "sign in", state: "live", control: "agent", startedAt: "2026-11-08T12:00:00.000Z", takeoverReason: "Solve the captcha" } as never);
  human("on we go");
  c.activity(R, { kind: "lead", label: "The bot's last turn failed. Send your message again.", tone: "danger", endsWait: true } as never);
  const list = await items();
  const job = { title: "Checkout", workstreamId: "W5" };
  const of = (text: string) => list.find((i) => i.text === text);
  expect(list).toHaveLength(6);
  expect(of("Should I roll it back?")).toMatchObject({ kind: "question", failed: true, job, line: "The payment test broke." });
  expect(of("Which one?")).toMatchObject({ kind: "question", options: ["Fast", "Safe"], line: "Two ways to do it." });
  expect(of("Which one?")).not.toHaveProperty("job");
  expect(of("For the mail service")).toMatchObject({ kind: "card", job, message: { item: { state: "open" } } });
  expect(of("Skip tests.")).toMatchObject({ kind: "card" });
  expect(of("Solve the captcha")).toMatchObject({ kind: "screen", sessionId: "B1" });
  expect(of("The bot's last turn failed. Send your message again.")).toMatchObject({ kind: "failure", failed: true });
  // Ben is no admin and wrote nothing: his own question, and the screen, which waits on anyone.
  expect((await items(bens)).map((i) => i.text).sort()).toEqual(["For Ben?", "Solve the captcha"]);
});

test("an answer reaches the bot once: undone, asked again, from two devices, and over a restart", async () => {
  const { hub, lead, on, items, answer, undo, answers, later, laptop, phone, bens, clock } = setup();
  await on();
  await on(bens);
  const { messageId } = lead("[reply:ask] Ship it?");
  const id = `${messageId}.0`;
  const held = await answer(laptop, id, "r1", { text: "Yes, go" });
  expect(held).toMatchObject({ held: { text: "Yes, go", by: { name: "Ann" } } });
  expect((await items(phone))[0]).toMatchObject({ id, held: { text: "Yes, go" } });
  // The other device undoes it, and gets the words; the undone request sent again stays undone.
  expect(await undo(phone, id, "r1")).toEqual({ text: "Yes, go" });
  expect((await refusal(answer(laptop, id, "r1"))).reason).toBe("answered");
  await later();
  expect(answers()).toHaveLength(0);
  // Two at once: one stands, a retry of it gives the same.
  await answer(laptop, id, "r2", { text: "No" });
  expect((await refusal(answer(phone, id, "r3"))).reason).toBe("answered");
  expect((await refusal(answer(bens, id, "r4"))).reason).toBe("answered");
  expect((await refusal(undo(bens, id, "r2"))).reason).toBe("sent");
  expect(await answer(laptop, id, "r2", { text: "No" })).toMatchObject({ held: { text: "No" } });
  // The server restarts while it is held, then again in the middle of sending.
  clock.advance(7000);
  await new Inbox(hub).start();
  hub.db.conn.run("UPDATE chat_inbox_answers SET state = 'sending', data = ? WHERE request = 'r2'", [JSON.stringify({ text: "No", caller: laptop })]);
  await new Inbox(hub).start();
  await later();
  expect(answers()).toMatchObject([{ text: "No", replyTo: { messageId, part: 0 }, person: { name: "Ann" }, inbox: true }]);
  expect(await answer(laptop, id, "r2", { text: "No" })).toEqual({});
  expect((await refusal(undo(laptop, id, "r2"))).reason).toBe("sent");
  expect(await items()).toEqual([]);
  // An answer in words the question no longer waits for still goes out: the person wrote it.
  const next = lead("[reply:ask] And now?");
  await answer(laptop, `${next.messageId}.0`, "r5", { text: "Go" });
  lead(`[closes ${next.messageId}] Never mind.`);
  await later();
  expect(answers()).toHaveLength(2);
});

test("dismissing a Connect card after a chat reply closes it in Inbox, chat and the bot's questions", async () => {
  const { lead, on, call, laptop, answer, later, items, c } = setup();
  await on();
  const { messageId } = lead(card({ question: "To read your code", connect: "github", repo: "acme/web" }));
  await call(laptop, "chat_send", { projectRef: R, replyTo: { messageId, part: 0 }, text: "Which repo?", clientRequestId: "reply" });
  await answer(laptop, messageId + ".0", "dismiss", { dismiss: true });
  await later();
  expect(await items()).toEqual([]);
  expect(c.byId(messageId)?.parts?.[0]?.dismissed).toBe(true);
  expect(c.questions(R)).toEqual([]);
});

test("every kind can be dismissed, on all devices, a request to take over a browser too", async () => {
  const { hub, lead, human, on, items, answer, later, laptop, phone, c } = setup();
  await on();
  const words = lead("[reply:ask] Ship it?");
  lead(card({ question: "To read your code", connect: "github", repo: "acme/web" }));
  const requests = new Requests(hub.db);
  const secret = requests.create({ projectRef: R, kind: "secret", text: "A key", atMs: 1, secret: { key: "k", sink: "env:devbox:K" } } as never);
  c.item(R, { kind: "secret_request", requestId: secret.requestId, name: "k", text: "A key", sink: "env:devbox:K", state: "open" } as never);
  const run = requests.create({ projectRef: R, kind: "approval", text: "Run it", atMs: 1, gated: { argv: ["ls"], class: "irreversible", reason: "To look", timeoutSec: 60 } } as never);
  c.item(R, { kind: "command_approval", requestId: run.requestId, machineId: "devbox", state: "open", gated: { reason: "To look" } } as never);
  c.add(R, { author: "system", text: "Needs admin OK: Skip tests.", remembered: { scope: "project", text: "Skip tests.", hold: "waiting" } });
  saveScreen(hub, { sessionId: "B1", projectRef: R, threadId: "t1", purpose: "sign in", state: "live", control: "agent", startedAt: "2026-11-08T12:00:00.000Z", takeoverReason: "Solve the captcha" } as never);
  human("hello");
  c.activity(R, { kind: "lead", label: "The turn failed", tone: "danger", endsWait: true } as never);
  const list = await items();
  expect(list.map((i) => i.kind).sort()).toEqual(["card", "card", "card", "card", "failure", "question", "screen"]);
  expect((await refusal(answer(laptop, list.find((i) => i.sessionId)!.id, "w"))).code).toBe("invalid");
  for (const { id } of list) await answer(laptop, id, `d-${id}`, { dismiss: true });
  expect((await items(phone)).every((i) => i.held?.dismiss)).toBe(true);
  await later();
  expect(await items(phone)).toEqual([]);
  expect(c.byId(words.messageId)?.parts).toMatchObject([{ reply: "info", dismissed: true }]);
  expect([requests.get(secret.requestId)?.state, requests.get(run.requestId)?.state]).toEqual(["withdrawn", "denied"]);
  expect(screen(hub, "B1")).toMatchObject({ state: "live", control: "agent" });
  expect(screen(hub, "B1")).not.toHaveProperty("takeoverReason");
  // The next failure is another one.
  c.activity(R, { kind: "lead", label: "The turn failed", tone: "danger", endsWait: true } as never);
  expect((await items()).map((i) => i.kind)).toEqual(["failure"]);
});

test("with it off nothing tells of an inbox, and only the person's own devices hear of their switch", async () => {
  const { hub, call, lead, human, on, items, laptop, phone, bens } = setup();
  lead("[reply:ask] Ship it?");
  human("later");
  expect(await call(laptop, "hub_info")).not.toHaveProperty("inbox");
  expect(await items()).toEqual([]);
  expect(eventsOf(hub, "inbox.changed")).toEqual([]);
  await on();
  await on(phone);
  expect(await call(phone, "hub_info")).toMatchObject({ inbox: true });
  expect(await call(bens, "hub_info")).not.toHaveProperty("inbox");
  const events = eventsOf(hub, "inbox.changed") as unknown as HubEvent[];
  expect(events).toHaveLength(1);
  expect(eventFor(hub, phone, events[0]!)).toBeDefined();
  expect(eventFor(hub, bens, events[0]!)).toBeUndefined();
  await call(phone, "inbox_set", { on: false });
  expect(await call(laptop, "hub_info")).not.toHaveProperty("inbox");
});

test("the bot's overview has all of its open questions, a short line each", async () => {
  const { hub, lead, human, on, c } = setup();
  const digest = () => leads(hub).wakes.digestToSend(R).text;
  for (let i = 0; i < 12; i++) lead(`[reply:ask] Before ${i}?`);
  expect(digest()).toContain("(+2 more: newer ones not shown)");
  expect(digest()).not.toContain("Inbox: on");
  human("Move on");
  await on();
  const ids = Array.from({ length: 40 }, (_, i) => (human("go on"), lead(`[reply:ask] A long story about number ${i} that says a lot first. Shall I go on with number ${i}?`).messageId));
  expect(c.questions(R)).toHaveLength(40);
  const text = digest();
  for (const [i, id] of ids.entries()) expect(text).toContain(`- ${id} Shall I go on with number ${i}?`);
  expect(text).toContain("Inbox: on");
});

test("the question at the end of a bubble", () => {
  const cases: [string, string | undefined][] = [
    ["The build is green. Ship it?", "Ship it?"],
    ["It costs 5 dollars, e.g. Per month. Is it fine? Or not?", "Is it fine? Or not?"],
    ["Two things:\n1. Which color?\n2. Which size?", "1. Which color?\n2. Which size?"],
    ["All done.", undefined],
    ["**Ready to go. Ship it?**", "**Ready to go. Ship it?**"],
  ];
  for (const [text, tail] of cases) expect(questionTail(text)).toBe(tail);
});

test("ordinary chat and the inbox answer the same question only once", async () => {
  const { hub, lead, on, answer, call, laptop, phone, later, c } = setup();
  await on();
  const { messageId } = lead("[reply:ask] Ship?");
  const replyTo = { messageId, part: 0 };
  const chatReply = () => refusal(call(phone, "chat_send", { projectRef: R, replyTo, text: "No", clientRequestId: "B" }));
  await answer(laptop, messageId + ".0", "A");
  expect((await chatReply()).reason).toBe("answered");
  await later();
  expect((await chatReply()).reason).toBe("answered");
  expect(c.page(R, undefined, undefined, 100).messages.filter((m) => m.replyTo)).toMatchObject([{ text: "Yes", replyTo }]);
  // An older server that did not know about the hold already stored a targeted reply.
  const next = lead("[reply:ask] Continue?\n\n[reply:ask] Ship it?");
  await answer(phone, next.messageId + ".0", "C");
  await answer(phone, next.messageId + ".1", "D", { dismiss: true });
  c.add(R, { author: "human", text: "Yes", replyTo: { messageId: next.messageId, part: 1 } });
  c.add(R, { author: "human", text: "No", replyTo: { messageId: next.messageId, part: 0 } });
  const wakes: unknown[] = [];
  leads(hub).wakes.trigger = (_, what) => { wakes.push(what); };
  await later();
  expect(wakes).toEqual([]);
  expect(c.page(R, undefined, undefined, 100).messages.filter((m) => m.replyTo?.messageId === next.messageId)).toMatchObject([{ text: "Yes" }, { text: "No" }]);
  expect(c.byId(next.messageId)?.parts?.[1]?.dismissed).toBeUndefined();
});

test("retries of an old answer and Undo leave the next answer alone", async () => {
  const { lead, on, answer, undo, laptop, phone, items } = setup();
  await on();
  const id = lead("[reply:ask] Ship?").messageId + ".0";
  await answer(laptop, id, "A");
  await undo(phone, id, "A");
  await answer(laptop, id, "B", { text: "No" });
  expect(await undo(phone, id, "A")).toEqual({ text: "Yes" });
  expect((await items(phone))[0]?.held).toMatchObject({ clientRequestId: "B", text: "No" });
  await undo(phone, id, "B");
  expect((await refusal(answer(laptop, id, "A"))).reason).toBe("answered");
});

test("draft files stay private until sent, including after Undo and resubmission on another device", async () => {
  const { lead, on, items, call, answer, undo, later, laptop, phone, bens } = setup();
  await on();
  await on(bens);
  const id = lead("[reply:ask] Ship?").messageId + ".0";
  const { attachmentId } = await call(laptop, "attachment_put", { name: "a.txt", mime: "text/plain", dataB64: btoa("draft") });
  const read = () => call(bens, "attachment_get", { projectRef: R, attachmentId });
  const draft = { text: "Draft", attachments: [attachmentId] };
  await answer(laptop, id, "A", draft);
  await refusal(read());
  expect(Object.keys((await items(bens))[0]!.held!).sort()).toEqual(["by", "until"]);
  expect(await undo(phone, id, "A")).toMatchObject({ attachments: [{ attachmentId }] });
  await refusal(read());
  await refusal(answer(bens, id, "B", draft));
  await answer(phone, id, "C", draft);
  await later();
  expect(await read()).toMatchObject({ dataB64: btoa("draft") });
});

test("all parts that finish streaming after opt-in stay open across unrelated merges and toggles", async () => {
  const { hub, c, clock, on, texts, human, call, laptop, later, answer, bens } = setup();
  const m = c.add(R, { author: "lead", streaming: true, text: "Looking" }).message;
  clock.advance(1000);
  await on();
  clock.advance(1000);
  const asks = ["Ship?", "Merge customer accounts?"];
  c.finish(m, asks.map((q) => "[reply:ask] " + q).join("\n\n"));
  expect(await texts()).toEqual(asks);
  human("Other work");
  const digest = leads(hub).wakes.digestToSend(R).text;
  for (const q of asks) expect(digest).toContain(`- ${m.messageId} ${q}`);
  c.mergeOver(R, 99, "https://github.com/acme/shop/pull/99");
  expect(await texts()).toEqual(asks);
  await call(laptop, "inbox_set", { on: false });
  clock.advance(1000);
  await on();
  expect(await texts()).toEqual(asks);
  await answer(laptop, m.messageId + ".0", "D", { dismiss: true });
  await call(laptop, "inbox_set", { on: false });
  await later();
  expect(c.byId(m.messageId)?.parts?.[0]?.dismissed).toBe(true);
  await call(bens, "chat_send", { projectRef: R, replyTo: { messageId: m.messageId, part: 0 }, text: "> Ship?\n\nWhat about the fix?", clientRequestId: "follow" });
});

test("a merge closes only its own part and a withdrawal still counts while switched off", async () => {
  const { lead, human, c, on, call, laptop, texts } = setup();
  await on();
  const url = "https://github.com/acme/shop/pull/99";
  const others = ["Merge PR #100?", "Merge customer accounts?", `Merge ${url}0?`];
  const m = lead(["Merge PR #99?", ...others].map((q) => "[reply:ask] " + q).join("\n\n"));
  human("Other work");
  c.mergeOver(R, 99, url);
  expect(await texts()).toEqual(others);
  await call(laptop, "inbox_set", { on: false });
  lead(`[closes ${m.messageId}] Never mind.`);
  await on();
  expect(await texts()).toEqual([]);
});

test("a new takeover in the same browser survives the old dismissal", async () => {
  const { hub, clock, on, items, answer, laptop, later } = setup();
  await on();
  const session = { sessionId: "B1", projectRef: R, threadId: "t1", purpose: "website", state: "live", control: "agent", startedAt: new Date(clock.now()).toISOString() };
  const ask = (reason: string) => saveScreen(hub, { ...session, takeoverReason: reason, asked: { at: new Date(clock.now()).toISOString(), reason } } as never);
  ask("Sign in");
  await answer(laptop, (await items())[0]!.id, "A", { dismiss: true });
  clock.advance(1000);
  ask("Solve captcha");
  expect((await items())[0]?.held).toBeUndefined();
  await later();
  expect(await items()).toMatchObject([{ text: "Solve captcha" }]);
});

test("the proposal names who can act on a vault import, even in a teammate's turn", async () => {
  const { hub, c, ann, ben, bens, on, texts } = setup();
  await on();
  await on(bens);
  const card = { proposalId: "VP123", state: "open", scope: "hub", why: "Set up the shop", items: [] } as const;
  const m = c.add(R, { author: "lead", text: "Import?", for: ben, vaultImport: { ...card, items: [] } }).message;
  hub.db.conn.run("INSERT INTO vault_imports (proposal_id, machine_id, project_id, person_id, state, data, created_ms) VALUES (?, 'devbox', 'shop', ?, 'open', ?, 1)", [card.proposalId, ann.personId, JSON.stringify({ ...card, messageId: m.messageId })]);
  expect([await texts(), await texts(bens)]).toEqual([["Set up the shop"], []]);
});
