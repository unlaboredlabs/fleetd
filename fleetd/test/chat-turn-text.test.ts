// A lead turn posts one message: its last text, after its last tool call. Narration it wrote between tool calls never
// reaches the chat (W810): "Now the Antigravity order." posted as a bubble on 2026-11-22, drawn by claude's mid-turn
// "the user hasn't heard from you" reminder, which leads no longer get.
import { expect, test } from "bun:test";
import { questionParts } from "../../app/desktop/src/shared/chatQuestions.ts";
import { registerLeadCalls } from "../src/hub/chat/calls.ts";
import { mirror } from "../src/hub/chat/flow.ts";
import { completedRuns, leadMessages, type ThreadMessage } from "../src/hub/chat/history.ts";
import { chat } from "../src/hub/chat/index.ts";
import { asksQuestion } from "../src/hub/chat/rules.ts";
import { executors } from "../src/hub/executor/index.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { switchOf } from "../src/hub/push/payload.ts";
import { events } from "../src/hub/store/events.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const AT = "2026-11-22T16:30:00Z";
const text = (id: string, runId: string, t: string): ThreadMessage => ({ id, runId, role: "assistant", text: t, createdAt: AT });

test("each completed turn posts its own last text; a turn still going, stopped or failed posts none, whichever came after", () => {
  const messages = [text("a", "r1", "Now the Antigravity order."), text("b", "r2", "Looking."), text("c", "r2", "Second answer."), text("d", "r3", "Now the next order."), text("e", "r4", "Now the writers.")];
  const runs = [
    { id: "r1", status: "interrupted" },
    { id: "r2", status: "completed" },
    { id: "r3", status: "failed" },
    { id: "r4", status: "running" },
  ];
  expect(leadMessages("lead-1", messages, completedRuns(runs)).map((m) => m.text)).toEqual(["Second answer."]);
  // A text with no run stands alone, as before.
  expect(leadMessages("lead-1", [{ id: "x", role: "assistant", text: "Hi.", createdAt: AT }, { id: "y", role: "assistant", text: "There.", createdAt: AT }], new Set()).map((m) => m.text)).toEqual(["Hi.", "There."]);
});

/** A hub with a lead whose session holds `messages`, its chat read. */
async function lead(messages: ThreadMessage[]) {
  const t = testHub();
  leads(t.hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: AT, sessionGeneration: 1 });
  await chat(t.hub).readHistory(PROJECT, () => []);
  /** The session's runs, as its node says each one is. */
  const runs = new Map<string, string>();
  Object.assign(executors(t.hub).views, { messages: async () => messages, runs: async () => [...runs].map(([id, status]) => ({ id, status })) });
  const thread = { machineId: PROJECT.machineId, threadId: "lead-1" };
  /** Run `r` is `status` now. */
  const runIs = (r: string, status: string) => void runs.set(r, status);
  const lead = { projectRef: PROJECT, by: "lead:lab-a/p1", agent: { kind: "lead" as const } };
  registerLeadCalls(t.hub);
  const nudge = (reason: string) => leadCalls(t.hub).handler("nudge")?.(lead, { op: "nudge", reason });
  const texts = () => chat(t.hub).page(PROJECT, undefined, undefined, 50).messages.filter((m) => m.author === "lead").map((m) => m.text);
  return { ...t, thread, runIs, nudge, texts };
}

test("questions the dashboard answers don't ask the person, even on replay", async () => {
  const update = [
    "I’ll redesign Factory around three questions: **Are we shipping faster? How much are we shipping? What’s slowing us down?**",
    "- Order-to-merge trend with median and slowest 10% (p90).\n- Throughput and comparisons against the previous period.\n- Time spent in review, fixes, queues and CI.\n- Click any spike to see the individual changes behind it.",
    "One prominent trend chart, restrained supporting visuals and deeper details on demand. No overwhelming wall of metrics.",
  ];
  const messages = [text("a", "r1", update.map((paragraph) => `[reply:info] ${paragraph}`).join("\n\n"))];
  const { hub, thread, runIs, done } = await lead(messages);
  try {
    runIs("r1", "completed");
    await mirror(hub, PROJECT, thread);
    await mirror(hub, PROJECT, thread);
    const c = chat(hub);
    const page = c.page(PROJECT, undefined, undefined, 10);
    expect(page.messages).toHaveLength(1);
    const reply = page.messages[0]!;
    expect(reply.parts?.map((p) => reply.text.slice(p.start, p.end))).toEqual(update);
    expect(reply.parts?.map((p) => p.reply)).toEqual(["info", "info", "info"]);
    const event = events(hub).page(0, ["chat.message"]).events[0]!;
    const push = (message: typeof reply) => switchOf(event, { kind: "message", project: PROJECT }, message);
    expect({ waiting: c.state(PROJECT, false).needsYou, push: push(reply) }).toEqual({ waiting: false, push: "finished" });
    expect(events(hub).page(0, ["chat.waiting"]).events.map((e) => e.data)).toEqual([expect.objectContaining({ needsYou: false })]);
    const legacy = c.add(PROJECT, { author: "lead", text: update.join("\n\n") }).message;
    expect(legacy.text).toBe(reply.text);
    expect([c.state(PROJECT, false).needsYou, push(legacy)]).toEqual([true, "needsMe"]);
    c.add(PROJECT, { author: "human", text: "Thanks" });
    const question = c.add(PROJECT, { author: "lead", text: "**Use p90 or p95?**" }).message;
    expect(c.state(PROJECT, false).needsYou).toBe(true);
    c.add(PROJECT, { author: "human", text: "p90", replyTo: { messageId: question.messageId, part: 0 } });
    expect(c.state(PROJECT, false).needsYou).toBe(false);
    const ask = c.add(PROJECT, { author: "lead", text: '```fleetd-block\n{"v":1,"kind":"ask","question":"Choose a range","options":["Week","Month"]}\n```' }).message;
    expect(c.state(PROJECT, false).needsYou).toBe(true);
    expect(push(ask)).toBe("needsMe");
  } finally {
    done();
  }
});

test("the lead's intent stays with its own bubble through storage, replay and a reply", async () => {
  const words = "What name works best?";
  const messages = [text("a", "r1", `[reply:info] ${words}`)];
  const { hub, thread, runIs, done } = await lead(messages);
  try {
    const store = chat(hub);
    runIs("r1", "completed");
    await mirror(hub, PROJECT, thread);
    const event = events(hub).page(0, ["chat.message"]).events[0]!;
    const page = () => store.page(PROJECT, undefined, undefined, 10).messages;
    const push = (message: ReturnType<typeof page>[number]) => switchOf(event, { kind: "message", project: PROJECT }, message);
    expect(page()[0]).toMatchObject({ text: words, parts: [{ start: 0, end: words.length, reply: "info" }] });
    expect([store.state(PROJECT, false).needsYou, push(page()[0]!)]).toEqual([false, "finished"]);
    messages.push(text("b", "r2", `[reply:info] ${words}\n\n[reply:ask] ${words}`));
    runIs("r2", "completed");
    await mirror(hub, PROJECT, thread);
    await mirror(hub, PROJECT, thread);
    expect(page()).toHaveLength(2);
    const ask = page()[1]!;
    expect(ask.parts?.map((part) => ask.text.slice(part.start, part.end))).toEqual([words, words]);
    expect(questionParts(ask.text, ask.parts)).toEqual([{ part: 1, count: 1 }]);
    expect([store.state(PROJECT, false).needsYou, push(ask)]).toEqual([true, "needsMe"]);
    store.add(PROJECT, { author: "human", text: "fleet", replyTo: { messageId: ask.messageId, part: 1 } });
    expect(store.state(PROJECT, false).needsYou).toBe(false);
    const pending = store.add(PROJECT, { author: "lead", text: "", streaming: true }).message;
    const free = store.finish(pending, "[reply:ask] Send the domain name.");
    expect([free.text, push(free)]).toEqual(["Send the domain name.", "needsMe"]);
  } finally {
    done();
  }
});

const changes = "- Added the trend chart\n- Moved details into the drilldown";
const rollout = "1. Release to everyone today.\n2. Start with a pilot.";
const topics = "**Are we shipping faster? How much are we shipping? What’s slowing us down?**";
const metrics = "- Median merge time fell by 10%.\n- We shipped 24 changes.";
const refresh = "The charts refresh daily.";
const choices = "For the dashboard, two questions:\n\n1. Public or private?\n2. Ship now?";
const reportChoices = "The dashboard will show:\n\n1. Public or private?\n2. Ship now?";
const recommendations = "- I recommend private.\n- I recommend waiting until tomorrow.";
const pick = "Pick one for each before I publish.";
const releaseChoices = "- Public or private? I recommend private.\n- Ship now? I recommend waiting.";
for (const [posted, waiting, part = 0, count = 1, unmarked = true] of [
  [`For this release:\n\n${releaseChoices}\n\nReply with your choices before I publish.`, true, 1, 2],
  [`For this release: **Public or private? Ship now?**\n\n${recommendations}\n\nReply with your choices before I publish.`, true],
  ["What changed?\nWe added the trend chart and moved details into the drilldown.", false],
  ["Are we shipping faster?\nMedian merge time fell by 10%.", false],
  ["The dashboard answers: Are we shipping faster? Now I need your decision: public or private?", true],
  [`${choices}\n${recommendations}\n\nReply with your choices before I publish.`, true, 1, 2],
  ["The dashboard answers these questions:\n\n1. Which orders need your attention?\n2. Which are blocked?\nCan you approve this design?", true, 1, 2],
  ["¿Publicamos hoy?", true],
  ["La gráfica responde a esta pregunta: ¿cuánto tarda?", false],
  ["请选一个日期", true, 0, 1, false],
  ["確認しました。", false, 0, 1, false],
  [`The dashboard will show:\n\n1. Are we shipping faster?\n2. How much are we shipping?\n${metrics}\n\n${refresh}`, false],
  [`The dashboard will show:\n\n1. Are we shipping faster?\n2. How much are we shipping?\n${refresh}\n\n${metrics}`, false],
  [`The dashboard will show: Are we shipping faster? How much are we shipping?\n${metrics}\n\n${refresh}`, false],
  [`${choices}\n${pick}\n\n${recommendations}`, true, 1, 2],
  [`${choices}\n${recommendations}\n\n${pick}`, true, 1, 2],
  [`${reportChoices}\n${pick}\n\n${recommendations}`, true, 1, 2],
  [`${reportChoices}\n${recommendations}\n\n${pick}`, true, 1, 2],
  ["The dashboard answers these questions: Which projects need your attention: blocked or overdue? Which builds failed?\n\nEach gets a chart.", false],
  ["Should I ship this design?\nI recommend launching on Friday.", true],
  [`The dashboard will answer: ${topics}\n\n- Order-to-merge trend with median and slowest 10% (p90).\n- Throughput and comparisons against the previous period.\n- Time spent in review, fixes, queues and CI.\n- Click any spike to see the individual changes behind it.\n\nOne prominent trend chart, restrained supporting visuals and deeper details on demand. No overwhelming wall of metrics.`, false],
  ["The dashboard answers these questions for you:\n\n1. Which builds failed?\n2. How often do we ship?\n\nEach gets a chart.", false],
  ["The dashboard answers: Are we shipping faster? I need your decision: public or private?", true],
  ["Two decisions for you:\n\n1. Public or private?\n2. Ship now?\n\nEach requires your approval before I proceed.", true, 1, 2],
  ["I need two decisions from you: Public or private? Ship now?\n\nEach requires your approval.", true],
  ["The dashboard answers these questions: Which projects need your attention? Which builds failed?\n\nEach gets a chart.", false],
  ["The dashboard answers these questions:\n\n1. Which orders need your attention?\n2. Which are blocked?", false],
  ["The dashboard will show: Are we shipping faster? How much are we shipping? What’s slowing us down?\n\n- Order-to-merge trend.\n- Throughput.\n- Time in review.", false],
  ["The dashboard will show:\n\n1. Are we shipping faster?\n2. How much are we shipping?\n3. What’s slowing us down?\n\n- Merge time trend\n- Throughput\n- Review delays", false],
  ["Please take a minute to answer two questions:\n\n1. Public or private?\n2. Ship now?", true, 1, 2],
  ["The dashboard answers this question: Are we shipping today?\n\nPlease reply yes or no before noon.", true],
  ["I need your decision on two questions: Public or private? Ship now?\n\n- I recommend private.\n- I recommend waiting until tomorrow.", true],
  ["Why does your team need this feature?\n\n1. Save time\n2. Reduce costs\n3. Other (please specify)", true],
  ["What did we change?\n\n- Added the trend chart.\n- Moved details into the drilldown.", false],
  ["The dashboard covers: Are we shipping faster? How much are we shipping? What’s slowing us down?\n\nEach gets a chart.", false],
  ["The dashboard covers:\n\n1. Are we shipping faster?\n2. How much are we shipping?\n3. What’s slowing us down?\n\nEach gets a chart.", false],
  ["I’d like you to answer two questions:\n\n1. Public or private?\n2. Ship now?", true, 1, 2],
  ["Before I publish, I want you to answer this question: Which domain do you prefer?", true],
  [`What is your preference?\n\n${rollout}`, true],
  [`What rollout works best?\n\n${rollout}`, true],
  ["The dashboard answers these questions: How fast can we ship? What’s slowing us down?", false],
  [`I’ll redesign Factory around three questions: ${topics}\n\n- Order-to-merge trend.\n- Throughput.\n- Time we can save in review.`, false],
  [`The dashboard covers three questions: ${topics}\n\n- Order-to-merge trend.\n- Throughput.\n- Time in review.`, false],
  ["I’ll redesign Factory around three questions: **Are we shipping faster? How much are we shipping? What’s slowing us down?**\n\nI’ll show each answer in its own chart.", false],
  ["The report answers this question: Are we shipping today?", false],
  ["Dashboard launch: Are we shipping today?\n\nReply yes or no before noon.", true],
  ["Dashboard launch: Are we shipping today?", true],
  ["I’ll wait for an answer to this question: Which format works best?\n\n- Short summary\n- Full changelog", true],
  ["What format?\n\n- A short summary\n- A full changelog", true],
  ["What size do you want?\n\n- Short summary with highlights.\n- Full report and charts.", true],
  ["The dashboard answers: Are we shipping faster? Can you approve this?", true],
  [`What has changed?\n\n${changes}`, false],
  [`What changed?\n\n${changes}`, false],
  [`Which change should ship?\n\n${changes}`, true],
] as const) {
  const marked = posted.split("\n\n").map((words, index) => `[reply:${waiting && index === part ? "ask" : "info"}] ${words}`).join("\n\n");
  for (const [input, asks] of [[posted, unmarked], [marked, waiting]] as const) {
    test(`stored ${input === posted ? "legacy" : "marked"} reply ${asks ? "waits" : "finishes"}: ${posted.replaceAll("\n", " ")}`, () => {
      const { hub, done } = testHub();
      try {
        const store = chat(hub);
        store.add(PROJECT, { author: "lead", text: input });
        const message = store.page(PROJECT, undefined, undefined, 10).messages[0]!;
        const event = events(hub).page(0, ["chat.message"]).events[0]!;
        const push = switchOf(event, { kind: "message", project: PROJECT }, message);
        expect(message.text).toBe(posted);
        expect([store.state(PROJECT, false).needsYou, push]).toEqual(asks ? [true, "needsMe"] : [false, "finished"]);
        expect(asksQuestion(posted)).toBe(unmarked);
        expect(asksQuestion(message.text, message.parts)).toBe(asks);
        const targets = questionParts(message.text, message.parts);
        if (asks && !waiting) expect(targets.length).toBeGreaterThan(0);
        else expect(targets).toEqual(asks ? [{ part, count }] : []);
        store.add(PROJECT, { author: "human", text: "Thanks" });
        expect(store.state(PROJECT, false).needsYou).toBe(false);
      } finally {
        done();
      }
    });
  }
}

const loose = "1. Are we shipping faster?\n\n2. How much are we shipping?\n\n3. What’s slowing us down?";
const bullets = "- Are we shipping faster? Yes.\n\n- How much? Twelve.";
const card = '```fleetd-block\n{"v":1,"kind":"ask","question":"Pick a range","options":["Week","Month"]}\n```';
for (const [posted, visible, targets] of [
  [`[reply:info] Context.\n\n${card}`, ["Context.", card], [{ part: 1, count: 1 }]],
  [`[reply:other] Context.\n\n${card}`, ["[reply:other] Context.", card], [{ part: 1, count: 1 }]],
  ["[reply:info] [reply:ask] Send a date.", ["Send a date."], [{ part: 0, count: 1 }]],
  ["[reply:other] When?\n\n[reply:info] Context.", ["[reply:other] When?", "Context."], [{ part: 0, count: 1 }]],
  [`[reply:info] I’ll redesign Factory around three questions:\n\n[reply:info] ${loose}\n\nEach gets a chart.`, ["I’ll redesign Factory around three questions:", loose, "Each gets a chart."], []],
  [`[reply:info] I’ll redesign Factory around three questions:\n\n${loose}\n\nEach gets a chart.`, ["I’ll redesign Factory around three questions:", loose, "Each gets a chart."], [{ part: 1, count: 3 }]],
  [`[reply:info] For this release:\n\n${releaseChoices}`, ["For this release:", releaseChoices], [{ part: 1, count: 2 }]],
  [`[reply:info] The dashboard answers these questions:\n\n${bullets}`, ["The dashboard answers these questions:", bullets], [{ part: 1, count: 2 }]],
  [`[reply:info] The dashboard answers these questions:\n\n[reply:info] ${bullets}`, ["The dashboard answers these questions:", bullets], []],
  [`[reply:info] ${loose}`, [loose], []],
  [`[reply:info] ${bullets}`, [bullets], []],
  [`[reply:info] ${bullets}\n\n[reply:ask] ${loose}`, [bullets, loose], [{ part: 1, count: 3 }]],
] satisfies [string, string[], ReturnType<typeof questionParts>][]) {
  test(`bubble intent survives storage: ${posted.replaceAll("\n", " ")}`, () => {
    const { hub, done } = testHub();
    try {
      const store = chat(hub);
      store.add(PROJECT, { author: "lead", text: posted });
      const message = store.page(PROJECT, undefined, undefined, 10).messages[0]!;
      const event = events(hub).page(0, ["chat.message"]).events[0]!;
      const push = switchOf(event, { kind: "message", project: PROJECT }, message);
      expect([store.state(PROJECT, false).needsYou, push]).toEqual(targets.length ? [true, "needsMe"] : [false, "finished"]);
      expect(questionParts(message.text, message.parts)).toEqual(targets);
      expect(message.parts?.map((part) => message.text.slice(part.start, part.end))).toEqual(visible);
    } finally {
      done();
    }
  });
}

test("a stopped turn's narration never posts, not when the next turn runs nor once it ends", async () => {
  const messages: ThreadMessage[] = [text("a", "r1", "Now the Antigravity order.")];
  const { hub, thread, runIs, texts, done } = await lead(messages);
  runIs("r1", "interrupted");
  await mirror(hub, PROJECT, thread);
  runIs("r2", "running");
  messages.push(text("b", "r2", "Looking at it again."));
  await mirror(hub, PROJECT, thread);
  expect(texts()).toEqual([]);
  messages.push(text("c", "r2", "The Antigravity order is in."));
  runIs("r2", "completed");
  await mirror(hub, PROJECT, thread);
  expect(texts()).toEqual(["The Antigravity order is in."]);
  done();
});

