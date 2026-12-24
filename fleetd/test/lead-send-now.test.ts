// Send Now while the lead works on the person's A: B goes first, and A is never silently dropped. The hub records on B
// which of the person's messages the running turn held unanswered (`interrupted`), tells the lead to say by id what
// becomes of each, keeps each open past any answer with no ids (B's, or a later C's) until a reply names it, and else
// says so once in the chat's activity, without a wake. Nothing is replayed, a Stop is untouched, and A stays its own
// writer's ask.
import { afterEach, expect, test } from "bun:test";
import { chatStop, send } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { registerLeadCalls as registerChatCalls } from "../src/hub/chat/calls.ts";
import { interruptedLeft, interruptedNotice } from "../src/hub/chat/unanswered.ts";
import { executors, uuidFrom } from "../src/hub/executor/index.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { leadOrigin } from "../src/hub/leads/inputs.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { unanswered } from "../src/hub/leads/recap.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { WriteQueue } from "../src/hub/queue/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { ChatMessage, PersonRef } from "../src/shared/contracts.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { nodeTurn } from "./lead-input.ts";

const bot = { machineId: "devbox", projectId: "shop" };
const thread = { machineId: bot.machineId, threadId: "lead" };
const ada = { personId: "ada", name: "Ada" };
const bo = { personId: "bo", name: "Bo" };
let done: (() => void) | undefined;
afterEach(() => done?.());

function setup() {
  let online = true;
  let broken = false;
  const t = testHub();
  done = t.done;
  const { hub } = t;
  store(hub).projectsUpsertMany(bot.machineId, [{ ...store(hub).projectGet(PROJECT)!, ...bot, workspaceRoot: "/srv/shop" }]);
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('ada', 'Ada', 'admin', 1), ('bo', 'Bo', 'admin', 1)");
  registerChatCalls(hub);
  const runs: string[] = [];
  const sent: { text: string; mode: string | undefined }[] = [];
  leadWiring(hub).ports.launch = async (m, input) => {
    runs.push(uuidFrom(`run\n${m}\n${input.clientRequestId}`));
    return thread.threadId;
  };
  hub.area("write_queue", (h) => new WriteQueue(h, {
    isConnected: () => online,
    // Away, the machine never comes back within the test.
    awaitLive: () => (online ? Promise.resolve() : new Promise<void>(() => {})),
    sendWith: async (target, text, id, opts) => {
      if (broken) throw new Error("the session is gone");
      runs.push(sendRunId(target, id));
      sent.push({ text, mode: opts?.mode });
      return {};
    },
  }));
  /** The person writes, with Send Now when `now`; the message as stored, and its run id as dispatch bound it. */
  const say = async (text: string, now = false, who: PersonRef = ada) => {
    await send(hub, { ...caller("operate", true, who), keyId: who.personId }, { projectRef: bot, text, client: "app", clientRequestId: crypto.randomUUID(), ...(now ? { now: true } : {}) });
    const message = recent().find((m) => m.author === "human" && m.text === text)!;
    return { message, run: runs.at(-1)! };
  };
  let call = 0;
  const reply = async (text: string) =>
    leadCalls(hub).answer(bot.machineId, { id: `c${++call}`, callId: crypto.randomUUID(), cwd: "/srv/shop", threadId: thread.threadId, call: { op: "reply", text } });
  /** The lead's final text of a turn, as the mirror lands it. */
  const final = (text: string) => chat(hub).add(bot, { author: "lead", text, source: `lead:${thread.threadId}:m${crypto.randomUUID()}` }).message;
  const recent = () => hub.db.all<{ data: string }>("SELECT data FROM chat_messages WHERE project_id = 'shop' ORDER BY seq DESC").map((r) => JSON.parse(r.data) as ChatMessage);
  const open = () => unanswered(recent());
  const byId = (id: string) => recent().find((m) => m.messageId === id)!;
  const notices = () => events(hub).page(0).events.filter((e) => e.type === "chat.activity").map((e) => (e.data as { label: string }).label);
  /** The lead's turn holds `running` (the node's run list), `queued` still wait for it, and its thread reads working. */
  const busy = (running: string[], queued: string[] = []) => {
    store(hub).threadUpsert({
      thread: { machineId: bot.machineId, threadId: thread.threadId, projectId: bot.projectId, status: "running", model: "claude-opus-5-5", lastProgressAt: new Date(hub.clock.now()).toISOString() } as never,
    });
    nodeTurn(hub, thread, running, queued);
  };
  /** The lead's machine drops off: what's sent now waits in the hub's queue for it. */
  const away = () => {
    online = false;
  };
  /** The lead's turn has ended, and the hub isn't working it: the thread reads idle. */
  const idle = () =>
    store(hub).threadUpsert({
      thread: { machineId: bot.machineId, threadId: thread.threadId, projectId: bot.projectId, status: "idle", model: "claude-opus-5-5", lastProgressAt: new Date(hub.clock.now()).toISOString() } as never,
    });
  /** Sends to the lead's session fail while `on`, as when the session is lost under them. */
  const breakSends = (on: boolean) => {
    broken = on;
  };
  return { hub, clock: t.clock, say, reply, final, open, byId, sent, notices, busy, away, idle, breakSends, recent };
}

test("Send Now while the turn holds A: B carries A, the lead is told, and a reply to B alone leaves A waiting until it is named", async () => {
  const { hub, say, reply, final, open, byId, sent, notices, busy } = setup();
  const a = await say("Research the queue options and give me a recommendation");
  busy([a.run]);
  const b = await say("Quick: what's blocked right now?", true);
  const A = a.message.messageId;
  const B = b.message.messageId;

  expect(byId(B).interrupted).toEqual([A]);
  expect(byId(B).delivery).toBe("now");
  const told = sent.at(-1)!;
  expect(told.mode).toBe("now");
  expect(told.text).toContain(`[${A}] "Research the queue options and give me a recommendation"`);
  expect(told.text).toContain(`open a paragraph with [${A}]`);
  // B's answer opens with B's id too, so a final in the line's shape answers both: an unmarked first paragraph beside a
  // marked one would answer A alone and leave B waiting.
  expect(told.text).toContain(`opening your answer with [${B}]`);
  // Same writer: no note on whose ask it is.
  expect(told.text).not.toContain("'s ask");

  // B's turn: both wait, so unmarked words are refused; A may be named though it entered an earlier turn.
  busy([b.run]);
  expect(await reply("Nothing is blocked.")).toMatchObject({ error: { code: "invalid" } });
  expect(await reply(`[${B}] Nothing is blocked.`)).toMatchObject({ result: { messageId: expect.any(String) } });
  expect([...open()]).toEqual([A]);

  // The final text answers with no ids: B was answered, A still waits.
  final("Nothing else is blocked either.");
  expect([...open()]).toEqual([A]);
  // A reply that names A closes it, and the chat says nothing more.
  final(`[${A}] I'm carrying on with the queue research: managed queue so far, verdict within the hour.`);
  expect(open().size).toBe(0);
  expect(interruptedLeft(hub, bot)).toBe(false);
  expect(notices()).toEqual([]);
});

test("only an acknowledged Stop retires the active request, even before the node reports idle", async () => {
  const { hub, say, open, busy, idle } = setup();
  const first = await say("Run the report");
  busy([first.run]);
  const stop = (clientRequestId: string) => chatStop(hub, caller("operate", true), { projectRef: bot, clientRequestId });
  executors(hub).call = async () => { throw new Error("node offline"); };
  await expect(stop("offline")).rejects.toThrow("Couldn't stop it, it's still working.");
  expect([...open()]).toEqual([first.message.messageId]);
  expect(leadOrigin(hub, bot).kind).toBe("person");
  executors(hub).call = async () => ({ kind: "done" });
  expect((await stop("online")).stopped).toBe(true);
  expect(leadOrigin(hub, bot).kind).toBe("unknown");
  expect(open().size).toBe(0);
  idle();
  const again = await say(first.message.text);
  expect(again.message.messageId).not.toBe(first.message.messageId);
  busy([again.run]);
  await stop("online");
  expect([...open()]).toEqual([again.message.messageId]);
});

test("a Send Now whose answer never names A says so once in the chat, and A is let go durably", async () => {
  const { hub, say, final, open, byId, notices, busy } = setup();
  const a = await say("Research the queue options");
  busy([a.run]);
  const b = await say("What's blocked?", true);
  const A = a.message.messageId;
  busy([b.run]);
  // The turn is still running: nothing to say yet, even with an answer in.
  final("Nothing is blocked.");
  expect([...open()]).toEqual([A]);

  // The turn ends with A unnamed: one line, no wake, and A is no longer held open.
  expect(interruptedLeft(hub, bot)).toBe(true);
  expect(notices()).toEqual([interruptedNotice("Research the queue options", "What's blocked?")]);
  expect(notices()[0]).toBe(
    'No reply has confirmed what became of your message "Research the queue options" after "What\'s blocked?" was sent with Send Now. Some of its work may already have run, so check what was done before asking for it again.',
  );
  expect(byId(b.message.messageId).interrupted).toBeUndefined();
  expect(open().size).toBe(0);
  // Another turn ends later, or the hub restarts: never said twice.
  expect(interruptedLeft(hub, bot)).toBe(false);
  expect(notices()).toHaveLength(1);
});

test("across a restart, a Send Now's pushed-aside A stays open from the stored chat alone", async () => {
  const { hub, say, final, byId, busy } = setup();
  const a = await say("Research the queue options");
  busy([a.run]);
  const b = await say("What's blocked?", true);
  final("Nothing is blocked.");
  // What a session started again reads: the stored rows, no memory of the hub's.
  const stored = hub.db.all<{ data: string }>("SELECT data FROM chat_messages ORDER BY seq DESC").map((r) => JSON.parse(r.data) as ChatMessage);
  expect([...unanswered(stored)]).toEqual([a.message.messageId]);
  expect(byId(b.message.messageId).interrupted).toEqual([a.message.messageId]);
  // B's turn failed before any reply: both wait, as any unanswered messages do.
  const failed = stored.filter((m) => m.author !== "lead");
  expect([...unanswered(failed)]).toEqual([b.message.messageId, a.message.messageId]);
});

test("only messages the model received are pushed aside; one still queued gets its own turn, and plain sends record nothing", async () => {
  const { say, byId, sent, busy } = setup();
  const a = await say("Research the queue options");
  const q = await say("Also check the costs");
  // A is in the turn; the cost question still waits in the node's queue.
  busy([a.run], [q.run]);
  const plain = await say("And the staging bucket, not prod");
  expect(byId(plain.message.messageId).interrupted).toBeUndefined();
  expect(sent.at(-1)!.text).not.toContain("Send Now");
  const b = await say("What's blocked?", true);
  expect(byId(b.message.messageId).interrupted).toEqual([a.message.messageId]);
});

test("a Send Now carrying another person's ask: the order is started by whoever's message the lead names, never the sender by default", async () => {
  const { hub, say, busy } = setup();
  const a = await say("Run the report", false, bo);
  busy([a.run]);
  const b = await say("Which model?", true, ada);
  busy([b.run]);
  const open = (requestedBy?: string) =>
    workstreams(hub).open({ projectRef: bot, text: "Run the report", channel: "lead", by: "lead", clientRequestId: crypto.randomUUID(), ...(requestedBy ? { requestedBy } : {}) });
  // Named: Bo asked, so Bo started it, whatever else the turn took in.
  expect(leads(hub).records.workstreamGet(open(a.message.messageId).workstreamId)!.startedBy).toMatchObject({ personId: "bo" });
  // Unnamed, in a turn holding both people's words: the lead must say whose ask it is.
  expect(() => open()).toThrow("say whose ask");
});
