// The lead's `reply`: an answer posted mid-turn, while unrelated work goes on. It answers only the person's messages
// that entered the running turn (the node's run list and dispatch's bindings, never the text) and that no lead
// message answers yet (recap's `unanswered`), and always names them, so a newer message stays waiting.
import { afterEach, expect, test } from "bun:test";
import { failedHeld, mirror, reachOf, send } from "../src/hub/chat/flow.ts";
import { replySource, type ThreadMessage } from "../src/hub/chat/history.ts";
import { WAIT_HINT_MS } from "../src/hub/chat/answers.ts";
import { chat } from "../src/hub/chat/index.ts";
import { registerLeadCalls as registerChatCalls } from "../src/hub/chat/calls.ts";
import { executors, uuidFrom } from "../src/hub/executor/index.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { bindInput } from "../src/hub/leads/inputs.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { unanswered } from "../src/hub/leads/recap.ts";
import { WriteQueue } from "../src/hub/queue/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { ChatMessage } from "../src/shared/contracts.ts";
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

test("quotes name the writer only after another person has written in this chat", () => {
  const { hub } = setup();
  const messages = chat(hub);
  const { messageId } = messages.add(bot, { author: "human", person: ada, text: "Which queue?" }).message;
  const quote = () => messages.add(bot, { author: "lead", text: `[${messageId}] The managed queue.` }).message.answers;
  const sam = { personId: "sam", name: "Sam" };
  messages.add(bot, { author: "human", text: "Why?" });
  messages.add(bot, { author: "human", person: sam, text: "Imported", history: "lead_message" });
  messages.add(PROJECT, { author: "human", person: sam, text: "Different chat" });
  expect(quote()).toEqual({ messageId, quote: "Which queue?" });
  messages.add(bot, { author: "human", person: sam, text: "And when?" });
  expect(quote()).toEqual({ messageId, quote: "Which queue?", by: "Ada" });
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

test("a card that didn't show: a reply answers it to the bot in the same turn, and a final message wakes the bot at once", async () => {
  const { hub, say, reply, finish } = setup();
  const wakes: { line?: string; text?: string }[] = [];
  leads(hub).wakes.trigger = (_, trigger) => void wakes.push(trigger as never);
  const card = '```fleetd-block\n{"v":1,"kind":"preview","name":"team-page","port":3122,"label":"Team page"}\n```';
  const a = await say("Can I see the team page?");
  steered(hub, [a.run]);
  const posted = await reply(`Here it is.\n\n${card}`);
  expect(posted).toMatchObject({ result: { next: expect.stringMatching(/^Posted in the chat, but in your last message, block 1 didn't show: .*fixed/) } });
  expect(wakes).toEqual([]);

  await finish([a.run], `The page is up:\n\n${card}`);
  expect(wakes).toEqual([{ kind: "line", line: "event", text: expect.stringContaining("block 1 didn't show") } as never]);
});

test("a lead's tool result says once who still waits for a first word after eight seconds", async () => {
  const { hub, say, reply, clock } = setup();
  leadCalls(hub).register("checklist", () => ({ items: [] }));
  leadCalls(hub).register("attachment_read", () => ({ bytes: 1 }));
  leadCalls(hub).register("task_list", () => ({ message: "Nothing yet." }));
  const tool = async (from = thread.threadId) => {
    const sent = await leadCalls(hub).answer(bot.machineId, { id: "t", cwd: "/srv/shop", threadId: from, call: { op: "checklist", action: "list" } } as never);
    return (sent as { result: Record<string, unknown> }).result;
  };
  const a = await say("Add a dark mode");
  steered(hub, [a.run]);
  clock.ms += WAIT_HINT_MS - 1;
  expect(await tool()).toEqual({ op: "checklist", items: [] });
  clock.ms += 1;
  // A file's result is put in other words before the lead reads it, and of one with a message it reads only that: the
  // line waits for one that reaches it.
  for (const call of [{ op: "attachment_read", attachmentId: "F1" }, { op: "task_list" }]) {
    const sent = await leadCalls(hub).answer(bot.machineId, { id: call.op, cwd: "/srv/shop", threadId: thread.threadId, call } as never);
    expect(sent).toHaveProperty("result");
    expect(sent).not.toHaveProperty("result.personWaiting");
  }
  expect(await tool()).toMatchObject({ items: [], personWaiting: expect.stringContaining(`[${a.message.messageId}]`) });
  // Once per message, however long the look-up goes on.
  clock.ms += WAIT_HINT_MS * 10;
  expect(await tool()).toEqual({ op: "checklist", items: [] });
  expect(await reply("I'll add a dark mode that follows the system setting, and start an agent on it now.")).not.toHaveProperty("result.personWaiting");
  expect(await tool()).toEqual({ op: "checklist", items: [] });

  // A newer message counts from when it was written, and one the model hasn't taken yet isn't named.
  const b = await say("And what's blocked?");
  clock.ms += WAIT_HINT_MS;
  steered(hub, [a.run], [b.run]);
  expect(await tool()).toEqual({ op: "checklist", items: [] });
  steered(hub, [a.run, b.run]);
  const hint = (await tool()).personWaiting;
  expect(hint).toContain(`[${b.message.messageId}]`);
  expect(hint).not.toContain(`[${a.message.messageId}]`);
});
