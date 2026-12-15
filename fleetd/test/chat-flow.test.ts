// The chat flow (nudges.rs, project_lead/recall.rs): chat_send starting and reaching the
// lead, chat_stop and project_stop, nudge, chat_search and chat_read, chat_nudge_clear.
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { accounts } from "../src/hub/claude_accounts/tools.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { registerLeadCalls } from "../src/hub/chat/calls.ts";
import { chat } from "../src/hub/chat/index.ts";
import { chatState, expired, waitsForMachine } from "../src/hub/chat/flow.ts";
import { againLine } from "../src/hub/chat/resend.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { type SendOpts, WriteQueue } from "../src/hub/queue/index.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { KEY_TEXT, SIGNIN_TEXT } from "../src/node/runner/codex_spec.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { quickWakes } from "./quick_wakes.ts";

function withFlow(o: { sleep?: (ms: number) => Promise<void> } = {}) {
  const t = testHub();
  // A twentieth of each wake's real waits: the wake's 10 s quiet window is half a second, long enough to see it pending.
  quickWakes(t.hub, 20);
  const launches: string[] = [];
  const sends: { text: string; crid: string; mode?: string }[] = [];
  // The real write queue over a node writer that records what reaches the node.
  t.hub.area(
    "write_queue",
    (h) =>
      new WriteQueue(h, {
        isConnected: () => true,
        awaitLive: async () => {},
        sendWith: async (_thread, text: string, crid: string, opts: SendOpts) => {
          sends.push({ text, crid, ...(opts.mode && opts.mode !== "plain" ? { mode: opts.mode } : {}) });
          return {};
        },
      }),
  );
  // After the start, which wires the real ports: this stands in for the executor's launch.
  start(t.hub, o);
  Object.assign(leadWiring(t.hub).ports, {
    launch: async (_m: string, input: { prompt: string }) => {
      launches.push(input.prompt);
      return `lead-${launches.length}`;
    },
  });
  registerLeadCalls(t.hub);
  const tools = new Registry();
  registerAll(tools);
  const call = async (key: ReturnType<typeof caller>, tool: string, input: unknown) => {
    const out = (await tools.call(t.hub, key, tool, input)) as { output?: any; error?: { kind: string; error?: Error; message?: string } };
    if (out.error) throw new Error(out.error.error?.message ?? out.error.message ?? out.error.kind);
    return out.output;
  };
  return { ...t, launches, sends, call };
}

const human = caller("operate", true);

const askCard = (question: string) => `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", question, options: ["Lean", "Full"] })}\n\`\`\``;

test("dismissing an ask clears Needs you, persists without a human answer and wakes the lead once", async () => {
  const { call, hub, done } = withFlow();
  const wakes: unknown[] = [];
  leads(hub).wakes.trigger = (_, trigger) => { wakes.push(trigger); };
  const question = "How big should the dev block be?";
  const { message } = chat(hub).add(PROJECT, { author: "lead", text: `Ready?\n\n${askCard(question)}` });
  const input = { projectRef: PROJECT, messageId: message.messageId, part: 1 };
  expect(chatState(hub, PROJECT).needsYou).toBe(true);
  expect(await call(human, "chat_ask_dismiss", input)).toEqual({ ok: true });
  await call(human, "chat_ask_dismiss", input);
  const history = await call(human, "chat_history", { projectRef: PROJECT });
  expect(history.state.needsYou).toBe(false);
  expect(history.messages).toHaveLength(1);
  expect(history.messages[0].parts[1]).toMatchObject({ dismissed: true, block: { question } });
  expect((await call(human, "chat_history", { projectRef: PROJECT, waiting: true })).messages).toEqual([]);
  expect(wakes).toEqual([{ kind: "line", line: "event", text: expect.stringContaining("dismissed without an answer") }]);
  expect(wakes[0]).toMatchObject({ text: expect.stringContaining(question) });
  done();
});

test("only a human can dismiss a card and a sibling stays open", async () => {
  const { call, hub, done } = withFlow();
  const { message } = chat(hub).add(PROJECT, { author: "lead", text: [askCard("First?"), askCard("Second?")].join("\n\n") });
  const input = { projectRef: PROJECT, messageId: message.messageId, part: 0 };
  await expect(call(caller("operate"), "chat_ask_dismiss", input)).rejects.toThrow();
  await expect(call(human, "chat_ask_dismiss", { ...input, part: 2 })).rejects.toThrow();
  await expect(call(human, "chat_ask_dismiss", { ...input, projectRef: { ...PROJECT, projectId: "other" } })).rejects.toThrow();
  await call(human, "chat_ask_dismiss", input);
  expect(chatState(hub, PROJECT).needsYou).toBe(true);
  const parts = chat(hub).byId(input.messageId)?.parts;
  expect(parts?.[0]?.dismissed).toBe(true);
  expect(parts?.[1]?.dismissed).toBeUndefined();
  await call(human, "chat_ask_dismiss", { ...input, part: 1 });
  expect(chatState(hub, PROJECT).needsYou).toBe(false);
  done();
});

test("text answers one ask by reply or all by an ordinary message; a stale dismissal never overrides an answer", async () => {
  const { call, hub, done } = withFlow();
  const { message } = chat(hub).add(PROJECT, { author: "lead", text: [askCard("First?"), askCard("Second?")].join("\n\n") });
  const replyTo = { messageId: message.messageId, part: 0 };
  await call(human, "chat_send", { projectRef: PROJECT, text: "Neither", replyTo, clientRequestId: "first" });
  await call(human, "chat_ask_dismiss", { projectRef: PROJECT, ...replyTo });
  expect(chat(hub).byId(message.messageId)?.parts?.[0]?.dismissed).toBeUndefined();
  expect(chatState(hub, PROJECT).needsYou).toBe(true);
  await call(human, "chat_send", { projectRef: PROJECT, text: "Something else", clientRequestId: "second" });
  expect(chatState(hub, PROJECT).needsYou).toBe(false);
  done();
});

test("chat_send starts the lead with the message, then sends the next into its session, once per clientRequestId", async () => {
  const { call, launches, sends, done } = withFlow();
  const first = await call(human, "chat_send", { projectRef: PROJECT, text: "add dark mode", clientRequestId: "c1", tz: "Europe/Berlin" });
  expect(first.message).toMatchObject({ author: "human", text: "add dark mode", delivery: "turn", client: "app" });
  expect(first.next).toBe("The lead's reply arrives as chat.message events; read the chat with chat_history.");
  expect(launches.length).toBe(1);
  expect(launches[0]).toContain("add dark mode");
  expect(sends.length).toBe(0);
  const second = await call(human, "chat_send", { projectRef: PROJECT, text: "and a toggle", clientRequestId: "c2" });
  expect(sends).toEqual([{ text: expect.stringContaining("and a toggle"), crid: `chat:${second.message.messageId}` }]);
  // A lead whose thread hasn't reported yet is starting: its session takes the message when its turn begins.
  expect(second.message.delivery).toBe("queued");
  const again = await call(human, "chat_send", { projectRef: PROJECT, text: "and a toggle", clientRequestId: "c2" });
  expect(again.message.messageId).toBe(second.message.messageId);
  expect(sends.length).toBe(1);
  const history = await call(caller("read"), "chat_history", { projectRef: PROJECT });
  expect(history.messages.map((m: { text: string }) => m.text)).toEqual(["add dark mode", "and a toggle"]);
  expect(history.moreBefore).toBe(false);
  done();
});

test("a person steers a busy OpenAI lead without interrupting it; other bots send plain messages", async () => {
  const { hub, clock, call, sends, launches, done } = withFlow();
  await call(human, "chat_send", { projectRef: PROJECT, text: "Status?", clientRequestId: "first" });
  store(hub).threadUpsert({ thread: { ...PROJECT, threadId: "lead-1", status: "running", model: "gpt-6-luna", lastProgressAt: new Date(clock.ms).toISOString() } as never });
  await call(caller("operate"), "chat_send", { projectRef: PROJECT, text: "Routine", clientRequestId: "bot" });
  const input = { projectRef: PROJECT, text: "And the tests?", clientRequestId: "follow" };
  await call(human, "chat_send", input);
  await call(human, "chat_send", input);
  expect(launches).toHaveLength(1);
  expect(sends.map((s) => s.mode)).toEqual([undefined, "boundary"]);
  done();
});

test("a resend after the lead's turn failed keeps one message, and the lead is asked again, never given a second copy", async () => {
  const { hub, clock, call, launches, sends, done } = withFlow();
  const first = await call(human, "chat_send", { projectRef: PROJECT, text: "write hello.txt", clientRequestId: "c1" });
  events(hub).append({
    at: new Date(clock.ms).toISOString(),
    type: "thread.failed",
    machineId: PROJECT.machineId,
    projectId: PROJECT.projectId,
    threadId: "lead-1",
    summary: "failed",
    data: { runId: "r1", endCause: "failed", error: { class: "other", message: "ModelError" } },
  });
  for (let i = 0; i < 200 && chatState(hub, PROJECT).waitEndedNotice === undefined; i++) await Bun.sleep(10);
  expect(chatState(hub, PROJECT).waitEndedNotice?.tone).toBe("danger");
  clock.ms += 5000;
  const resent = await call(human, "chat_send", { projectRef: PROJECT, text: "write hello.txt", clientRequestId: "c2" });
  expect(resent.message.messageId).toBe(first.message.messageId);
  expect(launches.filter((p) => p.includes("write hello.txt")).length).toBe(1);
  expect(sends).toEqual([{ text: againLine(first.message), crid: `chat:${first.message.messageId}:again:${human.keyId}:c2` }]);
  // Something else is a message of its own.
  await call(human, "chat_send", { projectRef: PROJECT, text: "and a README", clientRequestId: "c3" });
  const history = await call(caller("read"), "chat_history", { projectRef: PROJECT });
  expect(history.messages.filter((m: { author: string }) => m.author === "human").map((m: { text: string }) => m.text)).toEqual(["write hello.txt", "and a README"]);
  done();
}, 30_000);

test("a lead on OpenAI whose key or sign-in was refused reads OpenAI's words and where to fix it, never Claude's", async () => {
  const { hub, clock, call, done } = withFlow();
  await call(human, "chat_send", { projectRef: PROJECT, text: "hello", clientRequestId: "c1" });
  accounts(hub).setThreadAccountKey(PROJECT.machineId, "lead-1", "openai:hub");
  events(hub).append({
    at: new Date(clock.ms).toISOString(),
    type: "thread.failed",
    machineId: PROJECT.machineId,
    projectId: PROJECT.projectId,
    threadId: "lead-1",
    summary: "failed",
    // The node's words, then what codex itself said, which stays in the run's record.
    data: { runId: "r1", endCause: "failed", error: { class: "auth", message: `${KEY_TEXT}\nconfigured provider authentication failed · HTTP 401` } },
  });
  const activities = () =>
    events(hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity")
      .map((e) => (e.data as { label: string }).label);
  for (let i = 0; i < 200 && activities().length === 0; i++) await Bun.sleep(10);
  expect(activities()).toEqual([`${KEY_TEXT} The lead carries on by itself once that's done.`]);
  expect((await call(caller("read"), "chat_history", { projectRef: PROJECT })).messages.filter((m: { author: string }) => m.author === "system")).toEqual([]);
  done();
}, 30_000);

test("a lead on a person's ChatGPT sign-in that was refused says to sign in again, once for every machine", async () => {
  const { hub, clock, call, done } = withFlow();
  await call(human, "chat_send", { projectRef: PROJECT, text: "hello", clientRequestId: "c1" });
  accounts(hub).setThreadAccountKey(PROJECT.machineId, "lead-1", "openai:p_aaaaaaaa");
  events(hub).append({
    at: new Date(clock.ms).toISOString(),
    type: "thread.failed",
    machineId: PROJECT.machineId,
    projectId: PROJECT.projectId,
    threadId: "lead-1",
    summary: "failed",
    data: { runId: "r1", endCause: "failed", error: { class: "auth", message: SIGNIN_TEXT } },
  });
  const activities = () =>
    events(hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity")
      .map((e) => (e.data as { label: string }).label);
  for (let i = 0; i < 200 && activities().length === 0; i++) await Bun.sleep(10);
  expect(activities()).toEqual([`${SIGNIN_TEXT} The lead carries on by itself once that's done.`]);
  done();
}, 30_000);

test("a lead on OpenAI through the machine's own codex sign-in reads codex's words when it is refused, never Claude's", async () => {
  const { hub, clock, call, done } = withFlow();
  await call(human, "chat_send", { projectRef: PROJECT, text: "hello", clientRequestId: "c1" });
  store(hub).threadUpsert({ thread: { machineId: PROJECT.machineId, threadId: "lead-1", projectId: PROJECT.projectId, status: "failed", model: "gpt-6-luna", lastProgressAt: new Date(clock.ms).toISOString() } as never });
  events(hub).append({
    at: new Date(clock.ms).toISOString(),
    type: "thread.failed",
    machineId: PROJECT.machineId,
    projectId: PROJECT.projectId,
    threadId: "lead-1",
    summary: "failed",
    data: { runId: "r1", endCause: "failed", error: { class: "auth", message: SIGNIN_TEXT } },
  });
  const activities = () =>
    events(hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity")
      .map((e) => (e.data as { label: string }).label);
  for (let i = 0; i < 200 && activities().length === 0; i++) await Bun.sleep(10);
  expect(activities()).toEqual([`${SIGNIN_TEXT} The lead carries on by itself once that's done.`]);
  done();
}, 30_000);


test("chat_send refuses an empty message, an agent's `now`, and an unknown bot", async () => {
  const { call, done } = withFlow();
  expect(call(human, "chat_send", { projectRef: PROJECT, text: "", clientRequestId: "c1" })).rejects.toThrow("text is empty");
  expect(call(caller("operate"), "chat_send", { projectRef: PROJECT, text: "go", now: true, clientRequestId: "c1" })).rejects.toThrow(
    "Only a person can stop the lead's step.",
  );
  expect(call(human, "chat_send", { projectRef: { machineId: "lab-a", projectId: "nope" }, text: "x", clientRequestId: "c1" })).rejects.toThrow(
    "No bot nope on lab-a.",
  );
  done();
});

test("chat_stop stops every open order once per clientRequestId; an agent key may not", async () => {
  const { hub, call, done } = withFlow();
  workstreams(hub).intake({ projectRef: PROJECT, text: "one", clientRequestId: "o1", channel: "app", by: "human" });
  const out = await call(human, "chat_stop", { projectRef: PROJECT, clientRequestId: "s1" });
  expect(out).toMatchObject({ stopped: false, summary: "Nothing was running." });
  // Emits chat.activity with endsWait: true (no persistent chat message).
  const stopAct = events(hub).page(0).events.filter((e) => e.type === "chat.activity");
  expect(stopAct.map((e) => e.data)).toEqual([expect.objectContaining({ kind: "stop", label: "Nothing was running.", endsWait: true })]);
  const msgs = (await call(caller("read"), "chat_history", { projectRef: PROJECT })).messages as { author: string }[];
  expect(msgs.filter((m) => m.author === "system")).toEqual([]);
  expect(leads(hub).records.workstreamGet("W1")).toMatchObject({ state: "stopped", headline: "Stopped by you" });
  const stopped = events(hub)
    .page(0)
    .events.find((e) => e.type === "workstream.state");
  expect(stopped?.data).toEqual({ workstreamId: "W1", state: "stopped", reason: "stopped by the human", by: "key_h" });
  const again = await call(human, "chat_stop", { projectRef: PROJECT, clientRequestId: "s1" });
  expect(again).toEqual(out);
  expect(events(hub).page(0).events.filter((e) => e.type === "chat.activity")).toHaveLength(1);
  expect(call(caller("operate"), "chat_stop", {})).rejects.toThrow("chat_stop speaks for the human");
  expect(call(human, "chat_stop", {})).rejects.toThrow("missing field");
  const counts = await call(human, "project_stop", { projectRef: PROJECT, reason: "enough" });
  expect(counts).toMatchObject({ stopped: 0, cancelled: 0, summary: "Nothing was running.", next: "Tell the lead in the chat what to do next." });
  expect(events(hub).page(0).events.filter((e) => e.type === "chat.activity").at(-1)?.data).toMatchObject({ kind: "stop", endsWait: true });
  done();
});

test("a person's message the machine may have shows, past the queue's limit, as waiting for it to come back online, until delivered", () => {
  const { hub, done } = testHub();
  try {
    const sent = chat(hub).add(PROJECT, { author: "human", text: "ship it", delivery: "queued" }).message;
    const announced = () =>
      events(hub)
        .page(0, ["chat.message"])
        .events.map((e) => (e.data as { message?: { messageId?: string; waitingOn?: string } }).message)
        .filter((m) => m?.messageId === sent.messageId)
        .at(-1)?.waitingOn;
    const crid = { clientRequestId: `chat:${sent.messageId}` };
    waitsForMachine(hub, crid, "lab-a");
    expect(chat(hub).byId(sent.messageId)?.waitingOn).toBe("lab-a");
    expect(announced()).toBe("lab-a");
    // Its delivery clears it, and the apps hear so.
    waitsForMachine(hub, crid, undefined);
    expect(chat(hub).byId(sent.messageId)?.waitingOn).toBeUndefined();
    expect(announced()).toBeUndefined();
    // Another write's events, a wake's or a steer's, leave the chat alone.
    waitsForMachine(hub, { clientRequestId: "wake:w1:1" }, "lab-a");
    expect(chat(hub).byId(sent.messageId)?.waitingOn).toBeUndefined();
    // Dropped after all (the node refused it): held again, no longer said to wait for the machine.
    waitsForMachine(hub, crid, "lab-a");
    expired(hub, crid);
    const held = chat(hub).byId(sent.messageId);
    expect(held?.waitingOn).toBeUndefined();
    expect(held && chat(hub).isHeld(held)).toBe(true);
  } finally {
    done();
  }
});

test("a reply to the person's own message reaches the lead with it quoted as theirs; one to another person's names nothing", async () => {
  const { call, sends, done } = withFlow();
  const ada = caller("operate", true, { personId: "p_ada", name: "Ada" });
  const bo = caller("operate", true, { personId: "p_bo", name: "Bo" });
  const first = await call(ada, "chat_send", { projectRef: PROJECT, text: "add dark mode", clientRequestId: "c1" });
  const id = first.message.messageId;
  const reply = await call(ada, "chat_send", { projectRef: PROJECT, text: "> add dark mode\n\nand a toggle", clientRequestId: "c2", replyTo: { messageId: id, part: 0 } });
  expect(reply.message.replyTo).toEqual({ messageId: id, part: 0 });
  expect(sends.at(-1)?.text).toMatch(/Replying to their own message at \d\d:\d\d UTC:\n> add dark mode\n\nand a toggle/);
  // A reply to that reply quotes its words, not its own one-line quote.
  await call(ada, "chat_send", { projectRef: PROJECT, text: "> and a toggle\n\nin settings", clientRequestId: "c3", replyTo: { messageId: reply.message.messageId, part: 0 } });
  expect(sends.at(-1)?.text).toMatch(/Replying to their own message at \d\d:\d\d UTC:\n> and a toggle\n\nin settings/);
  const other = await call(bo, "chat_send", { projectRef: PROJECT, text: "> add dark mode\n\nme too", clientRequestId: "c4", replyTo: { messageId: id, part: 0 } });
  expect(other.message.replyTo).toBeUndefined();
  expect(sends.at(-1)?.text).not.toContain("Replying to");
  done();
});
