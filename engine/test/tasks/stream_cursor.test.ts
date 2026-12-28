// A machine's link that comes back gets only what it missed: the holder, whichever instance it is by then, has its node
// go on from the stored cursor. The stand-in node keeps its events as a node does, and sends its snapshot only when it
// is asked for no cursor or no longer keeps what came after it; the one that loses its power has a node's own store.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { MachineEvent, SessionCall, SessionSummary, SteerReceipt } from "fleetd/shared/sessions";
import { NodeStore } from "../../node_modules/fleetd/fleetd/src/node/sessions/store.ts";
import type { Instance } from "../../src/instance.ts";
import { executors, REPLAY_MAX } from "../../src/tasks/executor/index.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { database, instance, noExtraBot, type TestDb } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, completed, type Machine, online, project, running, session } from "./machine.ts";

let db: TestDb;
const instances: Instance[] = [];
const teams: TestTeam[] = [];
/** The steer receipts each instance wrote, once their transactions are under way. */
const receipts: string[] = [];

beforeAll(async () => {
  clock.at = NOW;
  db = await database();
  await noExtraBot(db);
  for (const name of ["one", "two"]) {
    const made = await instance(db, name, { clock });
    executors(made.service).sinks.steer = (_tx, _machineId, receipt) => void receipts.push(receipt.steerId);
    instances.push(made);
  }
});
beforeEach(() => void receipts.splice(0));
afterAll(async () => {
  await Promise.all(teams.map((t) => t.stop()));
  await Promise.all(instances.map((i) => i.stop()));
  await db.drop();
});

const on = (n: number) => executors((instances[n] as Instance).service);

/** A node's own store of what it said: `add` while no link is up, `say` on one. `kept` is how many events it keeps. */
class Kept {
  seq = 0;
  readonly events: { seq: number; event: MachineEvent }[] = [];
  readonly sessions = new Map<string, SessionSummary>();
  readonly subscribed: Extract<SessionCall, { op: "subscribe" }>[] = [];
  /** What it sent on its newest subscription, by type. */
  sent: string[] = [];
  /** The frames of its newest subscription it doesn't get to send: its link goes first. */
  cut = 0;
  /** What it says between its replay and its answer. */
  live: MachineEvent[] = [];
  machine: Machine | undefined;

  constructor(readonly t: TestTeam, public kept = Infinity) {}

  add(event: MachineEvent): void {
    this.events.push({ seq: ++this.seq, event });
    this.events.splice(0, this.events.length - this.kept);
    if (event.type === "session_updated") this.sessions.set(event.sessionId, event);
  }

  say(event: MachineEvent): void {
    this.add(event);
    this.machine?.say(this.seq, event);
  }

  private answer(call: SessionCall, m: Machine): Answer {
    if (call.op !== "subscribe") return undefined;
    this.subscribed.push(call);
    const { after } = call;
    const missed = after === undefined || after > this.seq || (after < this.seq && (this.events[0]?.seq ?? Infinity) > after + 1) ? undefined : this.events.filter((e) => e.seq > after);
    const told = missed ?? [
      ...this.events.filter((e) => call.receiptsAfter !== undefined && e.seq > call.receiptsAfter && e.event.type === "steer"),
      { seq: this.seq, event: { type: "snapshot", projects: [project], sessions: [...this.sessions.values()] } as MachineEvent },
    ];
    const all = [...told, { seq: this.seq, event: { type: "caught_up" } as MachineEvent }];
    const out = all.slice(0, all.length - this.cut);
    this.sent = out.map((e) => e.event.type);
    for (const { seq, event } of out) m.say(seq, event);
    for (const event of this.live.splice(0)) {
      this.add(event);
      m.say(this.seq, event);
    }
    return { kind: "done" };
  }

  /** Links to the n-th instance, with the key of its links before. */
  async link(n: number): Promise<Machine> {
    const { key } = this.machine?.node ?? {};
    this.machine = await online(this.t, n, (call, m) => this.answer(call, m), key ? { key } : {});
    if (this.cut === 0) await until(async () => on(n).liveHere(this.t.id, "devbox") && (await caughtUp(this.t)), "the machine caught up");
    return this.machine;
  }

  /** The link goes, and is written off. */
  async drop(): Promise<void> {
    this.machine?.node.close();
    await until(async () => (await this.t.link("devbox"))?.connection_id === null, "the link gone");
  }
}

const caughtUp = (t: TestTeam) => (instances[1] as Instance).service.db.transaction(t.id, async (tx) => (await store.liveSince(tx, "devbox"))?.caughtUp);
const cursor = async (t: TestTeam) => Number((await db.admin<{ seq: string }[]>`select seq from shell_cursors where team_id = ${t.id}`)[0]?.seq);
const at = (t: TestTeam, seq: number) => until(async () => (await cursor(t)) === seq, `the cursor at ${seq}`);
/** What the event log tells of the sessions' runs: each type with its run. */
const told = async (t: TestTeam) =>
  (await db.admin<{ said: string }[]>`select type || ' ' || (data #>> '{data,runId}') as said from events where team_id = ${t.id} and type like 'thread.%' order by seq`).map((e) => e.said);
const counts = async (t: TestTeam) => (await db.admin<{ threads: unknown }[]>`select data -> 'threads' as threads from projects where team_id = ${t.id}`)[0]?.threads;
const row = async (t: TestTeam, threadId: string) => (await db.admin<{ data: { status: string; latestMessageTail: string; stale: boolean } }[]>`select data from threads where team_id = ${t.id} and thread_id = ${threadId}`)[0]?.data;

const updated = (summary: SessionSummary): MachineEvent => ({ type: "session_updated", ...summary });
const steer = (steerId: string): MachineEvent => ({ type: "steer", steerId, sessionId: "s1", runId: "r1", stage: "delivered", at: "2031-05-06T07:08:30.000Z" }) as { type: "steer" } & SteerReceipt;
const working = (id: string, runId: string, more: Partial<SessionSummary> = {}): SessionSummary => ({ ...running(id, runId), turnInputsComplete: true, turnRunIds: [runId], ...more });

/** A node of a new team with `s1` and `s4` at work and `s2` and `s3` at rest, linked to the first instance. */
async function linked(name: string, kept?: number): Promise<Kept> {
  const t = await fresh(db, name, instances.map((i) => i.httpPort), instances[0] as Instance);
  teams.push(t);
  const node = new Kept(t, kept);
  node.add({ type: "project_upserted", ...project });
  for (const s of [working("s1", "r1"), session("s2"), session("s3"), working("s4", "r4")]) node.add(updated(s));
  await node.link(0);
  return node;
}

test("a machine the service never saw sends everything; back with nothing new, on another instance, it sends nothing again", async () => {
  const node = await linked("first");
  expect(node.subscribed[0]).not.toHaveProperty("after");
  expect(node.sent).toEqual(["snapshot", "caught_up"]);
  expect(await counts(node.t)).toEqual({ running: 2, waiting: 0, idle: 2, failed: 0 });
  await node.drop();
  const m = await node.link(1);
  expect(node.subscribed[1]).toMatchObject({ after: 4 });
  // The event at the cursor, which says it is the same history, and nothing else.
  expect(node.sent).toEqual(["session_updated", "caught_up"]);
  // The agents that worked on are followed again, and their calls still speak for their turn.
  await until(() => ["s1", "s4"].every((id) => m.calls.some((c) => c.op === "follow" && c.sessionId === id)), "the agents at work followed");
  const link = Number((await node.t.link("devbox"))?.link_id);
  expect(await on(1).runsAtCall(node.t.id, { machineId: "devbox", threadId: "s4" }, link)).toEqual(["r4"]);
  expect(await told(node.t)).toEqual([]);
  await node.drop();
});

test("what happened while the link was down arrives once, in order", async () => {
  const node = await linked("missed");
  await node.drop();
  node.add(updated(completed("s1", "r1")));
  node.add(steer("S1"));
  // A run the machine began and ended meanwhile, which no snapshot shows.
  node.add(updated(running("s2", "r2")));
  node.add(updated(completed("s2", "r2")));
  node.add(updated(running("s2", "r3")));
  for (const n of [1, 2, 3]) node.add(updated(working("s4", "r4", { latestAssistantTail: `Step ${n}`, updatedAt: `2031-05-06T07:08:${n}0.000Z` })));
  await node.link(1);
  const all = ["thread.completed r1", "thread.started r2", "thread.completed r2", "thread.started r3"];
  expect(await told(node.t)).toEqual(all);
  expect(receipts).toEqual(["S1"]);
  expect((await row(node.t, "s4"))?.latestMessageTail).toBe("Step 3");
  expect(await counts(node.t)).toEqual({ running: 2, waiting: 0, idle: 2, failed: 0 });
  // Another drop with nothing new says none of it again, and the link goes on as any.
  await node.drop();
  await node.link(0);
  expect(node.sent).toEqual(["session_updated", "caught_up"]);
  node.say(updated(completed("s4", "r4")));
  await at(node.t, node.seq);
  expect(await told(node.t)).toEqual([...all, "thread.completed r4"]);
  expect(receipts).toEqual(["S1"]);
  expect(await counts(node.t)).toEqual({ running: 1, waiting: 0, idle: 3, failed: 0 });
  await node.drop();
});

test("what an instance received and never stored, as it died, arrives on the next one", async () => {
  const node = await linked("died");
  const { sinks, timings } = on(0);
  const { steer: write } = sinks;
  const { retryMs } = timings;
  // The first instance stores nothing from here on, and is gone before it tries again.
  const got = Promise.withResolvers<void>();
  sinks.steer = () => {
    got.resolve();
    throw new Error("the instance died");
  };
  timings.retryMs = 60_000;
  try {
    node.say(steer("S1"));
    node.say(updated(completed("s1", "r1")));
    node.say(updated(running("s1", "r2")));
    await got.promise;
    await node.drop();
  } finally {
    Object.assign(sinks, { steer: write });
    timings.retryMs = retryMs;
  }
  expect(await cursor(node.t)).toBe(5);
  expect(await told(node.t)).toEqual([]);
  await node.link(1);
  expect(receipts).toEqual(["S1"]);
  expect(await told(node.t)).toEqual(["thread.completed r1", "thread.started r2"]);
  expect(await cursor(node.t)).toBe(8);
  await node.drop();
});

test("a node that no longer keeps what came after the cursor says everything, and a link lost before that loses nothing", async () => {
  const node = await linked("pruned", 2);
  await node.drop();
  node.add(updated(completed("s1", "r1")));
  node.sessions.delete("s3");
  node.add(updated(session("s2")));
  node.add(steer("S1"));
  node.add(updated(working("s4", "r4")));
  // The receipt comes ahead of the snapshot, and the link goes between the two.
  node.cut = 2;
  await node.link(1);
  await until(() => receipts.length > 0, "the receipt");
  await node.drop();
  expect(await cursor(node.t)).toBe(5);
  node.cut = 0;
  await node.link(0);
  expect(node.sent).toEqual(["steer", "snapshot", "caught_up"]);
  expect(await told(node.t)).toEqual(["thread.completed r1"]);
  expect((await row(node.t, "s3"))?.stale).toBe(true);
  expect(await counts(node.t)).toEqual({ running: 1, waiting: 0, idle: 2, failed: 0 });
  await node.drop();
  await node.link(1);
  expect(node.sent).toEqual(["session_updated", "caught_up"]);
  await node.drop();
});

test("a session's change in the replay is written before the machine counts as caught up, though its next update is there", async () => {
  const node = await linked("barrier");
  await node.drop();
  const at: (string | undefined)[] = [];
  const { sinks } = on(1);
  const { caughtUp: write } = sinks;
  sinks.caughtUp = async (tx, machineId) => {
    at.push((await store.threads(tx, machineId, ["s2"])).get("s2")?.thread.status);
    await write?.(tx, machineId);
  };
  try {
    node.add(updated(working("s2", "r2")));
    node.live = [updated(working("s2", "r2", { latestAssistantTail: "Working", updatedAt: "2031-05-06T07:08:20.000Z" }))];
    await node.link(1);
  } finally {
    Object.assign(sinks, { caughtUp: write });
  }
  expect(at).toEqual(["running"]);
  await node.drop();
});

test("a replay of more changes than a snapshot is worth is not gone through: the node says how things stand, and its receipts", async () => {
  const node = await linked("long");
  await node.drop();
  node.add(steer("S1"));
  for (let n = 0; n < REPLAY_MAX / 2; n++) for (const s of [working("s2", `r2-${n}`), completed("s2", `r2-${n}`)]) node.add(updated(s));
  node.add(updated(completed("s1", "r1")));
  await node.link(1);
  expect(node.subscribed.slice(1).map((c) => [c.after, c.receiptsAfter])).toEqual([[4, 5], [undefined, 5]]);
  expect(node.sent).toEqual(["steer", "snapshot", "caught_up"]);
  expect(receipts).toEqual(["S1"]);
  expect((await told(node.t)).toSorted()).toEqual(["thread.completed r1", `thread.completed r2-${REPLAY_MAX / 2 - 1}`]);
  expect(await cursor(node.t)).toBe(node.seq);
  await node.drop();
});

// The node syncs its events to disk now and then, so its last ones can reach the service and not the disk. The restart
// then closes the runs it cut off under the same numbers.
test.each([["events", 0], ["a snapshot", 2]])("the runs a machine's power loss cut off end here too, when the last it said was %s", async (_, before) => {
  const t = await fresh(db, `power${before}`, instances.map((i) => i.httpPort), instances[0] as Instance);
  teams.push(t);
  const put = (node: NodeStore, summary: SessionSummary) => node.commit({ summary, local: {} } as never, [], true)!;
  const link = async (node: NodeStore, key?: Machine["node"]["key"]) => {
    const m = await online(t, 0, async (call, m) => {
      if (call.op !== "subscribe") return undefined;
      const now = new Date().toISOString();
      const missed = call.after === undefined ? undefined : await node.eventsAfter(call.after);
      if (missed) for (const f of missed) m.say(f.seq, f.event, f.at);
      else {
        const { seq, projects, sessions } = (await node.snapshot(() => true))!;
        m.say(seq, { type: "snapshot", projects, sessions }, now);
      }
      m.say(node.latestSeq(), { type: "caught_up" }, now);
      return { kind: "done" };
    }, key ? { key } : {});
    await until(async () => (await caughtUp(t)) !== undefined, "the machine caught up");
    return m;
  };
  // What the disk had, as the machine lost its power and as it came back.
  const dir = mkdtempSync(join(tmpdir(), "stream-cursor-"));
  const disk = async (name: string) => {
    const node = await NodeStore.open(join(dir, name));
    node.upsertProject(project);
    for (const id of ["s1", "s2", "s3"]) put(node, running(id, `r-${id}`));
    return node;
  };
  const lost = await disk("lost");
  const progress = ["s1", "s2"].map((id) => () => put(lost, { ...running(id, `r-${id}`), latestAssistantTail: "Working", updatedAt: "2031-05-06T07:08:20.000Z" }));
  for (const one of progress.slice(0, before)) one();
  const m = await link(lost);
  for (const one of progress.slice(before)) {
    const f = one();
    m.say(f.seq, f.event, f.at);
  }
  await at(t, 6);
  m.node.close();
  await until(async () => (await t.link("devbox"))?.connection_id === null, "the link gone");
  const back = await disk("back");
  for (const id of ["s1", "s2", "s3"]) put(back, session(id, { status: "interrupted", latestRun: { id: `r-${id}`, status: "interrupted", ordinal: 1, end: "node_restarted" }, updatedAt: "2031-05-06T07:12:00.000Z" }));
  const again = await link(back, m.node.key);
  expect(await Promise.all(["s1", "s2", "s3"].map(async (id) => (await row(t, id))?.status))).toEqual(["interrupted", "interrupted", "interrupted"]);
  expect((await told(t)).toSorted()).toEqual(["thread.interrupted r-s1", "thread.interrupted r-s2", "thread.interrupted r-s3"]);
  again.node.close();
  await lost.close();
  await back.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a cursor whose rows aren't all there is not gone on from: one a move brought, or one past a row Postgres refused", async () => {
  const node = await linked("unsure");
  await node.drop();
  await db.admin`update shell_cursors set resumable = false where team_id = ${node.t.id}`;
  await node.link(1);
  expect(node.sent).toEqual(["snapshot", "caught_up"]);
  // A constraint stands for any value Postgres refuses.
  await db.admin.unsafe(`alter table threads add constraint refuses check (data ->> 'title' <> 'Refused') not valid`);
  try {
    node.say(updated(session("s2", { title: "Refused" })));
    await at(node.t, node.seq);
  } finally {
    await db.admin.unsafe(`alter table threads drop constraint refuses`);
  }
  await node.drop();
  await node.link(0);
  expect(node.sent).toEqual(["snapshot", "caught_up"]);
  await node.drop();
  await node.link(0);
  expect(node.sent).toEqual(["session_updated", "caught_up"]);
  await node.drop();
});

test("a stream that starts again on its link does so from a snapshot", async () => {
  const node = await linked("again");
  const { sinks, timings } = on(0);
  const { steer: write } = sinks;
  const { retryMs } = timings;
  timings.retryMs = 1;
  sinks.steer = () => {
    throw new Error("the database went away");
  };
  try {
    node.say(steer("S1"));
    await until(() => node.subscribed.length === 2, "subscribed again");
  } finally {
    Object.assign(sinks, { steer: write });
    timings.retryMs = retryMs;
  }
  expect(node.subscribed[1]).not.toHaveProperty("after");
  await at(node.t, 6);
  await node.drop();
});
