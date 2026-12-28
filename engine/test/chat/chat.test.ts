// A project's chat and a person's chat list through `/mcp` of two instances: each client's next request goes to the
// other instance, so what one wrote the other reads, and two teams see nothing of each other's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatHistoryOutput, ChatSendOutput, ProjectChatState, ProjectRef } from "fleetd/contracts";
import { EVENT_MESSAGE_MAX } from "fleetd/hub/chat/rules";
import { add, chatStates, mergeOver, page, state, tellState } from "../../src/chat/messages.ts";
import { ensureChat } from "../../src/chat/flow.ts";
import { ports as chatPorts } from "../../src/chat/ports.ts";
import type { Tx } from "../../src/db.ts";
import { append } from "../../src/events.ts";
import type { Instance } from "../../src/instance.ts";
import { digestToSend } from "../../src/leads/lead_wakes.ts";
import { SOURCE_ROWS } from "../../src/leads/ports.ts";
import { instance, key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair, personKey as makePersonKey } from "../harness.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let person: Client;
let reader: Client;
let other: Client;
let p1: { machineId: string; projectId: string };

/** A key of a person of the team, as a paired device has it. */
const personKey = (teamId: string, name: string, personId: string) => makePersonKey(db, teamId, name, personId);

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  const ports = [one.httpPort, two.httpPort];
  person = await mcpClient(ports, "a", await personKey(a, "desk", "P1"));
  await key(db, a, "agent", { role: "operate" });
  reader = await mcpClient(ports, "a", await key(db, a, "reader", { role: "read" }));
  other = await mcpClient(ports, "b", await personKey(b, "desk", "P1"));
  p1 = (await project(db, a, "m1", "p1", "Ship the chat")).projectRef;
  await db.admin`insert into machines (team_id, machine_id, data) values (${a}, 'm1', ${{ machineId: "m1", name: "m1" }}::jsonb)`;
});
afterAll(() => stopCluster(db, one, two));

const send = (client: Client, text: string, crid: string, more: Record<string, unknown> = {}) => client.call<ChatSendOutput & Refused>("chat_send", { projectRef: p1, text, clientRequestId: crid, ...more });
const history = (client: Client, more: Record<string, unknown> = {}) => client.call<ChatHistoryOutput & Refused>("chat_history", { projectRef: p1, ...more });

test("chat pages skip a long run of hidden system lines but keep a project's waiting card", async () => {
  const id = await team(db, "visible");
  const projectRef = { machineId: "m1", projectId: "site" };
  await db.admin`insert into chat_messages (team_id, n, machine_id, project_id, seq, created_ms, data)
    select ${id}, num, 'm1', 'site', num, num, jsonb_build_object('seq', num, 'messageId', 'M' || num,
      'text', 'line', 'author', case when num = 1 then 'human' else 'system' end,
      'remembered', jsonb_build_object('hold', 'waiting', 'scope', case when num = 2 then 'project' else 'user' end))
    from generate_series(1, 2000) num`;
  await db.admin`analyze chat_messages`;
  await one.service.db.transaction(id, async (tx) => {
    const reads = async () => Number((await tx`select seq_tup_read + idx_tup_fetch as rows from pg_stat_xact_user_tables where relname = 'chat_messages'`)[0]?.rows);
    const before = await reads();
    const result = await page(tx, projectRef, undefined, undefined, 1);
    expect(result.messages.map((message) => message.seq)).toEqual([2]);
    expect(result.moreBefore).toBe(true);
    expect(await reads() - before).toBeLessThan(10);
  });
});

test("concurrent messages on both instances are numbered in sequence and stay in their team", async () => {
  const sent = await Promise.all(Array.from({ length: 12 }, (_, i) => send(person, `n${i}`, `burst-${i}`)));
  const seqs = sent.map((s) => s.message.seq).sort((x, y) => x - y);
  expect(seqs).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  expect((await history(other)).messages).toEqual([]);
  expect(((await send(other, "hi", "c1")) as Refused).refused.code).toBe("not_found");
  expect(await db.admin`select 1 from chat_messages where team_id = ${b}`).toHaveLength(0);
});

test("the event of a message too long to carry says whose message it is", async () => {
  const { projectRef } = await project(db, a, "m1", "long");
  await one.service.db.transaction(a, async (tx) => {
    await ensureChat(tx, clock, projectRef);
    for (const text of ["short", "long ".repeat(EVENT_MESSAGE_MAX / 5)]) await add(tx, clock, projectRef, { author: "human", text, person: { personId: "P1", name: "desk" } });
  });
  const told = await db.admin<{ data: Record<string, unknown> }[]>`select data -> 'data' as data from events where team_id = ${a} and type = 'chat.message' and data ->> 'projectId' = 'long' order by seq`;
  expect(told.map((e) => [e.data.message !== undefined, e.data.personId])).toEqual([[true, undefined], [false, "P1"]]);
});

async function askCard(projectId: string, questions = ["How big?"], ask: Record<string, unknown> = { options: ["Lean", "Full"] }) {
  const { projectRef } = await project(db, a, "m1", projectId);
  const { message } = await one.service.db.transaction(a, async (tx) => {
    await ensureChat(tx, clock, projectRef);
    const text = questions.map((question) => `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", question, ...ask })}\n\`\`\``).join("\n\n");
    return add(tx, clock, projectRef, { author: "lead", text }, chatPorts(one.service).attachments);
  });
  const replyTo = { messageId: message.messageId, part: 0 };
  const dismiss = (client: Client) => client.call<Refused | { ok: true }>("chat_ask_dismiss", { projectRef, ...replyTo });
  const wakes = () => db.admin`select data ->> 'line' as line, data ->> 'text' as text from jobs where team_id = ${a} and kind = 'leads.wake'
    and data #>> '{projectRef,projectId}' = ${projectId}`;
  return { projectRef, message, replyTo, dismiss, wakes };
}

test("dismissing an ask clears Needs you and wakes the lead only once across instances", async () => {
  const { projectRef, message, dismiss, wakes } = await askCard("dismiss");
  const batch = () => one.service.db.transaction(a, (tx) => chatStates(tx, clock, [projectRef]));
  expect((await batch())[0]?.needsYou).toBe(true);
  expect(await Promise.all([dismiss(person), dismiss(person)])).toEqual([{ ok: true }, { ok: true }]);
  expect(await dismiss(person)).toEqual({ ok: true });
  const read = await history(reader, { projectRef });
  expect(read.messages).toMatchObject([{ messageId: message.messageId, parts: [{ dismissed: true }] }]);
  expect(read.state.needsYou).toBe(false);
  expect((await batch())[0]?.needsYou).toBe(false);
  expect((await history(reader, { projectRef, waiting: true })).messages).toEqual([]);
  const events = await db.admin<{ type: string }[]>`select type from events where team_id = ${a} and data ->> 'projectId' = ${projectRef.projectId}
    and type in ('chat.message', 'chat.waiting') order by seq`;
  expect(events.map((event) => event.type)).toEqual(["chat.message", "chat.message", "chat.waiting"]);
  expect(await wakes()).toEqual([{ line: "event", text: expect.stringContaining("dismissed without an answer") }]);
});

test("a question the lead takes back closes with the message that says so: card, words, reminder and dot, and the lead isn't woken", async () => {
  const { projectRef, message: card, wakes } = await askCard("taken-back", ["Where does the list live?"]);
  const say = (text: string, nudge?: string) => one.service.db.transaction(a, async (tx) => {
    await ensureChat(tx, clock, projectRef);
    const added = await add(tx, clock, projectRef, { author: "lead", text, ...(nudge ? { nudge } : {}) }, chatPorts(one.service).attachments);
    await tellState(tx, clock, await state(tx, clock, projectRef, false));
    return added.message;
  });
  const digest = async () => (await one.service.db.transaction(a, (tx) => digestToSend(tx, clock, SOURCE_ROWS, projectRef, undefined, true))).text;
  const waits = async () => (await history(reader, { projectRef, waiting: true })).messages.map((m) => m.messageId);
  const words = await say("[reply:ask] Tell me the sender's name", "Say who sent it");
  const other = await say("[reply:ask] Which colour?");
  // The lead's state names each by its id, with the words that close it.
  const told = await digest();
  expect(told).toContain("[closes <its id>]");
  expect(told).toContain(`- ${card.messageId} Where does the list live?`);
  expect(told).toContain(`- ${words.messageId} Tell me the sender's name`);

  const back = await say(`[reply:info] [closes ${card.messageId}] No need to answer where the list lives: I found it.\n\n[closes ${words.messageId}] [reply:info] The name was in the settings.`);
  expect(back.text).toBe("No need to answer where the list lives: I found it.\n\nThe name was in the settings.");
  const read = (await history(reader, { projectRef })).messages;
  expect(read.find((m) => m.messageId === card.messageId)?.parts?.[0]).toMatchObject({ dismissed: true });
  expect(read.find((m) => m.messageId === words.messageId)?.nudge?.cleared).toBe("expired");
  expect(await waits()).toEqual([other.messageId]);
  expect(await digest()).not.toContain("Where does the list live?");

  // One bubble may take a question back and ask another; an id that is no open question closes nothing.
  const again = await say(`[closes ${other.messageId}] [closes m999] [reply:ask] Forget the colour: which size?`);
  expect(await waits()).toEqual([again.messageId]);
  await say(`[closes ${again.messageId}] Medium it is.`);
  expect((await history(reader, { projectRef })).state.needsYou).toBe(false);
  expect(await wakes()).toEqual([]);

  // A reply read into the chat from before it was opened loses the mark too, and closes nothing.
  const fresh = await say("[reply:ask] Which day?");
  const old = await one.service.db.transaction(a, (tx) => add(tx, clock, projectRef, { author: "lead", history: "lead_message", text: `[closes ${fresh.messageId}] Friday.` }));
  expect(old.message.text).toBe("Friday.");
  expect(await waits()).toEqual([fresh.messageId]);
});

test("a Connect card still offered after the person wrote something else can be dismissed, and the lead can take it back", async () => {
  for (const by of ["person", "lead"] as const) {
    const { projectRef, message, dismiss, wakes } = await askCard(`connect-${by}`, ["To mail the report"], { connect: "google" });
    await send(person, "Forget the mail, keep it here", `connect-${by}`, { projectRef });
    if (by === "person") expect(await dismiss(person)).toEqual({ ok: true });
    else {
      // Its state still names the card, so the lead knows what to close.
      expect((await one.service.db.transaction(a, (tx) => digestToSend(tx, clock, SOURCE_ROWS, projectRef, undefined, true))).text).toContain(`- ${message.messageId} `);
      await one.service.db.transaction(a, (tx) => add(tx, clock, projectRef, { author: "lead", text: `[closes ${message.messageId}] It stays here, then.` }, chatPorts(one.service).attachments));
    }
    expect((await history(reader, { projectRef })).messages[0]?.parts?.find((part) => part.block?.kind === "ask")).toMatchObject({ dismissed: true });
    expect(await wakes()).toHaveLength(by === "person" ? 1 : 0);
  }
});

test("a question answered beside a Connect card keeps its answer, and the card is dismissed on its own however old it is", async () => {
  const { projectRef } = await project(db, a, "m1", "connect-beside");
  const card = (ask: Record<string, unknown>) => `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", ...ask })}\n\`\`\``;
  const connect = card({ question: "To send the report", connect: "google" });
  const asks = (question: string) => card({ question, options: ["Yes", "No"] });
  const says = (author: "lead" | "human", text: string, more: Record<string, unknown> = {}) =>
    one.service.db.transaction(a, async (tx) => {
      await ensureChat(tx, clock, projectRef);
      return (await add(tx, clock, projectRef, { author, text, ...more }, chatPorts(one.service).attachments)).message;
    });
  const dismiss = (messageId: string, part: number) => person.call<Refused | { ok: true }>("chat_ask_dismiss", { projectRef, messageId, part });
  const dismissed = async (messageId: string) => {
    const [row] = await db.admin<{ parts: { dismissed?: true }[] }[]>`select data -> 'parts' as parts from chat_messages where team_id = ${a} and project_id = 'connect-beside' and data ->> 'messageId' = ${messageId}`;
    return row?.parts.map((p) => p.dismissed === true);
  };

  // Answered with no reply target: only the Connect card is still open.
  const both = await says("lead", `${asks("Merge weekly?")}\n\n${connect}`);
  await says("human", "Weekly, I'll send it myself");
  const digest = (await one.service.db.transaction(a, (tx) => digestToSend(tx, clock, SOURCE_ROWS, projectRef, undefined, true))).text;
  expect(digest).toContain(`- ${both.messageId} To send the report`);
  await dismiss(both.messageId, 0);
  await one.service.db.transaction(a, (tx) => mergeOver(tx, clock, projectRef, 7, "https://github.com/acme/shop/pull/7"));
  expect(await dismissed(both.messageId)).toEqual([false, false]);
  await says("lead", `[closes ${both.messageId}] No need to connect Google.`);
  expect(await dismissed(both.messageId)).toEqual([false, true]);

  // The Connect card answered in words, its sibling still waiting.
  const beside = await says("lead", `${connect}\n\n${asks("On Monday?")}`);
  await says("human", "I'll mail it myself", { replyTo: { messageId: beside.messageId, part: 0 } });
  await dismiss(beside.messageId, 0);
  expect(await dismissed(beside.messageId)).toEqual([true, false]);

  const old = await says("lead", connect);
  for (let i = 0; i < 50; i++) {
    await says("human", `More ${i}`);
    await says("lead", `Done ${i}`);
  }
  await dismiss(old.messageId, 0);
  expect(await dismissed(old.messageId)).toEqual([true]);
}, 30_000);

test("an operating agent cannot dismiss an ask, and a typed reply makes dismissal stale", async () => {
  const { projectRef, message, replyTo, dismiss, wakes } = await askCard("dismiss-stale");
  const agent = await mcpClient([one.httpPort], "a", await key(db, a, "agent-dismiss", { role: "operate" }));
  expect(await dismiss(agent)).toMatchObject({ refused: { code: "forbidden" } });
  await send(person, "Somewhere in between", "typed-choice", { projectRef, replyTo });
  expect((await history(reader, { projectRef })).state.needsYou).toBe(false);
  expect(await dismiss(person)).toEqual({ ok: true });
  expect((await history(reader, { projectRef })).messages[0]).toEqual(message);
  expect(await wakes()).toHaveLength(0);
});

test("a question in the lead's own words is dismissed where it is shown, and a chat's questions all at once, never an approval", async () => {
  const { projectRef } = await project(db, a, "m1", "dismiss-words");
  const says = (text: string, more: Record<string, unknown> = {}) => one.service.db.transaction(a, async (tx) => {
    await ensureChat(tx, clock, projectRef);
    return (await add(tx, clock, projectRef, { author: "lead", text, ...more }, chatPorts(one.service).attachments)).message;
  });
  const wakes = async () => (await db.admin<{ text: string }[]>`select data ->> 'text' as text from jobs where team_id = ${a} and kind = 'leads.wake'
    and data #>> '{projectRef,projectId}' = 'dismiss-words' order by due_at`).map((w) => w.text);
  const dismiss = (what: Record<string, unknown>) => person.call<Refused | { ok: true }>("chat_ask_dismiss", { projectRef, ...what });
  const light = async () => (await history(reader, { projectRef })).state.needsYou;
  const card = (question: string) => `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", question, options: ["Yes", "No"] })}\n\`\`\``;
  await says("Hello.");

  const words = await says("The draft is ready.\n\n[reply:ask] Which day suits you?");
  expect(await light()).toBe(true);
  expect(await dismiss({ messageId: words.messageId, part: 1 })).toEqual({ ok: true });
  expect(await dismiss({ messageId: words.messageId, part: 1 })).toEqual({ ok: true });
  expect(await light()).toBe(false);
  expect((await history(reader, { projectRef })).messages.at(-1)?.parts?.[1]).toMatchObject({ reply: "info" });
  expect(await wakes()).toEqual([expect.stringContaining("Which day suits you?")]);

  const first = await says("Who signs it?");
  await says(card("Ship today?"));
  const forBo = await says("Bo, is the price right?", { for: { personId: "P9", name: "Bo" } });
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'P9', 'Bo', 'member', 1) on conflict do nothing`;
  const later = await says("And the colour?");
  expect(await dismiss({ through: later.seq - 1 })).toEqual({ ok: true });
  expect((await history(reader, { projectRef, waiting: true })).messages.map((m) => m.messageId)).toEqual([forBo.messageId, later.messageId]);
  const told = await wakes();
  expect(told).toHaveLength(2);
  expect(told[1]).toContain("Who signs it?");
  expect(told[1]).toContain("Ship today?");
  expect(told[1]).not.toContain("price");
  expect(await dismiss({ through: later.seq })).toEqual({ ok: true });
  // The other person's question isn't this one's to clear, and lights no dot of theirs.
  expect(await dismiss({ through: later.seq })).toEqual({ ok: true });
  expect((await history(reader, { projectRef })).state.needsYouFor).toEqual(["P9"]);

  await says("Shall I go on?", { item: { kind: "command_approval", requestId: "Q77", machineId: "m1", state: "open", gated: { argv: ["deploy"], class: "irreversible", timeoutSec: 60, reason: "Deploy" } }, for: { personId: "P1", name: "desk" } });
  expect(await dismiss({ through: 99 })).toMatchObject({ refused: { code: "invalid", message: expect.stringContaining("Open the chat") } });
  expect(await light()).toBe(true);
  expect(await dismiss({})).toMatchObject({ refused: { code: "invalid" } });
  expect(await dismiss({ messageId: first.messageId, through: 9 })).toMatchObject({ refused: { code: "invalid" } });
  expect(await dismiss({ messageId: first.messageId, part: 4 })).toMatchObject({ refused: { code: "invalid" } });
  expect(await wakes()).toHaveLength(3);
});

test("a Connect card dismissed on several devices at once is dismissed once, and the lead hears it once", async () => {
  const { projectRef } = await project(db, a, "m1", "dismiss-race");
  const text = `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", question: "To mail the report", connect: "google" })}\n\`\`\``;
  const { message } = await one.service.db.transaction(a, async (tx) => {
    await ensureChat(tx, clock, projectRef);
    return add(tx, clock, projectRef, { author: "lead", text }, chatPorts(one.service).attachments);
  });
  const said = async () => (await db.admin`select 1 from events where team_id = ${a} and type = 'chat.message' and data ->> 'projectId' = 'dismiss-race'`).length;
  const before = await said();
  const dismiss = () => person.call<Refused | { ok: true }>("chat_ask_dismiss", { projectRef, messageId: message.messageId, part: 0 });
  // The chat is held until every request has read the message and waits for it.
  let all: Promise<unknown[]> | undefined;
  await db.admin.begin(async (tx) => {
    await tx`select 1 from chat_projects where team_id = ${a} and machine_id = 'm1' and project_id = 'dismiss-race' for update`;
    all = Promise.all([dismiss(), dismiss(), dismiss(), dismiss()]);
    await Bun.sleep(300);
  });
  expect(await all).toEqual([{ ok: true }, { ok: true }, { ok: true }, { ok: true }]);
  expect(await said()).toBe(before + 1);
  expect(await db.admin`select 1 from jobs where team_id = ${a} and kind = 'leads.wake' and data #>> '{projectRef,projectId}' = 'dismiss-race'`).toHaveLength(1);
});

// Guard against deadlocks when one request holds the chat (its row, or its state's) and then writes its event
// (locking the team's events counter until commit), while a stream writes an event first and then holds the chat:
// every writer of a chat takes the counter first.
for (const [what, write] of [
  ["telling its state", (tx: Tx, r: ProjectRef, working: boolean) => tellState(tx, clock, { projectRef: r, needsYou: false, leadWorking: working, lastSeq: 0 } as ProjectChatState)],
  ["holding the chat", async (tx: Tx, r: ProjectRef, working: boolean) => {
    await ensureChat(tx, clock, r);
    await append(tx, clock, { at: new Date(now).toISOString(), type: "project.settings", ...r, summary: working ? "working" : "idle" });
  }],
] as const) {
  test(`${what} takes the team's events counter before the chat, so it never deadlocks with a transaction that wrote an event first`, async () => {
    const r = (await project(db, a, "m1", `p-${what.split(" ")[0]}`, "Lock order")).projectRef;
    // The request's event, waiting on the counter the stream's transaction holds.
    const waiting = async () =>
      (await db.admin`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
        and (starts_with(query, 'insert into events') or starts_with(query, 'insert into counters'))`).length > 0;
    let request: Promise<void> | undefined;
    await one.service.db.transaction(a, async (tx) => {
      await append(tx, clock, { at: new Date(now).toISOString(), type: "project.settings", ...r, summary: "an event first" });
      request = two.service.db.transaction(a, (t) => write(t, r, true));
      for (let i = 0; !(await waiting()); i++) {
        if (i === 500) throw new Error("the request never waited on the transaction");
        await Bun.sleep(10);
      }
      await write(tx, r, false);
    });
    await request;
    const told = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events
      where team_id = ${a} and data ->> 'projectId' = ${r.projectId} and type in ('project.settings', 'chat.waiting') order by seq`;
    expect(told.map((e) => e.summary)).toEqual(["an event first", ...(what === "holding the chat" ? ["idle", "working"] : ["The lead is idle", "The lead is working"])]);
  });
}
