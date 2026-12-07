// A lead's turn that failed before it replied for a reason nothing else says (a key out of credit, a request the API
// won't take) says why in its chat, once per run, and ends the person's wait: on 2026-12-07 every lead turn on a key
// out of credit failed in a second and the chat said nothing, so the app showed "Waiting for the lead to start" for good.
import { expect, test } from "bun:test";
import type { Trigger } from "../src/hub/api/lead_lines.ts";
import { chatState } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { failedLine } from "../src/hub/leads/cut_off.ts";
import { leads } from "../src/hub/leads/index.ts";
import { start } from "../src/hub/leads/loops.ts";
import { events } from "../src/hub/store/events.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
import { eventsOf } from "./people-kit.ts";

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
  const lines = () => chat(hub).page(PROJECT, undefined, undefined, 50).messages.filter((m) => m.author === "system");
  return { ...t, wakes, failed, lines };
}

test("a lead's turn refused for a key out of credit says so in its chat, once per run, ends the wait, and wakes nothing", async () => {
  const { hub, wakes, failed, lines, done } = await rig();
  try {
    chat(hub).add(PROJECT, { author: "human", text: "Reply with just the word pong.", delivery: "turn" });
    // As a message sent does: the apps hear the chat's state with it, the lead idle since before it.
    chat(hub).tellState(chatState(hub, PROJECT));
    const asked = Date.parse(chatState(hub, PROJECT).leadIdleAt ?? "") + 1;
    /** What the apps last heard of the lead's end: `chat.waiting`'s leadIdleAt, the only event that carries it. */
    const heard = () => Date.parse(String((eventsOf(hub, "chat.waiting").at(-1)?.data as { leadIdleAt?: string } | undefined)?.leadIdleAt ?? ""));
    expect(heard()).toBeLessThan(asked);
    const refused = { endCause: "failed", runId: "run-1", error: { class: "invalid_request", message: CREDIT } };
    await failed(refused);
    // The same run's end again, and another thread's, say nothing more.
    await failed(refused);
    await failed(refused, "task-1");
    expect(lines().map((m) => ({ text: m.text, endsWait: m.endsWait }))).toEqual([
      { text: failedLine(CREDIT, false), endsWait: true },
    ]);
    expect(lines()[0]?.text).toContain("out of credit");
    expect(wakes).toEqual([]);
    // The app's wait ends on it: the apps heard the lead stopped after the person's message, though nothing else of the
    // chat's state changed, and a line ended the wait.
    expect(heard()).toBeGreaterThanOrEqual(asked);
    // Another run refused for something else says its own words; a usage limit is the usage layer's to say.
    await failed({ endCause: "failed", runId: "run-2", error: { class: "invalid_request", message: "model: gpt-x is not a model" } });
    await failed({ endCause: "failed", runId: "run-3", error: { class: "usage_limit", message: "usage limit reached" } });
    expect(lines().map((m) => m.text)).toEqual([failedLine(CREDIT, false), failedLine("model: gpt-x is not a model", false)]);
    expect(wakes).toEqual([]);
  } finally {
    done();
  }
});

test("a failed turn's line names the workspace's key and where it is replaced, or the failure's own words", () => {
  expect(failedLine("Credit balance is too low", true)).toBe(
    "The lead couldn’t answer: the workspace’s Anthropic API key is out of credit (Anthropic said “Credit balance is too low”). Buy credits or turn on auto-reload in that key’s Anthropic Console (Billing), put in another key in Settings › Workspace › Providers › Anthropic, or pick another profile in Settings › Workspace › Bot defaults (Lead runs on), then send your message again.",
  );
  expect(failedLine("", false)).toBe("The lead couldn’t answer: its turn failed before it replied. Send your message again; if it fails the same way, pick another profile in Settings › Workspace › Bot defaults (Lead runs on).");
});
