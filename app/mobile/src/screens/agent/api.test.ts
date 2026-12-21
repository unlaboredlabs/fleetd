import { describe, expect, it } from "vitest";
import { invalidateAgentCache, peekEndedAgent, readAgentBundle } from "./api";

describe("readAgentBundle", () => {
  const p = { machineId: "devbox", projectId: "shop" };

  it("fires agents_list, task_get and browser_sessions in parallel and caches ended agents", async () => {
    const started: string[] = [];
    let calls = 0;
    const hub = {
      call: async (tool: string) => {
        calls++;
        started.push(tool);
        if (tool === "agents_list") return { ok: true, output: { agents: [{ laneId: "l1", taskId: "T1", status: "done" }] } };
        if (tool === "task_get") {
          return {
            ok: true,
            output: { task: { taskId: "T1", state: "done", startedAt: "2026-12-20T00:00:00Z", endedAt: "2026-12-20T00:05:00Z", threadRef: { machineId: "devbox", threadId: "thr-1" } } },
          };
        }
        if (tool === "browser_sessions") return { ok: true, output: { sessions: [] } };
        if (tool === "agent_work") return { ok: true, output: { steps: [{ id: "s1", kind: "tool", tool: "read_file" }] } };
        return { ok: false, error: { code: "unknown", message: tool } };
      },
    };

    const first = await readAgentBundle(hub as never, p, "l1", "T1");
    expect(first.ok).toBe(true);
    // All three wave-1 calls fire before agent_work.
    expect(started.slice(0, 3)).toEqual(["agents_list", "browser_sessions", "task_get"]);
    expect(started[3]).toBe("agent_work");
    expect(calls).toBe(4);
    expect(peekEndedAgent(hub as never, p, "l1", "T1")?.steps.list).toHaveLength(1);

    // Reopening the ended agent uses 0 RPCs.
    const second = await readAgentBundle(hub as never, p, "l1", "T1");
    expect(second.ok).toBe(true);
    expect(calls).toBe(4);

    // Invalidating clears the cache and forces a fresh read.
    invalidateAgentCache(hub as never, p, "l1", "T1");
    expect(peekEndedAgent(hub as never, p, "l1", "T1")).toBeUndefined();
  });
});
