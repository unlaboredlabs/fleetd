// When an ended agent's storage may go (src/tasks/storage.ts `releasable`): only once nothing waits on it. The helper
// whose answer is on its way is the case its statement finds from the jobs: each kind of job here, against the join it
// was before.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { addJob, type Tx } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { HELPER_ANSWER } from "../../src/tasks/helper_answer.ts";
import { releasable } from "../../src/tasks/storage.ts";
import { type TestDb, startOne, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Machine, online, snapshot } from "./machine.ts";

const ENDED = "2031-05-06T07:00:00.000Z";
const EARLIER = "2031-05-06T06:00:00.000Z";
let db: TestDb;
let one: Instance;
let t: TestTeam;
let m: Machine;

const as = <T>(work: (tx: Tx) => Promise<T>) => one.service.db.transaction(t.id, work);
const ended = (tx: Tx, n: number, helperOf?: string) => {
  const data = { taskId: `T${n}`, kind: "read", state: "done", title: `task ${n}`, attempt: 1, endedAt: ENDED, projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", threadRef: { machineId: "devbox", threadId: `s${n}` }, ...(helperOf ? { helperOf } : {}) };
  return tx`insert into tasks (n, machine_id, project_id, workstream_id, state, ended_at, thread_id, data) values (${n}, 'devbox', 'p1', 'W1', 'done', ${ENDED}, ${`s${n}`}, ${data}::jsonb)`;
};

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
  t = await fresh(db, "kept", [one.httpPort], one);
  m = await online(t, 0, snapshot(1, []));
  // The service writes this itself, some time after the machine is online: the tests wait for it.
  await until(async () => (await db.admin`select 1 from machine_links where team_id = ${t.id} and live_link = link_id and caught_up is not null`).length > 0, "the machine caught up");
});
afterAll(async () => {
  m.node.close();
  await t.stop();
  await stopCluster(db, one);
});

/** Whether task `n`'s storage may go, by the statement and by the join it replaced, which must agree. */
async function free(tx: Tx, n: number): Promise<boolean> {
  const [link] = await tx<{ link_id: string }[]>`select link_id from machine_links where machine_id = 'devbox'`;
  const [row] = await tx<{ version: string }[]>`select xmin::text as version from tasks where n = ${n}`;
  const [waits] = await tx`select 1 from jobs j join tasks h on h.n = substring(j.data ->> 'task' from '^T([0-9]+)$')::bigint
    where j.kind = ${HELPER_ANSWER} and j.data ->> 'at' = h.ended_at and h.data ->> 'helperOf' = ${`T${n}`}`;
  const may = await releasable(tx, "devbox", Number(link!.link_id), { thread_id: `s${n}`, n: String(n), version: row!.version, previous: false }, new Date(NOW).toISOString());
  expect(may).toBe(!waits);
  return may;
}

test("an ended agent's storage stays while its helper's answer is on its way, and goes once nothing waits on it", async () => {
  await as(async (tx) => {
    await ended(tx, 1);
    await ended(tx, 2);
    await ended(tx, 3, "T1");
    await ended(tx, 12, "T2");
  });
  // Rolled back after, so no job runs.
  await expect(
    as(async (tx) => {
      expect(await free(tx, 1)).toBe(true);
      // Of an end before its helper's last one, of a task not there, of one with no number, of another's helper.
      await addJob(tx, HELPER_ANSWER, { task: "T3", at: EARLIER });
      await addJob(tx, HELPER_ANSWER, { task: "T99", at: ENDED });
      await addJob(tx, HELPER_ANSWER, { task: "Tx", at: ENDED });
      await addJob(tx, HELPER_ANSWER, { task: "T12", at: ENDED });
      expect(await free(tx, 1)).toBe(true);
      expect(await free(tx, 2)).toBe(false);
      await addJob(tx, HELPER_ANSWER, { task: "T3", at: ENDED });
      expect(await free(tx, 1)).toBe(false);
      throw new Error("back");
    }),
  ).rejects.toThrow("back");
});
