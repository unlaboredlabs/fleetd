import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubDb } from "../src/hub/store/db.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { slots } from "../src/hub/slots/index.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { GIB, P, tasksKit, until } from "./tasks-kit.ts";

describe("task machine moves", () => {
  test("TaskRecords.byThread finds a moved task by both its old and new machine threads", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleetd-move-db-"));
    try {
      const hdb = HubDb.open(dir);
      const db = hdb.conn;
      const created = TaskRecords.create(db, {
        taskId: "T0",
        projectRef: { machineId: "devbox", projectId: "p1" },
        workstreamId: "W1",
        title: "art",
        kind: "write",
        prompt: "do it",
        state: "running",
        attempt: 1,
        createdAt: "2026-12-11T13:00:00Z",
        threadRef: { machineId: "devbox", threadId: "old-1" },
      });
      TaskRecords.put(db, {
        task: {
          ...created,
          attempt: 2,
          previousThreads: [{ machineId: "devbox", threadId: "old-1" }],
          threadRef: { machineId: "runner", threadId: "new-2" },
        },
      });
      expect(TaskRecords.byThread(db, { machineId: "devbox", threadId: "old-1" })?.task.taskId).toBe(created.taskId);
      expect(TaskRecords.byThread(db, { machineId: "runner", threadId: "new-2" })?.task.taskId).toBe(created.taskId);
      hdb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("continuing an ended task after a machine move queues handoff and launches on the new machine", async () => {
    const k = tasksKit();
    try {
      void k.t.run();
      const task = await k.spawn("Art writer", "write");
      k.threadRow(task.threadRef!.threadId, "completed", "finished round 1");
      k.thread("thread.completed", task.threadRef!.threadId, { runId: "r1", endCause: "completed" });
      await until(() => k.t.get(task.taskId)?.state === "done");

      k.ports.connected.add("lab-b");
      slots(k.hub).observeMachine("lab-b", "lab-b", { cpus: 16, load1: 0.5, memTotalBytes: 32 * GIB });
      store(k.hub).checkoutUpsert(P, "lab-b", "p1-b", "/home/runner/shop", "", Date.now());
      k.hub.db.conn
        .query("INSERT INTO leads (machine_id, project_id, thread_id, thread_machine, started_at, last_wake_at, session_generation) VALUES (?, ?, ?, ?, ?, ?, 1)")
        .run(P.machineId, P.projectId, "lead-b", "lab-b", "2026-10-17T10:00:00Z", "2026-10-17T10:00:00Z");

      await k.t.message(k.lead, task.taskId, "keep going on lab-b");
      await until(() => k.ports.launches.some((l) => l.machineId === "lab-b"));
      await k.t.startsRecorded();

      const moved = k.t.get(task.taskId)!;
      expect(moved.state).toBe("running");
      expect(moved.threadRef?.machineId).toBe("lab-b");
      expect(k.ports.launches.map((l) => l.machineId)).toEqual(["lab-a", "lab-b"]);

      // When lab-a reconnects, stopStaleThreadsOn("lab-a") stops the old lab-a thread before subscribe can wake it.
      await k.t.stopStaleThreadsOn("lab-a");
      expect(k.ports.stops).toContainEqual({ machineId: "lab-a", threadId: task.threadRef!.threadId });
    } finally {
      k.hub.shutdown.abort();
    }
  });

  test("moving a task while its previous machine is still connected stops the old thread before launching on the new machine", async () => {
    const k = tasksKit();
    try {
      void k.t.run();
      const task = await k.spawn("Art writer", "write");
      const oldThread = task.threadRef!;
      k.threadRow(oldThread.threadId, "completed", "finished round 1");
      k.thread("thread.completed", oldThread.threadId, { runId: "r1", endCause: "completed" });
      await until(() => k.t.get(task.taskId)?.state === "done");

      // lab-a is STILL connected when the project checkout moves to lab-b.
      expect(k.ports.connected.has("lab-a")).toBe(true);
      k.ports.connected.add("lab-b");
      slots(k.hub).observeMachine("lab-b", "lab-b", { cpus: 16, load1: 0.5, memTotalBytes: 32 * GIB });
      store(k.hub).checkoutUpsert(P, "lab-b", "p1-b", "/home/runner/shop", "", Date.now());
      k.hub.db.conn
        .query("INSERT INTO leads (machine_id, project_id, thread_id, thread_machine, started_at, last_wake_at, session_generation) VALUES (?, ?, ?, ?, ?, ?, 1)")
        .run(P.machineId, P.projectId, "lead-b", "lab-b", "2026-10-17T10:00:00Z", "2026-10-17T10:00:00Z");

      const order: string[] = [];
      const origStop = k.ports.stop;
      k.ports.stop = async (thread) => {
        order.push(`stop:${thread.machineId}/${thread.threadId}`);
        return origStop(thread);
      };
      const origLaunch = k.ports.launch;
      k.ports.launch = async (machineId, request) => {
        order.push(`launch:${machineId}`);
        return origLaunch(machineId, request);
      };

      await k.t.message(k.lead, task.taskId, "keep going on lab-b");
      await until(() => k.ports.launches.some((l) => l.machineId === "lab-b"));
      await k.t.startsRecorded();

      expect(k.ports.stops).toContainEqual(oldThread);
      expect(order.slice(0, 2)).toEqual([`stop:lab-a/${oldThread.threadId}`, "launch:lab-b"]);
    } finally {
      k.hub.shutdown.abort();
    }
  });

  test("moving a task stops the old thread if its previous machine reconnects mid-launch", async () => {
    const k = tasksKit();
    try {
      void k.t.run();
      const task = await k.spawn("Art writer", "write");
      const oldThread = task.threadRef!;
      k.threadRow(oldThread.threadId, "completed", "finished round 1");
      k.thread("thread.completed", oldThread.threadId, { runId: "r1", endCause: "completed" });
      await until(() => k.t.get(task.taskId)?.state === "done");

      // lab-a is offline when the move begins, but reconnects mid-launch before recordStart runs.
      k.ports.connected.delete("lab-a");
      k.ports.connected.add("lab-b");
      slots(k.hub).observeMachine("lab-b", "lab-b", { cpus: 16, load1: 0.5, memTotalBytes: 32 * GIB });
      store(k.hub).checkoutUpsert(P, "lab-b", "p1-b", "/home/runner/shop", "", Date.now());
      k.hub.db.conn
        .query("INSERT INTO leads (machine_id, project_id, thread_id, thread_machine, started_at, last_wake_at, session_generation) VALUES (?, ?, ?, ?, ?, ?, 1)")
        .run(P.machineId, P.projectId, "lead-b", "lab-b", "2026-10-17T10:00:00Z", "2026-10-17T10:00:00Z");

      const origLaunch = k.ports.launch;
      k.ports.launch = async (machineId, request) => {
        if (machineId === "lab-b") k.ports.connected.add("lab-a");
        return origLaunch(machineId, request);
      };

      await k.t.message(k.lead, task.taskId, "keep going on lab-b");
      await until(() => k.ports.stops.some((s) => s.machineId === "lab-a" && s.threadId === oldThread.threadId));
      await k.t.startsRecorded();

      expect(k.ports.stops).toContainEqual(oldThread);
    } finally {
      k.hub.shutdown.abort();
    }
  });
});
