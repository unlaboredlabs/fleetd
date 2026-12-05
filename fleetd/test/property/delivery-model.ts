// The delivery model (delivery.test.ts): any interleaving of a person's messages, agents' messages to each other,
// wakes (once and repeating), the agent's own Monitor wakes, turns starting, joining at a boundary, ending and being
// cut (a box move), a slow node, link drops and relinks, and hub restarts (a crash between steps or at any write of
// one), run against the hub's real write queue, wakes, steers and executor and a stand-in node (delivery-node.ts).
//
// Checked against a simple model, at every step and once everything has settled:
// - every message the hub took (its send answered) reaches exactly one turn, in the order sent per thread, unless the
//   queue let it expire undelivered, and then no turn ever got it;
// - a steer shows delivered only once a turn took it, and ends as the node saw it: delivered, or failed or expired
//   when no turn did;
// - a wake firing (`wake:<id>:<n>`) reaches its thread at most once, and a once-wake fires once;
// - each queued write ends in exactly one final event (write.delivered or write.expired), and it is true.
import { jest } from "bun:test";
import fc from "fast-check";
import { sendRunId } from "../../src/hub/steer/index.ts";
import { Crashed } from "./crash-db.ts";
import { MACHINE, START, TASK_B, THREADS, World } from "./delivery-world.ts";

type Thread = (typeof THREADS)[number];

export type Act =
  | { k: "say"; t: Thread }
  | { k: "peer" }
  | { k: "wake"; t: Thread; inSec: number; every: boolean }
  | { k: "boundary" | "end" | "monitor" | "move"; t: Thread }
  | { k: "wait"; ms: number }
  | { k: "slow" | "fast" | "drop" | "relink" | "restart" }
  | { k: "crash"; at: number };

const thread = fc.constantFrom<Thread>(...THREADS);

export const act: fc.Arbitrary<Act> = fc.oneof(
  { arbitrary: fc.record({ k: fc.constant("say" as const), t: thread }), weight: 8 },
  { arbitrary: fc.record({ k: fc.constant("peer" as const) }), weight: 8 },
  { arbitrary: fc.record({ k: fc.constant("wake" as const), t: thread, inSec: fc.constantFrom(1, 30, 120), every: fc.boolean() }), weight: 2 },
  { arbitrary: fc.record({ k: fc.constantFrom("boundary" as const, "end" as const, "monitor" as const, "move" as const), t: thread }), weight: 10 },
  // Past the send timeout (15 s), the steer sweep's grace (2 min) and the queue's TTL (10 min here).
  { arbitrary: fc.record({ k: fc.constant("wait" as const), ms: fc.constantFrom(1000, 5000, 16_000, 61_000, 3 * 60_000, 11 * 60_000) }), weight: 8 },
  { arbitrary: fc.record({ k: fc.constant("drop" as const) }), weight: 3 },
  { arbitrary: fc.record({ k: fc.constantFrom("slow" as const, "fast" as const, "relink" as const, "restart" as const) }), weight: 8 },
  { arbitrary: fc.record({ k: fc.constant("crash" as const), at: fc.integer({ min: 1, max: 12 }) }), weight: 4 },
);

/** A message the test sent, as the model follows it. */
type Sent = {
  id: string;
  kind: "say" | "peer";
  thread: Thread;
  crid: string;
  /** The hub's answer: taken (queued or sent), refused, or none yet. */
  outcome?: "taken" | "refused";
  steerId?: string;
  /** Messages whose sends had been answered when this one's began: they go before it. */
  after: string[];
};

type WakeSet = { id: string; thread: Thread; wakeId?: string; once: boolean; dueMs: number; crid: string };

const marker = (id: string) => `[${id}]`;
const idIn = (text: string) => /\[((?:m|w)\d+)\]/u.exec(text)?.[1];

/** What a run went through, so a test can tell the property reaches the paths it means to. */
export type Reached = {
  restarts: number;
  /** Restarts after a crash at a write. */
  crashes: number;
  /** Queued writes delivered, and expired on their TTL. */
  delivered: number;
  expired: number;
  wakesFired: number;
  /** Steers a turn took (some cut short), and steers that ended failed or expired. */
  steersTaken: number;
  steersCut: number;
  steersLost: number;
  /** Messages a turn took after its first: joined at a boundary or waiting behind it. */
  joined: number;
};

/**
 * Acts for a run on the real clock (a nightly run's, delivery-realtime.test.ts): no crash at a write and no wait a
 * real run can't afford (the queue's TTL, the steer sweep's grace); a restart, a drop and a slow node still come.
 */
export const realAct: fc.Arbitrary<Act> = act.filter((a) => a.k !== "crash" && (a.k !== "wait" || a.ms <= 1000) && (a.k !== "wake" || a.inSec === 1));

/**
 * Runs one interleaving and checks it: throws what broke, with what the node took and the hub's events. `realTime`:
 * on the real clock, for acts from `realAct`, settling until nothing waits rather than past the sweep's grace.
 */
export async function run(acts: Act[], o: { realTime?: boolean } = {}): Promise<Reached> {
  const w = new World();
  w.real = o.realTime === true;
  /** What each step waits for what it set off to settle. */
  const tick = w.real ? 100 : 1000;
  const sent: Sent[] = [];
  const set: WakeSet[] = [];
  const answered = new Set<string>();
  const inFlight = new Map<string, { retry: () => void }>();
  let n = 0;
  let crashes = 0;
  const fail = (why: string): never => {
    const took = [...w.node.runs.values()].map((r) => [r.threadId, idIn(r.text), r.turn]);
    let hub = "";
    if (!w.crash.dead) {
      const told = w
        .rows<{ type: string; data: string }>("SELECT type, data FROM events WHERE type LIKE 'write.%' OR type LIKE 'steer.%' OR type = 'wake.fired' ORDER BY seq")
        .map((e) => {
          const d = (JSON.parse(e.data) as { data: Record<string, unknown> }).data;
          return [e.type, d.clientRequestId ?? d.steerId ?? d.wakeId, d.reason].filter((x) => x !== undefined);
        });
      const queued = w.rows<{ client_request_id: string; sent_ms?: number | null }>("SELECT * FROM queued_writes").map((r) => [r.client_request_id, r.sent_ms]);
      hub = `\n  hub events: ${JSON.stringify(told)}\n  queued: ${JSON.stringify(queued)}`;
    }
    throw new Error(`${why}\n  node took: ${JSON.stringify(took)}\n  sent: ${JSON.stringify(sent.map((s) => [s.id, s.outcome]))}${hub}`);
  };

  /**
   * Sends message `s` on the current hub. An answer from a hub that died before it came is no answer: the client sends
   * it again with its request id once the hub is back, as it retries.
   */
  const go = (s: Sent) => {
    const crash = w.crash;
    let p: Promise<{ id: string } | unknown>;
    try {
      p = s.kind === "say" ? w.say(s.thread, `hello ${marker(s.id)}`, s.crid) : w.peer(`please look ${marker(s.id)}`, s.crid);
    } catch (error) {
      p = Promise.reject(error);
    }
    inFlight.set(s.id, { retry: () => go(s) });
    const answer = (outcome: Sent["outcome"]) => {
      s.outcome = outcome;
      answered.add(s.id);
      inFlight.delete(s.id);
    };
    void p.then(
      (out) => {
        if (crash.dead) return;
        if (s.kind === "peer") s.steerId = (out as { id: string }).id;
        answer("taken");
      },
      (error) => {
        if (crash.dead || error instanceof Crashed) return;
        answer("refused");
      },
    );
  };

  /** After a restart, every request the dead hub didn't answer is sent again. */
  const restarted = () => {
    for (const [, f] of [...inFlight]) f.retry();
  };

  const steerStage = (id: string) => w.rows<{ data: string }>("SELECT data FROM steers WHERE json_extract(data, '$.id') = ?", [id])[0];

  /** What must hold at every step: a steer shows delivered only once a turn took it. */
  const always = () => {
    if (w.crash.dead) return;
    for (const s of sent) {
      if (!s.steerId) continue;
      const row = steerStage(s.steerId);
      if (!row) continue;
      const steer = JSON.parse(row.data) as { stage: string; runId: string };
      const run = w.node.runs.get(steer.runId);
      if (["delivered", "acknowledged", "unacknowledged"].includes(steer.stage) && run?.turn === undefined)
        fail(`steer ${s.steerId} (${s.id}) shows ${steer.stage} but no turn took it`);
    }
  };

  const step = async (a: Act) => {
    switch (a.k) {
      case "say":
      case "peer": {
        const id = `m${++n}`;
        const s: Sent = { id, kind: a.k, thread: a.k === "peer" ? TASK_B : a.t, crid: `c-${id}`, after: [...answered] };
        sent.push(s);
        go(s);
        break;
      }
      case "wake": {
        const id = `w${++n}`;
        const ws: WakeSet = { id, thread: a.t, once: !a.every, dueMs: Date.now() + a.inSec * 1000, crid: `c-${id}` };
        set.push(ws);
        // Set again with its request id after a crash cut it, as a client retries.
        const setWake = () => {
          try {
            const out = w.wake(a.t, `check in ${marker(id)}`, ws.crid, a.inSec, a.every ? 600 : undefined);
            if (w.crash.dead) throw new Crashed();
            ws.wakeId = out.wakeId;
            inFlight.delete(id);
          } catch (error) {
            if (!(error instanceof Crashed)) throw error;
            inFlight.set(id, { retry: setWake });
          }
        };
        setWake();
        break;
      }
      case "boundary":
        w.node.boundary(a.t);
        break;
      case "end":
        w.node.endTurn(a.t);
        break;
      case "move":
        w.node.endTurn(a.t, true);
        break;
      case "monitor":
        w.node.monitor(a.t);
        break;
      case "wait":
        await w.wait(a.ms);
        break;
      case "slow":
        w.node.slow = true;
        break;
      case "fast":
        w.node.fast();
        break;
      case "drop":
        w.drop();
        break;
      case "relink":
        if (!w.crash.dead) w.relink();
        break;
      case "restart":
        w.restart();
        restarted();
        break;
      case "crash":
        w.crash.arm(a.at);
        break;
    }
    await w.wait(tick);
    // A crash at a write: the process is gone; it starts again.
    if (w.crash.dead) {
      crashes += 1;
      w.restart();
      restarted();
      await w.wait(tick);
    }
    always();
  };

  const quiet = { error: console.error, warn: console.warn, info: console.info, log: console.log };
  console.error = console.warn = console.info = console.log = () => {};
  if (!w.real) jest.useFakeTimers({ now: START });
  try {
    w.boot();
    await w.wait(tick);
    for (const a of acts) await step(a);
    // Settle: the hub up, the node fast and linked, every turn run to its end, until nothing waits anywhere.
    w.crash.arm(undefined);
    if (w.crash.dead) {
      w.restart();
      restarted();
    }
    w.node.fast();
    if (w.linkDown) w.relink();
    for (let round = 0; round < 60; round++) {
      for (const t of THREADS) w.node.endTurn(t);
      await w.wait(w.real ? 500 : 20_000);
      always();
      const queued = w.rows("SELECT 1 FROM queued_writes").length;
      if (round > (w.real ? 2 : 10) && !w.node.busy && queued === 0 && inFlight.size === 0) break;
    }
    // Long enough for the steer sweep's grace to pass on anything without a final receipt. On the real clock, every
    // steer has one by now: nothing crashed at a write, and nothing was left to expire.
    if (!w.real) await w.wait(5 * 60_000);
    for (const t of THREADS) w.node.endTurn(t);
    await w.wait(w.real ? 500 : 5000);
    always();
    if (inFlight.size > 0) fail(`sends never answered: ${[...inFlight.keys()].join(", ")}`);
    if (w.rows("SELECT 1 FROM queued_writes").length > 0) fail("writes still queued with the node linked and idle");

    const events = w.rows<{ data: string }>("SELECT data FROM events ORDER BY seq").map((r) => JSON.parse(r.data) as { type: string; data: Record<string, unknown> });
    const finals = (crid: string) => events.filter((e) => (e.type === "write.delivered" || e.type === "write.expired") && e.data.clientRequestId === crid);
    const runsOf = (id: string) => [...w.node.runs.values()].filter((r) => idIn(r.text) === id);

    for (const s of sent) {
      const runs = runsOf(s.id);
      const crid = s.kind === "peer" ? `steer:agent:${w.from.taskId}:${s.crid}` : s.crid;
      const final = finals(crid);
      if (runs.length > 1) fail(`${s.id} reached the node ${runs.length} times`);
      if (final.length > 1) fail(`${s.id}'s queued write ended in ${final.length} events: ${final.map((e) => e.type)}`);
      const expired = final[0]?.type === "write.expired";
      if (final[0]?.type === "write.delivered" && runs.length === 0) fail(`${s.id}: write.delivered, but the node never got it`);
      if (expired && runs.length > 0) fail(`${s.id}: write.expired (${String(final[0]?.data.reason)}), but the node got it`);
      if (s.outcome === "taken" && !expired && runs[0]?.turn === undefined) fail(`${s.id} was taken by the hub but no turn took it`);
      if (s.outcome === "refused" && runs.length > 0) fail(`${s.id}: the hub refused it, but the node got it`);
      if (s.steerId) {
        const steer = JSON.parse(steerStage(s.steerId)!.data) as { stage: string };
        const took = runs[0]?.turn !== undefined;
        if (took && !["delivered", "acknowledged", "unacknowledged"].includes(steer.stage)) fail(`steer ${s.steerId} (${s.id}) reached a turn but ended ${steer.stage}`);
        if (!took && !["failed", "expired"].includes(steer.stage)) fail(`steer ${s.steerId} (${s.id}) reached no turn but ended ${steer.stage}`);
      }
    }
    // In order per thread: one answered before another was sent goes first.
    for (const t of THREADS) {
      const order = (w.node.took.get(t) ?? []).map((runId) => idIn(w.node.runs.get(runId)!.text));
      for (const s of sent.filter((x) => x.thread === t)) {
        const at = order.indexOf(s.id);
        if (at < 0) continue;
        for (const before of s.after) {
          const b = order.indexOf(before);
          if (b > at) fail(`${before} was answered before ${s.id} was sent, but ${s.id} reached ${t} first`);
        }
      }
    }
    for (const ws of set) {
      if (!ws.wakeId) continue;
      const runs = runsOf(ws.id);
      const thread = { machineId: MACHINE, threadId: ws.thread };
      const firings = new Set(runs.map((r) => r.runId));
      if (firings.size !== runs.length) fail(`${ws.id} reached the node twice under one run`);
      for (const r of runs) {
        const n = [...Array(200).keys()].find((i) => sendRunId(thread, `wake:${ws.wakeId}:${i + 1}`) === r.runId);
        if (n === undefined) fail(`${ws.id} reached the node under a run no firing names`);
      }
      const fired = events.filter((e) => e.type === "wake.fired" && e.data.wakeId === ws.wakeId).map((e) => e.data.n);
      if (new Set(fired).size !== fired.length) fail(`${ws.id} has firing ${fired} told twice`);
      if (ws.once) {
        const expired = events.some((e) => e.type === "write.expired" && e.data.wakeId === ws.wakeId);
        if (runs.length > 1) fail(`once-wake ${ws.id} reached the node ${runs.length} times`);
        if (!expired && runs[0]?.turn === undefined) fail(`once-wake ${ws.id} never reached a turn`);
      }
    }
    const count = (type: string, pred: (e: { data: Record<string, unknown> }) => boolean = () => true) => events.filter((e) => e.type === type && pred(e)).length;
    const steers = w.rows<{ stage: string }>("SELECT stage FROM steers");
    return {
      restarts: w.hubs - 1,
      crashes,
      delivered: count("write.delivered"),
      expired: count("write.expired", (e) => e.data.reason === "ttl"),
      wakesFired: count("wake.fired"),
      steersTaken: steers.filter((r) => ["delivered", "acknowledged", "unacknowledged"].includes(r.stage)).length,
      steersCut: steers.filter((r) => r.stage === "unacknowledged").length,
      steersLost: steers.filter((r) => r.stage === "failed" || r.stage === "expired").length,
      joined: [...w.node.runs.values()].filter((r) => r.turn !== undefined && w.node.took.get(r.threadId)!.indexOf(r.runId) > 0).length,
    };
  } finally {
    if (!w.real) jest.useRealTimers();
    Object.assign(console, quiet);
    w.done();
  }
}

