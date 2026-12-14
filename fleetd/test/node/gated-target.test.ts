import { expect, test } from "bun:test";
import { mkdirSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { taskCommand, type TaskFrame } from "../../src/node/gated/target.ts";
import { refusedOnMac } from "../../src/node/link/tool_only.ts";
import type { SessionRow } from "../../src/node/sessions/store.ts";
import type { GatedRun } from "../../src/node/wire.ts";
import { tempHome } from "../helpers.ts";

test("linked execution rechecks the worker, order and physical folder, without accepting variables", async () => {
  const home = tempHome();
  try {
    const root = realpathSync(home.dir);
    const cwd = join(root, "agent");
    mkdirSync(cwd);
    const node = { machineId: "devbox", roots: [root], fingerprint: "computer", hubId: "workspace" };
    const row = {
      summary: { status: "running", sessionId: "thread", projectId: "checkout", worktreePath: cwd },
      local: { role: "worker", orderId: "W1", workspaceRoot: root, cwd, started: true, baseRef: "main", branch: "writer" },
    } as SessionRow;
    const store = { session: () => row, project: () => ({ workspaceRoot: root }) };
    const ran: GatedRun[] = [];
    const execute = async (command: GatedRun) => {
      ran.push(command);
      return { id: command.id, exitCode: 0, outputTail: "", timedOut: false };
    };
    const probe = { t: "gated_task_target", machineId: node.machineId, id: "1", projectId: "checkout", orderId: "W1", threadId: "thread" } as const;
    const send = (frame: TaskFrame) => taskCommand(frame, node, store, execute);
    const result = await send(probe);
    expect(result.cwd).toBe(cwd);
    expect(ran).toHaveLength(0);
    const spec = { id: "2", requestId: "Q2", cwd, argv: ["echo", "example"], timeoutSec: 60 };
    const run = { ...probe, ...spec, t: "gated_task_run", binding: result.binding! } as const;
    expect(refusedOnMac(probe)).toHaveProperty("error");
    expect(refusedOnMac(run)).toHaveProperty("error");
    expect((await taskCommand(run, node, undefined, execute)).error).toBeDefined();
    expect((await send(run)).exitCode).toBe(0);
    expect(ran).toEqual([spec]);
    for (const wrong of [{ machineId: "other" }, { orderId: "W2" }, { projectId: "other" }, { threadId: "old" },
      { cwd: root }, { binding: "changed" }, { secretEnv: [] }]) expect((await send({ ...run, ...wrong })).error).toBeDefined();
    for (const change of [{ hubId: "other" }, { fingerprint: "other" }]) {
      expect((await taskCommand(run, { ...node, ...change }, store, execute)).error).toBeDefined();
    }
    row.summary.status = "idle";
    expect((await send(probe)).error).toBeDefined();
    expect((await send(run)).error).toBeDefined();
    row.summary.latestRun = { id: "last", ordinal: 1, status: "completed" };
    expect(await send(probe)).toEqual(result);
    expect((await send(run)).exitCode).toBe(0);
    row.local.superseded = true;
    expect((await send(run)).error).toBeDefined();
    delete row.local.superseded;
    row.summary.status = "running";
    row.local.hosted = "hosted";
    expect((await send(run)).error).toBeDefined();
    delete row.local.hosted;
    renameSync(cwd, join(root, "old"));
    expect((await send(run)).error).toBeDefined();
    mkdirSync(cwd);
    expect((await send(run)).error).toBeDefined();
    renameSync(cwd, join(root, "new"));
    symlinkSync(root, cwd);
    expect((await send(probe)).error).toBeDefined();
    expect((await send(run)).error).toBeDefined();
    expect(ran).toHaveLength(2);
  } finally {
    home.done();
  }
});
