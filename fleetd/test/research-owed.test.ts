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
    hub.db.all<{ settled: string | null }>("SELECT settled FROM research_owed WHERE workstream_id = ? AND settled_ms IS NOT NULL", [w])[0]?.settled ?? undefined;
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

test("several research orders at once, one with a failed agent: one ask for both, and the reply to it settles both", async () => {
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
  // One reply to the ask for both answers both, the one it leaves open too: neither is asked for or listed again.
  k.close(ota);
  k.lead("OTA: compatible with the cloud. Incident timing: the researcher failed before a verdict; say if I should rerun it.");
  k.endTurn();
  expect(k.settled(ota)).toBe("closed");
  expect(k.settled(incident)).toBe("answered");
  expect(k.state()).not.toContain("research answer owed");
  k.ends(r2, repo);
  await k.flush();
  k.lead("Repo evaluation: stay with two repos.");
  k.endTurn();
  expect(k.settled(repo)).toBe("answered");
  expect(k.asks()).toHaveLength(1);
  expect(owedOpen(k.hub, PROJECT)).toEqual([]);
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

// 2026-12-24: the lead gave a comparison's answer at 21:53 UTC in a wake that named another order too, closed the order
// at 21:57 with nothing to add, and was asked for the same answer again.
test("an answer given in a wake with other news, the order closed some turns later: never asked for again", async () => {
  const k = rig();
  const w = k.order("Compare the two sandboxes");
  const other = k.order("Desktop release");
  const a = k.agent(w);
  k.ends(a, w);
  await k.flush();
  k.endTurn();
  // The ask goes in one wake with another order's news, and the reply gives the answer. The order stays open: its agent
  // gets one last clean-up message.
  k.ends(k.agent(other, "write"), other);
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  expect(k.asks()[0]).toContain("T2 finished");
  k.lead("The second sandbox starts in half the time; here is the table.");
  k.endTurn();
  expect(k.settled(w)).toBe("answered");
  expect(k.state()).not.toContain("research answer owed");
  // The clean-up ends in a wake with other news, whose turn closes the order and has nothing to add.
  k.ends(a, w);
  k.ends(k.agent(other, "write"), other);
  await k.flush();
  k.close(w);
  k.endTurn();
  await k.flush();
  k.person("thanks");
  k.lead("You're welcome.");
  k.endTurn();
  await k.flush();
  expect(k.settled(w)).toBe("closed");
  expect(k.asks()).toHaveLength(1);
  expect(k.notices(w)).toHaveLength(0);
  k.done();
});

test("files handed over in an answer to the person are the answer: the order is listed no more, and its close asks nothing", async () => {
  const k = rig();
  const w = k.order("Design the badge");
  k.ends(k.agent(w), w);
  await k.flush();
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.endTurn();
  expect(k.state()).toContain(`${w} research answer owed`);
  k.person("The second one. Send me the files.");
  await k.flush();
  k.lead('```fleetd-block\n{"v":1,"kind":"file","attachmentId":"F1"}\n```');
  k.endTurn();
  expect(k.settled(w)).toBe("answered");
  expect(k.state()).not.toContain("research answer owed");
  k.person("got it");
  await k.flush();
  k.close(w);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  expect(k.notices(w)).toHaveLength(0);
  k.done();
});

test("a reply to the result and the person's message together: a close confirms it, and so does a quiet turn when asked", async () => {
  const k = rig();
  for (const closes of [true, false]) {
    const w = k.order(closes ? "Choose a queue" : "Choose a cache");
    const asked = k.asks().length;
    k.ends(k.agent(w), w);
    await k.flush();
    // The message joins the run that has the result; its reply may answer either.
    k.person("what about the queue?");
    k.lead("Take the first: it needs no server.");
    if (closes) {
      k.endTurn(undefined, { later: true });
      k.person("ok");
      k.close(w);
      k.endTurn();
      await k.flush();
      expect(k.settled(w)).toBe("closed");
      expect(k.asks()).toHaveLength(asked);
      continue;
    }
    k.endTurn();
    await k.flush();
    // Left open, it is asked once, and told not to repeat an answer already given.
    expect(k.asks()).toHaveLength(asked + 1);
    expect(k.asks().at(-1)).toContain("don't repeat it");
    k.endTurn();
    expect(k.settled(w)).toBe("answered");
    expect(k.state()).not.toContain("research answer owed");
  }
  k.done();
});

test("a closed order's ask that the person's message joined is answered by that run's reply", async () => {
  const k = rig();
  const w = k.order("Choose a queue");
  k.ends(k.agent(w), w);
  await k.flush();
  k.close(w);
  k.endTurn();
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  k.person("and the cost?");
  k.lead("Take the first queue; it costs nothing.");
  k.endTurn();
  await k.flush();
  expect(k.settled(w)).toBe("answered");
  expect(k.asks()).toHaveLength(1);
  k.done();
});

test("an order closed with nothing said is asked about once, never on later wakes", async () => {
  const k = rig();
  const w = k.order("Compare the two sandboxes");
  const other = k.order("Desktop release");
  k.ends(k.agent(w), w);
  k.ends(k.agent(other, "write"), other);
  await k.flush();
  k.close(w);
  k.endTurn();
  for (let i = 0; i < 3; i++) {
    await k.flush();
    k.endTurn();
    k.ends(k.agent(other, "write"), other);
  }
  await k.flush();
  expect(k.asks()).toHaveLength(1);
  expect(k.notices(w)).toHaveLength(1);
  expect(k.state()).not.toContain("research answer owed");
  k.done();
});
