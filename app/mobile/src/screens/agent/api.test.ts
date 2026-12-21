import { describe, expect, it } from "vitest";
import { invalidateAgentCache, peekEndedAgent, readAgentBundle } from "./api";

describe("readAgentBundle", () => {
  const p = { machineId: "devbox", projectId: "shop" };

  it("fires agents_list, task_get and browser_sessions in parallel, paints ended cache, and revalidates if continued", async () => {
    const started: string[] = [];
    let calls = 0;
    let state: "done" | "running" = "done";
    const hub = {
      call: async (tool: string) => {
        calls++;
        started.push(tool);
        if (tool === "agents_list") return { ok: true, output: { agents: [{ laneId: "l1", taskId: "T1", status: state }] } };
        if (tool === "task_get") {
          return {
            ok: true,
            output: {
              task: {
                taskId: "T1",
                state,
                startedAt: "2026-12-20T00:00:00Z",
                ...(state === "done" ? { endedAt: "2026-12-20T00:05:00Z" } : {}),
                threadRef: { machineId: "devbox", threadId: "thr-1" },
              },
            },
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

    // If the ended agent is later continued under the same taskId, reopening must fetch the live state
    // and evict the stale ended snapshot rather than sticking on the completed view.
    state = "running";
    const reopened = await readAgentBundle(hub as never, p, "l1", "T1");
    expect(reopened.ok).toBe(true);
    if (reopened.ok) expect(reopened.value.task?.state).toBe("running");
    expect(calls).toBe(8);
    expect(peekEndedAgent(hub as never, p, "l1", "T1")).toBeUndefined();

    // When it finishes again, peekEndedAgent caches the snapshot and invalidateAgentCache clears it.
    state = "done";
    await readAgentBundle(hub as never, p, "l1", "T1");
    expect(peekEndedAgent(hub as never, p, "l1", "T1")?.task?.state).toBe("done");
    invalidateAgentCache(hub as never, p, "l1", "T1");
    expect(peekEndedAgent(hub as never, p, "l1", "T1")).toBeUndefined();
  });
});
