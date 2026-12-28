// The offline write queue on two instances: a write is delivered once, in order, whichever instances run its machine's
// flush; one to a machine that is away waits for it, expires when it doesn't come back, and a steer still waiting can be
// withdrawn; a person's chat message the node refuses goes back to the leads area. The node's side is a sender that records what it was asked (no node, no `claude`).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { addJob } from "../../../src/area.ts";
import type { Instance } from "../../../src/instance.ts";
import { machineBack, send, WriteError } from "../../../src/tasks/queue/index.ts";
import { DEFAULT_TTL_MS, EXPIRY_JOB, FLUSH_JOB, sender, withdrawSteer } from "../../../src/tasks/queue/queue.ts";
import { instance, jobsUntil, type TestDb, team, stopCluster, startTeamsPair, asTeam, whole } from "../../harness.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
let now = START;
const clock = { now: () => now };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
const sent: { team: string; machineId: string; threadId: string; message: string; clientRequestId: string; steer?: string }[] = [];
let refuse: string | undefined;
/** The node's link drops as it is sent: `handed` after the request went out (the node may have it), else before. */
let drop: { handed: boolean } | undefined;

const as = <T>(teamId: string, work: (tx: Bun.SQL) => Promise<T>): Promise<T> => asTeam(db, teamId, work);

/** The machine linked to instance one, as the link writes it; `runner` a problem makes it linked but unusable. */
async function link(teamId: string, machineId: string, runner: Record<string, unknown> = {}): Promise<void> {
  await as(teamId, async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', ${machineId}) returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner) values (${machineId}, ${c?.connection_id ?? null}, 1, 0, ${runner}::jsonb)
      on conflict (team_id, machine_id) do update set connection_id = excluded.connection_id, runner = excluded.runner`;
  });
}
const unlink = (teamId: string, machineId: string) => as(teamId, (tx) => tx`update machine_links set connection_id = null where machine_id = ${machineId}`);

/** A write, as an area queues it in its own transaction on `inst`. */
const queue = (inst: Instance, teamId: string, machineId: string, threadId: string, message: string, crid: string, opts: { steer?: string } = {}) =>
  whole(inst.service.db, teamId, (tx) => send({ tx, clock }, { machineId, threadId }, message, crid, undefined, opts));

/** Both instances run what is due, and the flushes they started end. */
async function settle(): Promise<void> {
  if (now > START) await db.admin`update jobs set due_at = now() where kind = ${EXPIRY_JOB}`;
  await jobsUntil(db, [one, two], [FLUSH_JOB, EXPIRY_JOB]);
}
const events = (teamId: string) =>
  db.admin<{ type: string; summary: string; data: Record<string, unknown> }[]>`
    select type, data ->> 'summary' as summary, data -> 'data' as data from events where team_id = ${teamId} and type like 'write.%' order by seq`;

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  for (const inst of [one, two]) {
    sender(inst.service).send = async (_service, teamId, r, message, clientRequestId, opts) => {
      if (drop !== undefined) {
        await unlink(teamId, r.machineId);
        throw new WriteError("MachineNotConnected", `machine ${r.machineId} has no live node link`, undefined, drop.handed);
      }
      if (refuse !== undefined) throw new WriteError("NodeRequestFailed", refuse);
      sent.push({ team: teamId, ...r, message, clientRequestId, ...(opts.steer ? { steer: opts.steer } : {}) });
      return { runId: `run-${clientRequestId}` };
    };
  }
});
afterAll(() => stopCluster(db, one, two));
beforeEach(async () => {
  sent.length = 0;
  refuse = undefined;
  drop = undefined;
  now = START;
  await db.admin`delete from events where type like 'write.%'`;
});

test("withdrawal leaves a claimed, leased, started, retried or already due expiry alone", async () => {
  await whole(one.service.db, a, async (tx) => {
    for (const [index, assignment] of [tx`claim = gen_random_uuid()`, tx`leased_until = now() - interval '1 second'`,
      tx`started_at = now()`, tx`attempts = 1`, tx`due_at = now()`].entries()) {
      const steer = `protected-${index}`;
      await send({ tx, clock }, { machineId: "timer-away", threadId: "th" }, "test", steer, undefined, { steer });
      const [job] = await tx`update jobs set ${assignment} where kind = ${EXPIRY_JOB} and data->>'writeId' =
        (select write_id::text from queued_writes where steer_id = ${steer}) returning job_id`;
      expect(await withdrawSteer(tx, clock, steer)).toBe(true);
      expect(await tx`delete from jobs where job_id = ${job.job_id} returning 1`).toHaveLength(1);
    }
    await tx`delete from jobs where kind = ${FLUSH_JOB} and data->>'machineId' = 'timer-away'`;
  });
});

test("a write to a linked machine goes out once, in order, whichever instances flush it; the same request twice is one", async () => {
  await link(a, "m1");
  expect(await queue(one, a, "m1", "th-1", "first", "c-1")).toEqual({ runId: expect.any(String), queued: false });
  expect(await queue(two, a, "m1", "th-1", "second", "c-2")).toEqual({ queued: true, queuedUntil: new Date(START + DEFAULT_TTL_MS).toISOString() });
  await queue(two, a, "m1", "th-1", "first", "c-1");
  await settle();
  expect(sent.map((s) => [s.message, s.clientRequestId])).toEqual([
    ["first", "c-1"],
    ["second", "c-2"],
  ]);
  expect((await events(a)).map((e) => [e.type, e.data.clientRequestId, e.data.runId])).toEqual([
    ["write.delivered", "c-1", "run-c-1"],
    ["write.delivered", "c-2", "run-c-2"],
  ]);
  expect(await db.admin`select 1 from queued_writes where team_id = ${a}`).toEqual([]);
});

test("a write nobody takes expires on time; one the node refuses is dropped, saying so", async () => {
  await unlink(a, "m1");
  await queue(one, a, "m1", "th-1", "never", "c-never");
  now = START + DEFAULT_TTL_MS + 1;
  await settle();
  expect(await events(a)).toEqual([
    { type: "write.expired", summary: "Queued message to thread th-1 on m1 expired undelivered after 24 h", data: { clientRequestId: "c-never", queuedAt: new Date(START).toISOString(), reason: "ttl" } },
  ]);
  now = START;
  await link(a, "m1");
  refuse = "claude refused the message";
  await queue(two, a, "m1", "th-1", "refused", "c-refused");
  await settle();
  expect((await events(a)).at(-1)).toMatchObject({ type: "write.expired", summary: "Queued message to thread th-1 on m1 dropped: the node refused it", data: { reason: "refused" } });
});

test("two teams' queues stay apart, under the same machine name and request id", async () => {
  await link(a, "m1");
  await link(b, "m1");
  await queue(one, a, "m1", "th-1", "for a", "same");
  await queue(two, b, "m1", "th-1", "for b", "same");
  await settle();
  expect(sent.map((s) => [s.team, s.message]).sort()).toEqual(
    [
      [a, "for a"],
      [b, "for b"],
    ].sort(),
  );
  expect((await events(b)).map((e) => e.data.clientRequestId)).toEqual(["same"]);
  // A flush job of one team never sends another's.
  await as(a, (tx) => addJob(tx as never, "tasks.queue_flush", { machineId: "m1" }));
  await settle();
  expect(sent).toHaveLength(2);
});

test("a send whose caller's transaction rolls back delivers nothing: the write and its jobs go with it", async () => {
  await link(a, "m1");
  const failed = await whole(one.service.db, a, async (tx) => {
      await send({ tx, clock }, { machineId: "m1", threadId: "th-1" }, "never said", "c-rolled-back");
      throw new Error("the caller's own write failed");
    })
    .catch((error: unknown) => error);
  expect((failed as Error).message).toBe("the caller's own write failed");
  await settle();
  expect(sent).toEqual([]);
  expect(await db.admin`select 1 from queued_writes where team_id = ${a} and client_request_id = 'c-rolled-back'`).toEqual([]);
  expect(await events(a)).toEqual([]);
});

// A write handed to the node (`sent_ms`), whose answer never came, may have reached it. It is sent again
// when the machine is back, the node answering for the run it has, never expired undelivered on its TTL. One whose
// link was gone before it left is as unsent as before, and expires on time.
const sentMs = async (teamId: string, crid: string) =>
  (await db.admin<{ sent_ms: string | null }[]>`select sent_ms from queued_writes where team_id = ${teamId} and client_request_id = ${crid}`).map((r) => (r.sent_ms === null ? null : Number(r.sent_ms)));

test("a write handed to the node whose link dropped before it answered is never expired on its TTL: it goes again when the machine is back, delivered once", async () => {
  await link(a, "m4");
  drop = { handed: true };
  await queue(one, a, "m4", "th-4", "maybe taken", "c-handed");
  await settle();
  drop = undefined;
  expect(sent).toEqual([]);
  expect(await sentMs(a, "c-handed")).toEqual([START]);
  // Its TTL passes while the machine is away: neither its expiry job nor a flush expires it; it says it waits.
  now = START + DEFAULT_TTL_MS + 1;
  await settle();
  await whole(two.service.db, a, (tx) => machineBack(tx, "m4"));
  await settle();
  expect((await events(a)).map((e) => [e.type, e.data.clientRequestId])).toEqual([["write.waiting", "c-handed"]]);
  expect(await sentMs(a, "c-handed")).toEqual([START]);
  await link(a, "m4");
  await whole(one.service.db, a, (tx) => machineBack(tx, "m4"));
  await settle();
  expect(sent.map((s) => [s.message, s.clientRequestId])).toEqual([["maybe taken", "c-handed"]]);
  expect((await events(a)).map((e) => [e.type, e.data.clientRequestId])).toEqual([
    ["write.waiting", "c-handed"],
    ["write.delivered", "c-handed"],
  ]);
  expect(await sentMs(a, "c-handed")).toEqual([]);
});

test("a write an instance began sending when it died may have reached the node: once its send lease is over, it isn't expired, and goes again", async () => {
  await unlink(a, "m6");
  await queue(one, a, "m6", "th-6", "mid-send", "c-died");
  // As the flush left it: handed at START, its send lease over, the instance gone before the answer.
  await db.admin`update queued_writes set sent_ms = ${START}, sending_ms = ${START + 1} where team_id = ${a} and client_request_id = 'c-died'`;
  now = START + DEFAULT_TTL_MS + 1;
  await settle();
  expect((await events(a)).map((e) => e.type)).toEqual(["write.waiting"]);
  await link(a, "m6");
  await whole(one.service.db, a, (tx) => machineBack(tx, "m6"));
  await settle();
  expect(sent.map((s) => s.clientRequestId)).toEqual(["c-died"]);
  expect((await events(a)).map((e) => e.type)).toEqual(["write.waiting", "write.delivered"]);
});
