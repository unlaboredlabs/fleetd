// A lead turn a person's message came into never ends with the person left waiting (W788): a turn that posts nothing
// (one that ends with `(quiet)`, or no text) asks the lead once to answer, and if that turn posts nothing too, the chat
// says so. A wake's turn keeps `(quiet)` as silence.
import { expect, test } from "bun:test";
import type { Trigger } from "../src/hub/api/lead_lines.ts";
import { chatStop, mirror, projectStop, reachOf, run, send, stopLead } from "../src/hub/chat/flow.ts";
import { isAsk, setFact, standing } from "../src/hub/chat/asks.ts";
import { chat } from "../src/hub/chat/index.ts";
import { dueAsk, dueAskOf, NO_REPLY_LINE, unanswered, unansweredLater } from "../src/hub/chat/unanswered.ts";
import { executors } from "../src/hub/executor/index.ts";
import { launchRunId } from "../src/hub/executor/launch_call.ts";
import { leads } from "../src/hub/leads/index.ts";
import { leadOrigin } from "../src/hub/leads/inputs.ts";
import { Debouncer, LeadWakes, WAKE_COALESCE_MS, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { WriteError, writeQueue } from "../src/hub/queue/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { ThreadRef } from "../src/shared/contracts.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import type { RunInfo, ThreadMessage } from "../src/shared/sessions.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { nodeTurn } from "./lead-input.ts";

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

test("an ordinary interruption stays open even when a later background turn is stopped", async () => {
  const { hub, person, lead, ends, wakes, done } = await rig();
  try {
    await ends();
    const first = person("Which queue?");
    await ends("thread.interrupted");
    status(hub, "running");
    executors(hub).call = async () => ({ kind: "done" });
    await chatStop(hub, caller("operate", true), { projectRef: PROJECT, clientRequestId: "stop" });
    status(hub, "idle");
    const second = person("What is running?");
    lead(`[${second.messageId}] Nothing.`);
    await ends();
    expect(wakes).toEqual([{ kind: "line", line: "unanswered", text: expect.stringContaining(`[${first.messageId}]`) }]);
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

test("an unanswered wake queued by a quiet in-flight turn is dropped once a later turn already answered the message", async () => {
  const { hub, clock, sends, flush, endTurn, done } = wakeRig();
  // Earlier turn ended before the person wrote.
  endTurn();
  // The person writes while a wake turn is in flight; that wake turn finishes (quiet), queuing an unanswered wake.
  clock.ms += 1000;
  chat(hub).add(PROJECT, { author: "human", text: "why did every agent run on opus?", delivery: "steer" });
  endTurn();
  // Before the debounced wake flushes, the next turn answers the person's message.
  clock.ms += 1000;
  chat(hub).add(PROJECT, { author: "lead", text: "My mistake — fixing that now." });
  endTurn();
  // The queued wake flushes: the message already has a reply, so no false no-reply event is sent.
  await flush();
  expect(sends).toEqual([]);
  done();
});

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

test("an unanswered wake whose flush lands while the next turn is already running is dropped, and a quiet second turn still asks once", async () => {
  const { hub, clock, sends, flush, endTurn, setStatus, done } = wakeRig();
  endTurn();
  clock.ms += 1000;
  chat(hub).add(PROJECT, { author: "human", text: "check status", delivery: "steer" });
  // In-flight wake turn ends (quiet), queuing an unanswered wake.
  endTurn();
  // The next turn starts to handle the person's message before the wake flushes.
  setStatus("running");
  await flush();
  expect(sends).toEqual([]);
  // If that running turn ALSO ends (quiet), the lead is still asked once (not jumped straight to NO_REPLY_LINE).
  setStatus("idle");
  endTurn();
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.map((m) => m.author)).toEqual(["human"]);
  await flush();
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('The person\'s message [m1] "check status" has no reply');
  // If the asked turn ends (quiet) too, now the transient status / Activity event is emitted with endsWait.
  endTurn();
  const acts = events(hub).page(0).events.filter((e) => e.type === "chat.activity");
  expect(acts.at(-1)?.data).toMatchObject({ label: NO_REPLY_LINE, endsWait: true });
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.map((m) => m.author)).toEqual(["human"]);
  done();
});



// Engineering, 2026-12-12: A at 12:59:17, B at 13:00:29 joined the busy turn, and the 13:00:52 reply opened with A's
// id alone. Any lead text after B counted as B's answer, so nothing asked; the person wrote again at 13:02:22.
test("a reply marked only for an earlier message leaves the person's newer message waiting, and the lead is asked once", async () => {
  const { hub, wakes, person, lead, ends, lines, done } = await rig();
  const a = person("which model does the lead run on?");
  const b = person("launch blocker: the cloud sign-in page 500s");
  lead(`[${a.messageId}] It runs on gpt-6.3-astra.`);
  await ends();
  expect(lines()).toEqual(["human: which model does the lead run on?", "human: launch blocker: the cloud sign-in page 500s", "lead: It runs on gpt-6.3-astra."]);
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)?.answers?.messageId).toBe(a.messageId);
  expect(wakes).toEqual([{ kind: "line", line: "unanswered", text: expect.stringContaining('"launch blocker: the cloud sign-in page 500s" has no reply') }]);
  // The asked turn answers it, unmarked: nothing more.
  lead("Looking at the sign-in 500 now.");
  await ends();
  expect(wakes).toHaveLength(1);
  expect(b.messageId).not.toBe(a.messageId);
  done();
});

test("a reply that marks the newer message too, or names no message at all, answers it", async () => {
  const { wakes, person, lead, ends, done } = await rig();
  const a = person("which model?");
  const b = person("and the sign-in 500?");
  lead(`[${a.messageId}] gpt-6.3-astra.\n\n[${b.messageId}] Fixing the 500.`);
  await ends();
  expect(wakes).toEqual([]);
  const c = person("one more: the docs link");
  lead("The 500 is fixed.\n\nThe docs link is next.");
  await ends();
  expect(wakes).toEqual([]);
  person("and the logo?");
  lead(`[${a.messageId}] [${c.messageId}] Both done.`);
  await ends();
  expect(wakes).toEqual([{ kind: "line", line: "unanswered", text: expect.stringContaining('"and the logo?" has no reply') }]);
  done();
});

test("a reply naming only the earlier message doesn't answer the newer one through a paragraph of its own, a reply of blocks alone, or a check-in offer", async () => {
  const { hub, wakes, person, lead, ends, done } = await rig();
  const a = person("is the build green?");
  person("separate: the docs link is broken");
  lead(`[${a.messageId}] Build is green.\n\nAll 12 tests passed.`);
  await ends();
  const reply = chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)!;
  expect(reply.parts?.length).toBe(2);
  expect(reply.addressed).toEqual([a.messageId]);
  expect(wakes).toEqual([{ kind: "line", line: "unanswered", text: expect.stringContaining('"separate: the docs link is broken" has no reply') }]);
  person("and the test log?");
  const table = { v: 1, kind: "table", title: "Tests", columns: ["Suite", "Pass"], rows: [["unit", "12"]] };
  lead(`\`\`\`fleetd-block\n${JSON.stringify(table)}\n\`\`\``);
  await ends();
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)!.addressed).toEqual([]);
  expect(wakes).toHaveLength(2);
  expect(wakes[1]).toMatchObject({ line: "unanswered", text: expect.stringContaining('"and the test log?" has no reply') });
  person("one more: the logo");
  chat(hub).add(PROJECT, { author: "lead", text: "Still working on this. Want a check-in?", source: "checkin:run-1" });
  lead(`[${a.messageId}] Still green.`);
  await ends();
  expect(wakes).toHaveLength(3);
  expect(wakes[2]).toMatchObject({ line: "unanswered", text: expect.stringContaining('"one more: the logo" has no reply') });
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

test("a turn ending while the lead's next one already runs leaves its unanswered message for that turn's end, asked once", async () => {
  const { hub, clock, wakes, person, lead, ends, at, done } = await rig();
  const thread = (status: "idle" | "running") =>
    store(hub).threadUpsert({ thread: { machineId: PROJECT.machineId, threadId: THREAD, projectId: PROJECT.projectId, status, model: "claude-opus-5-5", lastProgressAt: at() } as never });
  const a = person("Which model?");
  const b = person("Why is sign-in down?");
  lead(`[${a.messageId}] The lead uses Astra.`);
  // The turn ends, and a background wake's turn starts before the hub reads that end.
  clock.ms += 1000;
  events(hub).append({ at: at(), type: "thread.completed", machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: THREAD, summary: "completed" });
  thread("running");
  events(hub).append({ at: at(), type: "thread.started", machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: THREAD, summary: "started" });
  await Bun.sleep(60);
  expect(chat(hub).page(PROJECT, undefined, undefined, 50).messages.at(-1)!.addressed).toEqual([a.messageId]);
  expect(wakes).toEqual([]);
  // The background turn ends quiet: B is asked for once, though it came before the earlier turn's end.
  lead("(quiet)");
  thread("idle");
  await ends();
  expect(wakes).toEqual([{ kind: "line", line: "unanswered", text: expect.stringContaining(`[${b.messageId}] "Why is sign-in down?" has no reply`) }]);
  // The asked turn ends quiet too: the chat says so, once, and nothing more is asked.
  lead("(quiet)");
  await ends();
  const acts = events(hub).page(0).events.filter((e) => e.type === "chat.activity");
  expect(acts.map((e) => (e.data as { label?: string }).label)).toEqual([NO_REPLY_LINE]);
  await ends();
  expect(wakes).toHaveLength(1);
  done();
});

/** A chat whose lead's runs the test writes: the person's sends and the lead's texts, each in a run of its own. */
function runsRig() {
  const t = testHub();
  const { hub, clock } = t;
  const thread: ThreadRef = { machineId: PROJECT.machineId, threadId: THREAD };
  const runs: RunInfo[] = [];
  const wakes: string[] = [];
  leads(hub).wakes.trigger = (_r, trigger) => void wakes.push((trigger as { text: string }).text);
  const at = () => new Date((clock.ms += 1000)).toISOString();
  /** The person writes, and the send's run starts at once (a turn of its own, or joining the running one). */
  const ask = (text: string) => {
    const startedAt = at();
    const m = chat(hub).add(PROJECT, { author: "human", text }).message;
    const run: RunInfo = { id: sendRunId(thread, `chat:${m.messageId}`), ordinal: runs.length + 1, startedAt, status: "running" };
    runs.push(run);
    return { m, run };
  };
  /** The lead's turn of run `runId` writes `text` now. */
  const reply = (text: string, runId: string) => chat(hub).add(PROJECT, { author: "lead", text, reach: reachOf(thread, runs, { id: "x", role: "assistant", text, createdAt: at(), runId }) }).message;
  /** The turn ends: its runs end, and the hub checks what it left. */
  const end = (seq: number, ...ended: RunInfo[]) => {
    for (const run of ended) Object.assign(run, { status: "completed", endedAt: at() });
    unanswered(hub, PROJECT, thread, seq);
  };
  const open = () => chat(hub).open(PROJECT).map((m) => m.messageId);
  /** The queued ask goes to the idle lead, as its wake's send does: its messages are asked (lead_wakes.ts). */
  const deliver = () => {
    const due = dueAskOf(hub, PROJECT, false);
    if (due) setFact(hub, PROJECT, due.ids, "asked");
    return due;
  };
  return { ...t, thread, runs, wakes, ask, reply, end, open, at, deliver };
}

test("an unmarked answer to a newer message leaves an earlier one waiting for its ask open, and the ask still goes", () => {
  const { hub, wakes, ask, reply, end, open, deliver, done } = runsRig();
  // A background turn writes its update; then the person's question joins that turn, after its last text.
  const background: RunInfo = { id: "background", ordinal: 0, startedAt: new Date(0).toISOString(), status: "running" };
  reply("The nightly build finished.", background.id);
  const first = ask("Which model?");
  end(10, background, first.run);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain(`[${first.m.messageId}] "Which model?" has no reply`);
  // Before that ask goes, the person's next question starts a turn of its own: the ask, flushing meanwhile, waits.
  const second = ask("Why is sign-in down?");
  expect(dueAsk(hub, PROJECT, true)).toBeUndefined();
  // That turn answers its own question without ids: the earlier one isn't its, so it stays open and is asked for.
  expect(reply("The auth service is down.", second.run.id).addressed).toEqual([second.m.messageId]);
  expect(open()).toEqual([first.m.messageId]);
  end(20, second.run);
  expect(wakes).toHaveLength(2);
  expect(wakes[1]).toContain(`[${first.m.messageId}] "Which model?" has no reply`);
  expect(wakes[1]).not.toContain(second.m.messageId);
  expect(leads(hub).waitingAsk(PROJECT)).toBe(first.m.messageId);
  expect(deliver()?.ids).toEqual([first.m.messageId]);
  // The asked turn answers it without ids: it does, and nothing more is asked or said.
  expect(reply("The lead uses Astra.", "ask").addressed).toBeUndefined();
  expect(open()).toEqual([]);
  end(30);
  expect(wakes).toHaveLength(2);
  expect(events(hub).page(0).events.filter((e) => e.type === "chat.activity")).toEqual([]);
  done();
});

test("a deferred message stays open through the next turn's unmarked update or its answer to a third question", () => {
  for (const next of ["update", "third question"]) {
    const { hub, thread, wakes, ask, reply, end, open, at, done } = runsRig();
    const a = ask("Which model?");
    const b = ask("Why is sign-in down?");
    reply(`[${a.m.messageId}] The lead uses Astra.`, a.run.id);
    for (const run of [a.run, b.run]) Object.assign(run, { status: "completed", endedAt: at() });
    // The turn's end is read while the lead's next turn already runs: B's ask waits for that turn's end.
    unansweredLater(hub, PROJECT, thread, 10);
    if (next === "update") expect(reply("The build finished.", "background").addressed).toEqual([]);
    else {
      const c = ask("Publish the docs");
      expect(reply("Docs published.", c.run.id).addressed).toEqual([c.m.messageId]);
    }
    expect(open()).toEqual([b.m.messageId]);
    end(20);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain(`[${b.m.messageId}] "Why is sign-in down?" has no reply`);
    expect(leads(hub).waitingAsk(PROJECT)).toBe(b.m.messageId);
    done();
  }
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

test("an unmarked update while an ask is still queued leaves its message open, and the ask goes", async () => {
  // The update's reach finds the message's run ended, or finds no run for it (a fresh session's launch): either way.
  for (const stood of ["earlier", undefined] as const) await queuedAskSurvives(stood);
});

async function queuedAskSurvives(stood: "earlier" | undefined) {
  const { hub, clock, sends, flush, endTurn, done } = wakeRig();
  clock.ms += 1000;
  const a = chat(hub).add(PROJECT, { author: "human", text: "Which model?" }).message;
  clock.ms += 1000;
  const b = chat(hub).add(PROJECT, { author: "human", text: "Sign-in down?" }).message;
  clock.ms += 1000;
  chat(hub).add(PROJECT, { author: "lead", text: `[${a.messageId}] Astra.` });
  endTurn();
  // Before that ask flushes, a background turn already queued posts its update, which names nobody.
  clock.ms += 1000;
  const update = chat(hub).add(PROJECT, { author: "lead", text: "The build finished.", reach: () => stood }).message;
  expect(update.addressed).toEqual([]);
  expect(chat(hub).open(PROJECT).map((m) => m.messageId)).toEqual([b.messageId]);
  await flush();
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain(`[${b.messageId}] "Sign-in down?" has no reply`);
  // The asked turn answers it without ids: once the ask has gone, it does.
  clock.ms += 1000;
  expect(chat(hub).add(PROJECT, { author: "lead", text: "Sign-in is back.", reach: () => "earlier" }).message.addressed).toBeUndefined();
  expect(chat(hub).open(PROJECT)).toEqual([]);
  done();
}

test("a turn that took in two messages leaves the other open past an unmarked final, after a reply named one", () => {
  const { hub, wakes, ask, reply, end, open, done } = runsRig();
  const a = ask("Which model and reasoning level?");
  const b = ask("Why is sign-in down?");
  expect(reply(`[${a.m.messageId}] Astra.`, a.run.id).addressed).toEqual([a.m.messageId]);
  expect(reply("I checked the reasoning level, too: high.", a.run.id).addressed).toEqual([]);
  expect(open()).toEqual([b.m.messageId]);
  end(10, a.run, b.run);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain(`[${b.m.messageId}] "Why is sign-in down?" has no reply`);
  expect(leads(hub).waitingAsk(PROJECT)).toBe(b.m.messageId);
  done();
});

test("a steered turn answered in full doesn't make a later single question's unmarked answer ambiguous", () => {
  const { wakes, ask, reply, end, open, done } = runsRig();
  const a = ask("Which model?");
  const b = ask("Reasoning?");
  Object.assign(a.run, { status: "interrupted", supersededBy: b.run.id, endedAt: b.run.startedAt });
  reply(`[${a.m.messageId}] [${b.m.messageId}] Astra high.`, b.run.id);
  end(10, b.run);
  expect(open()).toEqual([]);
  const c = ask("Which branch?");
  expect(reply("main.", c.run.id).addressed).toBeUndefined();
  end(20, c.run);
  expect(open()).toEqual([]);
  expect(wakes).toEqual([]);
  done();
});

test("a background run straight after a turn that answered only A doesn't answer B with its update: B waits for its turn's check", () => {
  const { hub, thread, runs, wakes, ask, end, open, at, done } = runsRig();
  try {
    // An earlier turn's end checked the project: its facts are kept from then.
    end(1);
    const a = ask("Which model?");
    const b = ask("Why is login down?");
    Object.assign(a.run, { status: "interrupted", endedAt: at(), supersededBy: b.run.id });
    chat(hub).add(PROJECT, { author: "lead", text: `[${a.m.messageId}] Astra.`, reach: reachOf(thread, runs, { id: "t1", role: "assistant", text: "", createdAt: at(), runId: b.run.id }) });
    Object.assign(b.run, { status: "completed", endedAt: at() });
    // A queued background run starts at once: the hub hasn't read B's turn's end, so its check hasn't run.
    const wake: RunInfo = { id: "wake", ordinal: 3, startedAt: at(), status: "running" };
    runs.push(wake);
    const update = (id: string) => {
      const text = "The export PR merged.";
      return chat(hub).add(PROJECT, { author: "lead", text, reach: reachOf(thread, runs, { id, role: "assistant", text, createdAt: at(), runId: wake.id }, (p) => standing(hub, PROJECT, p.messageId) !== "unchecked") }).message;
    };
    expect(update("t2").addressed).toEqual([]);
    expect(open()).toEqual([b.m.messageId]);
    // The wake's turn ends: B is asked for, once.
    end(10, wake);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain(`[${b.m.messageId}]`);
    // Until that ask reaches the lead, an unmarked update still answers none; once it has, unmarked text answers B.
    expect(update("t3").addressed).toEqual([]);
    setFact(hub, PROJECT, [b.m.messageId], "asked");
    expect(update("t4").addressed).toBeUndefined();
    expect(open()).toEqual([]);
  } finally {
    done();
  }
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

test("a hub restart while B's ask waits deferred behind a running turn still asks for B once that turn ends", async () => {
  const { hub, thread, wakes, end, restart, done } = await restartRig();
  try {
    const c = chat(hub());
    const [a, b] = ["Which model?", "Why is login down?"].map((text) => c.add(PROJECT, { author: "human", text, delivery: "steer" }).message.messageId);
    c.add(PROJECT, { author: "lead", text: `[${a}] Astra.` });
    // The turn's end is read while the lead's next turn already runs: B's ask waits for that turn's end.
    unansweredLater(hub(), PROJECT, thread, end());
    restart();
    unanswered(hub(), PROJECT, thread, end());
    expect(wakes).toHaveLength(1);
    expect((wakes[0] as { text: string }).text).toContain(`[${b}]`);
    expect(chat(hub()).open(PROJECT).map((m) => m.messageId)).toEqual([b!]);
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

test("a turn's end logged but not yet checked leaves B open past a background run's unmarked update, before the project's first check too", () => {
  for (const first of [false, true]) loggedNotChecked(first);
});

function loggedNotChecked(checkedBefore: boolean) {
  const { hub, thread, runs, ask, open, at, end, done } = runsRig();
  try {
    if (checkedBefore) end(1);
    const a = ask("Which model?");
    const b = ask("Why is login down?");
    chat(hub).add(PROJECT, { author: "lead", text: `[${a.m.messageId}] Astra.`, reach: reachOf(thread, runs, { id: "t1", role: "assistant", text: "", createdAt: at(), runId: b.run.id }) });
    for (const r of [a.run, b.run]) Object.assign(r, { status: "completed", endedAt: at() });
    // The hub logs B's turn's end, naming its run, but its unanswered check hasn't run yet.
    events(hub).append({ at: at(), type: "thread.completed", ...PROJECT, threadId: THREAD, summary: "done", data: { runId: b.run.id } });
    const wake: RunInfo = { id: "wake", ordinal: 3, startedAt: at(), status: "running" };
    runs.push(wake);
    const text = "The export PR merged.";
    const reach = reachOf(thread, runs, { id: "t2", role: "assistant", text, createdAt: at(), runId: wake.id }, (p) => standing(hub, PROJECT, p.messageId) !== "unchecked");
    expect(chat(hub).add(PROJECT, { author: "lead", text, reach }).message.addressed).toEqual([]);
    expect(open()).toEqual([b.m.messageId]);
  } finally {
    done();
  }
}

test("a hub restart after two busy turn ends with B deferred asks for B once at the next quiet end, and an update meanwhile doesn't answer it", async () => {
  const { hub, thread, wakes, end, restart, deliver, done } = await restartRig();
  try {
    const c = chat(hub());
    const [a, b] = ["Which model?", "Why is login down?"].map((text) => c.add(PROJECT, { author: "human", text, delivery: "steer" }).message.messageId);
    c.add(PROJECT, { author: "lead", text: `[${a}] Astra.` });
    // B's turn ends while a background turn runs, and that one ends while another runs: B stays deferred through both.
    unansweredLater(hub(), PROJECT, thread, end());
    unansweredLater(hub(), PROJECT, thread, end());
    restart();
    // A background update after the restart names nobody: B still waits for its ask.
    expect(chat(hub()).add(PROJECT, { author: "lead", text: "The build finished.", reach: () => "earlier" }).message.addressed).toEqual([]);
    unanswered(hub(), PROJECT, thread, end());
    expect(wakes).toHaveLength(1);
    expect((wakes[0] as { text: string }).text).toContain(`[${b}]`);
    // The ask goes, and its turn ends quiet too: the chat says so once, and nothing more is asked.
    await deliver(wakes[0]!);
    unanswered(hub(), PROJECT, thread, end());
    unanswered(hub(), PROJECT, thread, end());
    expect(wakes).toHaveLength(1);
    expect(events(hub()).page(0).events.filter((e) => e.type === "chat.activity").map((e) => (e.data as { label?: string }).label)).toEqual([NO_REPLY_LINE]);
  } finally {
    done();
  }
});

test("when a background run drains the queue and only its end is read, the ask's turn's unmarked answer answers B, with no 'no reply' line", async () => {
  const { hub, thread, wakes, end, deliver, at, done } = await restartRig();
  try {
    unanswered(hub(), PROJECT, thread, end());
    const b = chat(hub()).add(PROJECT, { author: "human", text: "Why is login down?", delivery: "turn" }).message;
    const runs: RunInfo[] = [{ id: sendRunId(thread, `chat:${b.messageId}`), ordinal: 1, startedAt: at(), status: "completed", endedAt: at() }];
    runs.push({ id: "background", ordinal: 2, startedAt: at(), status: "completed", endedAt: at() });
    // Only the background run's end is read, naming that run: B's turn left it unanswered, so it is asked for, and the ask goes.
    unanswered(hub(), PROJECT, thread, end("background"));
    expect(wakes).toHaveLength(1);
    await deliver(wakes[0]!);
    const ask = hub().db.all<{ run_id: string }>("SELECT run_id FROM lead_run_inputs WHERE json_extract(input, '$.asked') IS NOT NULL")[0]!.run_id;
    runs.push({ id: ask, ordinal: 3, startedAt: at(), status: "running" });
    const text = "Login is back: the session store was full.";
    const reach = reachOf(thread, runs, { id: "t1", role: "assistant", text, createdAt: at(), runId: ask }, (p) => standing(hub(), PROJECT, p.messageId) !== "unchecked");
    expect(chat(hub()).add(PROJECT, { author: "lead", text, reach }).message.addressed).toBeUndefined();
    expect(chat(hub()).open(PROJECT)).toEqual([]);
    unanswered(hub(), PROJECT, thread, end(ask));
    expect(wakes).toHaveLength(1);
    expect(events(hub()).page(0).events.filter((e) => e.type === "chat.activity")).toEqual([]);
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
