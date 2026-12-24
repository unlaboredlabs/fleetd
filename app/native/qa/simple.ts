// A made-up simple bot, one that helps a person with their days, for this app's pictures and today's app's alike:
// today's "dms-relays" fixture with its first bot turned into one that asks, works, plans and keeps things.
//
//   bun app/native/qa/simple.ts app/desktop/fixtures/native-simple.json
//   FLEETD_FIXTURE=native-simple cargo run -p ui --example scenes -- --scene panel-simple --snap simple.png
import { readFileSync, writeFileSync } from "node:fs";

const [out] = process.argv.slice(2);
if (out === undefined) throw new Error("bun app/native/qa/simple.ts <file>");
const fixture = JSON.parse(readFileSync(new URL("../../desktop/fixtures/dms-relays.json", import.meta.url), "utf8"));
type Call = { tool: string; input?: Record<string, any>; outcome: { ok: boolean; output?: any } };
const snapshot = fixture.frames.find((f: any) => (f.frame ?? f).snapshot);
const { projects, chats } = (snapshot.frame ?? snapshot).snapshot;
const projectRef = { machineId: projects[0].machineId, projectId: projects[0].projectId };
const now = Date.parse(fixture.now);
const [MIN, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];
const iso = (ago: number) => new Date(now - ago).toISOString();
const answer = (tool: string, input: unknown, output: unknown) => ({ tool, input, outcome: { ok: true, output } });

let seq = 0;
const say = (author: string, ago: number, text: string, more: object = {}) => {
  const id = ++seq;
  return { messageId: `m${id}`, projectRef, seq: id, author, text, attachments: [], createdAt: iso(ago), state: "final", ...more };
};
/** Words, then a card that asks with its answers. */
const ask = (ago: number, before: string, question: string, options?: string[]) => {
  const parts = [{ start: 0, end: before.length }, { start: before.length, end: before.length + question.length, block: { v: 1, kind: "ask", question, ...(options && { options }) } }];
  return say("lead", ago, before + question, { parts: before ? parts : parts.slice(1) });
};
const card = (ago: number, item: object) => say("lead", ago, "", { item: { machineId: "devbox", state: "open", ...item } });

const book = ask(38 * MIN, "I found two places in Alfama that are free on all four nights. Both take a cancellation until 7 November.\n\n", "Which one should I book?", ["Casa do Rio, 412 EUR", "Hotel do Largo, 538 EUR"]);
const dentist = say("lead", 24 * MIN, "The dentist can move you to **Thursday at 9:40** or Friday at 15:10. Which one do you want?");
const pay = card(18 * MIN, {
  kind: "command_approval", requestId: "Q1",
  purchase: { card: { ref: "op://Home/Visa", label: "Visa ending 4242" }, items: [{ name: "Train tickets, two people", amount: "38.50", quantity: 2 }], shop: { domain: "trains.example", name: "Coast Trains" }, total: { amount: "77.00", currency: "EUR" }, sessionId: "B00000000000000000000000000000001" },
});
const signIn = card(12 * MIN, {
  kind: "secret_request", requestId: "Q2", name: "browser.sign_in", text: "Sign in to City Library (library.example): Renew the two books that are due", sink: "fill:devbox:B00000000000000000000000000000002",
  sealTo: "Az+6kf/abi0V7SO+sn4h++sIgyPoNDAneLBDFaJf3TA=",
  secureInput: { site: { domain: "library.example", name: "City Library" }, target: "#f", label: "Sign in to City Library", why: "Renew the two books that are due", sessionId: "B00000000000000000000000000000002", signIn: { fields: ["username", "password"] } },
});
const messages = [
  say("human", 52 * MIN, "can you find us somewhere to stay in Lisbon, 12 to 16 November? quiet, not too far from the river", { delivery: "turn", by: "laptop" }),
  say("lead", 50 * MIN, "On it. I'll look at places in Alfama and Graça under 150 EUR a night."),
  book, dentist, pay, signIn,
  say("human", 6 * MIN, "remind me about the bins tonight pls", { delivery: "turn", by: "laptop" }),
  say("lead", 5 * MIN, "I'll remind you at 19:30, every Monday from now on."),
];
// In the order they were made, numbered by it.
const waiting = [book, dentist, pay, signIn];
messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).forEach((m, i) => Object.assign(m, { seq: i + 1, messageId: `m${i + 1}` }));
waiting.sort((a, b) => a.seq - b.seq);

const state = { projectRef, needsYou: true, leadWorking: false, lastSeq: messages.length, lastMessageAt: iso(5 * MIN) };
Object.assign(projects[0], { title: "Home", simpleMode: true, threads: { failed: 0, idle: 1, running: 1, waiting: 0 } });
chats[0] = state;

const task = (n: number, name: string, prompt: string, ahead: number, cron?: string, more: object = {}) => ({
  projectRef, createdBy: "human", createdAt: iso(9 * DAY), updatedAt: iso(9 * DAY), automationId: `au_home${n}`, name, prompt,
  schedule: cron ? { cron, tz: "UTC" } : { at: iso(-ahead) }, webhook: false, paused: false, nextRunAt: iso(-ahead), ...more,
});
const night = (days: number, h: number, m = 0) => Date.UTC(2026, 9, 19 + days, h, m) - now;
const automations = [
  task(1, "Plan the week's meals", "Look at what's left in the pantry list, plan five dinners and write the shopping list. Nothing with peanuts.", night(5, 9), "0 9 * * 6"),
  task(2, "Put the bins out", "Put the bins out", night(0, 19, 30), "30 19 * * 1"),
  task(3, "Check in for the flight to Lisbon and send both boarding passes", "Check in for TP 533 as soon as it opens, seats together, and send both boarding passes here.", night(23, 7, 15)),
  task(4, "Morning look at the calendar", "What is on today, and what needs leaving early for.", night(1, 7), "0 7 * * *"),
  task(5, "Old reminder", "Paused by hand.", night(1, 8), "0 8 * * *", { paused: true }),
  task(6, "Watch the parcel", "Watch the parcel", HOUR, "0 * * * *", { watch: { kind: "other", every: "hour", profile: "medium" } }),
];

const calls = (fixture.calls as Call[]).filter((c) => c.tool !== "agents_list" && c.tool !== "work_list" && !(c.input?.["projectRef"]?.projectId === projectRef.projectId));
const board = (fixture.calls as Call[]).find((c) => c.tool === "orders_board" && c.input?.["projectRef"]?.projectId === projectRef.projectId)!.outcome.output;
const order = (n: number, title: string) => ({ ...board.orders[0], workstreamId: `W${n}`, projectRef, title, state: "open", createdAt: iso(n * HOUR) });
const orders = [order(1, "Compare the four quotes for the kitchen tap"), order(2, "Find a quiet place in Lisbon for 12 to 16 November, near the river, and hold it until Friday")];
const mine = [
  answer("chat_history", { projectRef, waiting: true }, { messages: waiting, moreBefore: false, moreAfter: false, state }),
  answer("chat_history", { projectRef, after: messages.length }, { messages: [], moreBefore: true, moreAfter: false, state }),
  answer("chat_history", { projectRef }, { messages, moreBefore: false, moreAfter: false, state }),
  answer("orders_board", { projectRef }, { ...board, orders }),
  answer("automation_list", { projectRef }, { automations }),
  answer("chat_message_pins", { projectRef }, { pins: [{ messageId: "m2", seq: 2, author: "lead", text: messages[1]!.text, createdAt: messages[1]!.createdAt, pinnedAt: iso(9 * MIN), pinnedBy: { personId: "ada", name: "Ada Okafor" } }] }),
  answer("artifacts_list", { projectRef }, { artifacts: [], files: [{ attachmentId: "F1", name: "lisbon-places.pdf", mime: "application/pdf", bytes: 184_000, messageId: "m4", createdAt: iso(38 * MIN), by: "lead" }] }),
  answer("browser_sessions", { projectRef }, {
    retention: { retentionDays: 30, maxGbPerProject: 20 }, waits: [],
    sessions: [{
      sessionId: "B10a4c6e8f0a2b4c6d8e0f1a2b3c4d5e6", projectRef, threadId: "lead", machineId: "devbox", purpose: "Book the restaurant", state: "live", control: "agent", startedAt: iso(3 * MIN),
      takeoverReason: "The restaurant's page shows a captcha. Solve it, then hand back.", asked: { at: iso(2 * MIN), reason: "The restaurant's page shows a captcha. Solve it, then hand back." },
    }],
  }),
];
fixture.calls = [...mine, ...calls];
fixture.frames = [snapshot];
fixture.name = "native-simple";
fixture.state.features = [...new Set([...fixture.state.features, "browser_sessions", "artifacts", "chat_find_pins"])];
writeFileSync(out, JSON.stringify(fixture));
