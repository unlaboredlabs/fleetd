// The lead's channel on two instances: a node's `lead_call`, as whichever instance holds its link takes it, put down
// to its team's project and agent, answered by the op's area, and sent back as `lead_result`. The link is a fake that
// records what went down it; the ops are a test's own, so no area's handler is needed.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { LeadCallFrame, LeadResultFrame } from "fleetd/hub/lead_calls/types";
import type { Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { area } from "../../src/leads/area.ts";
import { decodeFrame, drainCalls, type LeadOp, leadOps } from "../../src/leads/calls.ts";
import { ports } from "../../src/leads/ports.ts";
import { CONFLICT_TRIES } from "../../src/db.ts";
import { type Viewer, viewer } from "../../src/viewer.ts";
import { instance, type TestDb, team, stopCluster, startTeamsPair, asTeam } from "../harness.ts";
import { until } from "../link/fixtures.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
/** What went down each team's links: the instance, the machine and the frame. */
const down: { instance: string; team: string; machineId: string; frame: { t: string } & LeadResultFrame }[] = [];

const as = async (teamId: string, work: (tx: Tx) => Promise<unknown>): Promise<void> => { await asTeam(db, teamId, work); };

/** Seeds a team's machine m1: project p1 at /work/p1 and p2 at /work/p2, p1's lead and task T1 in p1. */
async function seed(teamId: string): Promise<void> {
  await as(teamId, async (tx) => {
    for (const [p, at] of [
      ["p1", "2031-01-02"],
      ["p2", "2031-01-01"],
    ] as const) {
      await tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
        values ('m1', ${p}, ${p}, ${at}, ${{ machineId: "m1", projectId: p, workspaceRoot: `/work/${p}` }}::jsonb)`;
    }
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '', 1)`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, thread_id, data)
      values ('m1', 'p1', 'W1', 'running', 'th-task', ${{ taskId: "T1", projectRef: { machineId: "m1", projectId: "p1" } }}::jsonb)`;
  });
}

/** The ops these tests answer, on both instances: what the call saw, as each would answer it. */
function fakeOps(inst: Instance, name: string): void {
  const ops = leadOps(inst.service);
  ops.clear();
  const seen: LeadOp = async (service, team, caller, call) => {
    const [row] = await service.db.transaction(team, (tx) => tx<{ n: string }[]>`select count(*) as n from projects`);
    return { instance: name, team, caller, call, projects: Number(row?.n) };
  };
  ops.set("checklist", seen);
  ops.set("memory_read", async () => {
    throw new Error("a bug");
  });
  ports(inst.service).link = {
    send: async (_service, team, machineId, frame) => {
      down.push({ instance: name, team, machineId, frame: frame as never });
    },
  };
}

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  fakeOps(one, "one");
  fakeOps(two, "two");
  await seed(a);
});
afterAll(() => stopCluster(db, one, two));

let ids = 0;
/** A node's lead_call as `inst` takes it off team's link to `machine` (m1), and what went back down. */
async function call(inst: Instance, teamId: string, frame: Omit<LeadCallFrame, "id">, machine = "m1"): Promise<LeadResultFrame> {
  const id = `c${++ids}`;
  await area.node?.lead_call?.({ team: teamId, machine }, { t: "lead_call", id, ...frame }, inst.service);
  await drainCalls(inst.service);
  const sent = down.find((d) => d.frame.id === id);
  if (!sent) throw new Error(`nothing went back for ${id}`);
  expect(sent).toMatchObject({ team: teamId, machineId: machine, frame: { t: "lead_result" } });
  const { t: _, ...result } = sent.frame;
  return result as LeadResultFrame;
}
const error = (r: LeadResultFrame) => ("error" in r ? r.error : undefined);
const result = (r: LeadResultFrame) => ("result" in r ? r.result : undefined);

test("a lead call requires its own team's project, session and authority", async () => {
  expect(error(await call(one, a, { cwd: "work/p1", call: { op: "checklist" } as never }))?.code).toBe("invalid");
  expect(error(await call(one, a, { cwd: "/elsewhere", call: { op: "checklist" } as never }))?.code).toBe("forbidden");
  expect(error(await call(two, a, { cwd: "/work/p1", threadId: "th-unknown", call: { op: "checklist" } as never }))?.code).toBe("forbidden");
  expect(error(await call(one, a, { cwd: "/work/p2", threadId: "th-lead", call: { op: "checklist" } as never }))?.code).toBe("forbidden");
  expect(error(await call(two, a, { cwd: "/work/p1", threadId: "th-task", call: { op: "checklist" } as never }))?.code).toBe("forbidden");
  expect(error(await call(one, a, { cwd: "/work/p1", call: { op: "close", workstreamId: "W1", why: "done" } as never }))?.code).toBe("forbidden");
  const failed = error(await call(one, a, { cwd: "/work/p1", call: { op: "memory_read", topic: "deploys" } as never }));
  expect(failed?.code).toBe("failed");
  expect(JSON.stringify(failed)).not.toContain("a bug");
  expect(error(await call(one, b, { cwd: "/work/p1", threadId: "th-lead", call: { op: "checklist" } as never }))?.code).toBe("forbidden");
  await seed(b);
  const r = result(await call(two, b, { cwd: "/work/p1", threadId: "th-lead", call: { op: "checklist" } as never }));
  expect(r).toMatchObject({ team: b, projects: 2, caller: { by: "lead:m1/p1", agent: { kind: "lead" } } });
});

test("a limited bot's own lead reaches it, its calls seeing what the bot sees; another bot's lead finds nothing of it", async () => {
  // p2 is limited to one person; p1, with its lead, is open. Then the other way round.
  const limit = (project: string) => as(a, async (tx) => {
    await tx`delete from bot_limits`;
    await tx`insert into people (person_id, name, role, created_ms) values ('ann', 'Ann', 'member', 1) on conflict do nothing`;
    await tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values ('m1', ${project}, 'ann', 1)`;
    await tx`insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) values ('m1', ${project}, 'ann', 'ann', 1)`;
  });
  const ops = leadOps(one.service);
  const before = ops.get("checklist") as LeadOp;
  ops.set("checklist", async (service, team, caller) => {
    const hidden = async () => {
      const [row] = await service.db.transaction(team, (tx) => tx<{ hidden: string }[]>`select current_setting('fleetd.hidden') as hidden`);
      // Its folder alone too, for rows that name no computer.
      return Object.keys(JSON.parse(row?.hidden ?? "") as object).filter((place) => place.includes("/"));
    };
    return { by: caller.by, hidden: await hidden() };
  });
  const asked = async () => result(await call(one, a, { cwd: "/work/p1", threadId: "th-lead", call: { op: "checklist" } as never }));
  try {
    await limit("p2");
    expect(await asked()).toMatchObject({ by: "lead:m1/p1", hidden: ["m1/p2"] });
    await limit("p1");
    expect(await asked()).toMatchObject({ by: "lead:m1/p1", hidden: [] });
    // Without a session it is anyone's at that shell, whatever folder it says: the bot isn't found, as if
    // the folder were none's.
    const projects = ports(one.service).projects;
    const on = projects.on;
    let lookedAs: Viewer | undefined | null = null;
    projects.on = (...given) => {
      lookedAs = viewer();
      return on(...given);
    };
    try {
      const none = error(await call(one, a, { cwd: "/work/p1", call: { op: "checklist" } as never }));
      expect(none).toMatchObject({ code: "forbidden", fix: expect.stringContaining("/work/p2") });
      expect(String(none?.fix)).not.toContain("(/work/p1");
    } finally {
      projects.on = on;
    }
    expect(lookedAs as unknown).toBeUndefined();
    // A write the database refuses because its bot isn't seen: the same as one to a bot that isn't there.
    ops.set("checklist", async (service, team) => {
      await service.db.transaction(team, (tx) => tx`do $$ begin raise exception 'new row violates row-level security policy for table "chat_messages"' using errcode = '42501'; end $$`);
      return {};
    });
    const refused = error(await call(one, a, { cwd: "/work/p1", threadId: "th-lead", call: { op: "checklist" } as never }));
    expect(refused).toMatchObject({ code: "not_found" });
    expect(JSON.stringify(refused)).not.toContain("chat_messages");
  } finally {
    ops.set("checklist", before);
    await as(a, (tx) => tx`delete from bot_limits`);
  }
});

test("a lead call whose transaction loses a deadlock answers with its result: only that transaction runs again, a few times at most", async () => {
  const counts = async () => (await db.admin`select data -> 'before' as before, data -> 'last' as last from projects where team_id = ${a} and project_id = 'p1'`)[0];
  let tries = 0;
  let deadlocks = 1;
  leadOps(one.service).set("checklist", async (service, teamId) => {
    await service.db.transaction(teamId, (tx) => tx`update projects set data = data || jsonb_build_object('before', coalesce((data ->> 'before')::int, 0) + 1) where project_id = 'p1'`);
    return await service.db.transaction(teamId, async (tx) => {
      await tx`update projects set data = data || jsonb_build_object('last', coalesce((data ->> 'last')::int, 0) + 1) where project_id = 'p1'`;
      if (++tries <= deadlocks) await deadlock(tx);
      return { tries };
    });
  });
  // The other side holds p2 and wants p1, which the call holds; it waits longer, so the call loses.
  const others: Promise<unknown>[] = [];
  const deadlock = async (tx: Tx) => {
    const holds = Promise.withResolvers<void>();
    others.push(
      db.admin.begin(async (other) => {
        await other`set local deadlock_timeout = '20s'`;
        await other`select 1 from projects where team_id = ${a} and project_id = 'p2' for update`;
        holds.resolve();
        await other`select 1 from projects where team_id = ${a} and project_id = 'p1' for update`;
      }),
    );
    await holds.promise;
    await until(async () => (await db.admin`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length > 0, "the other side waits");
    await tx`select 1 from projects where project_id = 'p2' for update`;
  };
  const asked = () => call(one, a, { cwd: "/work/p1", threadId: "th-lead", call: { op: "checklist" } as never });
  expect(result(await asked())).toMatchObject({ tries: 2 });
  await Promise.all(others);
  expect(await counts()).toEqual({ before: 1, last: 1 });
  // One that never wins says so, none of it kept but what had committed.
  [tries, deadlocks] = [0, Number.POSITIVE_INFINITY];
  expect(error(await asked())?.code).toBe("failed");
  await Promise.all(others);
  expect([tries, await counts()]).toEqual([CONFLICT_TRIES, { before: 2, last: 1 }]);
}, 20_000);

test("task_spawn refuses a non-null split instead of silently dropping the second brief", () => {
  const frame = {
    id: "split-1",
    cwd: "/work/p1",
    call: {
      op: "task_spawn",
      workstreamId: "W1",
      title: "Part A",
      kind: "write",
      prompt: "Do part A",
      split: { title: "Part B", prompt: "Do part B", paths: ["src/b.ts"] },
    },
  } as unknown as LeadCallFrame;
  let caught: unknown;
  try {
    decodeFrame(frame);
  } catch (err) {
    caught = err;
  }
  expect(caught).toMatchObject({
    code: "invalid",
    message: "Invalid lead call: Resubmit both parts in one prompt with all paths and leave out split.",
  });
});
