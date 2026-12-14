// The lead's `reply`: an answer posted mid-turn, while unrelated work goes on. It answers only the person's messages
// that entered the running turn (the node's run list and dispatch's bindings, never the text) and that no lead
// message answers yet (recap's `unanswered`), and always names them, so a newer message stays waiting.
import { afterEach, expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { failedHeld, mirror, reachOf, send } from "../src/hub/chat/flow.ts";
import { replySource, type ThreadMessage } from "../src/hub/chat/history.ts";
import { chat } from "../src/hub/chat/index.ts";
import { dueAskOf, unanswered as checkUnanswered } from "../src/hub/chat/unanswered.ts";
import { registerLeadCalls as registerChatCalls } from "../src/hub/chat/calls.ts";
import { register as registerChat } from "../src/hub/chat/tools.ts";
import { executors, uuidFrom } from "../src/hub/executor/index.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { bindInput } from "../src/hub/leads/inputs.ts";
import { leads } from "../src/hub/leads/index.ts";
import { LeadWakes } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { unanswered } from "../src/hub/leads/recap.ts";
import { WriteQueue } from "../src/hub/queue/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { ChatHistoryOutput, ChatMessage } from "../src/shared/contracts.ts";
import type { RunInfo } from "../src/shared/sessions.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { nodeRuns, nodeTurn } from "./lead-input.ts";

const bot = { machineId: "devbox", projectId: "shop" };
const thread = { machineId: bot.machineId, threadId: "lead" };
const ada = { personId: "ada", name: "Ada" };
let done: (() => void) | undefined;
afterEach(() => done?.());

function setup() {
  const t = testHub();
  done = t.done;
  const { hub } = t;
  store(hub).projectsUpsertMany(bot.machineId, [{ ...store(hub).projectGet(PROJECT)!, ...bot, workspaceRoot: "/srv/shop" }]);
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('ada', 'Ada', 'admin', 1)");
  registerChatCalls(hub);
  const runs: string[] = [];
  leadWiring(hub).ports.launch = async (m, input) => {
    runs.push(uuidFrom(`run\n${m}\n${input.clientRequestId}`));
    return thread.threadId;
  };
  hub.area("write_queue", (h) => new WriteQueue(h, {
    isConnected: () => true,
    awaitLive: async () => {},
    sendWith: async (target, _text, id) => {
      runs.push(sendRunId(target, id));
      return {};
    },
  }));
  /** The person writes; the message's run id, as dispatch bound it. */
  const say = async (text: string) => {
    const { message } = await send(hub, { ...caller("operate", true, ada), keyId: ada.personId }, { projectRef: bot, text, client: "app", clientRequestId: crypto.randomUUID() });
    return { message, run: runs.at(-1)! };
  };
  let call = 0;
  /** The lead's `reply` through the hub's lead-call door, decoded against its contract. */
  const reply = async (text: string, from: string = thread.threadId) =>
    leadCalls(hub).answer(bot.machineId, { id: `c${++call}`, callId: crypto.randomUUID(), cwd: "/srv/shop", threadId: from, call: { op: "reply", text } });
  const open = () => unanswered(recent());
  const recent = () => hub.db.all<{ data: string }>("SELECT data FROM chat_messages WHERE project_id = 'shop' ORDER BY seq DESC").map((r) => JSON.parse(r.data) as ChatMessage);
  const leadBubbles = () => recent().filter((m) => m.author === "lead").reverse();
  const finish = async (joined: string[], text: string) => {
    const runs = turnRuns(joined, "completed");
    nodeRuns(hub, thread, "gpt-6.3-astra", runs);
    const messages: ThreadMessage[] = [{ id: "last", runId: joined.at(-1)!, role: "assistant", text, createdAt: new Date(t.clock.now()).toISOString() }];
    Object.assign(executors(hub).views, { runs: async () => runs, messages: async () => messages });
    await mirror(hub, bot, thread);
    await mirror(hub, bot, thread);
  };
  return { hub, say, reply, open, leadBubbles, finish, clock: t.clock };
}

function turnRuns(joined: string[], status: "running" | "completed"): RunInfo[] {
  return joined.map((id, i) => ({
    id,
    ordinal: i + 1,
    status: i === joined.length - 1 ? status : "interrupted",
    ...(i < joined.length - 1 ? { supersededBy: joined[i + 1] } : {}),
  }));
}

/** A Codex turn: each earlier run joined the next by a steer at a model step; `queued` wait for the next step. */
function steered(hub: Parameters<typeof nodeRuns>[0], joined: string[], queued: string[] = []) {
  const runs = turnRuns(joined, "running");
  queued.forEach((id, i) => runs.push({ id, ordinal: joined.length + i + 1, status: "queued" }));
  nodeRuns(hub, thread, "gpt-6.3-astra", runs);
}

async function reopen(hub: ReturnType<typeof setup>["hub"]) {
  const tools = new Registry();
  registerChat(tools);
  const reopened = await tools.call(hub, caller("read", true, ada), "chat_history", { projectRef: bot });
  if ("error" in reopened) throw reopened.error;
  return reopened.output as ChatHistoryOutput;
}

test("rapid A and B: a reply for A alone leaves B waiting, and B gets its own reply mid-turn", async () => {
  const { hub, say, reply, open, leadBubbles } = setup();
  const a = await say("Which queue should we use? Give me a recommendation");
  const b = await say("What's blocked? And use the staging bucket, not prod");
  steered(hub, [a.run, b.run]);

  // Two wait: unmarked words would answer both, so the lead names which.
  expect(await reply("Go with the managed queue.")).toMatchObject({ error: { code: "invalid" } });
  expect(leadBubbles()).toHaveLength(0);
  const first = await reply(`[${a.message.messageId}] Go with the managed queue: fewer moving parts, and retries come free.`);
  expect(first).toMatchObject({ result: { op: "reply", messageId: expect.any(String) } });
  expect(leadBubbles().map((m) => m.addressed)).toEqual([[a.message.messageId]]);
  expect([...open()]).toEqual([b.message.messageId]);
  expect(chat(hub).answered(bot, b.message)).toBe(false);

  const second = await reply(`[${b.message.messageId}] Nothing is blocked. Switched the export to the staging bucket.`);
  expect(second).toMatchObject({ result: { messageId: expect.any(String) } });
  expect(open().size).toBe(0);
  expect(chat(hub).answered(bot, b.message)).toBe(true);
  // Nothing left to answer: a progress note has nowhere to go.
  expect(await reply("Still working on the export.")).toMatchObject({ error: { code: "invalid", reason: "not_waiting" } });
  expect(leadBubbles()).toHaveLength(2);
});

test("a message still queued for the model is never claimed, by name or by default", async () => {
  const { hub, say, reply, open, leadBubbles } = setup();
  const a = await say("Recommendation on the queue?");
  const b = await say("Also, what's blocked?");
  steered(hub, [a.run], [b.run]);

  // Named while it hasn't reached the model: refused, and nothing posts.
  expect(await reply(`[${b.message.messageId}] Nothing.`)).toMatchObject({ error: { reason: "not_waiting" } });
  // With no ids the reply answers what entered the turn, which is A alone, even though B is the person's latest.
  expect(await reply("Managed queue, for the retries.")).toMatchObject({ result: { messageId: expect.any(String) } });
  const [posted] = leadBubbles();
  expect(posted!.addressed).toEqual([a.message.messageId]);
  expect(posted!.text).toBe("Managed queue, for the retries.");
  expect(posted!.answers).toMatchObject({ messageId: a.message.messageId });
  expect([...open()]).toEqual([b.message.messageId]);

  // B joins at the next model step: now it can be answered.
  steered(hub, [a.run, b.run]);
  expect(await reply("Nothing is blocked.")).toMatchObject({ result: { messageId: expect.any(String) } });
  expect(leadBubbles().at(-1)!.addressed).toEqual([b.message.messageId]);
  expect(open().size).toBe(0);
});

test("a later paragraph never names a message still queued for the model: every bubble's ids are checked", async () => {
  const { hub, say, reply, open, leadBubbles } = setup();
  const a = await say("Which model?");
  const b = await say("Sign-in broken?");
  steered(hub, [a.run], [b.run]);
  const A = a.message.messageId;
  const B = b.message.messageId;

  // B hasn't reached the model: naming it in a second paragraph is refused like naming it first, marked or not.
  expect(await reply(`[${A}] Astra.\n\n[${B}] The build finished.`)).toMatchObject({ error: { reason: "not_waiting" } });
  expect(await reply(`Astra.\n\n[${B}] The build finished.`)).toMatchObject({ error: { reason: "not_waiting" } });
  expect(leadBubbles()).toHaveLength(0);
  expect([...open()].sort()).toEqual([A, B].sort());

  // Once B is in the turn, one reply may name both, a paragraph each, and is keyed on both.
  steered(hub, [a.run, b.run]);
  expect(await reply(`[${A}] Astra.\n\n[${B}] Sign-in works again.`)).toMatchObject({ result: { messageId: expect.any(String) } });
  expect(leadBubbles().map((m) => m.addressed)).toEqual([[A, B]]);
  expect(open().size).toBe(0);
});

test("the same unmarked words again after C arrived are neither posted for C nor read as posted: the lead names which", async () => {
  const { hub, say, reply, open, leadBubbles } = setup();
  const a = await say("Recommendation on the queue?");
  steered(hub, [a.run]);
  const first = (await reply("Managed queue.")) as unknown as { result: { messageId: string } };
  const c = await say("Actually, what does it cost?");
  steered(hub, [a.run, c.run]);
  // A second call with the same words is a retry of A's answer or C's answer: the lead is asked, nothing posts.
  const C = c.message.messageId;
  expect(await reply("Managed queue.")).toMatchObject({ error: { code: "invalid" } });
  expect(leadBubbles()).toHaveLength(1);
  expect(leadBubbles()[0]!.addressed).toEqual([a.message.messageId]);
  expect([...open()]).toEqual([C]);
  expect(chat(hub).answered(bot, c.message)).toBe(false);
  // Named, the same words answer C as a reply of their own; called again with nothing waiting, they are that bubble.
  const forC = (await reply(`[${C}] Managed queue.`)) as unknown as { result: { messageId: string } };
  expect(forC.result.messageId).not.toBe(first.result.messageId);
  expect(open().size).toBe(0);
  expect(((await reply("Managed queue.")) as unknown as { result: { messageId: string } }).result.messageId).toBe(forC.result.messageId);
  expect(leadBubbles()).toHaveLength(2);
});

test("an unmarked reply to the one waiting message is keyed on it: the same words for B after A's are never A's bubble", async () => {
  const { hub, say, reply, open, leadBubbles } = setup();
  const a = await say("Keep the nightly export?");
  steered(hub, [a.run]);
  await reply("Yes.");
  expect(chat(hub).answered(bot, a.message)).toBe(true);
  // A's answer named A first, so the same words for B, B alone waiting, post as B's.
  const b = await say("And keep the weekly digest?");
  steered(hub, [a.run, b.run]);
  const B = b.message.messageId;
  // Unmarked, the same words could be A's again: refused rather than told "Posted" with nothing for B.
  expect(await reply("Yes.")).toMatchObject({ error: { code: "invalid" } });
  expect([...open()]).toEqual([B]);
  expect(await reply(`[${B}] Yes.`)).toMatchObject({ result: { messageId: expect.any(String) } });
  expect(leadBubbles().map((m) => m.addressed)).toEqual([[a.message.messageId], [B]]);
  expect(open().size).toBe(0);
});

test("an unrelated wake has nothing to reply to, and only the current lead session replies", async () => {
  const { hub, say, reply, leadBubbles } = setup();
  const a = await say("Recommendation?");
  // A turn an agent's result started: no person's message entered it.
  const wake = crypto.randomUUID();
  bindInput(hub, bot, thread, wake, { kind: "background" });
  nodeTurn(hub, thread, [wake]);
  expect(await reply("Managed queue.")).toMatchObject({ error: { reason: "not_waiting" } });
  // No turn running at all.
  nodeRuns(hub, thread, "gpt-6.3-astra", [{ id: a.run, ordinal: 1, status: "completed" }]);
  expect(await reply("Managed queue.")).toMatchObject({ error: { reason: "not_waiting" } });
  // Another session of the bot's (a person's own thread, a retired lead) never speaks as the lead.
  steered(hub, [a.run]);
  expect(await reply("Managed queue.", "another-thread")).toMatchObject({ error: { code: "forbidden" } });
  expect(leadBubbles()).toHaveLength(0);
  expect(await reply("(quiet)")).toMatchObject({ error: { code: "invalid" } });
  expect(await reply("Managed queue.")).toMatchObject({ result: { messageId: expect.any(String) } });
});

test("a quiet finish after a reply for A alone still leaves B for the unanswered check; after both it is silence", async () => {
  const { hub, say, reply } = setup();
  const a = await say("Recommendation?");
  const b = await say("What's blocked?");
  steered(hub, [a.run, b.run]);
  await reply(`[${a.message.messageId}] Managed queue.`);
  // The turn ends `(quiet)`: what unanswered.ts reads at its end.
  expect(chat(hub).lastHuman(bot)?.messageId).toBe(b.message.messageId);
  expect(chat(hub).answered(bot, b.message)).toBe(false);
  await reply(`[${b.message.messageId}] Nothing is blocked.`);
  expect(chat(hub).answered(bot, b.message)).toBe(true);
});

test("a busy reply's two info bubbles appear once without a false wait when the final drops both markers", async () => {
  const { hub, say, reply, leadBubbles, finish } = setup();
  const { message, run } = await say("What does the dashboard answer?");
  steered(hub, [run]);
  const text = "The dashboard is ready.\n\nIt answers: What slows us down?";
  const posted = await reply("[reply:info] The dashboard is ready.\n\n[reply:info] It answers: What slows us down?");
  const original = leadBubbles()[0]!;
  expect(posted).toMatchObject({ result: { messageId: original.messageId } });
  expect(original).toMatchObject({ text, addressed: [message.messageId], parts: [{ reply: "info" }, { reply: "info" }] });
  await finish([run], text);
  const { messages, state } = await reopen(hub);
  expect({ ids: messages.map((entry) => entry.messageId), waiting: state.needsYou }).toEqual({ ids: [message.messageId, original.messageId], waiting: false });
  expect(messages[1]).toMatchObject({ text, parts: [{ reply: "info" }, { reply: "info" }] });
});

test.each([
  ["unmarked", "Use the managed queue.", "Staging is waiting on the schema change.", false],
  ["for the first question", "Both are blocked.", "The queue needs approval.", true],
])("reversing a joint reply's opening IDs keeps one answer with a later paragraph %s", async (_kind, start, end, repeatFirst) => {
  const { hub, say, reply, finish } = setup();
  const first = await say("Which queue should we use?");
  const second = await say("What is blocking staging?");
  const queued = await say("Is production ready?");
  const runs = [first.run, second.run];
  steered(hub, runs, [queued.run]);
  const from = first.message.messageId;
  const to = second.message.messageId;
  const text = `${start}\n\n${repeatFirst ? `[${from}] ` : ""}${end}`;
  const posted = await reply(`[${from}] [${to}] ${text}`);
  await finish(runs, `[${to}] [${from}] ${text}`);
  const { messages } = await reopen(hub);
  const answers = messages.filter((entry) => entry.author === "lead");
  expect(answers.map((entry) => entry.addressed)).toEqual([[from, to]]);
  expect(posted).toMatchObject({ result: { messageId: answers[0]!.messageId } });
  expect(answers[0]?.text).toBe(`${start}\n\n${end}`);
  expect(answers[0]?.parts?.map((part) => part.answers?.messageId)).toEqual([from, repeatFirst ? from : undefined]);
  expect([...unanswered(messages.toReversed())]).toEqual([queued.message.messageId]);
});

test.each([
  ["explicit ask", "[reply:info] What slows us down?", "[reply:ask] What slows us down?"],
  ["correction", "[reply:info] Build passed.", "Build failed."],
  ["literal marker", "Use [reply:info] here.", "Use here."],
  ["fenced marker", "```\n[reply:info] Example\n```", "```\nExample\n```"],
])("a final with a changed %s still posts after a busy reply", async (kind, posted, final) => {
  const { hub, say, reply, leadBubbles, finish } = setup();
  const { run } = await say("Progress?");
  steered(hub, [run]);
  await reply(`[reply:info] Update.\n\n${posted}`);
  await finish([run], `Update.\n\n${final}`);
  expect(leadBubbles()).toHaveLength(2);
  expect(chat(hub).state(bot, false).needsYou).toBe(kind === "explicit ask");
});

test("the same visible paragraphs reassigned to different questions are not an echo", async () => {
  const { hub, say, reply, leadBubbles, finish } = setup();
  const first = await say("Import?");
  const second = await say("Export?");
  const runs = [first.run, second.run];
  steered(hub, runs);
  const from = first.message.messageId;
  const to = second.message.messageId;
  await reply(`[${from}] [reply:info] Ready.\n\n[${to}] [reply:info] Pending.`);
  await finish(runs, `[${to}] Ready.\n\n[${from}] Pending.`);
  expect(leadBubbles().map((entry) => entry.addressed)).toEqual([[from, to], [to, from]]);
});

test("a joint opening that adds the later paragraph's recipient still posts as a correction", async () => {
  const { hub, say, reply, leadBubbles, finish } = setup();
  const first = await say("Import?");
  const second = await say("Export?");
  const queued = await say("Deploy?");
  const runs = [first.run, second.run];
  steered(hub, runs, [queued.run]);
  const from = first.message.messageId;
  const to = second.message.messageId;
  const text = `Ready.\n\n[${to}] Needs a new key.`;
  await reply(`[${from}] ${text}`);
  await finish(runs, `[${to}] [${from}] ${text}`);
  expect(leadBubbles().map((entry) => entry.parts?.[0]?.answers?.messageId)).toEqual([from, to]);
});

test("repeating the sole addressed ID on a later paragraph does not duplicate a busy reply", async () => {
  const { hub, say, reply, leadBubbles, finish, open } = setup();
  const first = await say("Is the import ready?");
  const second = await say("Check the export too.");
  const runs = [first.run, second.run];
  const id = first.message.messageId;
  steered(hub, runs);
  await reply(`[${id}] [reply:info] Import passed.\n\n[reply:info] All rows imported.`);
  await finish(runs, `[${id}] [reply:info] Import passed.\n\n[${id}] [reply:info] All rows imported.`);
  expect(leadBubbles().map((entry) => entry.addressed)).toEqual([[id]]);
  expect([...open()]).toEqual([second.message.messageId]);
});

test("a shared opening does not hide a correction to which question each later paragraph answers", async () => {
  const { hub, say, reply, leadBubbles, finish } = setup();
  const first = await say("Import?");
  const second = await say("Export?");
  const runs = [first.run, second.run];
  steered(hub, runs);
  const from = first.message.messageId;
  const to = second.message.messageId;
  const status = (ready: string, pending: string) =>
    `[${from}] [${to}] [reply:info] Status.\n\n[${ready}] [reply:info] Ready.\n\n[${pending}] [reply:info] Pending.`;
  await reply(status(from, to));
  await finish(runs, status(to, from));
  expect(leadBubbles().map((entry) => entry.parts?.map((part) => part.answers?.messageId))).toEqual([
    [from, from, undefined],
    [from, undefined, from],
  ]);
});

test("an explicit ask repeating a question already waiting for an answer posts only once", async () => {
  const { hub, say, reply, leadBubbles, finish } = setup();
  const first = await say("Check the import.");
  const second = await say("Can I deploy?");
  const runs = [first.run, second.run];
  steered(hub, runs);
  const start = `[${second.message.messageId}] [reply:info] Build passed.\n\n`;
  await reply(`${start}Which environment?`);
  expect(chat(hub).state(bot, false).needsYou).toBe(true);
  await finish(runs, `${start}[reply:ask] Which environment?`);
  expect(leadBubbles()).toHaveLength(1);
  expect(chat(hub).state(bot, false).needsYou).toBe(true);
});

test("the turn's final text that repeats its reply posts nothing more; new words still post, and a nudge stays for them", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  c.add(PROJECT, { author: "human", text: "Recommendation?", person: ada });
  const posted = c.add(PROJECT, { author: "lead", text: "Managed queue, for the retries.", source: replySource("lead-1", "run-1", "Managed queue, for the retries.") }).message;
  c.nudgeOnLanding("lead:lead-1:", "the queue pick");
  expect(posted.nudge).toBeUndefined();
  const later = (ms: number) => new Date(clock.now() + ms).toISOString();
  const messages: ThreadMessage[] = [
    { id: "m9", runId: "run-1", role: "assistant", text: "Managed queue, for the retries.\n", createdAt: later(1_000) },
    { id: "m10", runId: "run-2", role: "assistant", text: "The staging bucket is set too.", createdAt: later(2_000) },
  ];
  Object.assign(executors(hub).views, {
    messages: async () => messages,
    runs: async () => messages.flatMap((m) => (m.runId ? [{ id: m.runId, status: "completed" }] : [])),
  });
  const land = () => mirror(hub, PROJECT, { machineId: PROJECT.machineId, threadId: "lead-1" });
  await land();
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
  const fresh = c.bySource(PROJECT, "lead:lead-1:m10");
  expect(fresh?.text).toBe("The staging bucket is set too.");
  expect(fresh?.nudge?.reason).toBe("the queue pick");
  // A later turn never brings the skipped repeat back.
  await land();
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
});

test("the same words for two waiting messages are two replies, and each message is answered", async () => {
  const { hub, say, reply, open, leadBubbles } = setup();
  const a = await say("Shall we keep the nightly export?");
  const b = await say("And keep the weekly digest?");
  steered(hub, [a.run, b.run]);
  const first = (await reply(`[${a.message.messageId}] Yes.`)) as unknown as { result: { messageId: string } };
  const second = (await reply(`[${b.message.messageId}] Yes.`)) as unknown as { result: { messageId: string } };
  expect(second.result.messageId).not.toBe(first.result.messageId);
  expect(leadBubbles().map((m) => m.addressed)).toEqual([[a.message.messageId], [b.message.messageId]]);
  expect(open().size).toBe(0);
  // A retry of either is still that same bubble.
  expect(((await reply(`[${b.message.messageId}] Yes.`)) as unknown as { result: { messageId: string } }).result.messageId).toBe(second.result.messageId);
  expect(leadBubbles()).toHaveLength(2);
});

test("after the person writes again, a final text in the reply's words answers them and posts", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const start = clock.now();
  c.add(PROJECT, { author: "human", text: "Keep the nightly export?", person: ada });
  c.add(PROJECT, { author: "lead", text: "Yes.", source: replySource("lead-1", "run-1", "Yes.") });
  const at = (ms: number) => new Date(start + ms).toISOString();
  // The reply's turn ends (quiet); later the person asks something new.
  const messages: ThreadMessage[] = [{ id: "m9", runId: "run-1", role: "assistant", text: "(quiet)", createdAt: at(1_000) }];
  Object.assign(executors(hub).views, {
    messages: async () => messages,
    runs: async () => messages.flatMap((m) => (m.runId ? [{ id: m.runId, status: "completed" }] : [])),
  });
  const land = () => mirror(hub, PROJECT, { machineId: PROJECT.machineId, threadId: "lead-1" });
  await land();
  clock.ms = start + 3_000;
  const question = c.add(PROJECT, { author: "human", text: "Keep the weekly digest too?", person: ada }).message;
  messages.push({ id: "m10", runId: "run-2", role: "assistant", text: "Yes.", createdAt: at(4_000) });
  await land();
  expect(c.bySource(PROJECT, "lead:lead-1:m10")?.text).toBe("Yes.");
  expect(chat(hub).answered(PROJECT, question)).toBe(true);
});

test("a later turn's final in the words of an earlier turn's reply still posts: only the reply's own turn repeats it", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const start = clock.now();
  c.add(PROJECT, { author: "human", text: "Is the export merged?", person: ada });
  c.add(PROJECT, { author: "lead", text: "Merged.", source: replySource("lead-1", "run-1", "Merged.") });
  const at = (ms: number) => new Date(start + ms).toISOString();
  // The reply's turn, steered by a later input into run-2, ends there in the reply's words: the repeat is skipped.
  const messages: ThreadMessage[] = [{ id: "m9", runId: "run-2", role: "assistant", text: "Merged.", createdAt: at(1_000) }];
  const runs: RunInfo[] = [
    { id: "run-1", ordinal: 1, status: "interrupted", supersededBy: "run-2" },
    { id: "run-2", ordinal: 2, status: "completed" },
  ];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => runs });
  const land = () => mirror(hub, PROJECT, { machineId: PROJECT.machineId, threadId: "lead-1" });
  await land();
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
  // A wake with no message of the person's (another task's PR landed) ends in the same word: news, so it posts.
  runs.push({ id: "run-3", ordinal: 3, status: "completed" });
  messages.push({ id: "m10", runId: "run-3", role: "assistant", text: "Merged.", createdAt: at(4_000) });
  await land();
  expect(c.bySource(PROJECT, "lead:lead-1:m10")?.text).toBe("Merged.");
});

test("a message queued behind the reply's turn doesn't stop its final repeating the reply from being skipped", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const start = clock.now();
  const at = (ms: number) => new Date(start + ms).toISOString();
  const a = c.add(PROJECT, { author: "human", text: "Keep the nightly export?", person: ada }).message;
  c.add(PROJECT, { author: "lead", text: "Yes.", source: replySource("lead-1", "run-1", "Yes.", [a.messageId]), addressed: [a.messageId] });
  clock.ms = start + 500;
  // B arrives after the reply and waits behind the turn: the final, in the reply's words, never saw it.
  const b = c.add(PROJECT, { author: "human", text: "And the weekly digest?", person: ada }).message;
  const lead1 = { machineId: PROJECT.machineId, threadId: "lead-1" };
  const messages: ThreadMessage[] = [{ id: "m9", runId: "run-1", role: "assistant", text: "Yes.", createdAt: at(1_000) }];
  const runs: RunInfo[] = [
    { id: "run-1", ordinal: 1, status: "completed", startedAt: at(0), endedAt: at(1_100) },
    { id: sendRunId(lead1, `chat:${b.messageId}`), ordinal: 2, status: "queued" },
  ];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => runs });
  await mirror(hub, PROJECT, lead1);
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
  expect(c.answered(PROJECT, b)).toBe(false);
});

test("a final repeating the turn's reply is skipped even with the lead's machine clock behind the hub's", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const a = c.add(PROJECT, { author: "human", text: "Keep the nightly export?", person: ada }).message;
  clock.ms += 5_000;
  const start = clock.now();
  c.add(PROJECT, { author: "lead", text: "Yes.", source: replySource("lead-1", "run-1", "Yes.", [a.messageId]), addressed: [a.messageId] });
  // The machine's clock runs 2s behind: the final, 1s after the reply, reads as written before it.
  const at = (ms: number) => new Date(start + ms - 2_000).toISOString();
  const messages: ThreadMessage[] = [{ id: "m9", runId: "run-1", role: "assistant", text: "Yes.", createdAt: at(1_000) }];
  const runs: RunInfo[] = [{ id: "run-1", ordinal: 1, status: "completed", startedAt: at(-4_000), endedAt: at(1_100) }];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => runs });
  clock.ms += 1_500;
  await mirror(hub, PROJECT, { machineId: PROJECT.machineId, threadId: "lead-1" });
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
  expect(c.answered(PROJECT, a)).toBe(true);
});

test("an @bot mention queued behind the reply's turn doesn't stop its final repeating the reply from being skipped", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const start = clock.now();
  const at = (ms: number) => new Date(start + ms).toISOString();
  const a = c.add(PROJECT, { author: "human", text: "Keep the nightly export?", person: ada }).message;
  c.add(PROJECT, { author: "lead", text: "Yes.", source: replySource("lead-1", "run-1", "Yes.", [a.messageId]), addressed: [a.messageId] });
  clock.ms = start + 500;
  // A person's @mention of this bot from another bot's chat lands as a copy with its own source, and waits behind the turn.
  const b = c.add(PROJECT, {
    author: "human",
    text: "Can you check the weekly digest?",
    person: ada,
    source: "mention:devbox/other:m77",
    mentionFrom: { machineId: "devbox", projectId: "other", title: "Other", messageId: "m77" },
  }).message;
  const lead1 = { machineId: PROJECT.machineId, threadId: "lead-1" };
  const messages: ThreadMessage[] = [{ id: "m9", runId: "run-1", role: "assistant", text: "Yes.", createdAt: at(1_000) }];
  const runs: RunInfo[] = [
    { id: "run-1", ordinal: 1, status: "completed", startedAt: at(0), endedAt: at(1_100) },
    { id: sendRunId(lead1, `chat:${b.messageId}`), ordinal: 2, status: "queued" },
  ];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => runs });
  await mirror(hub, PROJECT, lead1);
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
  expect(c.answered(PROJECT, b)).toBe(false);
});

test("a later turn's reply never brings back an earlier final skipped as its turn's repeat, the machine clock behind", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const a = c.add(PROJECT, { author: "human", text: "Keep the nightly export?", person: ada }).message;
  clock.ms += 5_000;
  const start = clock.now();
  c.add(PROJECT, { author: "lead", text: "Yes.", source: replySource("lead-1", "run-1", "Yes.", [a.messageId]), addressed: [a.messageId] });
  const at = (ms: number) => new Date(start + ms - 2_000).toISOString();
  const messages: ThreadMessage[] = [{ id: "m9", runId: "run-1", role: "assistant", text: "Yes.", createdAt: at(1_000) }];
  const runs: RunInfo[] = [{ id: "run-1", ordinal: 1, status: "completed", startedAt: at(-4_000), endedAt: at(1_100) }];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => runs });
  const lead1 = { machineId: PROJECT.machineId, threadId: "lead-1" };
  clock.ms += 1_500;
  await mirror(hub, PROJECT, lead1);
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
  // A later turn answers a new question with a reply of its own; the next read walks the earlier turn's final again.
  clock.ms += 5_000;
  const b = c.add(PROJECT, { author: "human", text: "Keep weekly too?", person: ada }).message;
  clock.ms += 5_000;
  runs.push({ id: "run-2", ordinal: 2, status: "completed", startedAt: at(6_700), endedAt: at(12_000) });
  c.add(PROJECT, { author: "lead", text: "No.", source: replySource("lead-1", "run-2", "No.", [b.messageId]), addressed: [b.messageId] });
  messages.push({ id: "m10", runId: "run-2", role: "assistant", text: "(quiet)", createdAt: at(11_900) });
  clock.ms += 1_000;
  await mirror(hub, PROJECT, lead1);
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
  expect(c.page(PROJECT, undefined, undefined, 50).messages.map((m) => m.text)).toEqual(["Keep the nightly export?", "Yes.", "Keep weekly too?", "No."]);
});

test("a message the turn took in after its reply still gets the final in the reply's words, the machine clock behind", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const start = clock.now();
  const a = c.add(PROJECT, { author: "human", text: "Keep the nightly export?", person: ada }).message;
  c.add(PROJECT, { author: "lead", text: "Yes.", source: replySource("lead-1", "run-1", "Yes.", [a.messageId]), addressed: [a.messageId] });
  clock.ms = start + 500;
  // B steers into the turn 500ms after the reply; the turn's unmarked final at +1s answers it in the same word.
  const b = c.add(PROJECT, { author: "human", text: "Can you check the weekly digest?", person: ada }).message;
  const lead1 = { machineId: PROJECT.machineId, threadId: "lead-1" };
  const next = sendRunId(lead1, `chat:${b.messageId}`);
  const at = (ms: number) => new Date(start + ms - 2_000).toISOString();
  const messages: ThreadMessage[] = [{ id: "m9", runId: next, role: "assistant", text: "Yes.", createdAt: at(1_000) }];
  const runs: RunInfo[] = [
    { id: "run-1", ordinal: 1, status: "interrupted", startedAt: at(-3_000), endedAt: at(600), supersededBy: next },
    { id: next, ordinal: 2, status: "completed", startedAt: at(600), endedAt: at(1_100) },
  ];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => runs });
  clock.ms += 1_000;
  await mirror(hub, PROJECT, lead1);
  expect(c.bySource(PROJECT, "lead:lead-1:m9")?.text).toBe("Yes.");
});

test("an @bot mention still held before it reaches the lead doesn't stop a final repeating the reply from being skipped", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const start = clock.now();
  const at = (ms: number) => new Date(start + ms).toISOString();
  const a = c.add(PROJECT, { author: "human", text: "Keep the nightly export?", person: ada }).message;
  c.add(PROJECT, { author: "lead", text: "Yes.", source: replySource("lead-1", "run-1", "Yes.", [a.messageId]), addressed: [a.messageId] });
  clock.ms = start + 500;
  // The copy is written held, before its send: the turn ends while it waits for the sending lock, so it has no run yet.
  const b = c.add(PROJECT, {
    held: true,
    delivery: "queued",
    author: "human",
    text: "Can you check the weekly digest?",
    person: ada,
    source: "mention:devbox/other:m77",
    mentionFrom: { machineId: "devbox", projectId: "other", title: "Other", messageId: "m77" },
  }).message;
  const lead1 = { machineId: PROJECT.machineId, threadId: "lead-1" };
  const messages: ThreadMessage[] = [{ id: "m9", runId: "run-1", role: "assistant", text: "Yes.", createdAt: at(1_000) }];
  const runs: RunInfo[] = [{ id: "run-1", ordinal: 1, status: "completed", startedAt: at(0), endedAt: at(1_100) }];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => runs });
  await mirror(hub, PROJECT, lead1);
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
  expect(c.answered(PROJECT, b)).toBe(false);
});

test("fifty sends still held after the reply don't hide a message the turn took in past them, the machine clock behind", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const start = clock.now();
  const a = c.add(PROJECT, { author: "human", text: "Keep the nightly export?", person: ada }).message;
  c.add(PROJECT, { author: "lead", text: "Yes.", source: replySource("lead-1", "run-1", "Yes.", [a.messageId]), addressed: [a.messageId] });
  // Fifty sends the lead's machine refused stay held; the next one steers into the turn, whose final answers it.
  for (let i = 0; i < 50; i++) {
    clock.ms += 1_000;
    c.add(PROJECT, { held: true, delivery: "queued", author: "human", text: `Note ${i}`, person: ada });
  }
  clock.ms = start + 52_000;
  const b = c.add(PROJECT, { author: "human", text: "Keep the weekly digest too?", person: ada }).message;
  const lead1 = { machineId: PROJECT.machineId, threadId: "lead-1" };
  const next = sendRunId(lead1, `chat:${b.messageId}`);
  const at = (ms: number) => new Date(start + ms - 60_000).toISOString();
  const messages: ThreadMessage[] = [{ id: "m9", runId: next, role: "assistant", text: "Yes.", createdAt: at(54_000) }];
  const runs: RunInfo[] = [
    { id: "run-1", ordinal: 1, status: "interrupted", startedAt: at(-10_000), endedAt: at(53_000), supersededBy: next },
    { id: next, ordinal: 2, status: "completed", startedAt: at(53_000), endedAt: at(55_000) },
  ];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => runs });
  clock.ms += 4_000;
  await mirror(hub, PROJECT, lead1);
  expect(c.bySource(PROJECT, "lead:lead-1:m9")?.text).toBe("Yes.");
});

test("fifty sends still held after the reply don't stop a final repeating the reply from being skipped", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const start = clock.now();
  const at = (ms: number) => new Date(start + ms - 2_000).toISOString();
  const a = c.add(PROJECT, { author: "human", text: "Keep the nightly export?", person: ada }).message;
  c.add(PROJECT, { author: "lead", text: "Yes.", source: replySource("lead-1", "run-1", "Yes.", [a.messageId]), addressed: [a.messageId] });
  for (let i = 0; i < 50; i++) {
    clock.ms += 1_000;
    c.add(PROJECT, { held: true, delivery: "queued", author: "human", text: `Note ${i}`, person: ada });
  }
  const lead1 = { machineId: PROJECT.machineId, threadId: "lead-1" };
  const messages: ThreadMessage[] = [{ id: "m9", runId: "run-1", role: "assistant", text: "Yes.", createdAt: at(54_000) }];
  const runs: RunInfo[] = [{ id: "run-1", ordinal: 1, status: "completed", startedAt: at(-10_000), endedAt: at(55_000) }];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => runs });
  clock.ms = start + 60_000;
  await mirror(hub, PROJECT, lead1);
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
});

test("a final naming a message the turn's reply didn't answer posts in the same words: [A] Yes. after [B] Yes.", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const start = clock.now();
  const a = c.add(PROJECT, { author: "human", text: "Are you continuing the export?", person: ada }).message;
  const b = c.add(PROJECT, { author: "human", text: "Are you continuing the import?", person: ada }).message;
  const forB = `[${b.messageId}] Yes.`;
  c.add(PROJECT, { author: "lead", text: forB, source: replySource("lead-1", "run-1", forB), addressed: [b.messageId] });
  const messages: ThreadMessage[] = [{ id: "m9", runId: "run-1", role: "assistant", text: `[${a.messageId}] Yes.`, createdAt: new Date(start + 1_000).toISOString() }];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => [{ id: "run-1", ordinal: 1, status: "completed" }] });
  await mirror(hub, PROJECT, { machineId: PROJECT.machineId, threadId: "lead-1" });
  expect(c.bySource(PROJECT, "lead:lead-1:m9")?.addressed).toEqual([a.messageId]);
  expect(c.answered(PROJECT, a)).toBe(true);
});

test("a final naming only what the turn's reply answered, in its words, is skipped after a message the turn took in since", async () => {
  const t = testHub();
  done = t.done;
  const { hub, clock } = t;
  const { leads } = await import("../src/hub/leads/index.ts");
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const c = chat(hub);
  const start = clock.now();
  const at = (ms: number) => new Date(start + ms).toISOString();
  const a = c.add(PROJECT, { author: "human", text: "Keep the nightly export?", person: ada }).message;
  const forA = `[${a.messageId}] Yes.`;
  c.add(PROJECT, { author: "lead", text: forA, source: replySource("lead-1", "run-1", forA, [a.messageId]), addressed: [a.messageId] });
  clock.ms = start + 500;
  // B steers into the turn after the reply; the turn's final names only A, in the reply's words: B's answer is still owed.
  const b = c.add(PROJECT, { author: "human", text: "Can you check the weekly digest?", person: ada }).message;
  const lead1 = { machineId: PROJECT.machineId, threadId: "lead-1" };
  const next = sendRunId(lead1, `chat:${b.messageId}`);
  const messages: ThreadMessage[] = [{ id: "m9", runId: next, role: "assistant", text: forA, createdAt: at(1_000) }];
  const runs: RunInfo[] = [
    { id: "run-1", ordinal: 1, status: "interrupted", startedAt: at(-3_000), endedAt: at(600), supersededBy: next },
    { id: next, ordinal: 2, status: "completed", startedAt: at(600), endedAt: at(1_100) },
  ];
  Object.assign(executors(hub).views, { messages: async () => messages, runs: async () => runs });
  clock.ms += 1_000;
  await mirror(hub, PROJECT, lead1);
  expect(c.bySource(PROJECT, "lead:lead-1:m9")).toBeUndefined();
  const recent = hub.db.all<{ data: string }>("SELECT data FROM chat_messages ORDER BY seq DESC").map((row) => JSON.parse(row.data) as ChatMessage);
  expect([...unanswered(recent)]).toEqual([b.messageId]);
});

test("a final repeating the turn's reply to A after its reply to a steered-in B is skipped", async () => {
  const { hub, say, reply, leadBubbles, clock } = setup();
  const a = await say("Which queue?");
  steered(hub, [a.run]);
  const text = `[${a.message.messageId}] Managed queue.`;
  await reply(text);
  clock.ms += 500;
  const b = await say("What is blocked?");
  steered(hub, [a.run, b.run]);
  await reply(`[${b.message.messageId}] Nothing.`);
  clock.ms += 500;
  const runs: RunInfo[] = [
    { id: a.run, ordinal: 1, status: "interrupted", supersededBy: b.run },
    { id: b.run, ordinal: 2, status: "completed" },
  ];
  const messages: ThreadMessage[] = [{ id: "last", runId: b.run, role: "assistant", text, createdAt: new Date(clock.now()).toISOString() }];
  Object.assign(executors(hub).views, { runs: async () => runs, messages: async () => messages });
  await mirror(hub, bot, thread);
  await mirror(hub, bot, thread);
  expect(leadBubbles().map((m) => m.addressed)).toEqual([[a.message.messageId], [b.message.messageId]]);
});

test("a final repeating the turn's reply that names A past its first paragraph is skipped after B steers in", async () => {
  const { hub, say, reply, leadBubbles, open, clock } = setup();
  const a = await say("Which queue?");
  steered(hub, [a.run]);
  const text = `Use the managed queue.\n\n[${a.message.messageId}] Less maintenance.`;
  await reply(text);
  clock.ms += 500;
  const b = await say("What is blocked?");
  steered(hub, [a.run, b.run]);
  clock.ms += 500;
  const runs: RunInfo[] = [
    { id: a.run, ordinal: 1, status: "interrupted", supersededBy: b.run },
    { id: b.run, ordinal: 2, status: "completed" },
  ];
  const messages: ThreadMessage[] = [{ id: "last", runId: b.run, role: "assistant", text, createdAt: new Date(clock.now()).toISOString() }];
  Object.assign(executors(hub).views, { runs: async () => runs, messages: async () => messages });
  await mirror(hub, bot, thread);
  expect(leadBubbles().map((m) => m.addressed)).toEqual([[a.message.messageId]]);
  expect([...open()]).toEqual([b.message.messageId]);
});

test("a turn a fresh session's launch began, joined by B: after a reply for A, an unmarked final about A leaves B open", async () => {
  const { hub, say, reply, open, leadBubbles, clock } = setup();
  const at = () => new Date((clock.ms += 1000)).toISOString();
  const a = await say("Which model and reasoning level?");
  const first = at();
  const b = await say("Why is sign-in down?");
  const second = at();
  expect(a.run).not.toBe(sendRunId(thread, `chat:${a.message.messageId}`));
  steered(hub, [a.run, b.run]);
  await reply(`[${a.message.messageId}] Astra.`);
  expect([...open()]).toEqual([b.message.messageId]);
  const runs: RunInfo[] = [
    { id: a.run, ordinal: 1, status: "interrupted", startedAt: first, endedAt: second, supersededBy: b.run },
    { id: b.run, ordinal: 2, status: "completed", startedAt: second },
  ];
  const text = "I checked the reasoning level, too: high.";
  chat(hub).add(bot, { author: "lead", text, source: "lead:lead:final", reach: reachOf(thread, runs, { id: "final", role: "assistant", text, createdAt: at(), runId: b.run }) });
  expect(leadBubbles().map((m) => m.addressed ?? null)).toEqual([[a.message.messageId], []]);
  expect([...open()]).toEqual([b.message.messageId]);
});

test("a replacement's first turn took in recovered A, joined by B: after a reply for A, an unmarked final about A leaves B open", async () => {
  const { hub, say, reply, open, leadBubbles, clock } = setup();
  const at = () => new Date((clock.ms += 1000)).toISOString();
  const { leads } = await import("../src/hub/leads/index.ts");
  // A runtime switch: A, unanswered in the retired session, goes into the replacement's first turn as recovery work.
  leads(hub).records.leadPut({ projectRef: bot, threadId: thread.threadId, threadMachine: thread.machineId, startedAt: at(), sessionGeneration: 2 });
  const a = chat(hub).add(bot, { author: "human", text: "Which model and reasoning level?", person: ada }).message;
  const handoff = sendRunId(thread, `fleetd-handoff:${thread.machineId}/${thread.threadId}`);
  bindInput(hub, bot, thread, handoff, { kind: "unknown", unanswered: [a.messageId] });
  const first = at();
  const b = await say("Why is sign-in down?");
  const second = at();
  steered(hub, [handoff, b.run]);
  await reply(`[${a.messageId}] Astra.`);
  expect([...open()]).toEqual([b.message.messageId]);
  const runs: RunInfo[] = [
    { id: handoff, ordinal: 1, status: "interrupted", startedAt: first, endedAt: second, supersededBy: b.run },
    { id: b.run, ordinal: 2, status: "completed", startedAt: second },
  ];
  const text = "I checked the reasoning level, too: high.";
  chat(hub).add(bot, { author: "lead", text, source: "lead:lead:final", reach: reachOf(thread, runs, { id: "final", role: "assistant", text, createdAt: at(), runId: b.run }) });
  expect(leadBubbles().map((m) => m.addressed ?? null)).toEqual([[a.messageId], []]);
  expect([...open()]).toEqual([b.message.messageId]);
});

test("a failed turn's message sent again in the same words is the same one, waiting on the lead again; in new words it is a new one", async () => {
  const { hub, say, open } = setup();
  const f1 = await say("Why is sign-in down?");
  // The turn fails before it replies: the chat's line says so and asks for the message again.
  chat(hub).activity(bot, { kind: "lead", tone: "danger", label: "The lead couldn’t answer. Send your message again.", endsWait: true, source: `lead_failed:${f1.run}` });
  await failedHeld(hub, bot, thread, f1.run);
  expect(chat(hub).byId(f1.message.messageId)?.turnFailed).toBe(f1.run);
  expect([...open()]).toEqual([]);
  const again = await say("Why is sign-in down?");
  expect(again.message.messageId).toBe(f1.message.messageId);
  expect(chat(hub).byId(f1.message.messageId)?.turnFailed).toBeUndefined();
  expect([...open()]).toEqual([f1.message.messageId]);
  // It fails again; the person asks in other words: that is a new message, and the failed one stays with the failure.
  chat(hub).activity(bot, { kind: "lead", tone: "danger", label: "The lead couldn’t answer. Send your message again.", endsWait: true, source: "lead_failed:again" });
  await failedHeld(hub, bot, thread, again.run);
  const f2 = await say("Sign-in is still down, why?");
  expect(f2.message.messageId).not.toBe(f1.message.messageId);
  expect([...open()]).toEqual([f2.message.messageId]);
});

test("a failed reminder cannot consume the reminder for a same-words resend", async () => {
  const { hub, say, clock, open } = setup();
  const end = (runId: string, type = "thread.completed") => events(hub).append({
    ...bot, ...thread, type, at: new Date(clock.ms += 1000).toISOString(), summary: "done", data: { runId },
  }).seq;
  const wakes: Parameters<LeadWakes["trigger"]>[1][] = [];
  leads(hub).wakes.trigger = (_ref, trigger) => void wakes.push(trigger);
  leads(hub).wakes.pending = () => wakes.length > 0;
  const first = await say("Why is sign-in down?");
  checkUnanswered(hub, bot, thread, end(first.run));
  let ask = "";
  leadWiring(hub).ports.send = async (target, _text, id) => {
    ask = sendRunId(target, id);
    return false;
  };
  await new LeadWakes(hub)["flushInner"](bot, [wakes.shift()!]);
  expect(ask).not.toBe("");
  end(ask, "thread.failed");
  chat(hub).activity(bot, { kind: "lead", tone: "danger", label: "The lead couldn’t answer. Send your message again.", endsWait: true, source: `lead_failed:${ask}` });
  await failedHeld(hub, bot, thread, ask);
  expect([...open()]).toEqual([]);
  const resent = await say(first.message.text);
  expect(resent.message.messageId).toBe(first.message.messageId);
  checkUnanswered(hub, bot, thread, end(resent.run));
  expect(dueAskOf(hub, bot, false)?.ids).toEqual([first.message.messageId]);
  expect(checkUnanswered(hub, bot, thread, end("background"))).toBe(false);
  expect(dueAskOf(hub, bot, false)?.ids).toEqual([first.message.messageId]);
  expect(wakes).toHaveLength(1);
  const failed = ask;
  await new LeadWakes(hub)["flushInner"](bot, [wakes.shift()!]);
  expect(ask).not.toBe(failed);
  expect(checkUnanswered(hub, bot, thread, end(ask))).toBe(true);
  expect(checkUnanswered(hub, bot, thread, end("later"))).toBe(false);
});

test("a same-words resend that lands while the failed turn's runs are still being read is a new attempt the failure never marks", async () => {
  const { hub, say, open } = setup();
  const f1 = await say("Which model?");
  const read = Promise.withResolvers<RunInfo[]>();
  executors(hub).views.runs = () => read.promise;
  chat(hub).activity(bot, { kind: "lead", tone: "danger", label: "The lead couldn’t answer. Send your message again.", endsWait: true, source: `lead_failed:${f1.run}` });
  const marking = failedHeld(hub, bot, thread, f1.run);
  const again = await say("Which model?");
  expect(again.message.messageId).toBe(f1.message.messageId);
  read.resolve([{ id: f1.run, ordinal: 1, status: "failed" }, { id: again.run, ordinal: 2, status: "running" }]);
  await marking;
  expect(chat(hub).byId(f1.message.messageId)?.turnFailed).toBeUndefined();
  expect([...open()]).toEqual([f1.message.messageId]);
});
