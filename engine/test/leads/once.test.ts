// A lead call sent again is answered once (src/leads/once.ts): a machine whose link moved to another instance mid-call
// sends it again with the same per-call id, and gets the first's answer without the call running twice, whichever
// instance took each. An old fleetd's one-per-process id runs every time, as before.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { LeadResultFrame } from "fleetd/hub/lead_calls/types";
import type { Instance } from "../../src/instance.ts";
import { area } from "../../src/leads/area.ts";
import { drainCalls, type LeadOp, leadOps, OPS } from "../../src/leads/calls.ts";
import { KEPT_MS } from "../../src/leads/once.ts";
import { ports } from "../../src/leads/ports.ts";
import { instance, project, type TestDb, team, stopCluster, startTeamsPair } from "../harness.ts";

const clock = { at: Date.UTC(2031, 4, 6, 7, 8, 9), now: () => clock.at };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let w1: string;
let wb: string;
/** What went down the links: the instance and the frame. */
const down: { instance: string; frame: { t: string } & LeadResultFrame }[] = [];
/** How many times the slow op ran, and what lets its current run end. */

/** The team's chat messages of p1, as the person reads them. */
async function messages(teamId: string): Promise<number> {
  const [row] = await db.admin<{ n: string }[]>`select count(*) as n from chat_messages where team_id = ${teamId} and project_id = 'p1'`;
  return Number(row?.n);
}

function wire(inst: Instance, name: string): void {
  const ops = leadOps(inst.service);
  ops.clear();
  for (const [op, handler] of Object.entries(OPS)) ops.set(op, handler as LeadOp);
  ports(inst.service).link = {
    send: async (_service, _team, _machineId, frame) => {
      down.push({ instance: name, frame: frame as never });
    },
  };
}

async function seed(teamId: string): Promise<string> {
  const { workstreamId } = await project(db, teamId, "m1", "p1", "Ship it");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    await tx`insert into machines (machine_id, data) values ('m1', ${{ machineId: "m1" }}::jsonb)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '', 1)`;
  });
  return workstreamId;
}

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  wire(one, "one");
  wire(two, "two");
  w1 = await seed(a);
  wb = await seed(b);
});
afterAll(() => stopCluster(db, one, two));
beforeEach(() => {
  down.length = 0;
});

let ids = 0;
/** A per-call id as fleetd's CLI makes one. */
const callId = () => `cli-4242-${crypto.randomUUID()}`;
const gated = (workstreamId: string) => ({ op: "gated_run", argv: ["deploy", "--prod"], class: "irreversible", reason: "ship it", workstreamId });

/** A relayed lead_call as `inst` takes it off team's link to m1: started, not awaited. Its link id, as a relay's. */
function send(inst: Instance, teamId: string, call: Record<string, unknown>, extra: Record<string, unknown>): string {
  const id = `lc-${++ids}`;
  void area.node?.lead_call?.({ team: teamId, machine: "m1" }, { t: "lead_call", id, cwd: "/work/p1", threadId: "th-lead", call, ...extra }, inst.service);
  return id;
}
/** A lead_result as the test reads it. */
type Out = { id: string; result?: Record<string, unknown>; error?: { code: string; message: string; fix?: string } };
/** What went back down for link id `id`, once every call on `inst` is answered. */
async function answered(inst: Instance, id: string): Promise<Out> {
  await drainCalls(inst.service);
  const sent = down.find((d) => d.frame.id === id);
  if (!sent) throw new Error(`nothing went back for ${id}`);
  const { t: _, ...result } = sent.frame;
  return result as Out;
}
const call = (inst: Instance, teamId: string, c: Record<string, unknown>, extra: Record<string, unknown>) => answered(inst, send(inst, teamId, c, extra));
const strip = ({ id: _, ...rest }: Out) => rest;

test("an explicit command destination never turns into a lead-local approval, even on a retry", async () => {
  const before = await messages(a);
  for (const target of [{ taskId: "T1" }, { targetTaskId: "T1" }, { machineId: "devbox" }, { target: { machineId: "devbox" } }, { op: "gated_task_run", taskId: "T1", cwd: "/elsewhere" }]) {
    const request = { ...gated(w1), ...target };
    const id = callId();
    const first = await call(one, a, request, { callId: id });
    expect(first.error).toMatchObject({ code: "invalid", message: expect.stringContaining("unsupported field") });
    expect(strip(await call(two, a, request, { callId: id, resent: true }))).toEqual(strip(first));
  }
  expect(await messages(a)).toBe(before);
});

test("a call sent again with its id, the first on one instance and the repeat on another, posts one chat message and gets the first's answer", async () => {
  const before = await messages(a);
  const id = callId();
  const first = await call(one, a, gated(w1), { callId: id });
  expect(first.error).toBeUndefined();
  expect(await messages(a)).toBe(before + 1);
  const again = await call(two, a, gated(w1), { callId: id, resent: true });
  expect(strip(again)).toEqual(strip(first));
  // Its own link id: the relay on the other side matches the answer by it.
  expect(again.id).not.toBe(first.id);
  expect(await messages(a)).toBe(before + 1);
  // Another id is another call.
  expect((await call(two, a, gated(w1), { callId: callId() })).error).toBeUndefined();
  expect(await messages(a)).toBe(before + 2);
});

test("another team's session with the same id runs its own call and reads nothing of this one's", async () => {
  const id = callId();
  const ours = await call(one, a, gated(w1), { callId: id });
  const theirsBefore = await messages(b);
  const theirs = await call(two, b, gated(wb), { callId: id, resent: true });
  expect(theirs.error).toBeUndefined();
  // Its own approval, in its own chat: none of team a's answer.
  expect(await messages(b)).toBe(theirsBefore + 1);
  expect((await call(one, b, gated(wb), { callId: id, resent: true })).result).toEqual(theirs.result);
  expect(await messages(b)).toBe(theirsBefore + 1);
  expect((ours.result as { requestId: string }).requestId).not.toBe((theirs.result as { requestId: string }).requestId);
  // Row security: team b's transaction sees none of team a's kept answers.
  const seen = await two.service.db.transaction(b, (tx) => tx<{ team_id: string }[]>`select team_id from lead_calls_once`);
  expect(seen.every((r) => r.team_id === b)).toBe(true);
  expect(seen.length).toBe(1);
});

test("a repeat whose first's instance died mid-call is told at once it may or may not have gone through, never run again; an expired id runs anew", async () => {
  const id = callId();
  const before = await messages(a);
  // The first was claimed on an instance that died before it kept an answer.
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into lead_calls_once (machine_id, session_id, call_id, instance_id, expires_ms) values ('m1', 'th-lead', ${id}, 'gone', ${clock.at + KEPT_MS})`;
  });
  // Told at once, with the wait as long as it is: nobody is left to answer.
  const again = await call(two, a, gated(w1), { callId: id, resent: true });
  expect(again.error).toMatchObject({ code: "machine_offline", message: expect.stringContaining("may or may not have gone through") });
  expect(await messages(a)).toBe(before);
  // Kept five minutes: past that the id is no one's, and runs as a new call.
  clock.at += KEPT_MS;
  expect((await call(two, a, gated(w1), { callId: id })).error).toBeUndefined();
  expect(await messages(a)).toBe(before + 1);
});

test("a picture of a person's own screen is never kept for a repeat, which is told to take another", async () => {
  let ran = 0;
  const picture = "UElYRUxTX09OQ0U=";
  leadOps(one.service).set("personal_computer", (async () => {
    ran++;
    return { jpegB64: picture, width: 10, height: 10 };
  }) as unknown as LeadOp);
  const id = callId();
  const shot = { op: "personal_computer", action: "screenshot" };
  expect((await call(one, a, shot, { callId: id })).result).toMatchObject({ jpegB64: picture });
  const again = await call(two, a, shot, { callId: id, resent: true });
  expect(again.result).toBeUndefined();
  expect(again.error).toMatchObject({ code: "machine_offline", fix: "Take the screenshot again." });
  expect(ran).toBe(1);
  const kept = await db.admin<{ answer: string }[]>`select answer::text from lead_calls_once where team_id = ${a} and call_id = ${id}`;
  expect(kept).toHaveLength(1);
  expect(kept[0]?.answer).not.toContain(picture);
});
