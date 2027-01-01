import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { asked, finishPending } from "../../src/projects/erase.ts";
import { DELETE_JOB, deleteJob } from "../../src/projects/remove.ts";
import { STAND_INS } from "../../src/projects/seams.ts";
import { projectForget } from "../../src/projects/store.ts";
import { key, mcpClient, project, startPair, stopCluster, team, type TestDb, whole } from "../harness.ts";
import { clock, until } from "../link/fixtures.ts";

let db: TestDb;
let one: Instance;
let two: Instance;

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
afterAll(() => stopCluster(db, one, two));

async function setup(name: string, answer?: () => Promise<void>) {
  const id = await team(db, name);
  const admin = await mcpClient([two.httpPort], name, await key(db, id, "remover", { human: true, role: "admin" }));
  const machineId = "devbox";
  const bot = { machineId, projectId: "gone" };
  for (const projectId of ["gone", "kept"]) {
    const { workstreamId } = await project(db, id, machineId, projectId);
    await whole(one.service.db, id, async (tx) => {
      await tx`insert into tasks (machine_id, project_id, workstream_id, state, data) values (${machineId}, ${projectId}, ${workstreamId}, 'done', '{}')`;
      await tx`insert into chat_projects (machine_id, project_id, history_ms) values (${machineId}, ${projectId}, 1)`;
      await tx`insert into chat_messages (machine_id, project_id, seq, created_ms, data) values (${machineId}, ${projectId}, 1, 1, '{}')`;
    });
  }
  await whole(one.service.db, id, async (tx) => {
    await tx`insert into machines (machine_id, data) values (${machineId}, '{}')`;
    await tx`insert into time_hours (hour) values (1)`;
    await tx`insert into time_project_hours (machine_id, project_id, hour, data) values (${machineId}, 'gone', 1, '{}')`;
    await asked(tx, clock, bot);
  });
  const job = deleteJob({
    ...STAND_INS,
    machines: {
      ...STAND_INS.machines,
      link: async () => ({ linked: true, ready: true, capabilities: [] }),
      request: async () => {
        await answer?.();
        return { result: { ok: { kind: "done" } } };
      },
    },
  });
  return {
    id,
    erase: () => job.outside({ service: one.service, team: id, clock }, { jobId: "test", kind: DELETE_JOB, attempts: 1, data: bot }),
    remove: () => admin.call<{ refused?: unknown }>("machine_remove", { machineId, force: true }),
    async check() {
      for (const table of ["projects", "workstreams", "tasks", "chat_projects", "chat_messages"]) {
        expect(await db.admin.unsafe(`select machine_id, project_id from ${table} where team_id = $1`, [id])).toEqual([{ machine_id: "hosted", project_id: "kept" }]);
      }
      expect(await db.admin`select 1 from events where team_id = ${id} and type = 'project.erased'`).toHaveLength(1);
      for (const table of ["machines", "project_erases", "time_project_hours"]) {
        expect(await db.admin.unsafe(`select 1 from ${table} where team_id = $1`, [id])).toHaveLength(0);
      }
    },
  };
}

const blockedBy = (pid: number, what: string) => until(async () => (await db.admin<{ pid: number }[]>`
  select pid from pg_stat_activity where datname = current_database() and ${pid} = any(pg_blocking_pids(pid))`)[0], what);

for (const [name, table] of [["tasks", "time_project_hours"], ["chat", "chat_messages"]] as const) {
  test(`removing a computer waits for the bot erase before moving its ${name}`, async () => {
    const { id, erase, remove, check } = await setup(name);
    const jobs = await db.admin.begin(async (tx) => {
      // Hold the erase after it locks tasks. At the hour the old move took chat_messages
      // and waited for tasks. At the message it took chat_projects and queued behind the
      // erase for the message. Release only once Postgres sees both waits.
      const [gate] = await tx.unsafe<{ pid: number }[]>(
        `select pg_backend_pid() as pid from ${table} where team_id = $1 and project_id = 'gone' for update`, [id],
      );
      const deleting = erase();
      const writer = await blockedBy(gate!.pid, `erase waiting on ${table}`);
      const moving = remove();
      await blockedBy(writer.pid, "machine removal waiting on the erase");
      return { deleting, moving };
    });
    const [, result] = await Promise.all([jobs.deleting, jobs.moving]);
    expect(result.refused).toBeUndefined();
    await check();
  });
}

test("removal can finish while the computer still owes the delete job an answer", () => delayedReply(false));
test("loop finishes before removal and delete reply", () => delayedReply(true));

async function delayedReply(loopFirst: boolean) {
  const sent = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const { id, erase, remove, check } = await setup(loopFirst ? "loop" : "moving", () => {
    sent.resolve();
    return reply.promise;
  });
  const deleting = erase();
  await sent.promise;
  try {
    if (loopFirst) {
      await whole(one.service.db, id, (tx) => projectForget(tx, { machineId: "devbox", projectId: "gone" }));
      expect(await finishPending((work) => whole(one.service.db, id, work), STAND_INS.erasing)).toBe(1);
    }
    expect((await remove()).refused).toBeUndefined();
  } finally {
    reply.resolve();
    await deleting;
  }
  await check();
}
