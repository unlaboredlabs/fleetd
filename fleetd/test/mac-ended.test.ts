import { expect, test } from "bun:test";
import { existsSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tellEnded } from "../src/hub/mac_tool/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { ended, host } from "../src/node/mac_tool/index.ts";
import { ENDED_QUIET } from "../src/node/mac_tool/host.ts";
import type { NodeAction } from "../src/shared/node_link.ts";
import { testNode } from "./node_helpers.ts";
import { addMachine, testHub } from "./screens_helpers.ts";

test("the Mac keeps quiet folders through a Monitor and wait_ci, then cleans them when the waits are gone", async () => {
  const { hub, clock, link, done } = testHub();
  const mac = testNode();
  try {
    addMachine(hub, "devbox", { agentsMac: true });
    const root = host(mac.node).root;
    const createdAt = isoMs(clock.ms - 2 * ENDED_QUIET);
    const task = (threadId: string, state: "running" | "done" | "failed" | "cancelled" = "done") => {
      const { taskId } = TaskRecords.create(hub.db.conn, {
        taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: "W1", kind: "write", state,
        title: threadId, prompt: "", attempt: 1, createdAt, endedAt: createdAt, threadRef: { machineId: "runner", threadId },
      });
      const dir = join(root, taskId);
      mkdirSync(dir, { recursive: true });
      utimesSync(dir, 1, 1);
      return taskId;
    };
    const monitor = task("build");
    const ci = task("checks");
    const running = task("active", "running");
    const finished = [task("finished"), task("failed", "failed"), task("cancelled", "cancelled")];
    store(hub).threadUpsert({ thread: {
      machineId: "runner", projectId: "p1", threadId: "build", title: "Watching", status: "completed", headline: "", latestMessageTail: "",
      stale: false, asOf: createdAt, lastProgressAt: createdAt, watchingUntil: isoMs(clock.ms + 60_000),
    } });
    hub.db.conn.query("INSERT INTO ci_waits (task_id, url, created_ms) VALUES (?, ?, ?)").run(ci, "https://github.com/acme/app/pull/7", clock.ms);
    link.answer = async (_, frame) => ended(mac.node, frame as unknown as NodeAction);
    const kept = (taskId: string) => existsSync(join(root, taskId));
    await tellEnded(hub);
    expect([monitor, ci, running].filter(kept)).toEqual([monitor, ci, running]);
    expect(finished.filter(kept)).toEqual([]);
    clock.ms += 60_001;
    hub.db.conn.query("DELETE FROM ci_waits WHERE task_id = ?").run(ci);
    await tellEnded(hub);
    expect([monitor, ci, running].filter(kept)).toEqual([running]);
  } finally {
    mac.done();
    done();
  }
});

test("an older hub's unchecked list cannot end a quiet task on the Mac", async () => {
  const mac = testNode();
  try {
    const dir = join(host(mac.node).root, "T1");
    mkdirSync(dir, { recursive: true });
    utimesSync(dir, 1, 1);
    await ended(mac.node, { id: "legacy", action: "mac_ended", tasks: ["T1"] });
    expect(existsSync(dir)).toBe(true);
  } finally {
    mac.done();
  }
});
