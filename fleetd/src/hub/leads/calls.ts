// The lead-side calls this area answers: `brief create`, which opens a
// workstream when given none, and `close`. The caller is already attributed to a project; every call acts only there.
import type { Brief } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { sendMonitor } from "../executor/sessions.ts";
import { leadCalls } from "../lead_calls/index.ts";
import { tasks } from "../tasks/index.ts";
import { requireOrderAccount } from "./order_account.ts";
import { briefSteps, proofOn } from "./steps.ts";
import { workstreams } from "./workstreams.ts";
import { bindChips } from "./chips.ts";
import { askedBy } from "./requested_by.ts";

/** Each open is a new workstream: a fresh key, never deduped. */
const requestId = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");

export function registerLeadCalls(hub: Hub): void {
  leadCalls(hub).register("monitor_wake", async (caller, call) => {
    const { threadId, via, agent } = caller;
    if (!threadId || !via) throw new ToolError("forbidden", "Only a session can wake itself.");
    const runId = `${threadId}-monitor-${call.wake}`;
    const thread = { machineId: via, threadId };
    if (agent.kind === "task" && call.queued === true) await tasks(hub).message(caller, agent.taskId, String(call.text), undefined, { thread, runId });
    else await sendMonitor(hub, thread, String(call.text), runId);
    return { runId };
  });
  leadCalls(hub).register("brief_create", (caller, call) => {
    const c = call as { workstreamId?: string; text?: string; brief?: Brief; asked?: string; recurred?: boolean; requestedBy?: string };
    if (!c.brief || !Array.isArray(c.brief.doneWhen)) throw new ToolError("invalid", "Invalid brief_create call: brief needs its doneWhen lines.");
    const ws = workstreams(hub);
    // With a workstream, `asked` is a project message folded into it; opening one, the message it is for.
    if (c.workstreamId === undefined) briefSteps(c.brief, proofOn(hub, caller.projectRef));
    if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only the lead can brief an order.", "Send your request from the signed-in app.");
    if (c.workstreamId !== undefined) {
      requireOrderAccount(hub, caller.projectRef, c.workstreamId);
      const chips = c.requestedBy === undefined ? undefined : askedBy(hub, caller.projectRef, c.requestedBy).message.chips;
      const result = ws.briefCreate(caller.projectRef, c.workstreamId, c.brief, c.asked, c.recurred === true);
      if (chips) bindChips(hub, c.workstreamId, chips);
      return result;
    }
    const { workstreamId } = ws.open(
      {
        projectRef: caller.projectRef,
        text: c.text ?? "",
        clientRequestId: requestId(),
        channel: "lead",
        by: caller.by,
        ...(c.requestedBy !== undefined ? { requestedBy: c.requestedBy } : {}),
      },
      c.asked,
    );
    return ws.briefCreate(caller.projectRef, workstreamId, c.brief);
  });
  leadCalls(hub).register("close", async (caller, call) => {
    const c = call as { workstreamId?: string; why?: string; recovered?: string; blocker?: string };
    if (typeof c.workstreamId !== "string" || typeof c.why !== "string" || !c.why) throw new ToolError("invalid", "Invalid close call: give workstreamId and why.");
    const proof = { ...(c.recovered ? { recovered: c.recovered } : {}), ...(c.blocker ? { blocker: c.blocker } : {}) };
    return workstreams(hub).close(caller.projectRef, c.workstreamId, c.why, caller.by, proof);
  });
}
