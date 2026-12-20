import { newCallId } from "../shared/lead_once.ts";
import type { LeadCallFrame } from "./lead/channel.ts";

export async function dispatchMonitor(
  threadId: string, cwd: string, wake: string, text: string,
  send: (frame: LeadCallFrame) => Promise<{ result?: unknown; error?: unknown }>,
  retry?: () => boolean,
): Promise<boolean> {
  const frame = { id: newCallId(process.pid, crypto.randomUUID()), cwd, threadId, call: { op: "monitor_wake", wake, text, ...(retry ? { queued: true } : {}) } };
  for (;;) {
    try {
      const answer = await send(frame);
      if ((answer.result as { runId?: string } | undefined)?.runId === `${threadId}-monitor-${wake}`) return true;
      const code = (answer.error as { code?: string } | undefined)?.code;
      if (code === "forbidden" || code === "not_found" || code === "invalid") return false;
    } catch {}
    if (!retry?.()) return false;
    await Bun.sleep(1000);
    if (!retry()) return false;
  }
}
