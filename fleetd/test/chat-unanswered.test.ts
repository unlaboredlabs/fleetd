// A lead turn a person's message came into never ends with the person left waiting (W788): a turn that posts nothing
// (one that ends with `(quiet)`, or no text) asks the lead once to answer, and if that turn posts nothing too, the chat
// says so. A wake's turn keeps `(quiet)` as silence.
import { expect, test } from "bun:test";
import type { Trigger } from "../src/hub/api/lead_lines.ts";
import { chatStop, mirror, projectStop, run, send, stopLead } from "../src/hub/chat/flow.ts";
import { isAsk, setFact, standing } from "../src/hub/chat/asks.ts";
import { chat } from "../src/hub/chat/index.ts";
import { dueAskOf, NO_REPLY_LINE, unanswered, unansweredLater } from "../src/hub/chat/unanswered.ts";
import { executors } from "../src/hub/executor/index.ts";
import { launchRunId } from "../src/hub/executor/launch_call.ts";
import { transitionEvent } from "../src/hub/executor/shell_mapper.ts";
import { leads } from "../src/hub/leads/index.ts";
import { leadOrigin } from "../src/hub/leads/inputs.ts";
import { Debouncer, LeadWakes, WAKE_COALESCE_MS, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { WriteError, writeQueue } from "../src/hub/queue/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { MOVE_HISTORY } from "../src/hub/transfer/tables.ts";
import { UsageState } from "../src/hub/usage/state.ts";
import { usage } from "../src/hub/usage/wire.ts";
import type { ThreadRef } from "../src/shared/contracts.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import type { RunInfo, ThreadMessage } from "../src/shared/sessions.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { nodeRuns, nodeTurn } from "./lead-input.ts";

const THREAD = "lead-1";

function status(hub: Hub, status: "idle" | "running") {
  store(hub).threadUpsert({
    thread: { ...PROJECT, threadId: THREAD, status, model: "claude-opus-5-5", lastProgressAt: new Date(hub.clock.now()).toISOString() } as never,
  });
}

/** A hub following its lead's turns, with the lead's session read from `said` and its wakes recorded. */
async function rig(o: { unread?: boolean } = {}) {
  const t = testHub();
  const { hub, clock } = t;
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: THREAD, startedAt: "2026-11-08T10:00:00Z", sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  const said: ThreadMessage[] = [];
  executors(hub).views.messages = async (_thread: ThreadRef) => {
    if (o.unread) throw new Error("the node didn't answer");
    return said;
  };
  const runs: RunInfo[] = [];
  executors(hub).views.runs = async (_thread: ThreadRef) => runs;
  const wakes: Trigger[] = [];
  leads(hub).wakes.trigger = (r, trigger) => {
    wakes.push(trigger);
    // An ask goes to the idle lead at once, as its wake's send does, which marks its messages asked (lead_wakes.ts).
    const due = isAsk(trigger) ? dueAskOf(hub, r, false) : undefined;
    if (due) setFact(hub, r, due.ids, "asked");
  };
  void run(hub);
  await Bun.sleep(20);
  const at = () => new Date(clock.ms).toISOString();
  let n = 0;
  /** The person writes, as a message the lead took. */
  const person = (text: string) => {
    clock.ms += 1000;
    return chat(hub).add(PROJECT, { author: "human", text, delivery: "turn" }).message;
  };
  /** The lead's session wrote `text` in its turn (run `runId`, when the test follows runs). */
  const lead = (text: string, runId?: string) => {
    clock.ms += 1000;
    said.push({ id: `a${++n}`, role: "assistant", text, createdAt: at(), ...(runId ? { runId } : {}) });
  };
  /** The lead's turn ends as `type`, and the hub has followed it. */
  const ends = async (type: "thread.completed" | "thread.interrupted" = "thread.completed") => {
    clock.ms += 1000;
    events(hub).append({ at: at(), type, machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: THREAD, summary: type });
    // The follower takes it from the event log and reads the lead's session.
    await Bun.sleep(60);
  };
  events(hub).append({ at: at(), type: "thread.started", machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: THREAD, summary: "started" });
  const lines = () => chat(hub).page(PROJECT, undefined, undefined, 50).messages.map((m) => `${m.author}: ${m.text}`);
  return { ...t, wakes, person, lead, ends, lines, runs, at };
}

test("explicit Stop must not wake a stopped request after a different answer", async () => {
  const { hub, wakes, person, lead, ends, done } = await rig();
  try {
    const warm = person("Is the build green?");
    lead(`[${warm.messageId}] Yes.`);
    await ends();
    expect(wakes).toHaveLength(0);
    person("Start the long export");
    status(hub, "running");
    executors(hub).call = async (_machine, op) => {
      expect(op).toBe("interrupt");
      return { kind: "done" };
    };
    const result = await chatStop(hub, caller("operate", true), { projectRef: PROJECT, clientRequestId: "stop" });
    expect(result.stopped).toBe(true);
    status(hub, "idle");
    await ends("thread.interrupted");
    expect(wakes).toHaveLength(0);
    const check = person("What is still running?");
    lead(`[${check.messageId}] Nothing.`);
    await ends();
    expect(wakes).toHaveLength(0);
  } finally {
    done();
  }
});

test("a turn answering a person that ends with only (quiet) asks the lead once; a second silent turn posts a plain line, then nothing more", async () => {
  const { hub, wakes, person, lead, ends, lines, done } = await rig();
  person("retry");
  lead("(quiet)");
  await ends();
  expect(wakes).toEqual([{ kind: "line", line: "unanswered", text: expect.stringContaining('The person\'s message [m1] "retry" has no reply') }]);
  expect(lines()).toEqual(["human: retry"]);
  const activities = () => events(hub).page(0).events.filter((e) => e.type === "chat.activity").map((e) => e.data as { label: string; endsWait?: true });
  // The asked turn says nothing either: chat.activity reports it and ends the wait, with no persistent system row in chat.
  lead("\n(quiet)\n");
  await ends();
  expect(wakes.length).toBe(1);
  expect(lines()).toEqual(["human: retry"]);
  expect(activities()).toEqual([expect.objectContaining({ label: NO_REPLY_LINE, endsWait: true })]);
  expect(chat(hub).state(PROJECT, false).waitEndedAt).toBeDefined();
  // Later turns (wakes) say nothing about it again.
  await ends();
  lead("(quiet)");
  await ends();
  expect(wakes.length).toBe(1);
  expect(lines()).toEqual(["human: retry"]);
  expect(activities()).toHaveLength(1);
  done();
});

/** A hub whose lead wakes flush only when `flush()` releases them (no timers). */
function wakeRig() {
  const t = testHub();
  const { hub, clock } = t;
  const thread: ThreadRef = { machineId: PROJECT.machineId, threadId: THREAD };
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: THREAD, startedAt: "2026-11-08T10:00:00Z", sessionGeneration: 1 });
  const setStatus = (status: "idle" | "running") =>
    store(hub).threadUpsert({
      thread: { machineId: PROJECT.machineId, threadId: THREAD, projectId: PROJECT.projectId, status, model: "claude-opus-5-5", lastProgressAt: new Date(clock.ms).toISOString() } as never,
    });
  setStatus("idle");
  const waiters: (() => void)[] = [];
  const wakes = leads(hub).wakes as { debouncer: Debouncer<Trigger> };
  wakes.debouncer = new Debouncer(() => clock.ms, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS, WAKE_COALESCE_MS, () => new Promise<void>((r) => void waiters.push(r)));
  const sends: string[] = [];
  leadWiring(hub).ports.send = async (_thread, message) => {
    sends.push(message);
    return false;
  };
  const flush = async () => {
    const due = waiters.splice(0);
    for (const wake of due) wake();
    // Let Debouncer's resolved promise chain finish flushInner (all in-memory, no timers).
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  const endTurn = () => {
    clock.ms += 1000;
    const e = events(hub).append({ at: new Date(clock.ms).toISOString(), type: "thread.completed", machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: THREAD, summary: "done" });
    unanswered(hub, PROJECT, thread, e.seq);
    return e.seq;
  };
  return { ...t, sends, flush, endTurn, setStatus };
}

test("when a stale unanswered wake shares a batch with another trigger, only the stale unanswered line is dropped", async () => {
  const { hub, clock, sends, flush, endTurn, done } = wakeRig();
  endTurn();
  clock.ms += 1000;
  chat(hub).add(PROJECT, { author: "human", text: "why opus?", delivery: "steer" });
  endTurn();
  // Another real event joins the same pending wake while the lead answers the person.
  leads(hub).wakes.trigger(PROJECT, { kind: "line", line: "task_result", text: "- T9 finished: clean diff" });
  clock.ms += 1000;
  chat(hub).add(PROJECT, { author: "lead", text: "Answered." });
  await flush();
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain("- T9 finished: clean diff");
  expect(sends[0]).not.toContain("has no reply");
  done();
});

test("a reply its turn wrote before the person's next message reached the session doesn't answer it; one written after it joined the turn does", async () => {
  const { hub, wakes, person, lead, ends, runs, at, done } = await rig();
  const thread = { machineId: PROJECT.machineId, threadId: THREAD };
  /** The node's run for a chat message's send, started (or joined to a running turn) now or still waiting. */
  const sent = (m: { messageId: string }, started: boolean): RunInfo => {
    const run: RunInfo = { id: sendRunId(thread, `chat:${m.messageId}`), status: started ? "running" : "queued", ordinal: runs.length + 1, ...(started ? { startedAt: at() } : {}) };
    runs.push(run);
    return run;
  };
  const a = person("is the build green?");
  const runA = sent(a, true);
  // B arrives after A's turn made its last tool call: its send waits behind the turn, which then writes its reply.
  const b = person("separate: the docs link is broken");
  const runB = sent(b, false);
  lead("Tests are working.", runA.id);
  runA.status = "completed";
  await ends();
  const reply = chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)!;
  expect(reply.text).toBe("Tests are working.");
  expect(reply.addressed).toEqual([a.messageId]);
  expect(wakes).toEqual([{ kind: "line", line: "unanswered", text: expect.stringContaining('"separate: the docs link is broken" has no reply') }]);
  // B's own turn answers it.
  runB.status = "running";
  runB.startedAt = at();
  lead("The docs link is fixed.", runB.id);
  runB.status = "completed";
  await ends();
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)!.addressed).toBeUndefined();
  expect(wakes).toHaveLength(1);

  // D joins C's running turn (taken at a tool boundary) before the turn writes its reply: both reached it, and a reply
  // naming neither may answer either, so it answers none and each is asked for by its id, once.
  const c = person("and the logo?");
  const runC = sent(c, true);
  const d = person("also the favicon");
  const runD = sent(d, true);
  lead("The logo is fixed.", runC.id);
  runC.status = runD.status = "completed";
  await ends();
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)!.addressed).toEqual([]);
  expect(wakes).toHaveLength(2);
  expect((wakes[1] as { text: string }).text).toContain(`[${c.messageId}] "and the logo?" has no reply`);
  expect((wakes[1] as { text: string }).text).toContain(`[${d.messageId}] "also the favicon" has no reply`);
  // The asked turn names both: nothing more is asked.
  lead(`[${c.messageId}] The logo is fixed, as said above.\n\n[${d.messageId}] The favicon is fixed too.`);
  await ends();
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)!.addressed).toEqual([c.messageId, d.messageId]);
  expect(wakes).toHaveLength(2);
  // The same again, the asked turn answering without ids: none of the person's messages ran in it (their runs ended
  // in the turn before), so its reply answers what they last said, as before, and no "no reply" line follows.
  const f = person("and the footer?");
  const runF = sent(f, true);
  const g = person("also the header");
  const runG = sent(g, true);
  lead("The footer is fixed.", runF.id);
  runF.status = runG.status = "completed";
  runF.endedAt = runG.endedAt = at();
  await ends();
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)!.addressed).toEqual([]);
  expect(wakes).toHaveLength(3);
  lead("Footer and header are both fixed.");
  await ends();
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)!.addressed).toBeUndefined();
  expect(events(hub).page(0).events.filter((e) => e.type === "chat.activity")).toEqual([]);
  expect(wakes).toHaveLength(3);

  // A message still held for the lead hadn't reached any turn: a reply landing meanwhile answers the one before it.
  const e = person("and the readme?");
  const runE = sent(e, true);
  chat(hub).add(PROJECT, { author: "human", text: "one more: the changelog", held: true });
  lead("The readme is updated.", runE.id);
  runE.status = "completed";
  await ends();
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)!.addressed).toEqual([e.messageId]);
  done();
});

test("a reply naming only some of the person's waiting messages leaves each other one open: asked for once, and carried on restart", async () => {
  const { hub, wakes, person, lead, ends, done } = await rig();
  const text = (i: number) => (wakes[i] as { text: string }).text;
  // Two questions before any reply, the newer answered alone: the earlier is asked for, not dropped behind it.
  const a = person("Which model?");
  const b = person("Why is sign-in down?");
  lead(`[${b.messageId}] The auth service is down.`);
  await ends();
  expect(wakes).toHaveLength(1);
  expect(text(0)).toContain(`[${a.messageId}] "Which model?" has no reply`);
  expect(text(0)).not.toContain(b.messageId);
  expect(leads(hub).waitingAsk(PROJECT)).toBe(a.messageId);
  lead(`[${a.messageId}] The lead uses Astra.`);
  await ends();
  expect(wakes).toHaveLength(1);
  expect(leads(hub).waitingAsk(PROJECT)).toBeUndefined();
  // Three, the first and third answered: the middle one is asked for.
  const c = person("is the build green?");
  const d = person("separate: the docs link is broken");
  const e = person("and the logo?");
  lead(`[${c.messageId}] Green.\n\n[${e.messageId}] The logo is fixed.`);
  await ends();
  expect(wakes).toHaveLength(2);
  expect(text(1)).toContain(`[${d.messageId}] "separate: the docs link is broken" has no reply`);
  expect(text(1)).not.toContain(`[${c.messageId}]`);
  expect(text(1)).not.toContain(`[${e.messageId}]`);
  expect(leads(hub).waitingAsk(PROJECT)).toBe(d.messageId);
  done();
});

test("an ask still queued when one of its messages is answered goes for the others alone", async () => {
  const { hub, clock, sends, flush, endTurn, done } = wakeRig();
  clock.ms += 1000;
  const a = chat(hub).add(PROJECT, { author: "human", text: "Which model?" }).message;
  clock.ms += 1000;
  const b = chat(hub).add(PROJECT, { author: "human", text: "Sign-in down?" }).message;
  endTurn();
  clock.ms += 1000;
  chat(hub).add(PROJECT, { author: "lead", text: `[${a.messageId}] Astra.` });
  endTurn();
  await flush();
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain(`[${b.messageId}] "Sign-in down?" has no reply`);
  expect(sends[0]).not.toContain(`[${a.messageId}]`);
  done();
});

/** A lead whose hub restarts over the same store between its turns' ends, the node and the lead's session untouched. */
async function restartRig() {
  const t = testHub();
  const thread: ThreadRef = { machineId: PROJECT.machineId, threadId: THREAD };
  const at = () => new Date((t.clock.ms += 1000)).toISOString();
  let hub = t.hub;
  const hubs = [hub];
  const wakes: Trigger[] = [];
  const wire = (h: Hub) => {
    leads(h).wakes.trigger = (_r, trigger) => void wakes.push(trigger);
    leadWiring(h).ports.send = async () => false;
  };
  wire(hub);
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: THREAD, startedAt: at(), sessionGeneration: 1 });
  await chat(hub).readHistory(PROJECT, () => []);
  /** The lead's turn ends (its run `runId`, when its end names one), and the hub has read it: returns its seq. */
  const end = (runId?: string) => events(hub).append({ ...PROJECT, ...thread, type: "thread.completed", summary: "done", at: at(), ...(runId ? { data: { runId } } : {}) }).seq;
  const restart = () => {
    hub.shutdown.abort();
    hub = new Hub({ home: t.home, listen: { host: "127.0.0.1", port: 0 } }, t.hub.db, t.clock);
    hubs.push(hub);
    wire(hub);
    return hub;
  };
  /** The queued ask goes to the lead, as the wake's flush sends it. */
  const deliver = async (ask: Trigger) => {
    leadWiring(hub).hooks.unansweredAsk = (r) => dueAskOf(hub, r, false);
    await new LeadWakes(hub)["flushInner"](PROJECT, [ask]);
  };
  const done = () => {
    for (const h of hubs.slice(1)) h.shutdown.abort();
    t.done();
  };
  return { hub: () => hub, thread, wakes, end, restart, deliver, at, done };
}

function running(hub: Hub, thread: ThreadRef, run: string) {
  store(hub).threadUpsert({
    thread: { ...PROJECT, ...thread, status: "running", model: "claude-opus-5-5", lastProgressAt: new Date(hub.clock.now()).toISOString() } as never,
    lastRunId: run,
  });
  executors(hub).call = async () => ({ kind: "done" });
}

test.each(["node", "hub", "active", "active with lost ack"])("Stop respects the second send's actual state: %s", async (where) => {
  const { hub, thread, restart, done } = await restartRig();
  try {
    const first = chat(hub()).add(PROJECT, { author: "human", text: "Export the report", delivery: "turn" }).message;
    const run = sendRunId(thread, `chat:${first.messageId}`);
    running(hub(), thread, run);
    restart();
    executors(hub()).call = async () => ({ kind: "done" });
    const writer = writeQueue(hub()).writer;
    const active = where.startsWith("active");
    let sends = 0;
    writer.isConnected = () => where !== "hub";
    writer.awaitLive = () => new Promise(() => {});
    writer.sendWith = async (target, _text, id) => {
      if (++sends === 1 && active) {
        nodeTurn(hub(), thread, [run, sendRunId(target, id)]);
        await stopLead(hub(), PROJECT);
        if (where === "active with lost ack") throw new WriteError("MachineNotConnected", "lost ack", undefined, true);
      }
      return { behindRun: where === "node" };
    };
    const { message } = await send(hub(), caller("operate", true), { projectRef: PROJECT, text: "What's blocked?", clientRequestId: "second" });
    if (!active) expect(await stopLead(hub(), PROJECT)).toBe(true);
    expect(sends).toBe(where === "hub" ? 0 : 1);
    expect(chat(hub()).open(PROJECT).map((m) => m.messageId)).toEqual(active ? [] : [message.messageId]);
    if (active) expect(message).toMatchObject({ turnStopped: true, delivery: "steer" });
    expect(chat(hub()).held(PROJECT)).toEqual([]);
  } finally {
    done();
  }
});

test("Stop before the first live snapshot after restart retires both joined inputs but not a queued one", async () => {
  const { hub, thread, restart, done } = await restartRig();
  try {
    const add = (text: string) => chat(hub()).add(PROJECT, { author: "human", text, delivery: "steer" }).message.messageId;
    const joined = [add("Export the report"), add("Include a summary")].map((id) => sendRunId(thread, `chat:${id}`));
    const queued = add("Which queue?");
    nodeTurn(hub(), thread, joined, [sendRunId(thread, `chat:${queued}`)]);
    const tracked = executors(hub()).tracked(thread)!;
    expect(tracked.turnRunIds).toEqual(joined);
    running(hub(), thread, tracked.runId!);
    restart();
    executors(hub()).call = async () => ({ kind: "done" });
    expect(await stopLead(hub(), PROJECT)).toBe(true);
    expect(leads(hub())["recovery"](PROJECT, thread).ids).toEqual([queued]);
  } finally {
    done();
  }
});

test.each(["restart", "switch", "move", "long recap", "Send Now aside"])("Stop during %s recovery retires the recovered ask without granting authority", async (how) => {
  const { hub, done } = await restartRig();
  try {
    const area = leads(hub());
    const active = chat(hub()).add(PROJECT, { author: "human", text: "Export the report", delivery: "turn" }).message;
    if (how === "long recap") {
      for (let index = 0; index < 100; index++) chat(hub()).add(PROJECT, { author: "human", text: `Question ${index}`, delivery: "steer" });
      for (let index = 0; index < 3; index++) chat(hub()).add(PROJECT, { author: "human", text: `${index} ${"x".repeat(4000)}`, delivery: "turn" });
    }
    if (how === "Send Now aside") {
      const later = chat(hub()).add(PROJECT, { author: "human", text: "What's blocked?", delivery: "now" }).message;
      chat(hub()).setInterrupted(later, [active.messageId]);
    }
    const prompts: string[] = [];
    leadWiring(hub()).ports.launch = async (machine, input) => {
      prompts.push(input.prompt);
      const thread = { machineId: machine, threadId: `fresh-${prompts.length}` };
      const run = launchRunId(machine, input.clientRequestId);
      running(hub(), thread, run);
      nodeTurn(hub(), thread, [run]);
      return thread.threadId;
    };
    if (how === "move") expect(await area.moveLead(PROJECT, "devbox", "offline")).toBe(true);
    else if (how === "switch") await area.switchSoon(PROJECT);
    else await area.restart(PROJECT);
    expect(prompts[0]).toContain(active.text);
    expect(leadOrigin(hub(), PROJECT).kind).toBe("unknown");
    expect(await stopLead(hub(), PROJECT)).toBe(true);
    expect(chat(hub()).open(PROJECT)).toEqual([]);
    await area.restart(PROJECT);
    expect(prompts[1]).not.toContain(`${active.messageId}; unanswered`);
  } finally {
    done();
  }
});

test("Restart keeps a stopped order imported from history as budgeted context, never a live request", async () => {
  const { hub, done } = testHub();
  try {
    const prompts: string[] = [];
    leadWiring(hub).ports.launch = async (_machine, input) => {
      prompts.push(input.prompt);
      return `lead-${prompts.length}`;
    };
    workstreams(hub).intake({ projectRef: PROJECT, text: "Export old report", by: "human", channel: "app", clientRequestId: "old" });
    expect((await projectStop(hub, caller("operate", true), { projectRef: PROJECT })).stopped).toBe(1);
    const area = leads(hub);
    await area.start(PROJECT);
    await area.restart(PROJECT);
    for (let index = 0; index < 3; index++) chat(hub).add(PROJECT, { author: "human", text: `${index} ${"x".repeat(4000)}`, delivery: "turn" });
    await area.restart(PROJECT);
    expect(prompts[2]).not.toContain("Export old report");
    expect(prompts[2]).toContain("unanswered): 0 xxx");
    expect(prompts[1]).toContain("Export old report is stopped");
    expect(prompts[1]).not.toContain("unanswered): Export old report");
    expect(prompts[1]).not.toContain("marked unanswered above");
  } finally {
    done();
  }
});

test("Stop retires a handed chat write before an offline move can replay it", async () => {
  const { hub, thread, done } = await restartRig();
  try {
    const writer = writeQueue(hub()).writer;
    writer.isConnected = () => true;
    writer.awaitLive = () => new Promise(() => {});
    writer.sendWith = async () => {
      writer.isConnected = () => false;
      throw new WriteError("MachineNotConnected", "lost ack", undefined, true);
    };
    const { message } = await send(hub(), caller("operate", true), { projectRef: PROJECT, text: "Export the report", clientRequestId: "one" });
    const run = sendRunId(thread, `chat:${message.messageId}`);
    running(hub(), thread, run);
    nodeTurn(hub(), thread, [run]);
    expect(hub().db.all("SELECT 1 FROM queued_writes WHERE sent_ms IS NOT NULL")).toHaveLength(1);
    expect(await stopLead(hub(), PROJECT)).toBe(true);
    expect(hub().db.all("SELECT 1 FROM queued_writes")).toHaveLength(0);
    let prompt = "";
    leadWiring(hub()).ports.launch = async (_machine, input) => {
      prompt = input.prompt;
      return "fresh";
    };
    expect(await leads(hub()).moveLead(PROJECT, "devbox", "offline")).toBe(true);
    expect(prompt).not.toContain(message.text);
  } finally {
    done();
  }
});

async function parkUsage(hub: Hub, thread: ThreadRef, runId: string, at: string) {
  const model = "gemini-4-neon";
  store(hub).threadUpsert({
    thread: { ...PROJECT, ...thread, status: "failed", model, lastProgressAt: at } as never,
    lastRunId: runId,
  });
  events(hub).append({
    ...PROJECT, ...thread, type: "thread.usage_limited", at, summary: "No account available",
    data: { runId, model, usageClass: "pool_exhausted", proxy: true },
  });
  await usage(hub).drain();
}

test.each(["chat_stop", "project_stop"])("%s cancels a usage-paused lead across restart, core transfer and capacity reset", async (tool) => {
  const { hub, thread, at, restart, done } = await restartRig();
  try {
    const human = caller("operate", true);
    const { message } = chat(hub()).add(PROJECT, { author: "human", text: "Start the export", delivery: "turn" });
    const runId = sendRunId(thread, `chat:${message.messageId}`);
    await parkUsage(hub(), thread, runId, at());
    expect(usage(hub()).parkedOf(thread)?.checkAt).toBeDefined();
    const result = tool === "chat_stop"
      ? await chatStop(hub(), human, { projectRef: PROJECT, clientRequestId: "stop" })
      : await projectStop(hub(), human, { projectRef: PROJECT });
    const parked = usage(hub()).parkedOf(thread);
    if (tool === "chat_stop") {
      restart();
      await usage(hub()).serve(AbortSignal.abort());
    }
    const sends: string[] = [];
    queuePorts(hub()).send = async (_thread, _message, id) => {
      sends.push(id);
      return { queued: false };
    };
    expect(await usage(hub()).resume(thread.machineId, "human")).toBe(0);
    expect(sends).toEqual([]);
    expect(parked).toBeUndefined();
    expect(result.summary).toBe("Stopped the lead.");
    expect(chat(hub()).byId(message.messageId)?.turnStopped).toBe(true);
    const core = new UsageState();
    const rows = hub().db.all<{ data: string }>(`SELECT data FROM events WHERE ${MOVE_HISTORY.events!.recent} ORDER BY seq`, [hub().clock.now() + 3_600_000]);
    for (const row of rows) core.apply(JSON.parse(row.data), { kind: "lead" }, "google:local");
    expect(core.parked(thread)).toBeUndefined();
    await parkUsage(hub(), thread, "another-turn", at());
    expect(await usage(hub()).resume(thread.machineId, "human")).toBe(1);
  } finally {
    done();
  }
});

test.each(["chat_stop", "project_stop"])("%s after repeated usage retries retires only the original request", async (tool) => {
  const { hub, thread, at, restart, end, wakes, done } = await restartRig();
  try {
    unanswered(hub(), PROJECT, thread, end());
    const person = (text: string) => chat(hub()).add(PROJECT, { author: "human", text, delivery: "turn" }).message.messageId;
    const original = person("Start the export");
    let runId = sendRunId(thread, `chat:${original}`);
    queuePorts(hub()).send = async (target, _message, id) => {
      runId = sendRunId(target, id);
      return { queued: false };
    };
    await parkUsage(hub(), thread, runId, at());
    for (let retry = 0; retry < 2; retry++) {
      expect(await usage(hub()).resume(thread.machineId, "human")).toBe(1);
      await parkUsage(hub(), thread, runId, at());
    }
    restart();
    await usage(hub()).serve(AbortSignal.abort());
    const other = person("Which queue?");
    const human = caller("operate", true);
    if (tool === "chat_stop") await chatStop(hub(), human, { projectRef: PROJECT, clientRequestId: "stop" });
    else await projectStop(hub(), human, { projectRef: PROJECT });
    unanswered(hub(), PROJECT, thread, end());
    expect(wakes).toHaveLength(1);
    expect(dueAskOf(hub(), PROJECT, false)?.ids).toEqual([other]);
    expect(chat(hub()).byId(original)?.turnStopped).toBe(true);
  } finally {
    done();
  }
});

test.each(["chat_stop", "project_stop"])("%s retires the whole steered turn after a usage retry and restart", async (tool) => {
  const { hub, thread, at, restart, end, wakes, done } = await restartRig();
  try {
    unanswered(hub(), PROJECT, thread, end());
    const person = (text: string, delivery: string) => chat(hub()).add(PROJECT, { author: "human", text, delivery }).message.messageId;
    const carried = person("Export the previous month too", "queued");
    const original = person("Export", "turn");
    const steer = person("Include the summary", "steer");
    const other = person("Which queue?", "turn");
    const queued = person("Keep this for later", "queued");
    const chatRun = (id: string) => sendRunId(thread, `chat:${id}`);
    const runs: RunInfo[] = [
      { id: chatRun(other), ordinal: 1, status: "interrupted", supersededBy: chatRun(original), supersededByStop: true },
      { id: chatRun(carried), ordinal: 2, status: "interrupted", end: "node_restarted" },
      { id: chatRun(original), ordinal: 3, status: "interrupted", supersededBy: chatRun(steer), carriedRunIds: [chatRun(carried)] },
    ];
    if (tool === "project_stop") {
      for (let index = 0; index < 60; index++) {
        runs.push({ id: crypto.randomUUID(), ordinal: runs.length + 1, status: "interrupted", supersededBy: chatRun(steer) });
      }
    }
    const park = async (id: string) => {
      at();
      runs.push({ id, ordinal: runs.length + 1, status: "failed", failure: { class: "rate_limit", message: "Rate limited" } });
      nodeRuns(hub(), thread, tool === "chat_stop" ? "gpt-6.3-astra" : "gemini-4-neon", runs);
      const tracked = executors(hub()).tracked(thread)!;
      tracked.summary.projectId = PROJECT.projectId;
      store(hub()).threadUpsert({ thread: tracked.summary as never, lastRunId: id });
      events(hub()).append(transitionEvent({ kind: "usage_limited", threadId: thread.threadId, late: false }, tracked, thread.machineId));
      await usage(hub()).drain();
    };
    await park(chatRun(steer));
    restart();
    await usage(hub()).serve(AbortSignal.abort());
    let retry = "";
    queuePorts(hub()).send = async (target, _message, id) => {
      retry = sendRunId(target, id);
      return { queued: false };
    };
    expect(await usage(hub()).resume(thread.machineId, "human")).toBe(1);
    await park(retry);
    restart();
    await usage(hub()).serve(AbortSignal.abort());
    const human = caller("operate", true);
    if (tool === "chat_stop") await chatStop(hub(), human, { projectRef: PROJECT, clientRequestId: "stop" });
    else await projectStop(hub(), human, { projectRef: PROJECT });
    unanswered(hub(), PROJECT, thread, end());
    expect(wakes).toHaveLength(1);
    expect(dueAskOf(hub(), PROJECT, false)?.ids).toEqual([other, queued]);
    expect([carried, original, steer].map(id => chat(hub()).byId(id)?.turnStopped)).toEqual([true, true, true]);
    expect(chat(hub()).byId(queued)?.turnStopped).toBeUndefined();
  } finally {
    done();
  }
});

test("project Stop retires just the active inputs across restart, not other deferred or queued messages", async () => {
  const { hub, thread, wakes, end, restart, done } = await restartRig();
  try {
    const person = (text: string) => chat(hub()).add(PROJECT, { author: "human", text, delivery: "turn" }).message.messageId;
    const earlier = person("Which queue?");
    const first = person("Start the export");
    const steer = person("Include the summary");
    const queued = person("What is blocked?");
    unansweredLater(hub(), PROJECT, thread, end());
    const active = [first, steer].map((id) => sendRunId(thread, `chat:${id}`));
    nodeTurn(hub(), thread, active, [sendRunId(thread, `chat:${queued}`)]);
    status(hub(), "running");
    executors(hub()).call = async () => ({ kind: "done" });
    await projectStop(hub(), caller("operate", true), { projectRef: PROJECT });
    restart();
    expect(leads(hub())["recovery"](PROJECT, thread, new Set(active)).ids.sort()).toEqual([earlier, queued]);
    unanswered(hub(), PROJECT, thread, end());
    expect(wakes).toHaveLength(1);
    expect(dueAskOf(hub(), PROJECT, false)?.ids).toEqual([earlier, queued]);
  } finally {
    done();
  }
});

test("Stop during a reminder retires that ask, not a new message arriving during the interrupt", async () => {
  const { hub, thread, wakes, end, restart, deliver, done } = await restartRig();
  try {
    const person = () => chat(hub()).add(PROJECT, { author: "human", text: "Run the report", delivery: "turn" }).message.messageId;
    person();
    unanswered(hub(), PROJECT, thread, end());
    leadWiring(hub()).ports.send = async (target, _text, id) => {
      nodeTurn(hub(), thread, [sendRunId(target, id)]);
      return false;
    };
    await deliver(wakes[0]!);
    status(hub(), "running");
    let next: string | undefined;
    executors(hub()).call = async () => {
      next = person();
      return { kind: "done" };
    };
    await chatStop(hub(), caller("operate", true), { projectRef: PROJECT, clientRequestId: "stop" });
    restart();
    expect(unanswered(hub(), PROJECT, thread, end())).toBe(false);
    expect(dueAskOf(hub(), PROJECT, false)?.ids).toEqual([next!]);
    expect(chat(hub()).open(PROJECT).map((m) => m.messageId)).toEqual([next!]);
  } finally {
    done();
  }
});

test("an ask the lead already had is never asked again after a hub restart: its run keeps the messages it asked for", async () => {
  const { hub, thread, wakes, end, restart, deliver, at, done } = await restartRig();
  try {
    end();
    at();
    const b = chat(hub()).add(PROJECT, { author: "human", text: "Why is login down?", delivery: "turn" }).message.messageId;
    // B's turn ends quietly: the lead is asked for it, and the ask goes.
    unanswered(hub(), PROJECT, thread, end());
    expect(wakes).toHaveLength(1);
    await deliver(wakes[0]!);
    expect(hub().db.all<{ input: string }>("SELECT input FROM lead_run_inputs").map((row) => JSON.parse(row.input))).toEqual([{ kind: "unknown", asked: [b], askOnly: true }]);
    // The hub restarts during the ask's turn, which ends quietly too: no second ask, though B came into the turn before.
    restart();
    unanswered(hub(), PROJECT, thread, end());
    expect(wakes).toHaveLength(1);
    expect(chat(hub()).open(PROJECT).map((m) => m.messageId)).toEqual([b]);
  } finally {
    done();
  }
});

test.each(["ask", "background", "background after busy replay"])("after restart loses the send acknowledgement, a quiet ask is reported once when only the %s run has an end", async (last) => {
  const { hub, thread, wakes, end, deliver, restart, at, done } = await restartRig();
  try {
    unanswered(hub(), PROJECT, thread, end());
    const b = chat(hub()).add(PROJECT, { author: "human", text: "Why is login down?", delivery: "turn" }).message.messageId;
    const original = sendRunId(thread, `chat:${b}`);
    unanswered(hub(), PROJECT, thread, end(original));
    expect(wakes).toHaveLength(1);
    // The node takes the ask, but the hub stops before the send's answer comes back.
    let took: string | undefined;
    leadWiring(hub()).ports.send = async (target, _text, id) => {
      took = sendRunId(target, id);
      restart();
      throw new Error("hub stopped before the send's answer");
    };
    await deliver(wakes[0]!);
    // The ask's run ends quiet: no second ask, and the chat says once that the lead didn't reply.
    if (last === "background after busy replay") unansweredLater(hub(), PROJECT, thread, end("earlier"));
    const seq = end(last === "ask" ? took : "background");
    if (last !== "ask") {
      const runs: RunInfo[] = [original, took!, "background"].map((id, index) => ({ id, ordinal: index + 1, status: "completed", startedAt: at(), endedAt: at() }));
      executors(hub()).views.runs = async () => runs;
      executors(hub()).views.messages = async () => [];
      expect(await mirror(hub(), PROJECT, thread)).toBe(true);
    }
    expect(unanswered(hub(), PROJECT, thread, seq)).toBe(true);
    unanswered(hub(), PROJECT, thread, end());
    expect(wakes).toHaveLength(1);
    expect(events(hub()).page(0).events.filter((e) => e.type === "chat.activity").map((e) => (e.data as { label?: string }).label)).toEqual([NO_REPLY_LINE]);
  } finally {
    done();
  }
});

test.each(["steer", "Stop"])("after a lost reminder acknowledgement, only a steer carries the ask into the next completed run: %s", async (redirect) => {
  const { hub, thread, wakes, end, deliver, restart, at, done } = await restartRig();
  try {
    unanswered(hub(), PROJECT, thread, end());
    const first = chat(hub()).add(PROJECT, { author: "human", text: "Why is login down?", delivery: "turn" }).message.messageId;
    const original = sendRunId(thread, `chat:${first}`);
    unanswered(hub(), PROJECT, thread, end(original));
    let ask: string | undefined;
    leadWiring(hub()).ports.send = async (target, _text, id) => {
      ask = sendRunId(target, id);
      restart();
      throw new Error("hub stopped before the send's answer");
    };
    await deliver(wakes[0]!);
    const second = chat(hub()).add(PROJECT, { author: "human", text: "Which model?", delivery: "steer" }).message.messageId;
    const next = sendRunId(thread, `chat:${second}`);
    const runs: RunInfo[] = [
      { id: original, ordinal: 1, status: "completed", startedAt: at(), endedAt: at() },
      { id: ask!, ordinal: 2, status: "interrupted", startedAt: at(), endedAt: at(), supersededBy: next },
      { id: next, ordinal: 3, status: "completed", startedAt: at() },
    ];
    if (redirect === "Stop") runs[1]!.supersededByStop = true;
    const answer: ThreadMessage = { id: "t1", role: "assistant", text: `[${second}] Codex.`, createdAt: at(), runId: next };
    runs[2]!.endedAt = at();
    executors(hub()).views.runs = async () => runs;
    executors(hub()).views.messages = async () => [answer];
    const seq = end(next);
    expect(await mirror(hub(), PROJECT, thread)).toBe(true);
    if (redirect === "Stop") {
      expect(standing(hub(), PROJECT, first)).toBe("waits");
      return;
    }
    expect(unanswered(hub(), PROJECT, thread, seq)).toBe(true);
    expect(dueAskOf(hub(), PROJECT, false)).toBeUndefined();
    expect(unanswered(hub(), PROJECT, thread, end())).toBe(false);
    expect(wakes).toHaveLength(1);
    expect(events(hub()).page(0).events.filter((e) => e.type === "chat.activity").map((e) => (e.data as { label?: string }).label)).toEqual([NO_REPLY_LINE]);
  } finally {
    done();
  }
});

test("binding a reminder before a rejected send does not prove delivery after restart", async () => {
  const { hub, thread, wakes, end, deliver, restart, done } = await restartRig();
  try {
    const message = chat(hub()).add(PROJECT, { author: "human", text: "Why is login down?", delivery: "turn" }).message;
    unanswered(hub(), PROJECT, thread, end(sendRunId(thread, `chat:${message.messageId}`)));
    leadWiring(hub()).ports.send = async () => { throw new Error("not accepted"); };
    await deliver(wakes[0]!);
    restart();
    executors(hub()).views.runs = async () => [{ id: "background", status: "completed", ordinal: 1 }];
    executors(hub()).views.messages = async () => [];
    expect(await mirror(hub(), PROJECT, thread)).toBe(true);
    expect(unanswered(hub(), PROJECT, thread, end("background"))).toBe(false);
    expect(wakes).toHaveLength(2);
    expect(dueAskOf(hub(), PROJECT, false)?.ids).toEqual([message.messageId]);
  } finally {
    done();
  }
});
