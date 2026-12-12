// A lead's turn that failed before it replied for a reason nothing else says (a key out of credit, a request the API
// won't take) says why in its chat, once per run, and ends the person's wait: on 2026-12-07 every lead turn on a key
// out of credit failed in a second and the chat said nothing, so the app showed "Waiting for the lead to start" for good.
import { expect, test } from "bun:test";
import type { Trigger } from "../src/hub/api/lead_lines.ts";
import { failedHeld } from "../src/hub/chat/flow.ts";
import { replySource } from "../src/hub/chat/history.ts";
import { chat } from "../src/hub/chat/index.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { failedLine, type LeadModel } from "../src/hub/leads/cut_off.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { picks } from "../src/hub/projects/picks.ts";
import { events } from "../src/hub/store/events.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const THREAD = "lead-1";
const CREDIT = 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}';

async function rig() {
  const t = testHub();
  const { hub, clock } = t;
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: THREAD, startedAt: "2026-11-08T10:00:00Z", sessionGeneration: 1 });
  start(hub);
  const wakes: Trigger[] = [];
  leads(hub).wakes.trigger = (_r, trigger) => void wakes.push(trigger);
  const failed = async (data: Record<string, unknown>, threadId = THREAD) => {
    clock.ms += 1000;
    events(hub).append({ at: new Date(clock.ms).toISOString(), type: "thread.failed", machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId, summary: "failed", data });
    await Bun.sleep(30);
  };
  const activities = () =>
    events(hub)
      .page(0)
      .events.filter((e) => e.type === "chat.activity")
      .map((e) => e.data as { label: string; endsWait?: true });
  return { ...t, wakes, failed, activities };
}

test("a lead's turn refused for a key out of credit says so in its chat, once per run, ends the wait, and wakes nothing", async () => {
  const { hub, wakes, failed, activities, done } = await rig();
  try {
    chat(hub).add(PROJECT, { author: "human", text: "Reply with just the word pong.", delivery: "turn" });
    const refused = { endCause: "failed", runId: "run-1", error: { class: "invalid_request", message: CREDIT } };
    await failed(refused);
    // The same run's end again, and another thread's, say nothing more.
    await failed(refused);
    await failed(refused, "task-1");
    expect(activities()).toEqual([expect.objectContaining({ label: failedLine(CREDIT, false), endsWait: true })]);
    expect(activities()[0]?.label).toContain("out of credit");
    expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.filter((m) => m.author === "system")).toEqual([]);
    expect(wakes).toEqual([]);
    // Another run refused for something else says its own words; a usage limit is the usage layer's to say.
    await failed({ endCause: "failed", runId: "run-2", error: { class: "invalid_request", message: "model: gpt-x is not a model" } });
    await failed({ endCause: "failed", runId: "run-3", error: { class: "usage_limit", message: "usage limit reached" } });
    const [, other] = activities().map((a) => a.label);
    expect(other).toStartWith("The lead couldn’t answer: ");
    expect(other).toContain("(Auto's pick) failed before it replied (“model: gpt-x is not a model”)");
    expect(activities()).toHaveLength(2);
    expect(wakes).toEqual([]);
  } finally {
    done();
  }
});

test("a failed turn's line names the workspace's key and where it is replaced, or the failure's own words", () => {
  expect(failedLine("Credit balance is too low", true)).toBe(
    "The lead couldn’t answer: the workspace’s Anthropic API key is out of credit (Anthropic said “Credit balance is too low”). Buy credits or turn on auto-reload in that key’s Anthropic Console (Billing), put in another key in Settings › AI, or pick another model in Settings › AI › Models, then send your message again.",
  );
  expect(failedLine("", false)).toBe("The lead couldn’t answer: its turn failed before it replied. Send your message again; if it fails the same way, pick another model in Settings › AI › Models.");
});

test("a failed turn names the model and where it was chosen: a bot's own pin points at the bot's settings, not Settings › AI", async () => {
  const { hub, failed, activities, done } = await rig();
  try {
    // On the cloud, Settings › AI said Auto while the bot's own Leads pick held the model that failed, and the line
    // said only "ModelError" and pointed at Settings › AI.
    picks(hub).set(PROJECT, "leads", { model: "openai/gpt-5.4", reasoning: "high" });
    await failed({ endCause: "failed", runId: "run-1", error: { class: "other", message: "ModelError" } });
    const label = activities()[0]?.label ?? "";
    expect(label).toContain("pinned in this bot's settings, which win over Settings › AI) failed before it replied (“ModelError”)");
    expect(label).toEndWith("pick another model in this bot's settings › AI.");
  } finally {
    done();
  }
});

test("a failed turn's line says the model and where it was chosen", () => {
  const sol: LeadModel = { name: "GPT-6.2 Sol", chosen: "bot" };
  expect(failedLine("ModelError", false, sol)).toBe(
    "The lead couldn’t answer: GPT-6.2 Sol (pinned in this bot's settings, which win over Settings › AI) failed before it replied (“ModelError”). Send your message again; if it fails the same way, pick another model in this bot's settings › AI.",
  );
  expect(failedLine("ModelError", false, { ...sol, chosen: "workspace" })).toBe(
    "The lead couldn’t answer: GPT-6.2 Sol (pinned in Settings › AI) failed before it replied (“ModelError”). Send your message again; if it fails the same way, pick another model in Settings › AI › Models.",
  );
});

// A failed turn's line tells the person to send their message again, so the message it held waits on that, not on the
// lead: in a replay of 2026-12-12 the lead, woken after the person's next turn, was told its turn "ended with (quiet)"
// for the failed message and answered it a second time, after the person had sent it again in new words.
test("a failed turn's message waits on the person sending it again: no wake says it ended quietly, no restart carries it", async () => {
  const { hub, wakes, failed, done, clock } = await rig();
  try {
    const { unanswered } = await import("../src/hub/chat/unanswered.ts");
    const { unanswered: recovered } = await import("../src/hub/leads/recap.ts");
    const { sendRunId } = await import("../src/hub/executor/sessions.ts");
    const thread = { machineId: PROJECT.machineId, threadId: THREAD };
    const c = chat(hub);
    const before = c.add(PROJECT, { author: "human", text: "Which queue?", delivery: "turn" }).message;
    clock.ms += 1000;
    const f1 = c.add(PROJECT, { author: "human", text: "Why is sign-in down?", delivery: "turn" }).message;
    await failed({ endCause: "failed", runId: sendRunId(thread, `chat:${f1.messageId}`), error: { class: "other", message: "stream disconnected" } });
    expect(c.byId(f1.messageId)?.turnFailed).toBe(sendRunId(thread, `chat:${f1.messageId}`));
    // The earlier message, whose own turn ended before, is no part of the failed one: it stays open.
    expect(c.byId(before.messageId)?.turnFailed).toBeUndefined();
    expect(c.open(PROJECT).map((m) => m.messageId)).toEqual([before.messageId]);
    // The person's next turn ends: the lead is asked for nothing the failed turn held.
    clock.ms += 1000;
    const end = events(hub).append({ at: new Date(clock.ms).toISOString(), type: "thread.completed", machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: THREAD, summary: "done" });
    unanswered(hub, PROJECT, thread, end.seq);
    const asked = wakes.map((w) => ("text" in w ? String(w.text) : "")).join("\n");
    expect(asked).toContain(before.messageId);
    expect(asked).not.toContain(f1.messageId);
    // A restart or a replacement reads the same chat: it carries the failed message no more.
    const rows = c.page(PROJECT, undefined, undefined, 50).messages.slice().reverse();
    expect(recovered(rows).has(f1.messageId)).toBe(false);
  } finally {
    done();
  }
});

test("a failed turn a steer carried on: each message whose run's chain reaches the failed run waits on a resend", async () => {
  const { hub, failed, done, clock } = await rig();
  try {
    const { executors } = await import("../src/hub/executor/index.ts");
    const { sendRunId } = await import("../src/hub/executor/sessions.ts");
    const thread = { machineId: PROJECT.machineId, threadId: THREAD };
    const c = chat(hub);
    const a = c.add(PROJECT, { author: "human", text: "Which model?", delivery: "turn" }).message;
    clock.ms += 1000;
    const b = c.add(PROJECT, { author: "human", text: "Why is sign-in down?", delivery: "turn" }).message;
    const [ra, rb] = [a, b].map((m) => sendRunId(thread, `chat:${m.messageId}`)) as [string, string];
    Object.assign(executors(hub).views, {
      runs: async () => [
        { id: ra, ordinal: 1, status: "interrupted", supersededBy: rb },
        { id: rb, ordinal: 2, status: "failed" },
      ],
    });
    await failed({ endCause: "failed", runId: rb, error: { class: "other", message: "stream disconnected" } });
    expect([a, b].map((m) => c.byId(m.messageId)?.turnFailed)).toEqual([rb, rb]);
    expect(c.open(PROJECT)).toEqual([]);
  } finally {
    done();
  }
});

test("a model switch's recovery never asks the replacement again for a message a reply named or a failed turn left to a resend", async () => {
  for (const outcome of ["named", "failed"] as const) {
    const { hub, done } = testHub();
    try {
      const thread = { machineId: PROJECT.machineId, threadId: "lead-1" };
      const m = chat(hub).add(PROJECT, { author: "human", text: "What is blocked?", delivery: "turn" }).message;
      const run = sendRunId(thread, `chat:${m.messageId}`);
      if (outcome === "failed") await failedHeld(hub, PROJECT, thread, run);
      else {
        const text = `[${m.messageId}] No blockers.`;
        chat(hub).add(PROJECT, { author: "lead", text, source: replySource(thread.threadId, run, text), addressed: [m.messageId] });
      }
      // Its send's run is still unfinished as the old session retires (the reply was mid-turn; the turn failed).
      const recover = (leads(hub) as unknown as { recovery: (...a: unknown[]) => { ids: string[]; first: string } }).recovery.bind(leads(hub));
      const recovery = recover(PROJECT, thread, new Set([run]), new Set());
      expect({ outcome, ids: recovery.ids }).toEqual({ outcome, ids: [] });
      expect(recovery.first).not.toContain("unanswered)");
    } finally {
      done();
    }
  }
});
