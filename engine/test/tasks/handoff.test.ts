import { expect, spyOn, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { hostedHandoff } from "../../src/plugs/tasks.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { HANDOFF, handoffJob } from "../../src/tasks/handoff.ts";
import { database, instance, project, team } from "../harness.ts";

test("a hosted writer can get its checkout details on restart and still gets the branch's PR", async () => {
  const db = await database();
  const app = await instance(db, "cloud");
  try {
    const id = await team(db, "handoff");
    const order = await project(db, id, "devbox", "shop");
    const at = new Date().toISOString();
    const task: Task = {
      ...order, taskId: "T1", kind: "write", state: "queued", title: "Ship", prompt: "Ship", branch: "feature", attempt: 2, createdAt: at,
      threadRef: { machineId: RUNNER_ID, threadId: "old" }, worktreePath: "/old",
      recovery: { count: 1, streak: 1, max: 3, mode: "fresh", nextAt: at, lastCause: "context_full", lastCauseText: "full" },
    };
    await db.admin`insert into tasks (team_id, n, machine_id, project_id, workstream_id, state, thread_id, data)
      values (${id}, 1, 'devbox', 'shop', ${order.workstreamId}, 'queued', 'old', ${task}::jsonb)`;
    const { service } = app;
    const executor = executors(service);
    using calls = spyOn(executor, "call").mockRejectedValue(new Error("offline"));
    using actions = spyOn(executor.views, "actions").mockResolvedValue([]);
    const pr = "https://github.com/acme/shop/pull/42";
    const job = handoffJob({ actionTexts: async () => [], origin: async () => "https://github.com/acme/shop.git", branchPr: async () => pr, enqueue: async () => undefined });
    hostedHandoff.fill((from) => ({ workspace: `after ${from}`, commits: "abc Ship", uncommitted: "M file" }));
    await job.outside({ service, team: id, clock: service.clock }, { kind: HANDOFF, jobId: "1", attempts: 0, data: { task: "T1", attempt: 2 } });
    const [row] = await db.admin`select handoff ->> 'text' as text from tasks where team_id = ${id} and n = 1`;
    expect(row!.text).toContain("after old");
    expect(row!.text).toContain("abc Ship");
    expect(row!.text).toContain("M file");
    expect(row!.text).toContain(pr);
    expect(calls).not.toHaveBeenCalled();
  } finally {
    hostedHandoff.fill(() => undefined);
    await app.stop();
    await db.drop();
  }
});
