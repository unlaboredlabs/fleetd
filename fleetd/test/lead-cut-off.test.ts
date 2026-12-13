import { expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import type { Trigger } from "../src/hub/api/lead_lines.ts";
import { chatState, mirror, send, stopLead } from "../src/hub/chat/flow.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { leads } from "../src/hub/leads/index.ts";
import { leadOrigin, turnMessages } from "../src/hub/leads/inputs.ts";
import { Debouncer } from "../src/hub/leads/lead_wakes.ts";
import { start } from "../src/hub/leads/loops.ts";
import { writeQueue } from "../src/hub/queue/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { nodeTurn } from "./lead-input.ts";

const project = { machineId: "devbox", projectId: "shop" };
const thread = { machineId: project.machineId, threadId: "lead" };
const followUps = ["Check the delay", "Fix it", "Tell me when it's verified", "Keep going until then"];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test.each(["stop", "exhaust", "restart", "newer", "answered", "stale"])("a 503 recovery carries only the interrupted messages, without authority: %s", async (outcome) => {
  const fixture = testHub();
  const { clock } = fixture;
  let hub = fixture.hub;
  const at = () => new Date((clock.ms += 1000)).toISOString();
  const pending: (() => void)[] = [];
  const sends: string[] = [];
  const runs: string[] = [];
  const wire = () => {
    start(hub);
    const wakes = leads(hub).wakes as { debouncer: Debouncer<Trigger> };
    wakes.debouncer = new Debouncer(() => clock.ms, 10, 20, 5, () => new Promise<void>((resolve) => pending.push(resolve)));
    const writer = writeQueue(hub).writer;
    writer.isConnected = () => true;
    writer.sendWith = async (target, text, id) => {
      sends.push(text);
      runs.push(sendRunId(target, id));
      return {};
    };
    executors(hub).views.runs = async () => runs.map((id, index) => {
      const next = index < followUps.length - 1 ? runs[index + 1] : undefined;
      return { id, ordinal: index + 1, ...(next ? { status: "interrupted" as const, supersededBy: next } : { status: "failed" as const }) };
    });
    executors(hub).call = async () => ({ kind: "done" });
  };
  const status = (status: string, run: string) => {
    store(hub).threadUpsert({ thread: { ...project, ...thread, status, lastProgressAt: at() } as never, lastRunId: run });
    nodeTurn(hub, thread, status === "running" ? [run] : []);
  };
  const failed = async (runId: string, reason = "overloaded") => {
    status("failed", runId);
    events(hub).append({ ...project, ...thread, at: at(), type: "thread.failed", summary: "503", data: {
      runId, endCause: "failed", error: { class: reason, message: "HTTP 503: upstream reset before headers" },
    } });
    await tick();
  };
  try {
    store(hub).projectsUpsertMany(project.machineId, [{ ...store(hub).projectGet(PROJECT)!, ...project }]);
    leads(hub).records.leadPut({ projectRef: project, threadId: thread.threadId, startedAt: at(), sessionGeneration: 1 });
    await chat(hub).readHistory(project, () => []);
    wire();
    status("running", "busy");
    const messages: string[] = [];
    for (const text of followUps) {
      const { message } = await send(hub, caller("operate", true), { projectRef: project, text, clientRequestId: text });
      messages.push(message.messageId);
    }
    const original = runs.at(-1)!;
    await failed(original);
    await failed(original);
    const markers = messages.map((id) => `[${id}]`).join(" ");
    if (outcome === "stale") chat(hub).add(project, { author: "lead", text: `${markers} Verified.` });
    leads(hub).wakes.trigger(project, { kind: "line", line: "task_result", text: "Routine update" });
    expect(chatState(hub, project).waitEndedAt).toBeUndefined();
    for (const release of pending.splice(0)) release();
    await tick();
    expect(sends).toHaveLength(5);
    expect(sends[4]).toContain("Routine update");
    if (outcome === "stale") {
      expect(sends[4]).not.toContain("cut off");
      expect(chat(hub).open(project)).toEqual([]);
      return;
    }
    expect(sends[4]).toContain("check it before you repeat it");
    expect(sends[4]).toContain(markers);
    const recovery = runs.at(-1)!;
    if (outcome === "restart") {
      hub.shutdown.abort();
      await tick();
      hub = new Hub({ home: fixture.home, listen: { host: "127.0.0.1", port: 0 } }, hub.db, clock);
      wire();
    }
    status("running", recovery);
    expect(leadOrigin(hub, project)).toEqual({ kind: "unknown" });
    expect(turnMessages(hub, project, thread)?.messageIds).toEqual(messages);
    expect(chatState(hub, project).waitEndedNotice).toBeUndefined();
    if (outcome === "answered") {
      const text = `${markers} Verified.`;
      const createdAt = at();
      executors(hub).views.messages = async () => [{ id: "answer", role: "assistant", runId: recovery, text, createdAt }];
      executors(hub).views.runs = async () => [{ id: recovery, ordinal: 5, status: "completed" }];
      status("completed", recovery);
      await mirror(hub, project, thread);
      await mirror(hub, project, thread);
      expect(chat(hub).open(project)).toEqual([]);
      expect(chat(hub).page(project, undefined, undefined, 50).messages.map((message) => message.text)).toEqual([...followUps, "Verified."]);
    } else if (outcome === "stop") {
      expect(await stopLead(hub, project)).toBe(true);
      expect(chat(hub).open(project)).toEqual([]);
      expect(messages.every((id) => chat(hub).byId(id)?.turnStopped)).toBe(true);
    } else {
      const newer = outcome === "newer" ? chat(hub).add(project, { author: "human", text: "A different question", delivery: "queued" }).message : undefined;
      await failed(recovery, "network");
      await failed(recovery, "network");
      expect(events(hub).page(0).events.filter((event) => event.type === "chat.activity")).toHaveLength(1);
      if (newer) {
        expect(chatState(hub, project).waitEndedAt).toBeUndefined();
        expect(chat(hub).open(project).map((message) => message.messageId)).toEqual([newer.messageId]);
      } else {
        expect(chatState(hub, project).waitEndedNotice?.label).toBe("The model request failed again. Check what ran before asking the lead to continue.");
      }
      expect(messages.every((id) => chat(hub).byId(id)?.turnFailed === recovery)).toBe(true);
    }
    expect(pending).toHaveLength(0);
  } finally {
    hub.shutdown.abort();
    fixture.done();
  }
});
