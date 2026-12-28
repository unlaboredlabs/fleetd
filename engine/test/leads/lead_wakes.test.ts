// Waking a project's lead on two instances: triggers raised in other areas' transactions, on either instance, are
// coalesced into one wake, sent once through the write queue (a fake that records it) whichever instances run the
// flush jobs, and a team's wakes never reach another team's lead.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { append } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { FLUSH_JOB, type LineKind, type Trigger, wakeLead } from "../../src/leads/lead_wakes.ts";
import { ports } from "../../src/leads/ports.ts";
import { intake } from "../../src/orders/workstreams.ts";
import { repos } from "../../src/projects/store.ts";
import { instance, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
let now = START;
const clock = { now: () => now };
const iso = (ms: number) => new Date(ms).toISOString();

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let order: string;
const P1 = { machineId: "m1", projectId: "p1" };
const sent: { team: string; thread: { machineId: string; threadId: string }; message: string; clientRequestId: string }[] = [];
let hold: string | undefined;
/** Runs while a wake is being sent: inside its flush's transaction, before that flush ends. */
let onSend: (() => Promise<void>) | undefined;

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  for (const inst of [one, two]) {
    ports(inst.service).turns = {
      send: async (run, thread, message, clientRequestId) => {
        sent.push({ team: run.team, thread, message, clientRequestId });
        const during = onSend;
        onSend = undefined;
        await during?.();
        return { queued: false };
      },
      usageHold: async () => hold,
    };
  }
  for (const teamId of [a, b]) {
    order = (await project(db, teamId, "m1", "p1", "Ship the cloud")).workstreamId;
    await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${teamId}, true)`;
      await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '2030-12-01T00:00:00.000Z', 3)`;
      await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'th-lead', 'p1', '', ${{ status: "idle" }}::jsonb)`;
    });
  }
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => {
  sent.length = 0;
  hold = undefined;
  onSend = undefined;
});

const line = (text: string, kind: "task_result" | "quiet" | "train" = "task_result"): Trigger => ({ kind: "line", line: kind, text });
/** A trigger raised in another area's transaction on `inst`. */
const raise = (inst: Instance, teamId: string, trigger: Trigger) => inst.service.db.transaction(teamId, (tx) => wakeLead(tx, clock, P1, trigger));
/** Every flush job due now, offered to both instances at once. */
async function flushAll(): Promise<void> {
  await db.admin`update jobs set due_at = now() - interval '1 second' where kind like 'leads.%'`;
  await Promise.all([one.jobs(), two.jobs()]);
  await Promise.all([one.jobs(), two.jobs()]);
}
const woken = (teamId: string) =>
  db.admin<{ summary: string; data: Record<string, unknown> }[]>`
    select data ->> 'summary' as summary, data -> 'data' as data from events where team_id = ${teamId} and type = 'lead.woken' order by seq`;

test("triggers raised through both instances wake the lead once, with the digest and a line each", async () => {
  await raise(one, a, line(`- T4 finished: the schema is in (${order})`));
  now += 2_000;
  await raise(two, a, line("- #12 merged", "train"));
  // Two triggers, two jobs: only the newest trigger's flushes.
  const [jobs] = await db.admin<{ n: string }[]>`select count(*) as n from jobs where team_id = ${a} and kind = ${FLUSH_JOB}`;
  expect(Number(jobs?.n)).toBe(2);
  await flushAll();
  expect(sent).toHaveLength(1);
  const [wake] = sent;
  expect(wake?.team).toBe(a);
  expect(wake?.thread).toEqual({ machineId: "m1", threadId: "th-lead" });
  expect(wake?.clientRequestId).toBe(`fleetd-wake:m1/p1:3:${iso(now)}`);
  expect(wake?.message).toStartWith("# bot p1, ");
  expect(wake?.message).toContain(order);
  expect(wake?.message).toEndWith(`## Events\n- T4 finished: the schema is in (${order})\n- #12 merged`);
  expect(await woken(a)).toEqual([
    { summary: "Lead of p1 woken with 2 triggers", data: { triggers: ["task_result", "train"], firstTriggerAt: iso(START), workstreamIds: [] } },
  ]);
  const [lead] = await db.admin<{ last_wake_at: string }[]>`select last_wake_at from leads where team_id = ${a}`;
  expect(lead?.last_wake_at).toBe(iso(now));
  // Nothing is left to flush.
  await flushAll();
  expect(sent).toHaveLength(1);
});

test("a trigger raised after its caller's own event, while the project's wake is flushing, waits on nothing", async () => {
  now += 60_000;
  await raise(one, a, line("- T7 finished"));
  await db.admin`update jobs set due_at = now() - interval '1 second' where kind like 'leads.%'`;
  // The flush pauses at its send, holding what a flush holds.
  let release!: () => void;
  let reached!: () => void;
  const atSend = new Promise<void>((resolve) => (reached = resolve));
  const turns = ports(one.service).turns;
  ports(one.service).turns = {
    ...turns,
    send: async (run, thread, message, clientRequestId) => {
      reached();
      await new Promise<void>((resolve) => (release = resolve));
      return await turns.send(run, thread, message, clientRequestId);
    },
  };
  try {
    const flushing = one.jobs();
    await atSend;
    // What other areas do: their own event first, then the lead's trigger, in one transaction.
    await two.service.db.transaction(a, async (tx) => {
      await append(tx, clock, { at: iso(now), type: "checklist.changed", machineId: "m1", projectId: "p1", summary: "a checklist changed", data: {} });
      await wakeLead(tx, clock, P1, line("- the checklist changed"));
    });
    release();
    await flushing;
  } finally {
    ports(one.service).turns = turns;
  }
  await flushAll();
  expect(sent.map((s) => s.message.slice(s.message.indexOf("## Events")))).toEqual(["## Events\n- T7 finished", "## Events\n- the checklist changed"]);
});

test("busy wakes stay durable through refusal, allow one overdue batch, and don't delay human steers", async () => {
  const setStatus = (status: string) => db.admin`update threads set data = ${{ status }}::jsonb where team_id = ${a} and thread_id = 'th-lead'`;
  now += 60_000;
  await setStatus("running");
  await one.service.db.transaction(a, (tx) => append(tx, clock, { at: iso(now), type: "thread.started", machineId: "m1", threadId: "th-lead", summary: "new turn", data: {} }));
  await raise(one, a, line("- first result"));
  await flushAll();
  expect(sent).toHaveLength(0);
  now += 5 * 60_000;
  const turns = ports(one.service).turns;
  const refused = { ...turns, send: async () => { throw new Error("offline"); } };
  ports(one.service).turns = ports(two.service).turns = refused;
  try {
    await flushAll();
    expect(sent).toHaveLength(0);
  } finally {
    ports(one.service).turns = ports(two.service).turns = turns;
  }
  await flushAll();
  expect(sent.map((s) => s.message)).toEqual([expect.stringContaining("- first result")]);
  await raise(two, a, line("- second result"));
  now += 5 * 60_000;
  await flushAll();
  expect(sent).toHaveLength(1);
  await raise(one, a, { kind: "line", line: "human", text: "- change of plan" });
  await flushAll();
  expect(sent.map((s) => s.message)).toEqual([expect.stringContaining("- first result"), expect.stringContaining("- second result\n- change of plan")]);
  await setStatus("idle");
});

test("an incident's stall continues its own order's work, and one held past its order's close is dropped, the rest kept", async () => {
  const incident = { report: "starts fail", retry: "start one" };
  // Team b's project came last: its order is `order`; team b's lead is the one woken here.
  const set = (state: string) => db.admin`update workstreams set state = ${state},
    data = jsonb_set(data || ${{ state }}::jsonb, '{brief}', ${{ goal: "starts work", why: "down", pointers: [], constraints: [], doneWhen: ["a start runs"], incident }}::jsonb) where team_id = ${b} and n = ${Number(order.slice(1))}`;
  const stall: Trigger = { kind: "line", line: "incident" as LineKind, workstreamId: order, text: `${order} urgent incident stalled (idle)` };
  try {
    await set("open");
    now += 60_000;
    await raise(one, b, stall);
    await flushAll();
    expect(sent.map((s) => s.message)).toEqual([expect.stringContaining(`${order} urgent incident stalled (idle)`)]);
    // Its wake may start the order's next step, as its task's result may (requester.ts `wakeOrigin`).
    const [bound] = await db.admin<{ origin: unknown }[]>`select input::jsonb as origin from lead_run_inputs where team_id = ${b} order by recorded_at desc limit 1`;
    expect(bound?.origin).toEqual({ kind: "order", workstreamId: order });

    // Raised while the lead was busy, then the order closed before it went: the stale stall goes, the other line stays.
    now += 60_000;
    await raise(one, b, stall);
    await raise(two, b, line("- #12 merged", "train"));
    await set("done");
    await flushAll();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.message).toContain("- #12 merged");
    expect(sent[1]?.message).not.toContain("urgent incident stalled");
  } finally {
    await db.admin`update workstreams set state = 'open', data = (data - 'brief') || ${{ state: "open" }}::jsonb where team_id = ${b} and n = ${Number(order.slice(1))}`;
  }
});

test("news of an order a new mail started wakes the lead apart from another order's", async () => {
  now += 60 * 60_000;
  const open = (id: string, mail: boolean) =>
    one.service.db.transaction(b, async (tx) =>
      (await intake(tx, clock, { projectRef: P1, text: id, clientRequestId: id, channel: "test", by: "test", ...(mail ? { fromMail: true as const } : {}) })).workstreamId);
  const [other, mail] = [await open("contract", false), await open("mail", true)];
  await db.admin`delete from lead_triggers where team_id = ${b}`;
  await raise(one, b, { ...line("- the contract is written"), workstreamId: other });
  await raise(one, b, { ...line("- the invoice was found"), workstreamId: mail });
  await flushAll();
  now += 60_000;
  await flushAll();
  expect(sent.map((wake) => [wake.message.includes("the contract is written"), wake.message.includes("the invoice was found")])).toEqual([[true, false], [false, true]]);
});

test("a dropped wake's log tells an archived bot from the folder of another bot's repo", async () => {
  const info = spyOn(console, "info").mockImplementation(() => {});
  const said = () => info.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("lead wake of"));
  try {
    await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${a}, 'm1', 'p1', ${now})`;
    await raise(one, a, line("- #20 merged", "train"));
    await flushAll();
    expect(said()).toEqual(["lead wake of m1/p1 dropped: archived"]);

    await db.admin`delete from project_settings where team_id = ${a} and project_id = 'p1'`;
    await project(db, a, "m1", "holder");
    await one.service.db.transaction(a, (tx) => repos.attach(tx, { machineId: "m1", projectId: "holder" }, "p1", P1));
    info.mockClear();
    await raise(one, a, line("- #21 merged", "train"));
    await flushAll();
    expect(said()).toEqual(["lead wake of m1/p1 dropped: its folder is another bot's repo"]);
    expect(sent).toEqual([]);
  } finally {
    info.mockRestore();
    await db.admin`delete from repos where team_id = ${a}`;
  }
});
