import { expect, test } from "bun:test";
import { callerOf } from "../../src/keys/index.ts";
import { SOURCES, statusRows } from "../../src/status/rows.ts";
import { database, instance, key, project, team } from "../harness.ts";

test("the live status read matches separate task and thread reads for every live state and recent results", async () => {
  const db = await database();
  const clock = { now: () => Date.UTC(2031, 4, 6) };
  const server = await instance(db, "one", { clock });
  try {
    const id = await team(db, "work");
    const { projectRef, workstreamId } = await project(db, id, "m1", "active");
    await project(db, id, "m1", "empty");
    await project(db, id, "m2", "hidden");
    const reader = await key(db, id, "reader", { role: "read", machines: ["m1"] });
    await server.service.db.transaction(id, async (tx) => {
      const caller = await callerOf(tx, reader, clock.now());
      if (!caller) throw new Error("missing reader");
      for (const [index, state] of ["running", "queued", "idle", "done"].entries()) {
        const createdAt = new Date(clock.now() - index * 1000).toISOString();
        const endedAt = state === "done" ? createdAt : null;
        const data = { taskId: `T${index + 1}`, projectRef, workstreamId, title: state, state, createdAt, ...(endedAt ? { endedAt } : {}) };
        await tx`insert into tasks (machine_id, project_id, workstream_id, state, ended_at, data)
          values ('m1', 'active', ${workstreamId}, ${state}, ${endedAt}, ${data}::jsonb)`;
      }
      const rows = await statusRows(server.service, tx, caller, clock);
      const separate = await statusRows(server.service, tx, caller, clock, { ...SOURCES, tasks: (...args) => SOURCES.tasks(...args) });
      expect(rows).toEqual(separate);
      expect(rows).toHaveLength(2);
      expect(rows.flatMap((row) => row.items.map((item) => item.taskId)).sort()).toEqual(["T1", "T2", "T3", "T4"]);
    });
  } finally {
    await server.stop();
    await db.drop();
  }
});

test("a bot's cached changes follow edits, deletions and older PRs newly named by tasks", async () => {
  const db = await database();
  const clock = { now: () => Date.UTC(2031, 4, 6) };
  const server = await instance(db, "one", { clock });
  try {
    const id = await team(db, "pages");
    const { projectRef, workstreamId } = await project(db, id, "devbox", "one");
    const reader = await key(db, id, "reader", { role: "read" });
    const read = () => server.service.db.transaction(id, async (tx) => {
      const caller = await callerOf(tx, reader, clock.now());
      if (!caller) throw new Error("missing reader");
      const [row] = await statusRows(server.service, tx, caller, clock);
      return row?.items.map((item) => item.pr?.number);
    });
    const at = new Date(clock.now()).toISOString();
    await server.service.db.transaction(id, async (tx) => {
      for (const n of [1, 2]) {
        const data = { projectRef, changeId: "X" + n, state: "merged", branch: "work", repo: "org/repo", prNumber: n, prUrl: "https://example.test/" + n, updatedAt: n === 1 ? at : "2030-01-01T00:00:00Z" };
        await tx`insert into changes (machine_id, project_id, n, repo, pr_number, state, train_order, data)
          values ('devbox', 'one', ${n}, 'org/repo', ${n}, 'merged', ${n}, ${data}::jsonb)`;
      }
    });
    expect(await read()).toEqual([1]);
    expect(await read()).toEqual([1]);
    await db.admin`update changes set pr_number = 3, data = data || '{"prNumber":3}' where team_id = ${id} and n = 1`;
    expect(await read()).toEqual([3]);
    const task = { projectRef, taskId: "T1", workstreamId, title: "Work", state: "done", createdAt: at, endedAt: at, result: { prUrl: "https://example.test/2" } };
    await db.admin`insert into tasks (team_id, n, machine_id, project_id, workstream_id, state, ended_at, data)
      values (${id}, 1, 'devbox', 'one', ${workstreamId}, 'done', ${at}, ${task}::jsonb)`;
    expect(await read()).toEqual([2, 3]);
    await db.admin`delete from changes where team_id = ${id} and n = 1`;
    expect(await read()).toEqual([2]);
  } finally {
    await server.stop();
    await db.drop();
  }
});
