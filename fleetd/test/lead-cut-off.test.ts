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
import { nodeRuns, nodeTurn } from "./lead-input.ts";

const project = { machineId: "devbox", projectId: "shop" };
const thread = { machineId: project.machineId, threadId: "lead" };
const loggedOut = { runner: "claude", supported: ">=2", versionOk: true, login: "logged_out" } as const;
const followUps = ["Check the delay", "Fix it", "Tell me when it's verified", "Keep going until then"];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test.each(["managed", "stop", "exhaust", "restart", "newer", "answered", "joined", "stale", "steer", "next", "pending", "offline", "reconnect", "timeout", "refused", "uncertain"])("a recovery carries only the interrupted messages, as often as it takes, without authority: %s", async (outcome) => {
  const inputs = outcome === "joined" ? ["Check the queue", ...followUps] : followUps;
  const fixture = testHub();
  const { clock } = fixture;
  let hub = fixture.hub;
  const at = () => new Date((clock.ms += 1000)).toISOString();
  const pending: (() => void)[] = [];
  const waits: { ms: number; done: () => void }[] = [];
  const sends: string[] = [];
  const runs: string[] = [];
  const wire = () => {
    const wakes = leads(hub).wakes as { debouncer: Debouncer<Trigger> };
    wakes.debouncer = new Debouncer(() => clock.ms, 10, 20, 5, () => new Promise<void>((resolve) => pending.push(resolve)));
    start(hub, { sleep: (ms) => new Promise<void>((resolve) => waits.push({ ms, done: resolve })) });
    const writer = writeQueue(hub).writer;
    writer.isConnected = () => true;
    writer.sendWith = async (target, text, id) => {
      sends.push(text);
      runs.push(sendRunId(target, id));
      return {};
    };
    executors(hub).views.runs = async () => runs.map((id, index) => {
      if (outcome === "joined") return { id, ordinal: index + 1, status: "failed" as const, ...(index && index < inputs.length ? { joinedTo: runs[0] } : {}) };
      const next = index < followUps.length - 1 || (outcome === "steer" && index === 4) || (outcome === "next" && index === 5) ? runs[index + 1] : undefined;
      return { id, ordinal: index + 1, ...(next ? { status: "interrupted" as const, supersededBy: next } : { status: "failed" as const }) };
    });
    executors(hub).call = async () => ({ kind: "done" });
  };
  const restart = async () => {
    hub.shutdown.abort();
    await tick();
    hub = new Hub({ home: fixture.home, listen: { host: "127.0.0.1", port: 0 } }, hub.db, clock);
    wire();
    await tick();
  };
  const flush = async () => {
    for (const release of pending.splice(0)) release();
    await tick();
  };
  const status = (status: string, run: string) => {
    store(hub).threadUpsert({ thread: { ...project, ...thread, status, lastProgressAt: at() } as never, lastRunId: run });
    nodeTurn(hub, thread, status === "running" ? [run] : []);
  };
  const failed = async (runId: string, reason = "overloaded") => {
    status("failed", runId);
    const error = outcome === "managed" ? { class: "managed", message: "saving failed" } : { class: reason, message: "HTTP 503: upstream reset before headers" };
    events(hub).append({ ...project, ...thread, at: at(), type: "thread.failed", summary: "503", data: {
      runId, endCause: "failed", error,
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
    for (const text of inputs) {
      const { message } = await send(hub, caller("operate", true), { projectRef: project, text, clientRequestId: text });
      messages.push(message.messageId);
    }
    const original = runs.at(-1)!;
    const listed = executors(hub).views.runs;
    const unrelated = outcome === "offline" || outcome === "reconnect" || outcome === "timeout"
      ? chat(hub).add(project, { author: "human", text: "A different question", delivery: "queued" }).message : undefined;
    const node = executors(hub);
    if (outcome === "timeout") node.isConnected = () => true;
    if (unrelated) node.views.runs = async () => { throw new Error(outcome === "timeout" ? "no thread snapshot within 15 s" : "offline"); };
    await failed(original);
    await failed(original);
    if (outcome === "reconnect" || outcome === "timeout") {
      await flush();
      expect(sends).toHaveLength(4);
      node.views.runs = listed;
      if (outcome === "reconnect") {
        nodeRuns(hub, thread, "gpt-6.3-astra", []);
        node.rememberRunner(project.machineId, loggedOut);
        node.attach(project.machineId, { linkId: 1, send: (frame) => node.handleFrame(project.machineId, { t: "session_reply", id: frame.id, result: { ok: { kind: "done" } } }) });
        await node.awaitLive(project.machineId);
        expect(node.isReady(project.machineId)).toBe(false);
      } else {
        const summary = { sessionId: thread.threadId, projectId: project.projectId, title: "Lead", status: "failed", model: "gpt-6.3-astra", effort: "high", runtimeMode: "full-access", createdAt: at(), updatedAt: at() } as const;
        const snapshot = { type: "snapshot" as const, summary, runs: await listed(thread), messages: [], items: [], truncated: false };
        const frame = (sessionId: string) => node.handleFrame(project.machineId, { t: "thread_event", at: at(), sessionId, event: snapshot });
        frame("another-thread");
        await tick();
        expect(leads(hub).wakes.pending(project)).toBe(false);
        frame(thread.threadId);
        frame(thread.threadId);
      }
      await tick();
      expect(leads(hub).wakes.pending(project)).toBe(true);
    }
    executors(hub).views.runs = listed;
    if (outcome === "refused" || outcome === "uncertain") {
      await restart();
      if (outcome === "refused") {
        executors(hub).isConnected = () => true;
        executors(hub).rememberRunner(project.machineId, loggedOut);
      } else {
        writeQueue(hub).writer.sendWith = async (_thread, text) => {
          sends.push(text);
          throw new Error("missing acknowledgement");
        };
      }
      await flush();
      const notice = chatState(hub, project).waitEndedNotice;
      expect(notice?.tone).toBe("danger");
      expect(notice?.label).toContain(outcome === "refused" ? "run claude and /login" : "Check what ran");
      expect(chat(hub).open(project)).toEqual([]);
      await restart();
      await flush();
      expect(chatState(hub, project).waitEndedNotice).toEqual(notice);
      expect(sends).toHaveLength(outcome === "refused" ? 4 : 5);
      return;
    }
    if (outcome === "pending") {
      await restart();
      await failed(original);
      expect(leads(hub).wakes.pending(project)).toBe(true);
    }
    const markers = messages.map((id) => `[${id}]`).join(" ");
    if (outcome === "stale") chat(hub).add(project, { author: "lead", text: `${markers} Verified.` });
    leads(hub).wakes.trigger(project, { kind: "line", line: "task_result", text: "Routine update" });
    expect(chatState(hub, project).waitEndedAt).toBeUndefined();
    await flush();
    expect(sends).toHaveLength(inputs.length + 1);
    const continuation = sends.at(-1)!;
    expect(continuation).toContain("Routine update");
    if (outcome === "stale") {
      expect(continuation).not.toContain("cut off");
      expect(chat(hub).open(project)).toEqual([]);
      return;
    }
    expect(continuation).toContain("check it before you repeat it");
    expect(continuation).toContain(markers);
    expect(continuation.split(markers)).toHaveLength(2);
    const recovery = runs.at(-1)!;
    if (outcome === "restart" || outcome === "pending") await restart();
    status("running", recovery);
    expect(leadOrigin(hub, project)).toEqual({ kind: "unknown" });
    expect(turnMessages(hub, project, thread)?.messageIds).toEqual(messages);
    expect(chatState(hub, project).waitEndedNotice).toBeUndefined();
    if (outcome === "answered" || outcome === "joined") {
      const answer = "A stale lock delayed the queue. I removed it and verified all five jobs finished.";
      const text = `${markers} ${answer}`;
      const createdAt = at();
      executors(hub).views.messages = async () => [{ id: "answer", role: "assistant", runId: recovery, text, createdAt }];
      executors(hub).views.runs = async () => [{ id: recovery, ordinal: inputs.length + 1, status: "completed" }];
      status("completed", recovery);
      await mirror(hub, project, thread);
      await mirror(hub, project, thread);
      expect(chat(hub).open(project)).toEqual([]);
      const page = chat(hub).page(project, undefined, undefined, 50).messages;
      expect(page.map((message) => message.text)).toEqual([...inputs, answer]);
      expect(page.at(-1)?.addressed).toEqual(messages);
    } else if (outcome === "stop" || unrelated) {
      expect(await stopLead(hub, project)).toBe(true);
      expect(chat(hub).open(project).map((message) => message.messageId)).toEqual(unrelated ? [unrelated.messageId] : []);
      expect(messages.every((id) => chat(hub).byId(id)?.turnStopped)).toBe(true);
    } else {
      const newer = outcome === "newer" ? chat(hub).add(project, { author: "human", text: "A different question", delivery: "queued" }).message : undefined;
      if (outcome === "steer") {
        const { message } = await send(hub, caller("operate", true), { projectRef: project, text: "Include all dates", clientRequestId: "steer" });
        messages.push(message.messageId);
      }
      const last = runs.at(-1)!;
      await failed(last, "network");
      await failed(last, "network");
      // Its provider still doesn't answer: nothing is failed or asked of the person, who read one line of it. The lead
      // waits, then carries on with the same messages.
      expect(waits.map((w) => w.ms / 60_000)).toEqual([1]);
      expect(leads(hub).wakes.pending(project)).toBe(false);
      waits.pop()?.done();
      await tick();
      expect(leads(hub).wakes.pending(project)).toBe(true);
      expect(events(hub).page(0).events.filter((event) => event.type === "chat.activity").map((event) => event.summary)).toEqual([
        expect.stringContaining(outcome === "managed" ? "fleetd couldn't save this step or reach the model" : "isn't answering. The bot keeps trying and goes on by itself once it does."),
      ]);
      expect(chatState(hub, project).waitEndedNotice).toBeUndefined();
      expect(chatState(hub, project).waitEndedAt).toBeUndefined();
      expect(messages.some((id) => chat(hub).byId(id)?.turnFailed)).toBe(false);
      expect(chat(hub).open(project).map((message) => message.messageId).sort()).toEqual([...messages, ...(newer ? [newer.messageId] : [])].sort());
      await flush();
      const again = sends.at(-1)!;
      expect(messages.every((id) => again.split(`[${id}]`).length === 2)).toBe(true);
      if (outcome === "next") {
        status("running", runs.at(-1)!);
        const { message } = await send(hub, caller("operate", true), { projectRef: project, text: "Please continue", clientRequestId: "continue" });
        await failed(runs.at(-1)!);
        expect(waits.map((w) => w.ms / 60_000)).toEqual([2]);
        waits.pop()?.done();
        await tick();
        await flush();
        expect([...messages, message.messageId].every((id) => sends.at(-1)!.split(`[${id}]`).length === 2)).toBe(true);
        expect(events(hub).page(0).events.filter((event) => event.type === "chat.activity")).toHaveLength(1);
      }
    }
    expect(pending).toHaveLength(0);
  } finally {
    if (outcome === "reconnect") executors(hub).detach(project.machineId);
    hub.shutdown.abort();
    fixture.done();
  }
});
