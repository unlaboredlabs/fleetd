// A lead's last run end (src/chat/messages.ts `leadRunEnd`, behind Status's idle times and the chat's `leadIdleAt`)
// walks only the newest events of the lead's own thread, under row security as the service reads it: the thread's
// machine is a condition of `events_by_thread_id`, scanned backward with no sort. As a coalesce it would stay a filter,
// and every run end of every lead thread would be read and sorted on each Status read.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { leadIdleAt, leadRunEnd } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, type TestDb, team, stopCluster } from "../harness.ts";

let db: TestDb;
let one: Instance;
let a: string;
const NOW = Date.UTC(2031, 4, 1);

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock: { now: () => NOW } });
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    // p1's lead runs on its own machine; p2's moved to fleetd's computers, so its thread lives on `hosted`.
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox', 'p1', 'lead-1', '', 1)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, thread_machine) values ('devbox', 'p2', 'lead-2', '', 1, 'hosted')`;
    const end = (at: number, type: string, machine: string, threadId: string) =>
      tx`insert into events (created_ms, type, machine_id, data) values (${at}, ${type}, ${machine}, ${{ type, threadId }}::jsonb)`;
    for (let n = 0; n < 40; n++) await end(NOW - 100_000 + n, "thread.completed", "devbox", "lead-1");
    await end(NOW - 5_000, "thread.failed", "devbox", "lead-1");
    await end(NOW - 4_000, "thread.started", "devbox", "lead-1");
    await end(NOW - 3_000, "thread.completed", "hosted", "lead-1"); // another machine's thread of the same id
    await end(NOW - 9_000, "thread.completed", "devbox", "lead-2"); // the moved lead's old machine
    await end(NOW - 7_000, "thread.interrupted", "hosted", "lead-2");
  });
});

afterAll(() => stopCluster(db, one));

test("a lead's last run end is its own thread's newest end event, on the thread's machine", async () => {
  const at = (projectId: string) => one.service.db.transaction(a, (tx) => leadIdleAt(tx, { machineId: "devbox", projectId }));
  expect(await at("p1")).toBe(new Date(NOW - 5_000).toISOString());
  expect(await at("p2")).toBe(new Date(NOW - 7_000).toISOString());
});

test("under row security it walks the thread's index backward by machine and thread, with no sort", async () => {
  const plan = await one.service.db.transaction(a, async (tx) => {
    await tx`set local enable_seqscan = off`;
    const rows = await tx<{ "QUERY PLAN": string }[]>`explain (costs off) select ${leadRunEnd(tx)} as created_ms from leads l`;
    return rows.map((row) => row["QUERY PLAN"]).join("\n");
  });
  expect(plan).toContain("Index Scan Backward using events_by_thread_id");
  expect(plan).toMatch(/Index Cond: \(\(team_id = l\.team_id\) AND \(machine_id = CASE/);
  expect(plan).not.toContain("Sort");
});
