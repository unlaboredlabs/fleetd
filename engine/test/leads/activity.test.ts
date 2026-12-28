// What a followed thread is doing now, across instances: fleetd's fake node streams a lead's run and a task's
// tool call to the instance holding its socket, and the other instance reads them from it: the orders board's lane shows
// what the task is doing, and the lead's `nudge` on the other instance waits for the message its turn ends with. A holder stopped mid-read answers
// "nothing live", and another team asking gets nothing of this team's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { FakeApp } from "fleetd/fakes/app";
import type { LiveFrame, OrdersBoardOutput } from "fleetd/contracts";
import type { ThreadEvent } from "fleetd/shared/sessions";
import { appChannel } from "../../src/app/area.ts";
import { type Instance } from "../../src/instance.ts";
import { activities, LIVE_PATH, type LiveParts, liveOf, livesOf, SAID_MS } from "../../src/leads/activity.ts";
import { leadLanes } from "../../src/leads/lanes.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { key, limitBot, mcpClient, personKey, project, streaming, type TestDb, team, startPair, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Machine, online, session } from "../tasks/machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
let t: TestTeam;
let m: Machine;
let order: string;
const lead = { machineId: "devbox", threadId: "th-lead" };
const P1 = { machineId: "devbox", projectId: "p1" };

const running = (sessionId: string, runId: string): ThreadEvent => ({
  type: "snapshot",
  summary: session(sessionId, { status: "running" }),
  messages: [],
  items: [],
  runs: [{ id: runId, status: "running", ordinal: 1 }],
  truncated: false,
});

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
  t = await fresh(db, "live", [one.httpPort, two.httpPort], one);
  order = (await project(db, t.id, "devbox", "p1", "Ship the cloud")).workstreamId;
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t.id}, true)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox', 'p1', 'th-lead', '2031-01-01T00:00:00.000Z', 1)`;
    const task = { taskId: "T5", kind: "write", state: "running", title: "Billing", attempt: 1, projectRef: P1, workstreamId: order, threadRef: { machineId: "devbox", threadId: "t5" } };
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (5, 'devbox', 'p1', ${order}, 'running', 't5', ${task}::jsonb)`;
  });
  // The machine's socket is on instance one.
  m = await online(t, 0);
  await until(() => executors(one.service).liveHere(t.id, "devbox"), "devbox followed on one");
  // The lead is writing its reply; the task is running a command.
  m.tell("th-lead", running("th-lead", "run-1"));
  m.tell("th-lead", { type: "delta", messageId: "msg-1", runId: "run-1", append: "Billing is in; " });
  m.tell("t5", running("t5", "run-5"));
  m.tell("t5", { type: "item", id: "i1", status: "running", startedAt: "2031-05-06T07:08:09.000Z", kind: { type: "command", command: "bun test" } } as never);
  await until(() => activities(one.service).live(t.id, { machineId: "devbox", threadId: "t5" })?.activity, "the task's command tracked on one");
});
afterAll(async () => {
  m.node.close();
  await t.stop();
  await stopCluster(db, one, two);
});

test("a thread's live parts are read on the other instance from the one holding its socket, and of its own team only", async () => {
  const parts = await liveOf(two.service, t.id, lead);
  expect(parts).toMatchObject({ runActive: true, text: { messageId: "msg-1", tail: "Billing is in; ", total: 15 }, done: [] });
  // Instance two holds no tracker of its own.
  expect(activities(two.service).size()).toBe(0);
  // Another team's read of the same machine and thread finds nothing.
  const other = await team(db, "other");
  expect(await liveOf(two.service, other, lead)).toBeUndefined();
});

test("a holder answers many lanes together without shifting activity across missing threads or batches", async () => {
  const task = { machineId: "devbox", threadId: "t5" };
  const refs = [lead, ...Array.from({ length: 64 }, (_, index) => ({ machineId: "devbox", threadId: `gone-${index}` })), task];
  const peer = two.service.peer;
  let requests = 0;
  two.service.peer = (...args) => {
    if (args[1] === LIVE_PATH) requests++;
    return peer(...args);
  };
  try {
    const lives = await livesOf(two.service, t.id, refs);
    expect(requests).toBe(2);
    expect(lives.size).toBe(2);
    expect(lives.get("devbox\u0000th-lead")?.text?.messageId).toBe("msg-1");
    expect(lives.get("devbox\u0000t5")?.activity).toBeDefined();
    two.service.peer = async (...args) => {
      if (args[1] === LIVE_PATH && (args[2] as { refs?: unknown }).refs) return Response.json({}, { status: 400 });
      return peer(...args);
    };
    expect(await livesOf(two.service, t.id, [lead, task])).toEqual(lives);
  } finally {
    two.service.peer = peer;
  }
});

test("a board shows a lane's activity from the instance following its machine, on what it read once", async () => {
  const { db: at } = two.service;
  const { transaction } = at;
  let reads = 0;
  const secret = await key(db, t.id, "board", { role: "read" });
  const [here, there] = [await mcpClient([one.httpPort], "live", secret), await mcpClient([two.httpPort], "live", secret)];
  const lanes = async (on: typeof here) => (await on.call<OrdersBoardOutput>("orders_board")).orders.flatMap((o) => o.lanes);
  const followed = await lanes(here);
  expect(followed.find((l) => l.taskId === "T5")?.live?.activity).toMatchObject({ activity: { kind: "command", text: "bun test" } });
  at.transaction = ((...args: Parameters<typeof transaction>) => {
    const work = args[1];
    return transaction.call(at, args[0], (tx) => (/ordersBoard/u.test(String(work)) ? reads++ : 0, work(tx)), ...(args.slice(2) as []));
  }) as typeof transaction;
  try {
    expect(await lanes(there)).toEqual(followed);
    expect(reads).toBe(1);
  } finally {
    at.transaction = transaction;
  }
});

test("a board doesn't wait for an instance held up while what that said a moment ago is known, and has its answer after", async () => {
  const { peer } = two.service;
  const secret = await key(db, t.id, "held", { role: "read" });
  const there = await mcpClient([two.httpPort], "live", secret);
  const doing = (live: LiveParts | undefined) => (live?.activity?.activity.kind === "command" ? live.activity.activity.text : undefined);
  // The order has a lane on a machine that is offline too, which no instance can answer for.
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t.id}, true)`;
    const task = { taskId: "T6", kind: "write", state: "running", title: "Invoices", attempt: 1, projectRef: P1, workstreamId: order, threadRef: { machineId: "laptop", threadId: "t6" } };
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (6, 'devbox', 'p1', ${order}, 'running', 't6', ${task}::jsonb)`;
  });
  const lane = async () => {
    const lanes = (await there.call<OrdersBoardOutput>("orders_board")).orders.flatMap((o) => o.lanes);
    expect(lanes.map((l) => l.taskId)).toContain("T6");
    return lanes.find((l) => l.taskId === "T5");
  };
  const before = await lane();
  expect(before?.live?.activity).toBeDefined();
  // The holder is held up: what it answers waits until it is let go.
  let go = () => {};
  let asked = 0;
  let held = new Promise<void>((done) => (go = done));
  two.service.peer = async (...args) => {
    if (args[1] !== LIVE_PATH) return peer(...args);
    asked++;
    await held;
    return peer(...args);
  };
  try {
    // The command ends and another starts meanwhile: the board shows the last it was told.
    m.tell("t5", { type: "item", id: "i1", status: "completed", startedAt: "2031-05-06T07:08:09.000Z", kind: { type: "command", command: "bun test" } } as never);
    m.tell("t5", { type: "item", id: "i2", status: "running", startedAt: "2031-05-06T07:08:10.000Z", kind: { type: "command", command: "git push" } } as never);
    const task = { machineId: "devbox", threadId: "t5" };
    await until(() => doing(activities(one.service).live(t.id, task)) === "git push", "the next command tracked on one");
    expect(await lane()).toEqual(before!);
    expect(asked).toBe(1);
    // Let go, its answer comes though nobody waits for it, and a thread it said nothing of isn't told from another.
    go();
    await until(() => doing(activities(two.service).saidOf(t.id, [task])?.get("devbox\u0000t5")) === "git push", "the answer kept on two");
    expect(activities(two.service).saidOf(t.id, [task, { machineId: "devbox", threadId: "t6" }])).toBeUndefined();
    expect(activities(two.service).saidOf(await team(db, "stranger"), [task])).toBeUndefined();
    // Said too long ago, it is waited for.
    held = new Promise<void>((done) => (go = done));
    clock.at += SAID_MS + 1;
    let answered = false;
    const waits = lane().then((l) => ((answered = true), l));
    await until(() => asked === 2, "the board asked again");
    await Bun.sleep(300);
    expect(answered).toBe(false);
    go();
    expect((await waits)?.live?.activity).toMatchObject({ activity: { kind: "command", text: "git push" } });
    activities(two.service).sweep();
    expect(activities(two.service).saidOf(t.id, [task])).toBeDefined();
    clock.at += SAID_MS + 1;
    activities(two.service).sweep();
    expect(activities(two.service).saidOf(t.id, [task])).toBeUndefined();
  } finally {
    go();
    two.service.peer = peer;
  }
});

test("the live board brings a limited bot's lane only to its people, and none more to someone taken off while it is open", async () => {
  const [ada, cal] = [await personKey(db, t.id, "Ada", "p_aaaaaaaa"), await personKey(db, t.id, "Cal", "p_cccccccc")];
  await limitBot(db, t.id, P1, ["p_aaaaaaaa"]);
  // Ada's board and one of Cal's are on the other instance, which is told of the lane; one more of Cal's is where the lead is followed.
  const boards = [await streaming(two.httpPort, "live", ada), await streaming(two.httpPort, "live", cal), await streaming(one.httpPort, "live", cal)];
  const [on, off, near] = boards.map(({ ws }) => ws) as [FakeApp, FakeApp, FakeApp];
  const full = async (ws: FakeApp) => {
    await ws.send({ t: "live", board: true });
    return ((await ws.next((f) => f.t === "live" && f.full === true)) as unknown as LiveFrame).lanes.map((l) => l.laneId);
  };
  await leadLanes(one.service).beat();
  /** The lead runs `text`, and the board Ada has open shows it. */
  const run = async (text: string) => {
    m.tell("th-lead", { type: "item", id: text, status: "running", startedAt: "2031-05-06T07:08:09.000Z", kind: { type: "command", command: text } } as never);
    await until(() => JSON.stringify(activities(one.service).live(t.id, lead)?.activity)?.includes(text), `${text} tracked on one`);
    await leadLanes(one.service).pass();
    await on.next((f) => f.t === "live" && JSON.stringify(f).includes(text));
  };
  const told = (ws: FakeApp) => ["first", "second", "third", "fourth", "fifth"].filter((text) => ws.frames.some((f) => f.t === "live" && JSON.stringify(f).includes(text)));
  try {
    expect(await full(on)).toEqual(["lead:devbox/p1"]);
    expect([await full(off), await full(near)]).toEqual([[], []]);
    // A chat's own lane is nobody else's either.
    await off.send({ t: "live", board: false, agent: "lead:devbox/p1" });
    expect(((await off.next((f) => f.t === "live" && f.full === true)) as unknown as LiveFrame).lanes).toEqual([]);
    expect(await full(off)).toEqual([]);
    await run("first");

    // Put on it, Cal's open board has the next one.
    await limitBot(db, t.id, P1, ["p_aaaaaaaa", "p_cccccccc"]);
    for (const ws of [off, near]) await ws.tag("snapshot");
    await run("second");
    for (const ws of [off, near]) await ws.next((f) => f.t === "live" && JSON.stringify(f).includes("second"));

    // Taken off with it open.
    await limitBot(db, t.id, P1, ["p_aaaaaaaa"]);
    for (const ws of [off, near]) await ws.tag("snapshot");
    await run("third");
    expect([await full(off), await full(near)]).toEqual([[], []]);

    // The same with the change's event lost: the instances' own check of their sockets finds it.
    await limitBot(db, t.id, P1, ["p_aaaaaaaa", "p_cccccccc"], false);
    for (const at of [one, two]) await appChannel(at.service).recheck(t.id);
    for (const ws of [off, near]) await ws.tag("snapshot");
    await run("fourth");
    for (const ws of [off, near]) await ws.next((f) => f.t === "live" && JSON.stringify(f).includes("fourth"));
    await limitBot(db, t.id, P1, ["p_aaaaaaaa"], false);
    for (const at of [one, two]) await appChannel(at.service).recheck(t.id);
    for (const ws of [off, near]) await ws.tag("snapshot");
    await run("fifth");
    expect([await full(off), await full(near)]).toEqual([[], []]);

    expect([on, off, near].map(told)).toEqual([["first", "second", "third", "fourth", "fifth"], ["second", "fourth"], ["second", "fourth"]]);
  } finally {
    await limitBot(db, t.id, P1);
    for (const { ws } of boards) ws.close();
  }
});

test("a live board that opens as its person is taken off a bot has neither the bot's lane nor a change to it", async () => {
  const cal = await personKey(db, t.id, "Cal", "p_cccccccc");
  await limitBot(db, t.id, P1, ["p_cccccccc"]);
  const { ws } = await streaming(two.httpPort, "live", cal);
  const { peer } = two.service;
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const live = () => ws.frames.filter((f) => f.t === "live" && f.lanes !== undefined) as unknown as LiveFrame[];
  try {
    two.service.peer = (async (...args: Parameters<typeof peer>) => {
      if (args[1] === LIVE_PATH) {
        asked.resolve();
        await answer.promise;
      }
      return peer(...args);
    }) as typeof peer;
    await ws.send({ t: "live", board: true });
    await asked.promise;
    leadLanes(two.service).deliver([{ team: t.id, machineId: P1.machineId, r: P1, lane: { laneId: "lead:devbox/p1", status: "working" } }]);
    await limitBot(db, t.id, P1, ["p_aaaaaaaa"], false);
    await appChannel(two.service).recheck(t.id);
    answer.resolve();
    await ws.next((f) => f.t === "live" && f.full === true);
    // Its next answer comes after whatever the first brought.
    await ws.send({ t: "live", board: true });
    await until(() => live().filter((f) => f.full).length === 2, "the board again");
    expect(live().flatMap((f) => f.lanes)).toEqual([]);
  } finally {
    answer.resolve();
    two.service.peer = peer;
    await limitBot(db, t.id, P1);
    ws.close();
  }
});
