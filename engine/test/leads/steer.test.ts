// Steering on two instances: a person's steer to an order's lead goes through the write queue once, its receipts move
// it forward once each, it can be withdrawn while it waits, it expires with the queue, and the sweep closes one whose
// receipt can't come. The node's side is the queue's sender, a fake that records what it was asked.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Steer } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { check } from "../../src/leads/follow.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { sender, WriteError } from "../../src/tasks/queue/queue.ts";
import { instance, key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair, asTeam } from "../harness.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
let now = START;
const clock = { now: () => now };

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let person: Client;
let other: Client;
let agent: Client;
let elsewhere: Client;
let order: string;
const sent: { team: string; message: string; steer?: string; mode?: string }[] = [];
/** The node's link drops as a steer is sent, after the request went out: the node may have it. */
let dropHanded = false;

const as = <T>(teamId: string, work: (tx: Bun.SQL) => Promise<T>): Promise<T> => asTeam(db, teamId, work);

/** The machine linked to instance one, as the link writes it. */
const link = (teamId: string) =>
  as(teamId, async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', 'm1') returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner) values ('m1', ${c?.connection_id ?? null}, 1, 0, '{}'::jsonb)
      on conflict (team_id, machine_id) do update set connection_id = excluded.connection_id`;
  });
const unlink = (teamId: string) => as(teamId, (tx) => tx`update machine_links set connection_id = null where machine_id = 'm1'`);

/** Both instances follow the team's events and run what is due. */
async function settle(teamId = a): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await Promise.all([check(one.service, teamId), check(two.service, teamId)]);
    await db.admin`update jobs set due_at = now() - interval '1 second'`;
    await Promise.all([one.jobs(), two.jobs()]);
  }
}
const steerEvents = (teamId: string) =>
  db.admin<{ type: string; summary: string }[]>`select type, data ->> 'summary' as summary from events where team_id = ${teamId} and type like 'steer.%' order by seq`;
const steerSend = (client: Client, input: Record<string, unknown>) => client.call<Steer & { next?: string } & Partial<Refused>>("steer_send", input);

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  for (const inst of [one, two]) {
    sender(inst.service).send = async (_service, teamId, _r, message, clientRequestId, opts) => {
      if (dropHanded) {
        await unlink(teamId);
        throw new WriteError("MachineNotConnected", "machine m1 has no live node link", undefined, true);
      }
      sent.push({ team: teamId, message, ...(opts.steer ? { steer: opts.steer } : {}), ...(opts.mode ? { mode: opts.mode } : {}) });
      return { runId: `run-${clientRequestId}` };
    };
  }
  const at = [one.httpPort, two.httpPort];
  person = await mcpClient(at, "a", await key(db, a, "desk", { role: "admin", human: true }));
  other = await mcpClient(at, "a", await key(db, a, "phone", { role: "admin", human: true }));
  agent = await mcpClient(at, "a", await key(db, a, "agent", { role: "operate" }));
  elsewhere = await mcpClient(at, "b", await key(db, b, "desk", { role: "admin", human: true }));
  for (const teamId of [a, b]) {
    order = (await project(db, teamId, "m1", "p1", "Ship the cloud")).workstreamId;
    await as(teamId, (tx) => tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '2030-01-01T00:00:00.000Z', 1)`);
  }
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => {
  sent.length = 0;
  dropHanded = false;
  now = START;
});

test("a person's steer to an order's lead goes through the write queue once; its receipts move it forward once each", async () => {
  await link(a);
  const steer = await steerSend(person, { target: { workstreamId: order }, text: "Use the EU region.", clientRequestId: "r1" });
  expect(steer).toMatchObject({ id: "S1", stage: "queued", by: { kind: "human", keyName: "desk" }, mode: "queue", thread: { machineId: "m1", threadId: "th-lead" } });
  expect(steer.next).toBe("Watch for steer.delivered, then steer.acknowledged or steer.unacknowledged, with events_wait.");
  // The same request again, on the other instance, is the same steer.
  expect((await steerSend(person, { target: { workstreamId: order }, text: "Use the EU region.", clientRequestId: "r1" })).id).toBe("S1");
  await settle();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ steer: "S1", mode: "boundary" });
  expect(sent[0]?.message).toContain("Use the EU region.");
  // No beat has run (the instances' timers are off): the sink was set as each instance started, before its first socket.
  for (const inst of [one, two]) expect(executors(inst.service).sinks.steer).toBeDefined();
  const receipt = (stage: "delivered" | "acknowledged") => ({ steerId: "S1", sessionId: "th-lead", runId: steer.runId, stage, at: new Date(START).toISOString(), ...(stage === "acknowledged" ? { excerpt: "Moving it to the EU." } : {}) });
  for (const inst of [one, two, one]) {
    await inst.service.db.transaction(a, (tx) => executors(inst.service).sinks.steer?.(tx, "m1", receipt("delivered") as never) as Promise<void>);
  }
  await two.service.db.transaction(a, (tx) => executors(two.service).sinks.steer?.(tx, "m1", receipt("acknowledged") as never) as Promise<void>);
  expect((await steerEvents(a)).map((e) => e.summary)).toEqual(["S1 to the lead of W1: 'Use the EU region.'", "S1 reached the lead of W1", "the lead of W1 acknowledged S1"]);
});

test("a steer waiting for its machine can be withdrawn by its sender alone; once withdrawn nothing goes out", async () => {
  await unlink(a);
  const steer = await steerSend(person, { target: { workstreamId: order }, text: "Hold off.", clientRequestId: "r2" });
  expect(steer.detail).toMatch(/^waiting for m1 \(until /);
  expect((await other.call<Partial<Refused>>("steer_withdraw", { steerId: steer.id })).refused).toEqual({ code: "forbidden", message: `${steer.id} was sent from another device; only its sender can withdraw it.` });
  expect(await person.call<Steer>("steer_withdraw", { steerId: steer.id })).toMatchObject({ id: steer.id, stage: "withdrawn" });
  await link(a);
  await settle();
  expect(sent).toEqual([]);
  expect((await steerEvents(a)).at(-1)?.summary).toBe(`${steer.id} to the lead of W1 withdrawn`);
});

test("a withdrawal says what the steer's last receipt said: one the agent may have got isn't said to have never reached it", async () => {
  const withdrawn = async (clientRequestId: string, reason?: string) => {
    const steer = await steerSend(person, { target: { workstreamId: order }, text: "Use the EU region.", clientRequestId });
    const receipt = { steerId: steer.id, sessionId: "th-lead", runId: steer.runId, stage: "failed", at: new Date(START).toISOString(), ...(reason ? { reason } : {}) };
    await one.service.db.transaction(a, (tx) => executors(one.service).sinks.steer?.(tx, "m1", receipt as never) as Promise<void>);
    return (await person.call<Partial<Refused>>("steer_withdraw", { steerId: steer.id })).refused?.message.replace(steer.id, "S");
  };
  await link(a);
  expect(await withdrawn("w1", "it isn't known whether the agent got this: the provider is overloaded")).toBe("S can't be withdrawn: it isn't known whether the agent got this: the provider is overloaded");
  // A node that gives no reason.
  expect(await withdrawn("w2")).toBe("S never reached the agent; there is nothing to withdraw.");
});

test("refusals are the hub's; another team sees none of team a's steers", async () => {
  expect((await steerSend(agent, { target: { workstreamId: order }, text: "x", clientRequestId: "r5" })).refused).toMatchObject({ code: "forbidden", message: "steer_send speaks for the human, and this is an agent key." });
  expect((await steerSend(person, { target: { workstreamId: "W99" }, text: "x", clientRequestId: "r6" })).refused).toMatchObject({ code: "not_found", message: "No order W99." });
  expect((await steerSend(person, { target: { taskId: "T42" }, text: "x", clientRequestId: "r7" })).refused).toMatchObject({ code: "not_found", message: "No task T42." });
  expect((await elsewhere.call<Partial<Refused>>("steer_withdraw", { steerId: "S1" })).refused).toMatchObject({ code: "not_found", message: "No steer S1." });
});
