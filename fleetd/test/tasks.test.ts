// Task rows and the tasks tools (crates/fleetd/src/hub/tasks/records.rs's tests, tasks/tools.rs).
import { expect, test } from "bun:test";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import type { ProjectRef, Task, TaskState } from "../src/shared/contracts.ts";
import { key, kit } from "./work-kit.ts";

const P1: ProjectRef = { machineId: "lab-a", projectId: "p1" };

function create(k: ReturnType<typeof kit>, projectId: string, workstreamId: string, state: TaskState, extra: Partial<Task> = {}): Task {
  return TaskRecords.create(k.hub.db.conn, {
    taskId: "T1",
    projectRef: { machineId: "lab-a", projectId },
    workstreamId,
    title: "do it",
    prompt: "do it",
    kind: "read",
    state,
    attempt: 1,
    createdAt: "2026-11-03T10:00:00.000Z",
    ...extra,
  } as Task);
}

test("tasks_list and task_get keep to what the key may read", async () => {
  const k = kit();
  create(k, "p1", "W1", "running", { threadRef: { machineId: "lab-a", threadId: "s1" } } as Partial<Task>);
  create(k, "p2", "W2", "queued", { queuedReason: "waiting for a slot" } as Partial<Task>);
  const listed = await k.ok(key("read"), "tasks_list", {});
  expect(listed.tasks.map((t: Task) => t.taskId)).toEqual(["T2", "T1"]);
  expect(listed.next).toBe("Call task_get for one task's result, or thread_tail on its threadRef for its transcript.");
  const one = await k.ok(key("read"), "tasks_list", { projectRef: P1, limit: 1 });
  expect(one.tasks.length).toBe(1);
  expect((await k.ok(key("read"), "tasks_list", { projectRef: { machineId: "lab-a", projectId: "p2" }, limit: 1 })).truncated).toBeUndefined();
  expect((await k.ok(key("read", { machines: ["laptop"] }), "tasks_list", {})).tasks).toEqual([]);
  expect(await k.refused(key("read", { machines: ["laptop"] }), "tasks_list", { projectRef: P1 })).toBe("forbidden");
  expect((await k.ok(key("read"), "task_get", { taskId: "T1" })).next).toBe("Read its transcript with thread_tail (machineId lab-a, threadId s1).");
  expect((await k.ok(key("read"), "task_get", { taskId: "T2" })).next).toBe("T2 has not started: waiting for a slot.");
  expect(await k.refused(key("read"), "task_get", { taskId: "T9" })).toBe("not_found");
  expect(await k.refused(key("read", { machines: ["laptop"] }), "task_get", { taskId: "T1" })).toBe("not_found");
});
