// The digest's idle line ("N slots have sat free … spawn them now") beside an order whose next agent the disk guard
// holds queued. The guard queues a task before it claims a slot, so the slots' count shows it as free room: the line
// must not count that order as work to spawn, or a lead woken by anything (another bot's notice too) would spawn a
// second agent for it, or try to on a personal order's account its turn can't use. Read from either instance.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Workstream } from "fleetd/contracts";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { digestToSend } from "../../src/leads/lead_wakes.ts";
import { SOURCE_ROWS } from "../../src/leads/ports.ts";
import { instance, project, type TestDb, stopCluster, startTeamPair, asTeam } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };
const r = { machineId: "m1", projectId: "p1" };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;

const as = <T>(work: (tx: Tx) => Promise<T>): Promise<T> => asTeam(db, a, work);

/** An open order with a brief, so the idle line counts it as approved; `personal` started by a person. */
async function order(n: number, title: string, personal = false): Promise<string> {
  const at = new Date(NOW - 3_600_000).toISOString();
  const w: Workstream = {
    workstreamId: `W${n}`,
    projectRef: r,
    title,
    state: "open",
    createdAt: at,
    updatedAt: at,
    source: { text: title, channel: "lead", by: "human", at },
    brief: { goal: title, why: "Approved.", pointers: [], constraints: [], doneWhen: ["It passes"] },
    ...(personal ? { startedBy: { personId: "p_alex", name: "Alex" } } : {}),
  };
  await as((tx) => tx`insert into workstreams (n, machine_id, project_id, state, data) values (${n}, 'm1', 'p1', 'open', ${w}::jsonb)`);
  return w.workstreamId;
}

const idle = async (inst: Instance) =>
  (await as((tx) => digestToSend(tx, inst.service.clock, SOURCE_ROWS, r, undefined, true))).text.split("\n").find((l) => l.startsWith("Idle:"));

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  await project(db, a, "m1", "p1");
  // Four slots on m1, none taken or freed for half an hour: the line's own condition.
  await db.admin`insert into slot_machine_caps (team_id, machine_id, name, auto, why, max_agents) values (${a}, 'm1', 'm1', 4, '8 cores', null)`;
  await db.admin`insert into slot_moves (team_id, machine_id, project_id, moved_ms) values (${a}, 'm1', 'p1', ${NOW - 30 * 60_000})`;
});
afterAll(() => stopCluster(db, one, two));

test("an order whose agent the disk guard holds queued is no idle work to spawn; other approved orders still are", async () => {
  // Every order the harness's project made is closed, so only these count.
  await as((tx) => tx`update workstreams set state = 'closed', data = jsonb_set(data, '{state}', '"closed"')`);
  const qa = await order(41, "Phone sign-in migration: simulator QA", true);
  // Its QA read agent, queued by the disk guard before any slot claim: a task row in state queued, no slot_claims row.
  await as((tx) => tx`insert into tasks (machine_id, project_id, workstream_id, state, data) values ('m1', 'p1', ${qa}, 'queued',
    ${{ taskId: "T7", workstreamId: qa, projectRef: r, kind: "read", state: "queued", title: "QA on the simulator", queuedReason: "m1's disk is nearly full" }}::jsonb)`);
  expect(await db.admin`select 1 from slot_claims where team_id = ${a}`).toEqual([]);

  // Held alone: no line asks for a second agent for it.
  expect(await idle(one)).toBeUndefined();
  expect(await idle(two)).toBeUndefined();

  // Another approved order with nothing queued is still work to spawn, and the line counts that one only.
  await order(42, "Saved carts survive a sign-out");
  expect(await idle(one)).toContain("4 slots have sat free for 30 min while 1 approved order is open");
  expect(await idle(two)).toBe(await idle(one));

  // Once the held task starts (or ends), its order counts again as before.
  await as((tx) => tx`update tasks set state = 'done' where workstream_id = ${qa}`);
  expect(await idle(two)).toContain("while 2 approved orders are open");
});
