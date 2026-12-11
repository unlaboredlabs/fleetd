// The workspace's timings (shared/timing.ts): each call an app makes is timed under its request id, and each section an
// app reports from open until its data showed. The slow ones are kept with what they waited on and logged, the rest only
// counted. Kept in memory: a restart starts again. Read with timings_get, in the app's Usage & billing or over MCP.
import type { SlowTiming } from "../../shared/contracts.ts";
import { Ledger, SLOW_MS, Trace, inTrace, waitsLine } from "../../shared/timing.ts";
import type { Hub } from "../api/hub.ts";
import { isoMs } from "../store/time.ts";

export const timings = (hub: Hub) => hub.area("timings", (h) => new Ledger(isoMs(h.clock.now())));

/** Runs one app call timed under `rid`. A slow one is kept, and logged with what it waited on. */
export async function timedCall<T>(hub: Hub, rid: string, tool: string, fn: () => Promise<T>): Promise<T> {
  const trace = new Trace(rid, tool);
  try {
    return await inTrace(trace, fn);
  } finally {
    const end = trace.now();
    const at = isoMs(hub.clock.now());
    const t: SlowTiming =
      end - trace.start < SLOW_MS ? { what: "call", name: tool, at, ms: Math.round(end - trace.start), rid } : { what: "call", name: tool, at, rid, ...trace.breakdown(end) };
    if (timings(hub).add(t)) console.info(`slow call ${JSON.stringify({ rid, tool, ms: t.ms, waits: waitsLine(t.waits!, t.steps) })}`);
  }
}
