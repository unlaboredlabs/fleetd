// A lead turn posts one message: its last text, after its last tool call. Narration it wrote between tool calls never
// reaches the chat (W810): "Now the Antigravity order." posted as a bubble on 2026-11-22, drawn by claude's mid-turn
// "the user hasn't heard from you" reminder, which leads no longer get.
import { expect, test } from "bun:test";
import { registerLeadCalls } from "../src/hub/chat/calls.ts";
import { mirror } from "../src/hub/chat/flow.ts";
import { completedRuns, leadMessages, type ThreadMessage } from "../src/hub/chat/history.ts";
import { chat } from "../src/hub/chat/index.ts";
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
  const messages = [text("a", "r1", update.join("\n\n"))];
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
    const event = events(hub).page(0, ["chat.message"]).events[0]!;
    const push = (message: typeof reply) => switchOf(event, { kind: "message", project: PROJECT }, message);
    expect({ waiting: c.state(PROJECT, false).needsYou, push: push(reply) }).toEqual({ waiting: false, push: "finished" });
    expect(events(hub).page(0, ["chat.waiting"]).events.map((e) => e.data)).toEqual([expect.objectContaining({ needsYou: false })]);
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

