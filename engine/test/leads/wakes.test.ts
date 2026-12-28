// Wakes through `/mcp` of two instances: each call goes to the next instance in turn, and a due wake's job is offered
// to both at once. The write queue is a fake that records what it was asked to send (no node, no `claude`).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Wake, WakeListOutput, WakeSetOutput } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import type { Instance } from "../../src/instance.ts";
import { ports, type QueueSent, type ThreadKey } from "../../src/leads/ports.ts";
import { WAKE_JOB } from "../../src/leads/wakes.ts";
import { setSettings } from "../../src/vault/claude_accounts.ts";
import { database, instance, key, mcpClient, noExtraBot, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
let now = START;
const clock = { now: () => now };
const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

type Refused = { refused: { code: string; message: string; fix: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;
type Sent = { team: string; instance: string; thread: ThreadKey; message: string; clientRequestId: string; wakeId?: string };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let agent: Client;
let reader: Client;
let onM2: Client;
let other: Client;
const sent: Sent[] = [];
let answer: (() => QueueSent) | undefined;
let hold: string | undefined;

const THREAD = { machineId: "m1", threadId: "th-lead" };

/** What both instances' write queue does in these tests: record the send, answer as told. */
function fakeQueue(inst: Instance, name: string) {
  ports(inst.service).turns = {
    send: async (run, thread, message, clientRequestId, wakeId) => {
      sent.push({ team: run.team, instance: name, thread, message, clientRequestId, ...(wakeId ? { wakeId } : {}) });
      if (!answer) throw new ToolError("machine_offline", "m1's node is not linked to the hub");
      return answer();
    },
    usageHold: async () => hold,
  };
}

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  fakeQueue(one, "one");
  fakeQueue(two, "two");
  const at = [one.httpPort, two.httpPort];
  agent = await mcpClient(at, "a", await key(db, a, "agent", { role: "operate" }));
  reader = await mcpClient(at, "a", await key(db, a, "reader", { role: "read" }));
  onM2 = await mcpClient(at, "a", await key(db, a, "m2", { role: "operate", machines: ["m2"] }));
  other = await mcpClient(at, "b", await key(db, b, "agent", { role: "operate" }));
  for (const teamId of [a, b]) {
    await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${teamId}, true)`;
      await tx`insert into machines (machine_id, data) values ('m1', '{}'), ('m2', '{}')`;
      await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'th-lead', 'p1', '', '{}')`;
    });
  }
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => {
  sent.length = 0;
  answer = () => ({ queued: false, runId: "run-1" });
  hold = undefined;
});

const set = (client: Client, input: Record<string, unknown>) => client.call<WakeSetOutput & Partial<Refused>>("wake_set", { target: THREAD, message: "Check the train", ...input });
const list = async (client: Client, input: Record<string, unknown> = {}) => (await client.call<WakeListOutput>("wake_list", input)).wakes;
const events = (teamId: string) =>
  db.admin<{ type: string; summary: string; data: Record<string, unknown> }[]>`
    select type, data ->> 'summary' as summary, data -> 'data' as data from events where team_id = ${teamId} and type like 'wake.%' order by seq`;
const clearEvents = () => db.admin`delete from events where type like 'wake.%'`;
/** Moves the clock to `ms` and makes every wake job due by the database's time too. */
async function at(ms: number): Promise<void> {
  now = ms;
  await db.admin`update jobs set due_at = now() - interval '1 second' where kind = ${WAKE_JOB}`;
}
/** Both instances run their due jobs at once. */
const bothRun = () => Promise.all([one.jobs(), two.jobs()]);

test("a wake set through one instance fires once, with both instances running the jobs", async () => {
  const wake = await set(agent, { schedule: { kind: "at", at: iso(START + 5 * MIN), tz: "UTC" }, clientRequestId: "r1" });
  expect(wake).toEqual({ wakeId: expect.stringMatching(/^wk_[\w-]{12}$/), nextRunAt: iso(START + 5 * MIN), next: `Call events_wait with types ["wake.fired"] to see it fire, or wake_cancel with wakeId ${wake.wakeId}.` });
  // The same request again, on the other instance, is the same wake.
  expect((await set(agent, { schedule: { kind: "at", at: iso(START + 5 * MIN), tz: "UTC" }, clientRequestId: "r1" })).wakeId).toBe(wake.wakeId);
  expect(await list(reader)).toEqual([
    { wakeId: wake.wakeId, target: THREAD, schedule: { kind: "at", at: iso(START + 5 * MIN), tz: "UTC" }, message: "Check the train", once: true, catchUp: "fire_once", nextRunAt: iso(START + 5 * MIN), createdBy: expect.any(String), state: "active" },
  ]);

  // Not due yet by the service's clock: nothing fires, even with the job offered.
  await at(START + 4 * MIN);
  await bothRun();
  expect(sent).toEqual([]);

  await at(START + 5 * MIN);
  await bothRun();
  await bothRun();
  expect(sent).toEqual([{ team: a, instance: expect.any(String), thread: THREAD, message: "Check the train", clientRequestId: `wake:${wake.wakeId}:1`, wakeId: wake.wakeId }]);
  expect(await events(a)).toEqual([
    { type: "wake.fired", summary: `Wake ${wake.wakeId} fired for thread th-lead: delivered`, data: { wakeId: wake.wakeId, n: 1, scheduledAt: iso(START + 5 * MIN), queued: false, runId: "run-1" } },
  ]);
  const [done] = await list(reader, { state: "done" });
  expect(done).toMatchObject({ wakeId: wake.wakeId, state: "done", lastFiredAt: iso(START + 5 * MIN) });
  expect(done?.nextRunAt).toBeUndefined();
  expect(await db.admin`select 1 from jobs where kind = ${WAKE_JOB}`).toEqual([]);
  await clearEvents();
});

test("refusals are the hub's: a bad schedule, an unknown machine or thread, a role, another team's wake", async () => {
  now = START;
  const bad = (await set(agent, { schedule: { kind: "at", at: iso(START - MIN), tz: "UTC" }, clientRequestId: "r-past" })).refused;
  expect(bad).toEqual({
    code: "invalid",
    message: `Invalid schedule: ${iso(START - MIN)} is in the past`,
    fix: "Use at (ISO time, future), every (everySec >= 60) or a 5-field cron, with an IANA tz such as Europe/London.",
  });
  expect((await set(agent, { schedule: { kind: "cron", cron: "0 9 * * *", tz: "Mars/Olympus" }, clientRequestId: "r-tz" })).refused?.message).toBe("Invalid schedule: 'Mars/Olympus' is not an IANA time zone");
  expect((await set(agent, { target: { machineId: "m9", threadId: "x" }, schedule: { kind: "every", everySec: 60 }, clientRequestId: "r-m9" })).refused).toMatchObject({ code: "not_found", message: "No machine m9." });
  expect((await set(agent, { target: { machineId: "m1", threadId: "nope" }, schedule: { kind: "every", everySec: 60 }, clientRequestId: "r-th" })).refused).toEqual({
    code: "not_found",
    message: "No thread nope on m1.",
    fix: "Call project_get to list the bot's threads.",
  });
  // A thread the hub hasn't seen yet is fine while its machine is linked: the node vouches for it. While a bot is
  // limited it is refused, as nobody can tell whose thread it is.
  await noExtraBot(db, a);
  const linked = ports(one.service).machines;
  for (const inst of [one, two]) ports(inst.service).machines = { ...linked, linked: async () => true };
  try {
    expect((await set(agent, { target: { machineId: "m1", threadId: "new" }, schedule: { kind: "every", everySec: 60 }, clientRequestId: "r-new" })).wakeId).toStartWith("wk_");
  } finally {
    for (const inst of [one, two]) ports(inst.service).machines = linked;
  }
  expect((await set(reader, { schedule: { kind: "every", everySec: 60 }, clientRequestId: "r-read" })).refused?.code).toBe("forbidden");
  expect((await set(onM2, { schedule: { kind: "every", everySec: 60 }, clientRequestId: "r-m2" })).refused?.message).toBe("This key has no operate grant on machine m1.");

  const mine = (await list(agent, { state: "active" }))[0] as Wake;
  // m2's key sees none of m1's wakes, and can't cancel one.
  expect(await list(onM2)).toEqual([]);
  expect(await onM2.call<unknown>("wake_cancel", { wakeId: mine.wakeId })).toEqual({ refused: { code: "not_found", message: `No wake ${mine.wakeId}.`, fix: "Call wake_list to see wakes." } });
  // Another team sees nothing of team a's, and its own list starts empty.
  expect(await list(other)).toEqual([]);
  expect(await other.call<unknown>("wake_cancel", { wakeId: mine.wakeId })).toEqual({ refused: { code: "not_found", message: `No wake ${mine.wakeId}.`, fix: "Call wake_list to see wakes." } });
  expect((await list(agent, { state: "active" }))[0]?.state).toBe("active");
});


test("a scheduled lead message carries the scheduler, not an internal wake's access", async () => {
  const id = await team(db, "wake-lead");
  await project(db, id, "devbox", "notes");
  const target = { machineId: "devbox", threadId: "lead" };
  await one.service.db.transaction(id, async (tx) => {
    await tx`insert into machines (machine_id, data) values ('devbox','{}')`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','member',1)`;
    await tx`insert into claude_accounts (account, data) values ('p_alex', '{"sealedOn":[{"machineId":"devbox"}]}')`;
    await tx`insert into thread_accounts (machine_id,thread_id,account) values ('devbox','lead','p_lou')`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities) values ('devbox', gen_random_uuid(), 1, 0, '{}', '["claude_turn_account"]')`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('devbox','lead','notes','','{}')`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox','notes','lead','',1)`;
  });
  const client = await mcpClient([one.httpPort], "wake-lead", await key(db, id, "Alex", { role: "operate", human: true, person: "p_alex" }));
  const wake = await set(client, { target, schedule: { kind: "at", at: iso(now + MIN), tz: "UTC" }, clientRequestId: "schedule" });
  hold = "Lou's account is paused";
  try {
    await at(now + MIN);
    await bothRun();
  } finally {
    hold = undefined;
  }
  expect(sent.filter(send => send.team === id).map(send => send.wakeId)).toEqual([wake.wakeId]);
  expect(await db.admin`select input::jsonb as origin from lead_run_inputs where team_id = ${id}`).toEqual([{ origin: { kind: "scheduled", personId: "p_alex" } }]);
});

test("a shared order rechecks the scheduler's permission to use its key before delivery", async () => {
  const id = await team(db, "wake-shared");
  const { projectRef, workstreamId } = await project(db, id, "devbox", "notes");
  const target = { machineId: "devbox", threadId: "writer" };
  await one.service.db.transaction(id, async (tx) => {
    await tx`insert into machines (machine_id, data) values ('devbox','{}')`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','member',1), ('p_lou','Lou','admin',1)`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('devbox','writer','notes','','{}')`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data) values ('devbox','notes',${workstreamId},'running','writer',${{ taskId: "T1", projectRef, threadRef: target, workstreamId }}::jsonb)`;
    await tx`insert into thread_accounts (machine_id, thread_id, account) values ('devbox','writer','openai:hub')`;
    await tx`insert into claude_accounts (account, data) values ('openai', '{"sealedOn":[{"machineId":"devbox"}]}')`;
    await setSettings(tx, { membersUseHubApi: true });
  });
  const request = async (person: string) => {
    const client = await mcpClient([one.httpPort], "wake-shared", await key(db, id, person, { role: "admin", human: true, person }));
    return set(client, { target, schedule: { kind: "at", at: iso(now + MIN), tz: "UTC" }, clientRequestId: person });
  };
  const member = await request("p_alex");
  const admin = await request("p_lou");
  expect(member.wakeId).toBeDefined();
  expect(admin.wakeId).toBeDefined();
  await one.service.db.transaction(id, async (tx) => {
    await tx`update wakes set funding_requesters = null where wake_id = ${admin.wakeId}`;
    await setSettings(tx, { membersUseHubApi: false });
  });
  await at(now + MIN);
  await bothRun();
  expect(sent.filter((send) => send.team === id).map((send) => send.wakeId).sort()).toEqual([admin.wakeId]);
});

test.each(["removed", "cancelled"])("only the starter can schedule a personal task message, and it stops when %s", async (end) => {
  const name = `wake-${end}`;
  const id = await team(db, name);
  const { projectRef, workstreamId } = await project(db, id, "devbox", "notes");
  const target = { machineId: "devbox", threadId: "writer" };
  await one.service.db.transaction(id, async (tx) => {
    await tx`insert into machines (machine_id, data) values ('devbox','{}')`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','member',1), ('p_lou','Lou','admin',1)`;
    await tx`update workstreams set data = data || '{"startedBy":{"personId":"p_alex","name":"Alex"}}'::jsonb`;
    await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('devbox','writer','notes','','{}')`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data) values ('devbox','notes',${workstreamId},'running','writer',${{ taskId: "T1", projectRef, threadRef: target, workstreamId }}::jsonb)`;
  });
  const request = async (person: string) => {
    const client = await mcpClient([one.httpPort], name, await key(db, id, person, { role: "admin", human: true, person }));
    return set(client, { target, schedule: { kind: "every", everySec: 60, tz: "UTC" }, once: false, clientRequestId: crypto.randomUUID() });
  };
  expect(await request("p_lou")).toMatchObject({ refused: { code: "forbidden" } });
  expect((await request("p_alex")).wakeId).toBeDefined();
  if (end === "removed") await db.admin`update people set removed_ms = 1 where team_id = ${id} and person_id = 'p_alex'`;
  else {
    await db.admin`update tasks set state = 'cancelled' where team_id = ${id}`;
    expect(await request("p_alex")).toHaveProperty("refused");
  }
  await at(now + MIN);
  await bothRun();
  expect(sent.filter((s) => s.team === id)).toEqual([]);
  expect((await events(id)).at(-1)?.summary).toContain("could not be delivered");
  if (end === "cancelled") expect(await db.admin`select 1 from wakes where team_id = ${id} and state = 'active'`).toHaveLength(0);
});
