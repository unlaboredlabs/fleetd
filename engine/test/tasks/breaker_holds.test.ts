// What a dead agent that waits on its machine's pause is told (src/tasks/breaker_holds.ts).
import { expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { QUIET_MS } from "fleetd/hub/tasks/breaker";
import type { Tx } from "../../src/area.ts";
import { heldBack } from "../../src/tasks/breaker_holds.ts";

test("a held agent's reason says how many died there, or no number when who opened the pause isn't known", async () => {
  const at = Date.UTC(2026, 0, 5, 9, 0);
  const until = new Date(at + QUIET_MS).toISOString().slice(11, 16);
  const reason = (opened_by: string[]) => {
    const tx = (async () => [{ open_since_ms: String(at), last_death_ms: String(at), opened_by }]) as unknown as Tx;
    return heldBack(tx, { now: () => at } as Parameters<typeof heldBack>[1], { taskId: "T4", threadRef: { machineId: "devbox", threadId: "t" } } as Task);
  };
  expect(await reason(["T1", "T2", "T3"])).toBe(`recovering: automatic recovery is paused on devbox after 3 agents died there; resumes after ${until} UTC`);
  expect(await reason([])).toBe(`recovering: automatic recovery is paused on devbox after agents died there; resumes after ${until} UTC`);
});
