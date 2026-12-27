// The chat flow (nudges.rs, project_lead/recall.rs): chat_send starting and reaching the
// lead, chat_stop and project_stop, nudge, chat_search and chat_read, chat_nudge_clear.
import { expect, test } from "bun:test";
import type { ChatItem } from "../src/shared/contracts.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { registerLeadCalls } from "../src/hub/chat/calls.ts";
import { chat } from "../src/hub/chat/index.ts";
import { githubApps } from "../src/hub/github_app/index.ts";
import { chatState, states, settleConnects, expired, waitsForMachine } from "../src/hub/chat/flow.ts";
import { mcpServers } from "../src/hub/mcp_servers/index.ts";
import { againLine } from "../src/hub/chat/resend.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { startIntro } from "../src/hub/projects/intro.ts";
import { type SendOpts, WriteQueue } from "../src/hub/queue/index.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { events } from "../src/hub/store/events.ts";
import { OFFER_SOURCE, offerText } from "../src/hub/watchers/checkin.ts";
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
  return { ...t, tools, launches, sends, call };
}

const human = caller("operate", true);

test("the first request overtakes the hello: its answer clears the opening question in Status and waiting history", () => {
  const { hub, done } = testHub();
  try {
    const messages = chat(hub);
    messages.add(PROJECT, { author: "human", text: "Write a haiku.", held: true });
    const hello = messages.add(PROJECT, { author: "lead", text: "[reply:ask] What should we work on?" });
    expect(hello.message.addressed).toEqual([]);
    expect(chatState(hub, PROJECT).needsYou).toBe(true);
    const result = messages.add(PROJECT, { author: "lead", text: "The haiku" });
    messages.update(result.message.messageId, (message) => {
      message.closed = { workstreamId: "W1", agents: 1, ms: 1000, since: hello.message.createdAt, until: message.createdAt };
      return true;
    });
    expect(chatState(hub, PROJECT).needsYou).toBe(false);
    expect(messages.waitingPage(PROJECT, undefined, undefined, 10).messages).toEqual([]);
  } finally {
    done();
  }
});

const askCard = (question: string, options = ["Lean", "Full"]) => `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", question, options })}\n\`\`\``;

const approval = { kind: "command_approval", requestId: "Q1", machineId: PROJECT.machineId, state: "open" } as const;
const secret = { kind: "secret_request", requestId: "Q2", name: "test.key", text: "For the build", sink: "env:devbox:BUILD", state: "open" } as const;

test("approving a card alone clears the lead's question from chat state, waiting history and wakes", () => {
  const { hub, done } = testHub();
  try {
    const c = chat(hub);
    const ada = { personId: "p_ada", name: "Ada" };
    hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_ada', 'Ada', 'member', 1)");
    const card = c.item(PROJECT, approval, ada);
    const words = "Can you approve the card?";
    const { message } = c.add(PROJECT, { author: "lead", text: `[reply:card] ${words}` });
    expect(states(hub, human)[0]).toMatchObject({ needsYou: true, needsYouFor: [ada.personId], openItems: [{ messageId: card.messageId }] });
    c.updateItem(approval.requestId, { ...approval, state: "approved" });
    expect(chatState(hub, PROJECT).needsYou).toBe(false);
    const row = states(hub, human)[0];
    expect(row?.needsYou).toBe(false);
    expect(row?.needsYouFor).toBeUndefined();
    expect(c.waitingPage(PROJECT, undefined, undefined, 10).messages).toEqual([]);
    expect(leads(hub).wakes.digestToSend(PROJECT).text).not.toContain(words);
    expect(c.byId(message.messageId)).toMatchObject({ text: words, parts: [{ reply: "info" }] });
  } finally {
    done();
  }
});

test("only open cards wait, including a sign-in, a secret and an expiring command", () => {
  const { hub, done } = testHub();
  try {
    const c = chat(hub);
    const cases: ChatItem[] = [
      { ...approval, state: "denied" },
      { ...secret, state: "withdrawn" },
      { ...secret, state: "stored" },
      { ...secret, state: "stored", secureInput: {
        sessionId: "browser", label: "Sign in", site: { name: "Shop", domain: "shop.example" },
        target: "#code", why: "To sign in", signIn: { fields: ["otp"] },
      } },
      { ...approval, state: "denied", by: "hub", note: "The order closed.", taskGated: {
        machineId: "devbox", machineName: "devbox", taskId: "T1", confirmationId: "confirm", class: "irreversible",
        cwd: "/srv/shop", argv: ["true"], timeoutSec: 60, reason: "Clean up",
      } },
    ];
    for (const [i, item] of cases.entries()) {
      const requestId = `Q${i + 1}`;
      c.item(PROJECT, { ...item, requestId, state: "open" });
      c.add(PROJECT, { author: "lead", text: "[reply:card] Can you answer the card?" });
      expect(c.questions(PROJECT)).toEqual([]);
      expect(chatState(hub, PROJECT).needsYou).toBe(true);
      c.updateItem(requestId, { ...item, requestId });
      expect(chatState(hub, PROJECT).needsYou).toBe(false);
    }
  } finally {
    done();
  }
});

test("two cards both need answers and a separate ask still needs a reply", () => {
  const { hub, done } = testHub();
  try {
    const c = chat(hub);
    const first = c.item(PROJECT, approval);
    const second = c.item(PROJECT, secret);
    c.add(PROJECT, { author: "lead", text: "[reply:card] Can you answer both cards?" });
    const waiting = () => c.waitingPage(PROJECT, undefined, undefined, 10).messages.map((m) => m.messageId);
    expect(waiting()).toEqual([first.messageId, second.messageId]);
    c.updateItem(secret.requestId, { ...secret, state: "stored" });
    expect(waiting()).toEqual([first.messageId]);
    expect(chatState(hub, PROJECT).needsYou).toBe(true);
    c.updateItem(approval.requestId, { ...approval, state: "denied" });
    expect(chatState(hub, PROJECT).needsYou).toBe(false);

    c.item(PROJECT, { ...approval, requestId: "Q3" });
    const mixed = c.add(PROJECT, { author: "lead", text: "[reply:card] Can you approve?\n\n[reply:ask] Which day?" }).message;
    c.updateItem("Q3", { ...approval, requestId: "Q3", state: "approved" });
    expect(waiting()).toEqual([mixed.messageId]);
    expect(chatState(hub, PROJECT).needsYou).toBe(true);
    expect(mixed.parts?.map((p) => p.reply)).toEqual(["info", "ask"]);
    const digest = leads(hub).wakes.digestToSend(PROJECT).text;
    expect(digest).toContain(`- ${mixed.messageId} Which day?`);
    expect(digest).not.toContain("Can you approve?");
    c.add(PROJECT, { author: "human", text: "Monday" });
    expect(chatState(hub, PROJECT).needsYou).toBe(false);

    // Nothing about position or wording alone links an old, unmarked question to a card.
    c.item(PROJECT, { ...approval, requestId: "Q4" });
    const old = c.add(PROJECT, { author: "lead", text: "Can you approve?" }).message;
    c.updateItem("Q4", { ...approval, requestId: "Q4", state: "approved" });
    expect(waiting()).toEqual([old.messageId]);
  } finally {
    done();
  }
});

test("answering an inline approval leaves a separate marked question in the chat and wake", () => {
  const { hub, done } = testHub();
  try {
    const c = chat(hub);
    c.add(PROJECT, { author: "human", text: "Prepare our launch" });
    const card = askCard("Approve the draft?", ["Approve", "Deny"]);
    const { messageId } = c.add(PROJECT, {
      author: "lead",
      text: `[reply:card] Can you approve?\n\n${card}\n\nReady?\n\n[reply:ask] Which day should I publish?`,
    }).message;
    c.add(PROJECT, { author: "human", text: "Approve", replyTo: { messageId, part: 1 } });
    expect(chatState(hub, PROJECT).needsYou).toBe(true);
    expect(leads(hub).wakes.digestToSend(PROJECT).text).toContain(`- ${messageId} Which day should I publish?`);
    c.add(PROJECT, { author: "human", text: "Monday", replyTo: { messageId, part: 3 } });
    expect(chatState(hub, PROJECT).needsYou).toBe(false);
  } finally {
    done();
  }
});

test("a card marker split across stream frames stays out of history and deltas", () => {
  const { hub, done } = testHub();
  try {
    const c = chat(hub);
    const frames: [number, string][] = [];
    c.subscribe(({ offset, append }) => frames.push([offset, append]));
    const stream = c.add(PROJECT, { author: "lead", streaming: true, text: "[reply:ca" }).message;
    const history = () => c.page(PROJECT, undefined, undefined, 10).messages[0]?.text;
    expect(history()).toBe("");
    c.append(stream, "rd] Ready?\n\n[m12] [rep");
    expect(history()).toBe("Ready?\n\n");
    c.append(stream, "ly:ask] Which day?");
    expect(frames).toEqual([[0, "Ready?\n\n"], [8, "Which day?"]]);
    const final = c.finish(stream, "[reply:card] Ready?\n\n[m12] [reply:ask] Which day?");
    expect(final.text).toBe("Ready?\n\nWhich day?");
    expect(final.parts?.map((p) => p.reply)).toEqual(["info", "ask"]);
  } finally {
    done();
  }
});

test("a question the lead takes back closes with the message that says so: card, words, banner and dot, with no wake", async () => {
  const { call, hub, done } = withFlow();
  try {
    const wakes: unknown[] = [];
    leads(hub).wakes.trigger = (_, trigger) => { wakes.push(trigger); };
    const c = chat(hub);
    const card = c.add(PROJECT, { author: "lead", text: `[reply:info] One thing first.\n\n${askCard("Where does the list live?")}`, nudge: "Pick one" }).message;
    const words = c.add(PROJECT, { author: "lead", text: "[reply:ask] Tell me the sender's name" }).message;
    const other = c.add(PROJECT, { author: "lead", text: "[reply:ask] Which colour?" }).message;
    // The lead's state names each by its id, with the words that close it.
    const state = leads(hub).wakes.digestToSend(PROJECT).text;
    expect(state).toContain("[closes <its id>]");
    expect(state).toContain(`- ${card.messageId} Where does the list live?`);
    expect(state).toContain(`- ${words.messageId} Tell me the sender's name`);

    const back = c.add(PROJECT, { author: "lead", text: `[reply:info] [closes ${card.messageId}] No need to answer where the list lives: I found it.\n\n[closes ${words.messageId}] [reply:info] The name was in the settings.` }).message;
    expect(back.text).toBe("No need to answer where the list lives: I found it.\n\nThe name was in the settings.");
    expect(c.byId(card.messageId)?.parts?.[1]).toMatchObject({ dismissed: true });
    expect(c.byId(card.messageId)?.nudge?.cleared).toBe("expired");
    expect(c.waitingPage(PROJECT, undefined, undefined, 10).messages.map((m) => m.messageId)).toEqual([other.messageId]);
    expect(leads(hub).wakes.digestToSend(PROJECT).text).not.toContain("Where does the list live?");
    expect(chatState(hub, PROJECT).needsYou).toBe(true);

    // One bubble may take a question back and ask another; an id that is no open question closes nothing.
    const again = c.add(PROJECT, { author: "lead", text: `[closes ${other.messageId}] [closes m999] [reply:ask] Forget the colour: which size?` }).message;
    expect(c.waitingPage(PROJECT, undefined, undefined, 10).messages.map((m) => m.messageId)).toEqual([again.messageId]);
    c.add(PROJECT, { author: "lead", text: `[closes ${again.messageId}] Medium it is.` });
    expect(chatState(hub, PROJECT).needsYou).toBe(false);
    const history = await call(human, "chat_history", { projectRef: PROJECT });
    expect(history.state.needsYou).toBe(false);
    expect(wakes).toEqual([]);
  } finally {
    done();
  }
});

test("a person's first message stops a new bot's hello that hasn't been said, and the next ones join as any do", async () => {
  const { hub, call, launches, sends, done } = withFlow();
  try {
    await startIntro(hub, PROJECT, "later");
    expect(launches).toHaveLength(1);
    const say = (text: string) => call(human, "chat_send", { projectRef: PROJECT, text, clientRequestId: text });
    await say("add dark mode");
    await say("and fix the footer");
    expect(sends).toMatchObject([
      { text: expect.stringContaining("add dark mode"), mode: "now" },
      { text: expect.stringContaining("and fix the footer"), mode: "boundary" },
    ]);
  } finally {
    done();
  }
});

test("a hello already said is left alone by the first message", async () => {
  const { hub, call, sends, done } = withFlow();
  try {
    await startIntro(hub, PROJECT, "later");
    chat(hub).add(PROJECT, { author: "lead", text: "Hi! What do you want to use this bot for?" });
    await call(human, "chat_send", { projectRef: PROJECT, text: "add dark mode", clientRequestId: "c1" });
    expect(sends).toMatchObject([{ mode: "boundary" }]);
  } finally {
    done();
  }
});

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

test("a dismissed ask card is taken as not now and not posted again until a person writes", async () => {
  const { call, hub, done } = withFlow();
  try {
    const wakes: { text?: string }[] = [];
    leads(hub).wakes.trigger = (_, trigger) => { wakes.push(trigger as { text?: string }); };
    const c = chat(hub);
    const ghCard = (repo: string, question: string) =>
      `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", connect: "github", repo, question })}\n\`\`\``;
    const googleCard = (question: string) =>
      `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", connect: "google", question })}\n\`\`\``;

    // Post a GitHub repo card and dismiss it.
    const first = c.add(PROJECT, { author: "lead", text: `Can't reach it.\n\n${ghCard("acme/private", "To read acme/private")}`, createdMs: 1_000 }).message;
    expect(await call(human, "chat_ask_dismiss", { projectRef: PROJECT, messageId: first.messageId, part: 1 })).toEqual({ ok: true });
    expect(c.byId(first.messageId)?.parts?.[1]?.dismissedSeq).toBe(first.seq);
    expect(wakes[0]?.text).toContain("not now");
    expect(wakes[0]?.text).toMatch(/retry|post the same card again/i);

    // Lead tries to post the same repo card again (even reworded) right after dismiss: stripped, prose kept, no Needs you.
    const repeat = c.add(PROJECT, { author: "lead", text: `I retried, still can't reach it.\n\n${ghCard("acme/private", "Grant access to acme/private")}`, createdMs: 2_000 }).message;
    expect(repeat.text).toBe("I retried, still can't reach it.");
    expect(repeat.parts?.some((p) => p.block?.kind === "ask")).toBeFalsy();
    expect(chatState(hub, PROJECT).needsYou).toBe(false);

    // Same on the streamed-message finish() path, while a different repo is still allowed right away.
    const streamed = c.add(PROJECT, { author: "lead", text: "", streaming: true, createdMs: 2_500 }).message;
    const finished = c.finish(streamed, `Still blocked.\n\n${ghCard("acme/private", "Allow acme/private")}`);
    expect(finished.text).toBe("Still blocked.");
    expect(finished.parts?.some((p) => p.block?.kind === "ask")).toBeFalsy();
    const otherRepo = c.add(PROJECT, { author: "lead", text: ghCard("acme/other", "To read acme/other"), createdMs: 2_800 }).message;
    expect(otherRepo.parts?.[0]?.block).toMatchObject({ kind: "ask", connect: "github", repo: "acme/other" });

    // Any later human message clears the dismissal, even without naming GitHub or the repo.
    c.add(PROJECT, { author: "human", text: "ok I'm ready to connect the repo now, send the card again", createdMs: 3_000 });
    const reopened = c.add(PROJECT, { author: "lead", text: ghCard("acme/private", "To read acme/private"), createdMs: 4_000 }).message;
    expect(reopened.parts?.[0]?.block).toMatchObject({ kind: "ask", connect: "github", repo: "acme/private" });
    expect(chatState(hub, PROJECT).needsYou).toBe(true);

    // Same for Google: immediate repost is stripped; natural follow-up without "google" or a reply to the card both clear it.
    const g1 = c.add(PROJECT, { author: "lead", text: googleCard("To send the email"), createdMs: 5_000 }).message;
    expect(await call(human, "chat_ask_dismiss", { projectRef: PROJECT, messageId: g1.messageId, part: 0 })).toEqual({ ok: true });
    const g2 = c.add(PROJECT, { author: "lead", text: `Okay.\n\n${googleCard("Connect Google to email")}`, createdMs: 6_000 }).message;
    expect(g2.text).toBe("Okay.");
    expect(g2.parts?.some((p) => p.block?.kind === "ask")).toBeFalsy();
    c.add(PROJECT, { author: "human", text: "Check my inbox please", createdMs: 7_000 });
    const g3 = c.add(PROJECT, { author: "lead", text: googleCard("To check your inbox"), createdMs: 8_000 }).message;
    expect(g3.parts?.[0]?.block).toMatchObject({ kind: "ask", connect: "google" });

    // Dismissing an older Connect card (posted before an earlier human message) still blocks an immediate repost until a newer human message arrives.
    c.add(PROJECT, { author: "human", text: "I'll check it myself for now", createdMs: 9_000 });
    expect(await call(human, "chat_ask_dismiss", { projectRef: PROJECT, messageId: g3.messageId, part: 0 })).toEqual({ ok: true });
    const g4 = c.add(PROJECT, { author: "lead", text: `Sure.\n\n${googleCard("Connect Google")}`, createdMs: 10_000 }).message;
    expect(g4.text).toBe("Sure.");
    expect(g4.parts?.some((p) => p.block?.kind === "ask")).toBeFalsy();
    c.add(PROJECT, { author: "human", text: "ok let's do it", replyTo: { messageId: g3.messageId, part: 0 }, createdMs: 11_000 });
    const g5 = c.add(PROJECT, { author: "lead", text: googleCard("Connect Google"), createdMs: 12_000 }).message;
    expect(g5.parts?.[0]?.block).toMatchObject({ kind: "ask", connect: "google" });

    // Plain asks: exact repost is stripped, updated options are allowed right away, and any later human message unlocks the original.
    const a1 = c.add(PROJECT, { author: "lead", text: askCard("Ship to prod now?", ["Yes", "No"]), createdMs: 13_000 }).message;
    expect(await call(human, "chat_ask_dismiss", { projectRef: PROJECT, messageId: a1.messageId, part: 0 })).toEqual({ ok: true });
    const a2 = c.add(PROJECT, { author: "lead", text: `Checking again.\n\n${askCard("Ship to prod now?", ["Yes", "No"])}`, createdMs: 14_000 }).message;
    expect(a2.text).toBe("Checking again.");
    expect(a2.parts?.some((p) => p.block?.kind === "ask")).toBeFalsy();
    const updatedOptions = c.add(PROJECT, { author: "lead", text: askCard("Ship to prod now?", ["Staging first", "Prod", "Hold"]), createdMs: 14_500 }).message;
    expect(updatedOptions.parts?.[0]?.block).toMatchObject({ kind: "ask", question: "Ship to prod now?", options: ["Staging first", "Prod", "Hold"] });
    c.add(PROJECT, { author: "human", text: "What about shipping?", createdMs: 15_000 });
    const a3 = c.add(PROJECT, { author: "lead", text: askCard("Ship to prod now?", ["Yes", "No"]), createdMs: 16_000 }).message;
    expect(a3.parts?.[0]?.block).toMatchObject({ kind: "ask", question: "Ship to prod now?", options: ["Yes", "No"] });
  } finally {
    done();
  }
});

test("asks closed by the lead ([closes]) or a merged PR are not blocked when asked again", () => {
  const { hub, done } = withFlow();
  try {
    const c = chat(hub);
    const googleCard = (question: string) =>
      `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", connect: "google", question })}\n\`\`\``;

    // Lead takes back a plain ask with [closes mN] and reposts it with no human message in between.
    const first = c.add(PROJECT, { author: "lead", text: askCard("Deploy to prod?"), createdMs: 1_000 }).message;
    c.add(PROJECT, { author: "lead", text: `[closes ${first.messageId}] Hold on, let me check first.`, createdMs: 2_000 });
    expect(c.byId(first.messageId)?.parts?.[0]).toMatchObject({ dismissed: true });
    expect(c.byId(first.messageId)?.parts?.[0]?.dismissedSeq).toBeUndefined();
    const repost = c.add(PROJECT, { author: "lead", text: askCard("Deploy to prod?"), createdMs: 3_000 }).message;
    expect(repost.parts?.[0]?.block).toMatchObject({ kind: "ask", question: "Deploy to prod?" });
    expect(chatState(hub, PROJECT).needsYou).toBe(true);

    // Same for a Connect card taken back with [closes mN].
    const g1 = c.add(PROJECT, { author: "lead", text: googleCard("To send the email"), createdMs: 4_000 }).message;
    c.add(PROJECT, { author: "lead", text: `[closes ${g1.messageId}] Let me verify first.`, createdMs: 5_000 });
    const g2 = c.add(PROJECT, { author: "lead", text: googleCard("To send the email"), createdMs: 6_000 }).message;
    expect(g2.parts?.[0]?.block).toMatchObject({ kind: "ask", connect: "google" });

    // A merge question closed by mergeOver does not block asking the same question for a later PR.
    const merge1 = c.add(PROJECT, { author: "lead", text: askCard("Merge it?"), createdMs: 7_000 }).message;
    c.mergeOver(PROJECT, 12, "https://github.com/acme/web/pull/12");
    expect(c.byId(merge1.messageId)?.parts?.[0]?.dismissed).toBe(true);
    expect(c.byId(merge1.messageId)?.parts?.[0]?.dismissedSeq).toBeUndefined();
    const merge2 = c.add(PROJECT, { author: "lead", text: askCard("Merge it?"), createdMs: 8_000 }).message;
    expect(merge2.parts?.[0]?.block).toMatchObject({ kind: "ask", question: "Merge it?" });
    expect(chatState(hub, PROJECT).needsYou).toBe(true);
  } finally {
    done();
  }
});

test("a Connect ask waits until the service is connected, then says so and wakes the lead once; one sent after settles at once", async () => {
  const { hub, call, done } = withFlow();
  const wakes: unknown[] = [];
  leads(hub).wakes.trigger = (_, trigger) => { wakes.push(trigger); };
  const ask = (connect: string) => `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", connect, question: "To mail your report" })}\n\`\`\``;
  const { message } = chat(hub).add(PROJECT, { author: "lead", text: `${ask("google")}\n\n${ask("notion")}` });
  settleConnects(hub, PROJECT);
  expect(chatState(hub, PROJECT).needsYou).toBe(true);
  expect(wakes).toEqual([]);
  // The person says so in words first: the lead still hears of the connection.
  await call(human, "chat_send", { projectRef: PROJECT, text: "ok, one second", clientRequestId: "wait" });
  wakes.length = 0;
  const google = (status: string) =>
    mcpServers(hub).put({ scope: { kind: "global" }, name: "google", enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: "https://workspace.google.com/" }, provider: "composio", oauth: { status, issuer: "https://accounts.google.com" }, updatedAt: new Date(0).toISOString() } as never);
  google("signed_out");
  settleConnects(hub, PROJECT);
  expect(chat(hub).byId(message.messageId)?.parts?.[0]?.connected).toBeUndefined();
  google("connected");
  settleConnects(hub, PROJECT);
  settleConnects(hub, PROJECT);
  const parts = chat(hub).byId(message.messageId)?.parts;
  expect(parts?.[0]).toMatchObject({ dismissed: true, connected: true });
  expect(parts?.[1]?.connected).toBeUndefined();
  expect(wakes).toEqual([{ kind: "line", line: "event", text: expect.stringContaining("Google is connected") }]);
  done();
});

test("a Connect GitHub ask waits until GitHub reaches its repo, then says so and wakes the lead once with that repo", async () => {
  const { hub, done } = withFlow();
  const wakes: unknown[] = [];
  leads(hub).wakes.trigger = (_, trigger) => { wakes.push(trigger); };
  const card = (repo: string) => `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", connect: "github", repo, question: "To fix your site" })}\n\`\`\``;
  const app = (repositories: string[]) => ({ appId: 7, slug: "fleetd", name: "fleetd", installations: [{ installationId: 1, account: "acme", allRepositories: false, repositoryCount: repositories.length, repositories }] });
  const apps = githubApps(hub);
  const { message } = chat(hub).add(PROJECT, { author: "lead", text: card("acme/web") });
  settleConnects(hub, PROJECT);
  expect(chatState(hub, PROJECT).needsYou).toBe(true);
  // Connected, but the person chose another repo: the card stays, and nothing loops.
  apps.get = () => app(["acme/docs"]) as never;
  settleConnects(hub, PROJECT);
  expect(chat(hub).byId(message.messageId)?.parts?.[0]?.connected).toBeUndefined();
  expect(wakes).toEqual([]);
  apps.get = () => app(["acme/docs", "Acme/Web"]) as never;
  settleConnects(hub, PROJECT);
  settleConnects(hub, PROJECT);
  expect(chat(hub).byId(message.messageId)?.parts?.[0]).toMatchObject({ dismissed: true, connected: true });
  expect(chatState(hub, PROJECT).needsYou).toBe(false);
  expect(wakes).toEqual([{ kind: "line", line: "event", text: expect.stringMatching(/GitHub is connected and reaches acme\/web\. Add it with repo_add now.*without asking the person again/) }]);
  done();
});

test("a Connect card still offered after the person wrote something else can be dismissed, and the lead can take it back", async () => {
  const { hub, call, done } = withFlow();
  try {
    const c = chat(hub);
    const offer = (question: string) => c.add(PROJECT, { author: "lead", text: `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", connect: "google", question })}\n\`\`\`` }).message;
    const part = (messageId: string) => c.byId(messageId)?.parts?.[0];
    const first = offer("To find the mail");
    const second = offer("To save the file");
    await call(human, "chat_send", { projectRef: PROJECT, text: "I found the mail myself", clientRequestId: "found" });
    // Answered in words: neither waits on the person any more, and both still show their button.
    expect(chatState(hub, PROJECT).needsYou).toBe(false);
    expect([part(first.messageId)?.dismissed, part(second.messageId)?.dismissed]).toEqual([undefined, undefined]);

    await call(human, "chat_ask_dismiss", { projectRef: PROJECT, messageId: first.messageId, part: 0 });
    expect(part(first.messageId)?.dismissed).toBe(true);
    const state = leads(hub).wakes.digestToSend(PROJECT).text;
    expect(state).toContain(`- ${second.messageId} To save the file`);
    expect(state).not.toContain("To find the mail");
    c.add(PROJECT, { author: "lead", text: `[closes ${second.messageId}] No need to connect Google.` });
    expect(part(second.messageId)?.dismissed).toBe(true);
  } finally {
    done();
  }
});

test("a question answered beside a Connect card keeps its answer, and the card is dismissed on its own however old it is", () => {
  const { hub, done } = withFlow();
  try {
    const c = chat(hub);
    const connect = (service: "google" | "notion" | "paper") =>
      `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "ask", connect: service, question: "To send the report" })}\n\`\`\``;
    const lead = (...cards: string[]) => c.add(PROJECT, { author: "lead", text: cards.join("\n\n") }).message;
    const dismissed = (messageId: string) => c.byId(messageId)?.parts?.map((p) => p.dismissed === true);

    // Answered with no reply target: only the Connect card is still open.
    const both = lead(askCard("Weekly or monthly?"), connect("google"));
    c.add(PROJECT, { author: "human", text: "Weekly, I'll send it myself" });
    const state = leads(hub).wakes.digestToSend(PROJECT).text;
    expect(state).toContain(`- ${both.messageId} To send the report`);
    expect(state).not.toContain("Weekly or monthly?");
    expect(c.dismissAsk(both, 0)).toBe(false);
    lead(`[closes ${both.messageId}] No need to connect Google.`);
    expect(dismissed(both.messageId)).toEqual([false, true]);

    // The Connect card answered in words, its sibling still waiting.
    const beside = lead(connect("notion"), askCard("Which day?"));
    c.add(PROJECT, { author: "human", text: "I'll mail it myself", replyTo: { messageId: beside.messageId, part: 0 } });
    expect(c.dismissAsk(beside, 0)).toBe(true);
    expect(dismissed(beside.messageId)).toEqual([true, false]);

    const old = lead(connect("paper"));
    for (let i = 0; i < 50; i++) {
      c.add(PROJECT, { author: "human", text: `More ${i}` });
      lead(`Done ${i}`);
    }
    expect(c.dismissAsk(old, 0)).toBe(true);
    expect(dismissed(old.messageId)).toEqual([true]);
  } finally {
    done();
  }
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

test("a question the lead asked in plain words can be dismissed: the dot goes out, and the lead hears it once", async () => {
  const { call, hub, done } = withFlow();
  try {
    const wakes: { text?: string }[] = [];
    leads(hub).wakes.trigger = (_, trigger) => { wakes.push(trigger as { text?: string }); };
    chat(hub).add(PROJECT, { author: "human", text: "Get the build green" });
    const { message } = chat(hub).add(PROJECT, { author: "lead", text: "The build is green.\n\nShall I ship it tonight?" });
    const input = { projectRef: PROJECT, messageId: message.messageId, part: 1 };
    expect(chatState(hub, PROJECT).needsYou).toBe(true);
    // Its first part asks nothing, so there is nothing of it to dismiss.
    await call(human, "chat_ask_dismiss", { ...input, part: 0 });
    expect(chatState(hub, PROJECT).needsYou).toBe(true);
    expect(await call(human, "chat_ask_dismiss", input)).toEqual({ ok: true });
    // Again, from a device that hadn't heard yet: no error, and nothing more to the lead.
    expect(await call(human, "chat_ask_dismiss", input)).toEqual({ ok: true });
    expect(chatState(hub, PROJECT).needsYou).toBe(false);
    const history = await call(human, "chat_history", { projectRef: PROJECT });
    // Its words stay, no answer is written for the person, and an app from before this reads it as asking nothing.
    expect(history.messages).toHaveLength(2);
    expect(history.messages[1]).toMatchObject({ text: message.text, parts: [{}, { reply: "info" }] });
    expect((await call(human, "chat_history", { projectRef: PROJECT, waiting: true })).messages).toEqual([]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.text).toContain("dismissed without an answer");
    expect(wakes[0]?.text).toContain("Shall I ship it tonight?");
    expect(wakes[0]?.text).not.toContain("The build is green");
  } finally {
    done();
  }
});

test("dismissing a chat's questions puts away what the person saw, never an approval or a question that came since", async () => {
  const { call, hub, done } = withFlow();
  try {
    const wakes: { text?: string }[] = [];
    leads(hub).wakes.trigger = (_, trigger) => { wakes.push(trigger as { text?: string }); };
    const c = chat(hub);
    const lead = (text: string) => c.add(PROJECT, { author: "lead", text }).message;
    c.add(PROJECT, { author: "human", text: "Set it up" });
    lead("Which region?");
    const both = lead([askCard("First?"), askCard("Second?")].join("\n\n"));
    c.add(PROJECT, { author: "human", text: "Yes", replyTo: { messageId: both.messageId, part: 0 } });
    const seen = lead("Shall I also rename it?").seq;
    const later = lead("Who signs it off?");
    const item = { kind: "command_approval", requestId: "R1", state: "open", command: "ls", reason: "to look" };
    const { messageId } = c.item(PROJECT, item as never);

    await expect(call(caller("operate"), "chat_ask_dismiss", { projectRef: PROJECT, through: seen })).rejects.toThrow();
    await expect(call(human, "chat_ask_dismiss", { projectRef: PROJECT })).rejects.toThrow();
    expect(await call(human, "chat_ask_dismiss", { projectRef: PROJECT, through: seen })).toEqual({ ok: true });
    // Answered before, it keeps its answer rather than reading as dismissed.
    expect(c.byId(both.messageId)?.parts?.map((p) => p.dismissed === true)).toEqual([false, true]);
    expect((await call(human, "chat_history", { projectRef: PROJECT, waiting: true })).messages.map((m: { messageId: string }) => m.messageId)).toEqual([later.messageId, messageId]);
    expect(wakes).toHaveLength(1);
    for (const asked of ["Which region?", "Second?", "Shall I also rename it?"]) expect(wakes[0]?.text).toContain(asked);
    for (const not of ["First?", "Who signs it off?"]) expect(wakes[0]?.text).not.toContain(not);

    await call(human, "chat_ask_dismiss", { projectRef: PROJECT, through: later.seq });
    // Pressed again with only the approval left: it says so, rather than that it cleared the dot.
    await expect(call(human, "chat_ask_dismiss", { projectRef: PROJECT, through: later.seq })).rejects.toThrow("Open the chat to see it");
    expect(wakes).toHaveLength(2);
    // The approval is still open, and still lights the dot.
    expect(chatState(hub, PROJECT)).toMatchObject({ needsYou: true, openItems: [{ messageId, kind: "command_approval" }] });
    expect(c.byId(messageId)?.item).toMatchObject({ state: "open" });
  } finally {
    done();
  }
});

test("only the first tap replies to the newest check-in, not another lead message", async () => {
  const { hub, call, done } = withFlow();
  try {
    const text = offerText({ text: "Review the changes?", options: ["Review"] });
    const messages = chat(hub);
    messages.add(PROJECT, { author: "lead", text, source: `${OFFER_SOURCE}older` });
    const { message } = messages.add(PROJECT, { author: "lead", text, source: `${OFFER_SOURCE}newer` });
    messages.add(PROJECT, { author: "lead", text, source: "lead:session:later" });
    const tap = (clientRequestId: string) => call(human, "chat_send", { projectRef: PROJECT, text: "review", clientRequestId });
    expect((await tap("first")).message.replyTo).toEqual({ messageId: message.messageId, part: 0 });
    expect((await tap("second")).message.replyTo).toBeUndefined();
  } finally {
    done();
  }
});

test.each(["@0nyel08c/openai/gpt-oss-20b", "gemini-4-neon", "gpt-6.3-astra", "claude-opus-5-5"])("ordinary chat steers a busy %s lead once, without interrupting", async (model) => {
  const { hub, call, sends, done } = withFlow();
  try {
    const say = (text: string) => call(human, "chat_send", { projectRef: PROJECT, text, clientRequestId: text });
    await say("Start the checks");
    store(hub).threadUpsert({ thread: { ...PROJECT, threadId: "lead-1", status: "running", model, lastProgressAt: new Date(hub.clock.now()).toISOString() } as never });
    await say("Skip the next step");
    await say("Skip the next step");
    expect(sends).toHaveLength(1);
    expect(sends).toMatchObject([{ text: expect.stringContaining("Skip the next step"), mode: "boundary" }]);
  } finally {
    done();
  }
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
  expect(sends).toEqual([{ mode: "boundary", text: expect.stringContaining("and a toggle"), crid: `chat:${second.message.messageId}` }]);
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

test("a message its app wrote for another member is refused before anything is stored, and goes with the writer's new key", async () => {
  const { call, tools, hub, launches, done } = withFlow();
  const sam = { ...caller("operate", true, { personId: "p_samsamsa", name: "Sam" }), keyId: "key_sam" };
  const kim = { ...caller("operate", true, { personId: "p_kimkimki", name: "Kim" }), keyId: "key_kim" };
  const message = { projectRef: PROJECT, text: "Sam's words", clientRequestId: "c1", by: "p_samsamsa" };
  // Kim signed in where Sam's message still waited; an agent key is nobody's.
  for (const key of [kim, caller("operate")]) {
    const refused = await tools.call(hub, key, "chat_send", { ...message, again: true });
    expect("error" in refused && refused.error.kind === "tool" && refused.error.error).toMatchObject({ code: "forbidden", reason: "other_member" });
  }
  expect(launches).toEqual([]);
  expect((await call(kim, "chat_history", { projectRef: PROJECT })).messages).toEqual([]);
  // Sam's key is a new one since signing in again: it is the member that counts.
  expect((await call({ ...sam, keyId: "key_sam_2" }, "chat_send", { ...message, again: true })).message).toMatchObject({ text: "Sam's words", person: { personId: "p_samsamsa" } });
  // An older app names nobody: whoever holds the key wrote it.
  expect((await call(kim, "chat_send", { projectRef: PROJECT, text: "Kim's words", clientRequestId: "c2" })).message).toMatchObject({ text: "Kim's words", person: { personId: "p_kimkimki" } });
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
  expect(sends).toEqual([{ mode: "boundary", text: againLine(first.message), crid: `chat:${first.message.messageId}:again:${human.keyId}:c2` }]);
  // Something else is a message of its own.
  await call(human, "chat_send", { projectRef: PROJECT, text: "and a README", clientRequestId: "c3" });
  const history = await call(caller("read"), "chat_history", { projectRef: PROJECT });
  expect(history.messages.filter((m: { author: string }) => m.author === "human").map((m: { text: string }) => m.text)).toEqual(["write hello.txt", "and a README"]);
  done();
}, 30_000);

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
