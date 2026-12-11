// The workspace's timings (shared/timing.ts): each call an app makes is timed under its request id, and each section an
// app reports from open until its data showed. The slow ones are kept with what they waited on and logged, the rest only
// counted. Kept in memory: a restart starts again. Read with timings_get, in the app's Usage & billing or over MCP.
import type { SlowTiming } from "../../shared/contracts.ts";
import { Ledger, SLOW_MS, Trace, inTrace, waitsLine } from "../../shared/timing.ts";
import type { Hub } from "../api/hub.ts";
import { isoMs } from "../store/time.ts";

export const timings = (hub: Hub) => hub.area("timings", (h) => new Ledger(isoMs(h.clock.now())));

/**
 * Runs one app call timed under `rid`. A slow one is kept, and logged with what it waited on. Its timing never changes
 * what the call answers: a timing that fails is only warned about.
 */
export async function timedCall<T>(hub: Hub, rid: string, tool: string, fn: () => Promise<T>): Promise<T> {
  const trace = new Trace(rid, tool);
  try {
    return await inTrace(trace, fn);
  } finally {
    try {
      const end = trace.now();
      const at = isoMs(hub.clock.now());
      // Slow or not by the whole milliseconds kept, as the ledger keeps it: 299.6 ms is kept as 300, with its breakdown.
      const ms = Math.round(end - trace.start);
      const t: SlowTiming = ms < SLOW_MS ? { what: "call", name: tool, at, ms, rid } : { what: "call", name: tool, at, rid, ...trace.breakdown(end) };
      if (timings(hub).add(t)) console.info(`slow call ${JSON.stringify({ rid, tool, ms: t.ms, waits: waitsLine(t.waits ?? { other: t.ms }, t.steps) })}`);
    } catch (error) {
      console.warn(`timings: ${tool}'s call ${rid} wasn't timed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
