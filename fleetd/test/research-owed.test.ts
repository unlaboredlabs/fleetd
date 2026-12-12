// Finished research reaches the person (owed.ts): on 2026-12-12 the four researchers of one order were done by 12:58:30
// UTC and the person still had to ask at 13:04. Their results reached the lead in turns that answered someone else or
// posted nothing, and nothing kept the answer owed. Now a research order whose agents all ended asks its lead once,
// unless a reply went out in a turn for that order alone, and never on what any reply says. No timers: wakes flush
// when the test releases them.
import { expect, test } from "bun:test";
import type { Trigger } from "../src/hub/api/lead_lines.ts";
import { leadSource } from "../src/hub/chat/history.ts";
import { isChatVisible } from "../src/hub/chat/rules.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { reply } from "../src/hub/chat/calls.ts";
import { bindInput } from "../src/hub/leads/inputs.ts";
import { nodeTurn } from "./lead-input.ts";
import { chat as chatArea } from "../src/hub/chat/index.ts";
import { leads } from "../src/hub/leads/index.ts";
import { Debouncer, WAKE_COALESCE_MS, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS } from "../src/hub/leads/lead_wakes.ts";
import { askExpired, checkOwed, owedOpen, resumeOwed } from "../src/hub/leads/owed.ts";
import { askAlone, askSpent, isResearch, settledBy, wakeFacts } from "../src/hub/leads/owed_rules.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { hubTaskPorts } from "../src/hub/tasks/ports.ts";
import type { ChatMessage, ThreadRef } from "../src/shared/contracts.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
import { workstream } from "./work-kit.ts";

const THREAD = "lead-1";

function rig() {
  const t = testHub(Date.parse("2026-12-12T12:25:00Z"));
  const { hub, clock } = t;
  const thread: ThreadRef = { machineId: PROJECT.machineId, threadId: THREAD };
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: THREAD, startedAt: "2026-12-12T10:00:00Z", sessionGeneration: 1 });
  store(hub).threadUpsert({
    thread: { machineId: PROJECT.machineId, threadId: THREAD, projectId: PROJECT.projectId, status: "idle", model: "claude-opus-5-5", lastProgressAt: new Date(clock.ms).toISOString() } as never,
  });
  const waiters: (() => void)[] = [];
  const wakes = leads(hub).wakes as { debouncer: Debouncer<Trigger> };
  wakes.debouncer = new Debouncer(() => clock.ms, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS, WAKE_COALESCE_MS, () => new Promise<void>((r) => void waiters.push(r)));
  /** What reached the lead, one string per wake. */
  const sends: string[] = [];
  const tick = () => (clock.ms += 1000);
  const iso = () => new Date(clock.ms).toISOString();
  /** The lead's run going, by its id: a wake that reaches the lead then joins it, with no run of its own. */
  let running: string | undefined;
  const run = (type: "thread.started" | "thread.completed" | "thread.failed" | "thread.interrupted", runId: string) =>
    events(hub).append({ at: iso(), type, machineId: PROJECT.machineId, projectId: PROJECT.projectId, threadId: THREAD, summary: type, data: { runId } } as never);
  leadWiring(hub).ports.send = async (_thread, message, id) => {
    sends.push(message);
    // A run starts as the hub dispatched it: the input the wake bound to its send's run id is the run's.
    if (running === undefined) run("thread.started", (running = sendRunId(thread, id)));
    return false;
  };
  /** The hub restarts: the wakes still on their way are gone. */
  const restart = () => {
    waiters.splice(0);
    wakes.debouncer = new Debouncer(() => clock.ms, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS, WAKE_COALESCE_MS, () => new Promise<void>((r) => void waiters.push(r)));
  };
  /** Releases the wakes due, as their timers would. */
  const flush = async () => {
    tick();
    for (const wake of waiters.splice(0)) wake();
    // Every microtask queued by the flush drains before the next macrotask: no clock involved.
    await new Promise<void>((r) => setImmediate(r));
  };
  // Tasks reach the lead's wakes as the leads area's start wires them.
  hub.area("lead_wakes", () => leads(hub).wakes);
  const ports = hubTaskPorts(hub);
  let n = 0;
  /** A running agent of order `w`. */
  const agent = (w: string, kind: "read" | "write" = "read") => {
    const row = hub.db.conn
      .query<{ n: number }, [string, string, string, string]>(
        "INSERT INTO tasks (machine_id, project_id, workstream_id, state, data) VALUES (?, ?, ?, 'running', ?) RETURNING n",
      )
      .get(PROJECT.machineId, PROJECT.projectId, w, JSON.stringify({ kind }));
    n = row?.n ?? n;
    return `T${n}`;
  };
  /** The agent ends and wakes the lead with its result, as tasks' wakeResult does. */
  const ends = (taskId: string, w: string, state: "done" | "failed" = "done") => {
    tick();
    hub.db.conn.query("UPDATE tasks SET state = ?, ended_at = ? WHERE n = ?").run(state, iso(), Number(taskId.slice(1)));
    ports.wake(PROJECT, "task_result", `- ${taskId} ${state === "done" ? "finished" : "failed"}: research\n  > findings`, `task:${taskId}`, w);
  };
  /** The person writes to the lead: delivered as chat does, it starts a run unless one is going. */
  const person = (text: string) => {
    tick();
    const m = chatArea(hub).add(PROJECT, { author: "human", text, delivery: "turn" }).message;
    if (running === undefined) run("thread.started", (running = sendRunId(thread, `chat:${m.messageId}`)));
    return m;
  };
  /** The lead's turn posts `text` for the person. */
  let said = 0;
  /** The run's own reply: the chat source of its last text. */
  let own: string | undefined;
  const lead = (text: string) => {
    tick();
    own = leadSource(THREAD, `a${++said}`);
    chatArea(hub).add(PROJECT, { author: "lead", text, source: own });
    return own;
  };
  /** Each run's own reply, by run id, as the mirror reads the session. */
  const replies = new Map<string, string>();
  let bare = 0;
  /** Chat's follower checks the owed answers at a mirror that read the session; `later`: a turn of the lead runs. */
  const check = (later = false) => checkOwed(hub, PROJECT, thread, replies, later, events(hub).head());
  /** A mirror whose read began when the log's newest seq was `through`: no reply of a run that ended since in hand. */
  const stale = (through: number) => checkOwed(hub, PROJECT, thread, new Map(), false, through);
  // The lead is mid-turn while a run of it goes, as its thread says.
  leadWiring(hub).hooks.leadWorking = () => running !== undefined;
  /**
   * The lead's run ends: its own reply is its last text, or `reply`. Checked as chat's follower does once the mirror read
   * it, unless its machine is `away` (the end is logged, nothing read until a later mirror).
   */
  const endTurn = (reply: string | undefined = own, o: { away?: boolean; later?: boolean } = {}) => {
    tick();
    const id = running ?? `bare-${++bare}`;
    if (running === undefined) run("thread.started", id);
    if (reply !== undefined) replies.set(id, reply);
    run("thread.completed", id);
    own = undefined;
    running = undefined;
    if (!o.away) check(o.later);
  };
  const asks = () => sends.filter((s) => s.includes("agents have all finished"));
  const order = (title: string) => workstream(hub, PROJECT, title).workstreamId;
  const settled = (w: string) =>
    hub.db.all<{ settled: string | null }>("SELECT settled FROM research_owed WHERE workstream_id = ?", [w])[0]?.settled ?? undefined;
  /** The lead closes the order, as its `close` logs it. */
  const close = (w: string, state: "done" | "stopped" = "done") => {
    tick();
    hub.db.conn.query("UPDATE workstreams SET state = ?1, data = json_set(data, '$.state', ?1) WHERE n = ?2").run(state, Number(w.slice(1)));
    if (state === "done") {
      events(hub).append({ at: iso(), type: "workstream.done", machineId: PROJECT.machineId, projectId: PROJECT.projectId, summary: `${w} is done`, data: { workstreamId: w } } as never);
    }
  };
  /** The lead's state as its next wake shows it. */
  const state = () => leads(hub).wakes.digest(PROJECT);
  /** The lead's run going fails or is interrupted: it ends with no completion, its reply never read. */
  const cut = (type: "thread.failed" | "thread.interrupted") => {
    tick();
    run(type, running!);
    running = undefined;
  };
  /** A next run starts back to back, with no end logged for the one before (the session ran its queue). */
  const next = () => {
    tick();
    run("thread.started", (running = `next-${++bare}`));
  };
  /** The person's message was queued behind the running run: its reply kept, the session goes straight on to a run of
   * the message's own, with no end logged between. */
  const personNext = (text: string) => {
    tick();
    if (running !== undefined && own !== undefined) replies.set(running, own);
    own = undefined;
    const m = chatArea(hub).add(PROJECT, { author: "human", text, delivery: "turn" }).message;
    tick();
    run("thread.started", (running = sendRunId(thread, `chat:${m.messageId}`)));
    return m;
  };
  /** The chat lines by fleetd telling the person an order's answer never reached them. */
  const notices = (w: string) =>
    hub.db.all<{ data: string }>("SELECT data FROM chat_messages WHERE source LIKE ?1", [`owed:${w}:%`]).map((x) => JSON.parse(x.data) as ChatMessage);
  return { ...t, sends, flush, restart, agent, ends, person, personNext, lead, endTurn, check, stale, next, cut, asks, notices, order, settled, tick, close, state };
}

test("the Dec 12 gap: the last result comes in a turn answering another question, and the lead is asked once for the verdict", async () => {
  const k = rig();
  const w = k.order("Compare unified development with a faster two-repo release");
  const a = k.agent(w);
  const b = k.agent(w);
  k.ends(a, w);
  // One agent still runs: nothing is owed yet.
  expect(owedOpen(k.hub, PROJECT)).toEqual([]);
  k.ends(b, w);
  expect(owedOpen(k.hub, PROJECT)).toEqual([{ workstreamId: w, throughAt: expect.any(String) }]);
  // The person asks something else while the results are on their way; the lead's turn takes both and answers only them.
  k.person("why are digests minutes behind?");
  await k.flush();
  expect(k.sends).toHaveLength(1);
  k.lead("The digests queue behind the busy lead; looking into it.");
  k.endTurn();
  // A reply went out, but not one attributed to this order: the lead is asked, once, for the research's answer.
  expect(k.settled(w)).toBeUndefined();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  expect(k.asks()[0]).toContain(`${w}'s agents have all finished`);
  const woken = events(k.hub).page(0).events.filter((e) => e.type === "lead.woken").at(-1);
  expect(woken?.data).toMatchObject({ triggers: ["research_owed"], orders: [w] });
  // The reply to that ask alone is the answer, published: settled.
  k.lead("Verdict: keep two repos and pilot parallel checks; the 2× gain disappears through rollout.");
  k.endTurn();
  expect(k.settled(w)).toBe("answered");
  // Later turns never ask again.
  k.person("thanks");
  k.lead("👍");
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.done();
});

test("a turn for the order alone that publishes the answer settles it, with no extra turn", async () => {
  const k = rig();
  const w = k.order("Check cloud compatibility for desktop updates");
  const a = k.agent(w);
  k.ends(a, w);
  await k.flush();
  k.lead("Desktop updates can ship on their own if the cloud keeps the protocol checks; the report is linked.");
  k.endTurn();
  await k.flush();
  expect(k.asks()).toEqual([]);
  expect(k.settled(w)).toBe("answered");
  k.done();
});

test("a reply that closes the order settles it even beside a person's message; a close with nothing published does not", async () => {
  const k = rig();
  const repo = k.order("Repo evaluation");
  const ota = k.order("Desktop OTA");
  const r1 = k.agent(repo);
  const o1 = k.agent(ota);
  k.ends(r1, repo);
  k.ends(o1, ota);
  k.person("and the OTA one?");
  await k.flush();
  // The lead closes both and publishes one reply covering both: each close attributes it.
  k.close(repo);
  k.close(ota);
  k.lead("Repo evaluation: stay with two repos. OTA: compatible with the cloud.");
  k.endTurn();
  expect(k.settled(repo)).toBe("closed");
  expect(k.settled(ota)).toBe("closed");
  expect(k.asks()).toEqual([]);
  // Another order closed in a (quiet) turn: nothing reached the person, so it stays owed and is asked once.
  const incident = k.order("Incident timing");
  const i1 = k.agent(incident);
  k.ends(i1, incident);
  await k.flush();
  k.close(incident);
  k.endTurn();
  expect(k.settled(incident)).toBeUndefined();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.lead("Incident timing: the 12:57 report is the one to read; most of the delay was the busy lead.");
  k.endTurn();
  expect(k.settled(incident)).toBe("answered");
  k.done();
});

test("a (quiet) turn, or a quiet answer to the ask, never settles it: one ask, then the lead's state lists it", async () => {
  const k = rig();
  const w = k.order("Account for the incident's timing");
  const a = k.agent(w);
  k.ends(a, w);
  await k.flush();
  // `(quiet)` publishes nothing.
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  // Quiet again: still owed, never asked again, and every wake's state shows it.
  k.endTurn();
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  expect(k.settled(w)).toBeUndefined();
  expect(k.state()).toContain(`${w} research answer owed: its agents finished`);
  // The lead closes it with a line saying the answer went earlier: settled, and gone from the state.
  k.person("anything else?");
  await k.flush();
  k.close(w);
  k.lead("No. The incident timing answer is in my 12:59 message; closing it.");
  k.endTurn();
  expect(k.settled(w)).toBe("closed");
  expect(k.state()).not.toContain("research answer owed");
  k.done();
});

test("several research orders at once, one with a failed agent: one ask for both, and its reply settles only what it closes", async () => {
  const k = rig();
  const repo = k.order("Repo evaluation");
  const ota = k.order("Desktop OTA");
  const incident = k.order("Incident timing");
  const r1 = k.agent(repo);
  const r2 = k.agent(repo);
  const o1 = k.agent(ota);
  const i1 = k.agent(incident);
  k.ends(o1, ota);
  k.ends(i1, incident, "failed");
  k.ends(r1, repo);
  // The repo order still has an agent at work: only the other two are owed.
  expect(owedOpen(k.hub, PROJECT).map((o) => o.workstreamId)).toEqual([ota, incident]);
  await k.flush();
  // One wake carried results of three orders: no reply in it is any one order's.
  k.lead("OTA: compatible. Incident timing: the researcher failed; restarting it is your call.");
  k.endTurn();
  expect(k.settled(ota)).toBeUndefined();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  expect(k.asks()[0]).toContain(`${ota}'s agents`);
  expect(k.asks()[0]).toContain(`${incident}'s agents`);
  // One reply to the ask for both: only the order it closed is settled; the other stays owed, on the state, unasked.
  k.close(ota);
  k.lead("OTA: compatible with the cloud. Incident timing: the researcher failed before a verdict; say if I should rerun it.");
  k.endTurn();
  expect(k.settled(ota)).toBe("closed");
  expect(k.settled(incident)).toBeUndefined();
  expect(k.state()).toContain(`${incident} research answer owed`);
  k.ends(r2, repo);
  await k.flush();
  k.lead("Repo evaluation: stay with two repos.");
  k.endTurn();
  expect(k.settled(repo)).toBe("answered");
  expect(k.asks()).toHaveLength(1);
  expect(owedOpen(k.hub, PROJECT).map((o) => o.workstreamId)).toEqual([incident]);
  k.done();
});

test("a run already going when the order's last result came replied to what it had before: it doesn't settle it", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  const a = k.agent(w);
  const b = k.agent(w);
  k.ends(a, w);
  await k.flush();
  // The lead's run for the first result is going when the last one ends and reaches it.
  k.ends(b, w);
  await k.flush();
  expect(k.sends).toHaveLength(2);
  k.lead("The first researcher says desktop updates look compatible; the second is still checking.");
  k.endTurn();
  expect(k.settled(w)).toBeUndefined();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.lead("Both researchers agree: desktop updates are compatible with the cloud.");
  k.endTurn();
  expect(k.settled(w)).toBe("answered");
  k.done();
});

test("a reply that lands late settles its own run's order, never a later run's", async () => {
  const k = rig();
  const w = k.order("Incident timing");
  const a = k.agent(w);
  k.ends(a, w);
  await k.flush();
  // The run for the result alone ends while its machine is away: nothing read, nothing settled or asked.
  const late = leadSource(THREAD, "late");
  k.endTurn(late, { away: true });
  expect(k.settled(w)).toBeUndefined();
  // The machine is back by the person's next turn: its mirror lands the late reply and looks at both ends. That run's
  // reply was the order's answer; the person's turn's reply isn't.
  k.person("still there?");
  await k.flush();
  chatArea(k.hub).add(PROJECT, { author: "lead", text: "Incident timing: the busy lead held the results.", source: late });
  k.lead("Yes.");
  k.endTurn();
  expect(k.settled(w)).toBe("answered");
  expect(k.asks()).toEqual([]);
  // A person's turn whose reply is late, then a run for another order's result alone that posts nothing: the late
  // reply landing during that run is the person's turn's, and the order is still owed.
  const v = k.order("Desktop OTA");
  const b = k.agent(v);
  k.person("how long did the incident last?");
  await k.flush();
  const forPerson = leadSource(THREAD, "late-2");
  k.endTurn(forPerson, { away: true });
  k.ends(b, v);
  await k.flush();
  chatArea(k.hub).add(PROJECT, { author: "lead", text: "About nine minutes.", source: forPerson });
  k.endTurn(undefined);
  expect(k.settled(v)).toBeUndefined();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  expect(k.asks()[0]).toContain(`${v}'s agents`);
  k.done();
});

test("an end checked while the next turn already runs settles by its own reply; the ask waits for no turn to come", async () => {
  const k = rig();
  const w = k.order("Repo evaluation");
  const a = k.agent(w);
  k.ends(a, w);
  await k.flush();
  k.lead("Repo evaluation: stay with two repos.");
  // The next turn is already going as this end is mirrored: the answer still counts.
  k.endTurn(undefined, { later: true });
  expect(k.settled(w)).toBe("answered");
  // An order whose result came in a turn answering the person: not while a next turn runs, which may answer it.
  const v = k.order("Desktop OTA");
  const b = k.agent(v);
  k.ends(b, v);
  k.person("and the cloud?");
  await k.flush();
  k.lead("The cloud is fine.");
  k.endTurn(undefined, { later: true });
  await k.flush();
  expect(k.asks()).toEqual([]);
  // That turn ends quiet and nothing is still to come: asked once, at that end.
  k.endTurn(undefined);
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.done();
});

test("two orders close, only the second answered: reopened, the chat shows its answer once and fleetd's line for the first, once", async () => {
  const k = rig();
  const a = k.order("Desktop OTA");
  const b = k.order("Repo evaluation");
  k.ends(k.agent(a), a);
  k.ends(k.agent(b), b);
  await k.flush();
  // The lead closes the first quietly; the second, asked for its answer, closes with its verdict in its own run.
  k.close(a);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  expect(k.asks()[0]).toContain(`close ${b}`);
  k.close(b);
  k.lead("Repo evaluation: keep one repo.");
  k.endTurn();
  expect(k.settled(b)).toBe("closed");
  expect(k.settled(a)).toBeUndefined();
  // The first gets its ask alone; its run is quiet: the person is warned once where its results are.
  await k.flush();
  expect(k.asks()).toHaveLength(2);
  expect(k.asks()[1]).toContain(`${a} is closed`);
  k.endTurn();
  expect(k.settled(a)).toBe("undelivered");
  // Later turns, then the chat reopened as the apps read it (its visible rows): the repo verdict shows once, no reply
  // speaks for the first order, and fleetd's line about it stays, after the replies that came since.
  k.person("thanks");
  k.lead("Welcome.");
  k.endTurn();
  const shown = chatArea(k.hub).page(PROJECT, undefined, undefined, 100).messages.filter(isChatVisible);
  expect(shown.filter((m) => m.author === "lead").map((m) => m.text)).toEqual(["Repo evaluation: keep one repo.", "Welcome."]);
  const line = shown.filter((m) => m.author === "agent");
  expect(line).toHaveLength(1);
  expect(line[0]!.text).toContain(`${a} (Desktop OTA): its research finished at`);
  expect(k.notices(b)).toHaveLength(0);
  // A restart's resume: no second line, no ask again.
  k.restart();
  resumeOwed(k.hub);
  await k.flush();
  expect(k.notices(a)).toHaveLength(1);
  expect(k.asks()).toHaveLength(2);
  k.done();
});

test("a closed order's ask goes alone and never asks to close it again; its turn's reply settles it, its silence never", async () => {
  const k = rig();
  const w = k.order("Incident timing");
  const a = k.agent(w);
  k.ends(a, w);
  await k.flush();
  // Closed in a turn that posts nothing: asked once, in a wake of its own, with no close asked for.
  k.close(w);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  expect(k.asks()[0]).toContain(`${w} is closed`);
  expect(k.asks()[0]).not.toContain(`close ${w}`);
  // The turn is its alone: its reply, a short line pointing at an earlier answer even, is the order's answer.
  k.lead("The incident verdict I gave at 12:58 stands.");
  k.endTurn();
  expect(k.settled(w)).toBe("answered");
  expect(k.notices(w)).toHaveLength(0);
  // Another closed quietly, its ask taken in silence: no proof it reached the person, so they get one line saying so,
  // linked to the order its results are saved in; never asked again, never listed for a close the lead can't make.
  const u = k.order("Repo evaluation");
  k.ends(k.agent(u), u);
  await k.flush();
  k.close(u);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(2);
  k.endTurn();
  expect(k.settled(u)).toBe("undelivered");
  expect(k.notices(u)).toEqual([expect.objectContaining({ author: "agent", by: "fleetd" })]);
  expect(isChatVisible(k.notices(u)[0]!)).toBe(true);
  expect(k.notices(u)[0]!.text).toContain(`${u} (Repo evaluation): its research finished at`);
  expect(k.notices(u)[0]!.text).toContain(`results are saved in ${u}`);
  k.person("anything else?");
  await k.flush();
  k.lead("Nothing else.");
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(2);
  expect(k.notices(u)).toHaveLength(1);
  expect(k.state()).not.toContain("research answer owed");
  // An ask still held when the person stops the order: it never reaches the lead.
  const v = k.order("Desktop OTA");
  const b = k.agent(v);
  k.ends(b, v);
  k.person("what's next?");
  await k.flush();
  k.lead("Next is the release.");
  k.endTurn();
  k.close(v, "stopped");
  const before = k.sends.length;
  await k.flush();
  expect(k.sends).toHaveLength(before);
  expect(k.asks()).toHaveLength(2);
  k.done();
});

test("a late follow-up agent on an answered order owes a new answer once its result is in", async () => {
  const k = rig();
  const w = k.order("Benchmark release practices");
  const a = k.agent(w);
  k.ends(a, w);
  await k.flush();
  k.lead("No single layout is standard; four patterns hold up.");
  k.endTurn();
  expect(k.settled(w)).toBe("answered");
  // The person asks a follow-up and the lead sends another researcher.
  k.person("what does Sentry do exactly?");
  const b = k.agent(w);
  k.lead("Sending a researcher to check.");
  k.endTurn();
  expect(owedOpen(k.hub, PROJECT)).toEqual([]);
  k.ends(b, w);
  expect(owedOpen(k.hub, PROJECT).map((o) => o.workstreamId)).toEqual([w]);
  // Its result comes in a turn mixed with the person's next message: asked once more.
  k.person("also, any news on the incident?");
  await k.flush();
  k.lead("Nothing new on the incident.");
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.done();
});

test("an order the person stopped settles as cancelled; a write order, or a result still on its way, is never asked for", async () => {
  const k = rig();
  const stopped = k.order("Stopped research");
  const c = k.agent(stopped);
  k.ends(c, stopped);
  k.close(stopped, "stopped");
  const fix = k.order("A fix");
  const f = k.agent(fix, "write");
  k.ends(f, fix);
  expect(owedOpen(k.hub, PROJECT).map((o) => o.workstreamId)).toEqual([stopped]);
  const pending = k.order("Pending research");
  const p = k.agent(pending);
  k.ends(p, pending);
  // A turn ends before the results' wake went out: nothing is asked; the stopped order settles.
  k.endTurn();
  expect(k.settled(stopped)).toBe("cancelled");
  expect(k.settled(pending)).toBeUndefined();
  await k.flush();
  expect(k.asks()).toEqual([]);
  k.done();
});

test("a hub restart loses the wakes on their way: research still owed asks its lead once, and never again once asked", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  const a = k.agent(w);
  k.ends(a, w);
  // The hub stops before the result's wake flushed: the lead never saw it, and a new hub's start asks for it.
  k.restart();
  resumeOwed(k.hub);
  await k.flush();
  expect(k.sends).toHaveLength(1);
  expect(k.sends[0]).toContain(`${w}'s agents have all finished`);
  // It ends quiet, and the hub restarts again: the ask reached the lead, so nothing is asked again.
  k.endTurn();
  k.restart();
  resumeOwed(k.hub);
  await k.flush();
  expect(k.sends).toHaveLength(1);
  expect(k.settled(w)).toBeUndefined();
  k.done();
});

test("a close counts only in the run that made it: an earlier run's quiet close and a later run's unrelated reply don't settle it", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.close(w);
  // The session runs a person's queued question right after, with one end logged for both runs.
  k.next();
  k.person("What is the status of the other project?");
  k.lead("The other project is green.");
  k.endTurn();
  expect(k.settled(w)).toBeUndefined();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.done();
});

test("a closed order's ask waits for a turn of its own: beside a person's turn or other news it is held, not spent; closed quietly after its ask, asked once more", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.close(w);
  k.endTurn();
  // The person writes as the ask is on its way: their turn goes first, and the ask is held back from it.
  k.person("hi");
  await k.flush();
  expect(k.asks()).toHaveLength(0);
  k.lead("Hi.");
  k.endTurn();
  expect(k.settled(w)).toBeUndefined();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.lead("Desktop OTA: compatible with the cloud.");
  k.endTurn();
  expect(k.settled(w)).toBe("answered");
  // Beside another order's result in one wake: held back too, and asked alone once that turn ends.
  const x = k.order("Repo evaluation");
  k.ends(k.agent(x), x);
  await k.flush();
  k.close(x);
  k.endTurn();
  const y = k.order("Incident timing");
  const b = k.agent(y);
  k.agent(y);
  k.ends(b, y);
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  expect(k.sends.at(-1)).toContain(`${b} finished`);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(2);
  expect(k.asks()[1]).toContain(`${x} is closed`);
  k.lead("Repo evaluation: a fit.");
  k.endTurn();
  expect(k.settled(x)).toBe("answered");
  // Open when asked, then closed quietly in its ask turn: asked once more, alone; silent again, the person is told once.
  const v = k.order("Incident report");
  k.ends(k.agent(v), v);
  await k.flush();
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(3);
  expect(k.asks()[2]).toContain(`close ${v}`);
  k.close(v);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(4);
  expect(k.asks()[3]).toContain(`${v} is closed`);
  k.endTurn();
  k.person("What was the incident verdict?");
  await k.flush();
  k.lead("The busy lead held the results.");
  k.endTurn();
  await k.flush();
  expect(k.settled(v)).toBe("undelivered");
  expect(k.notices(v)).toHaveLength(1);
  expect(k.notices(w)).toHaveLength(0);
  expect(k.notices(x)).toHaveLength(0);
  expect(k.state()).not.toContain("research answer owed");
  expect(k.asks()).toHaveLength(4);
  k.done();
});

test("a closed order's ask run followed back to back by a person's queued message, one end for both, settles by its own reply", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.close(w);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  // The ask's run gives the verdict; the session goes straight on to the person's queued question, and only that run's
  // end is logged.
  k.lead("Desktop OTA: ship it.");
  k.personNext("And the incident?");
  k.lead("The incident lasted nine minutes.");
  k.endTurn();
  expect(k.settled(w)).toBe("answered");
  expect(k.notices(w)).toHaveLength(0);
  // The same with the ask's run quiet: the person's run's reply is not its answer, and the person is told once.
  const v = k.order("Incident timing");
  k.ends(k.agent(v), v);
  await k.flush();
  k.close(v);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(2);
  k.personNext("Anything on the incident?");
  k.lead("Nine minutes.");
  k.endTurn();
  expect(k.settled(v)).toBe("undelivered");
  expect(k.notices(v)).toHaveLength(1);
  expect(k.asks()).toHaveLength(2);
  k.done();
});

test("news or a person's message that joins a closed order's ask run after dispatch is no attempt: the ask goes again alone", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.close(w);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  // Another order's result joins the ask's run once it is going: its reply is no answer for the order, and no attempt.
  const y = k.order("Repo evaluation");
  const b = k.agent(y);
  k.agent(y);
  k.ends(b, y);
  await k.flush();
  expect(k.sends.at(-1)).toContain(`${b} finished`);
  k.lead("Repo evaluation: one reader is still going.");
  k.endTurn();
  expect(k.settled(w)).toBeUndefined();
  expect(k.notices(w)).toHaveLength(0);
  await k.flush();
  expect(k.asks()).toHaveLength(2);
  expect(k.asks()[1]).toContain(`${w} is closed`);
  // Its own run this time, alone and quiet: the one attempt, so the person is told once.
  k.endTurn();
  expect(k.settled(w)).toBe("undelivered");
  expect(k.notices(w)).toHaveLength(1);
  // A person's message that joins the ask's run: the reply may be theirs, so it is no answer and no attempt either.
  const v = k.order("Incident timing");
  k.ends(k.agent(v), v);
  await k.flush();
  k.close(v);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(3);
  k.person("hi");
  k.lead("Hi.");
  k.endTurn();
  expect(k.settled(v)).toBeUndefined();
  await k.flush();
  expect(k.asks()).toHaveLength(4);
  k.lead("Incident timing: nine minutes, from the deploy at 12:48.");
  k.endTurn();
  expect(k.settled(v)).toBe("answered");
  expect(k.notices(v)).toHaveLength(0);
  await k.flush();
  expect(k.asks()).toHaveLength(4);
  k.done();
});

test("a closed order's ask run that fails or is interrupted is no attempt, and another run's end is none either", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.close(w);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  // The ask's run fails (a model error): nothing ends it as an attempt, and nothing is said while no other run goes.
  k.cut("thread.failed");
  k.check();
  expect(k.settled(w)).toBeUndefined();
  // The person's run takes the next turn: at its end the ask is given back and goes again, alone.
  k.person("still there?");
  k.lead("Yes.");
  k.endTurn();
  expect(k.notices(w)).toHaveLength(0);
  await k.flush();
  expect(k.asks()).toHaveLength(2);
  // The person interrupts that ask's run with a message of their own, which starts its own run: again no attempt.
  k.cut("thread.interrupted");
  k.person("stop, one thing first");
  k.lead("Sure.");
  k.endTurn();
  expect(k.settled(w)).toBeUndefined();
  expect(k.notices(w)).toHaveLength(0);
  await k.flush();
  expect(k.asks()).toHaveLength(3);
  // The third goes undisturbed and quiet: told once, never again.
  k.endTurn();
  expect(k.settled(w)).toBe("undelivered");
  expect(k.notices(w)).toHaveLength(1);
  k.person("ok");
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(3);
  expect(k.notices(w)).toHaveLength(1);
  k.done();
});

test("a run that ended while another end's mirror read the session is left to its own mirror, which settles it by its reply", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  // The ask's run publishes the verdict and ends while an earlier end's mirror is still reading the session.
  const before = events(k.hub).head();
  k.lead("Desktop OTA: ship it.");
  k.endTurn(undefined, { away: true });
  k.stale(before);
  expect(k.settled(w)).toBeUndefined();
  // Its own mirror, with its reply in hand, settles it: no second ask.
  k.check();
  expect(k.settled(w)).toBe("answered");
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.done();
});

test("a verdict published before a restart whose end wasn't checked yet is never asked for again", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.close(w);
  k.lead("Desktop OTA: compatible with the cloud.");
  // The hub stops before its follower checked the end (or the machine is away).
  k.endTurn(undefined, { away: true });
  k.restart();
  resumeOwed(k.hub);
  await k.flush();
  expect(k.asks()).toEqual([]);
  // The mirror that reads the session decides: the run closed it with its reply.
  k.check();
  expect(k.settled(w)).toBe("closed");
  await k.flush();
  expect(k.asks()).toEqual([]);
  k.done();
});

test("an ask whose send failed, or expired undelivered, isn't spent: it goes again once", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.endTurn();
  const wiring = leadWiring(k.hub);
  const send = wiring.ports.send;
  wiring.ports.send = async () => {
    throw new Error("transient send error");
  };
  await k.flush();
  wiring.ports.send = send;
  expect(owedOpen(k.hub, PROJECT)[0]?.askedAt).toBeUndefined();
  k.person("status?");
  k.lead("Fine.");
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  // That send expires in the offline queue: given back, and asked once more at the next end.
  const request = k.hub.db.all<{ ask_request: string }>("SELECT ask_request FROM research_owed WHERE workstream_id = ?", [w])[0]!.ask_request;
  askExpired(k.hub, request);
  expect(owedOpen(k.hub, PROJECT)[0]?.askedAt).toBeUndefined();
  k.person("and now?");
  k.lead("Still fine.");
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(2);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(2);
  k.done();
});

test("an ask the node refused goes at the next reconnect with the lead idle; one whose expiry a restart missed is given back at the start", async () => {
  for (const queued of [false, true]) {
    const k = rig();
    const w = k.order("Desktop OTA");
    k.ends(k.agent(w), w);
    await k.flush();
    k.endTurn();
    const ports = leadWiring(k.hub).ports;
    const send = ports.send;
    let request = "";
    ports.send = async (_t, _m, id) => {
      request = id;
      if (queued) return true;
      throw new Error("refused");
    };
    await k.flush();
    ports.send = send;
    if (queued) {
      // Taken by the offline queue, then expired, and the hub restarted before its follower read the expiry.
      expect(owedOpen(k.hub, PROJECT)[0]?.askedAt).toBeDefined();
      k.tick();
      events(k.hub).append({ at: new Date(k.clock.ms).toISOString(), type: "write.expired", machineId: PROJECT.machineId, threadId: THREAD, summary: "expired", data: { clientRequestId: request, reason: "ttl" } } as never);
      k.restart();
    }
    // The machine is back: its mirror reads no new end.
    k.check();
    if (queued) resumeOwed(k.hub);
    await k.flush();
    expect(k.asks()).toHaveLength(1);
    expect(owedOpen(k.hub, PROJECT)[0]?.askedAt).toBeDefined();
    // Delivered now: neither a later check nor a later start asks again.
    k.check();
    resumeOwed(k.hub);
    await k.flush();
    expect(k.asks()).toHaveLength(1);
    k.done();
  }
});

test("a person's message the hub still holds never joined the closed order's ask run: its reply settles it", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.close(w);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.tick();
  const m = chatArea(k.hub).add(PROJECT, { author: "human", text: "What is the other project's status?", delivery: "queued", held: true }).message;
  k.lead("Yes, Desktop OTA is compatible.");
  k.endTurn();
  await k.flush();
  expect(chatArea(k.hub).isHeld(m)).toBe(true);
  expect(k.settled(w)).toBe("answered");
  expect(k.asks()).toHaveLength(1);
  expect(k.notices(w)).toHaveLength(0);
  k.done();
});

test("a verdict posted with the reply tool in the run that closed the order settles it, though the run ends quiet", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  const m = k.person("Is Desktop OTA compatible?");
  const thread = { machineId: PROJECT.machineId, threadId: THREAD };
  const id = sendRunId(thread, `chat:${m.messageId}`);
  bindInput(k.hub, PROJECT, thread, id, { kind: "chat", messageIds: [m.messageId] });
  nodeTurn(k.hub, thread, [id]);
  await k.flush();
  const posted = reply(k.hub, { projectRef: PROJECT, agent: { kind: "lead" }, threadId: THREAD } as never, { text: "Yes, Desktop OTA is compatible." });
  expect(chatArea(k.hub).byId(posted.messageId)?.text).toContain("compatible");
  k.close(w);
  k.endTurn();
  await k.flush();
  k.endTurn();
  await k.flush();
  expect(k.settled(w)).toBe("closed");
  expect(k.asks()).toHaveLength(0);
  expect(k.notices(w)).toHaveLength(0);
  k.done();
});

test("a reply-tool bubble posted before the last result came answers something else: a later quiet close doesn't settle it", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  const agent = k.agent(w);
  const m = k.person("How are the digests?");
  const thread = { machineId: PROJECT.machineId, threadId: THREAD };
  const id = sendRunId(thread, `chat:${m.messageId}`);
  bindInput(k.hub, PROJECT, thread, id, { kind: "chat", messageIds: [m.messageId] });
  nodeTurn(k.hub, thread, [id]);
  reply(k.hub, { projectRef: PROJECT, agent: { kind: "lead" }, threadId: THREAD } as never, { text: "The digests are queued." });
  k.tick();
  k.ends(agent, w);
  await k.flush();
  k.close(w);
  k.endTurn();
  await k.flush();
  expect(k.settled(w)).toBeUndefined();
  expect(k.asks()).toHaveLength(1);
  k.done();
});

test("an ask a start sent while the last result was still debouncing, refused by the node, goes at the next reconnect", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  // The hub restarts before the result's wake went: the start asks.
  k.restart();
  k.check();
  resumeOwed(k.hub);
  const ports = leadWiring(k.hub).ports;
  const send = ports.send;
  ports.send = async () => {
    throw new Error("refused");
  };
  await k.flush();
  ports.send = send;
  expect(k.asks()).toHaveLength(0);
  // The machine is back with the lead idle: its mirror reads no end.
  k.check();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.check();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.done();
});

test("a restart between a run that closed and answered the order and the person's queued run after it never skips that verdict", async () => {
  for (const restart of [false, true]) {
    const k = rig();
    const w = k.order("Desktop OTA");
    k.ends(k.agent(w), w);
    await k.flush();
    k.close(w);
    k.lead("Desktop OTA: ship it.");
    k.personNext("And the incident?");
    if (restart) {
      k.restart();
      k.check(true);
      resumeOwed(k.hub);
      await k.flush();
    }
    k.lead("Nine minutes.");
    k.endTurn();
    await k.flush();
    expect(k.settled(w)).toBe("closed");
    expect(k.asks()).toHaveLength(0);
    k.endTurn();
    await k.flush();
    expect(k.notices(w)).toHaveLength(0);
    k.done();
  }
});

test("a turn that ends while the ask's wake is still being sent doesn't ask again: the ask is on its way", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.endTurn();
  // The person's run takes the ask as it goes; that run ends, and its end is checked, before the send settles.
  k.person("status?");
  const wiring = leadWiring(k.hub);
  const send = wiring.ports.send;
  wiring.ports.send = async (thread, message, id) => {
    const queued = await send(thread, message, id);
    k.lead("Fine.");
    k.endTurn();
    return queued;
  };
  await k.flush();
  wiring.ports.send = send;
  expect(k.asks()).toHaveLength(1);
  expect(owedOpen(k.hub, PROJECT)[0]?.askedAt).toBeDefined();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.done();
});

test("research at work again (a follow-up reader, one waiting on a Monitor) is neither asked for nor listed as owed", async () => {
  const k = rig();
  const w = k.order("Desktop OTA");
  k.ends(k.agent(w), w);
  await k.flush();
  k.endTurn();
  // A follow-up researcher starts while the ask is on its way: the ask is dropped.
  k.agent(w);
  await k.flush();
  expect(k.asks()).toEqual([]);
  // Another order, asked; then one of its readers waits on a Monitor: off the state while it watches.
  const v = k.order("Incident timing");
  const watch = k.agent(v);
  const last = k.agent(v);
  k.ends(watch, v);
  const at = new Date(k.clock.ms).toISOString();
  store(k.hub).threadUpsert({ thread: { machineId: PROJECT.machineId, threadId: "researcher", projectId: PROJECT.projectId, status: "idle", lastProgressAt: at, watchingUntil: new Date(k.clock.ms + 600_000).toISOString() } as never });
  k.hub.db.conn.query("UPDATE tasks SET thread_id = ?, data = json_set(data, '$.threadRef.machineId', ?) WHERE n = ?").run("researcher", PROJECT.machineId, Number(watch.slice(1)));
  k.ends(last, v);
  await k.flush();
  k.endTurn();
  await k.flush();
  expect(k.asks()).toEqual([]);
  expect(owedOpen(k.hub, PROJECT).map((o) => o.workstreamId)).not.toContain(v);
  k.done();
});

test("an upgrade while the last result was on its way: owed after the start; older or delivered results aren't replayed", async () => {
  const k = rig();
  const done = (taskId: string) => {
    k.tick();
    k.hub.db.conn.query("UPDATE tasks SET state = 'done', ended_at = ? WHERE n = ?").run(new Date(k.clock.ms).toISOString(), Number(taskId.slice(1)));
  };
  // Long ago, and answered by the lead in its day: history.
  const old = k.order("Old research");
  done(k.agent(old));
  k.clock.ms += 2 * 60 * 60 * 1000;
  // One whose result reached the lead in a wake before the upgrade.
  const seen = k.order("Seen research");
  const s1 = k.agent(seen);
  k.ends(s1, seen);
  await k.flush();
  k.hub.db.conn.query("DELETE FROM research_owed").run();
  // The result still debouncing when the old build stopped: the old build kept no row.
  const w = k.order("Desktop OTA");
  done(k.agent(w));
  k.restart();
  resumeOwed(k.hub);
  await k.flush();
  expect(owedOpen(k.hub, PROJECT).map((o) => o.workstreamId)).toEqual([w]);
  expect(k.asks()).toHaveLength(1);
  expect(k.asks()[0]).toContain(`${w}'s agents`);
  k.done();
});

test("the settle rule reads only typed run facts", () => {
  const turn = (o: Partial<Parameters<typeof settledBy>[0]>) => ({ wakes: [], human: false, replied: true, closed: [], beganMs: 10, ...o });
  expect(settledBy(turn({ wakes: [{ orders: ["W1"] }] }), "W1", 5)).toBe("answered");
  expect(settledBy(turn({ wakes: [{ orders: ["W1"] }] }), "W1", 10)).toBe("answered");
  // Begun before the result was raised, or when unknown.
  expect(settledBy(turn({ wakes: [{ orders: ["W1"] }] }), "W1", 11)).toBeUndefined();
  expect(settledBy(turn({ wakes: [{ orders: ["W1"] }], beganMs: undefined }), "W1", 5)).toBeUndefined();
  expect(settledBy(turn({ wakes: [{ orders: ["W1"] }, {}] }), "W1", 5)).toBeUndefined();
  // A wake naming several orders, an ask or not, answers none of them unless the run closes it.
  expect(settledBy(turn({ wakes: [{ orders: ["W1", "W2"] }] }), "W1", 5)).toBeUndefined();
  expect(settledBy(turn({ wakes: [{ orders: ["W1", "W2"] }], closed: ["W2"] }), "W2", 5)).toBe("closed");
  expect(settledBy(turn({ boundTo: "W1" }), "W1", 5)).toBe("answered");
  expect(settledBy(turn({ boundTo: "W1" }), "W1", 11)).toBeUndefined();
  expect(settledBy(turn({ wakes: [{ orders: ["W1"] }], human: true }), "W1", 5)).toBeUndefined();
  expect(settledBy(turn({ wakes: [{ orders: ["W1"] }], replied: false }), "W1", 5)).toBeUndefined();
  expect(settledBy(turn({ human: true, closed: ["W1"], beganMs: 0 }), "W1", 5)).toBe("closed");
  expect(settledBy(turn({ replied: false, closed: ["W1"] }), "W1", 5)).toBeUndefined();
  // The run's binding decides when the log has it: a run bound to anything but the order alone is never its.
  expect(settledBy(turn({ wakes: [{ orders: ["W1"] }], boundTo: null }), "W1", 5)).toBeUndefined();
  expect(settledBy(turn({ wakes: [{ orders: ["W2"] }], boundTo: "W1" }), "W1", 5)).toBe("answered");
  expect(settledBy(turn({ boundTo: null, closed: ["W1"] }), "W1", 5)).toBe("closed");
  // A closed order's ask goes alone; it is spent once it reached the lead no earlier than the order's last close.
  expect(askAlone("open")).toBe(false);
  expect(askAlone("done")).toBe(true);
  expect(askSpent(null, undefined)).toBe(false);
  expect(askSpent(5, undefined)).toBe(true);
  expect(askSpent(5, 7)).toBe(false);
  expect(askSpent(7, 7)).toBe(true);
  expect(wakeFacts([{ kind: "line", line: "task_result", workstreamId: "W1" }, { kind: "line", line: "research_owed", workstreamId: "W1" }])).toEqual({ orders: ["W1"] });
  expect(wakeFacts([{ kind: "line", line: "task_result", workstreamId: "W1" }, { kind: "line", line: "human" }])).toEqual({});
  expect(wakeFacts([])).toEqual({});
  expect(isResearch(["read", "review", "read"])).toBe(true);
  expect(isResearch(["read", "write"])).toBe(false);
  expect(isResearch(["review"])).toBe(false);
});
