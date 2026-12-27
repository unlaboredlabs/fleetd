// How the usage layer sends a parked thread "continue": the hub's write queue (`queuePorts(hub).send` of the
// rendered `usage.continue` prompt, delivered once per clientMessageId). The queue reads the usage hold, so the usage
// layer doesn't import it: the tasks area puts the queue's send here as each instance is built (./continue.ts, the
// area's `start`), and until then the default refuses, loudly. Tests of the usage layer alone put a stand-in on
// their instances.
import { parseMs } from "fleetd/hub/store/time";
import type { ThreadKey } from "fleetd/hub/usage/state";
import { ToolError } from "fleetd/shared/errors";
import { perInstance, type Tx } from "../../area.ts";

export const continueId = (thread: ThreadKey, since: string) => `fleetd-usage:${thread.machineId}/${thread.threadId}:${parseMs(since) ?? 0}`;

export async function continueUndelivered(tx: Tx, thread: ThreadKey, since: string): Promise<boolean> {
  return (await tx`select 1 from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
    and type = 'write.expired' and data #>> '{data,clientRequestId}' = ${continueId(thread, since)}
    and data #>> '{data,reason}' in ('ttl', 'refused') limit 1`).length > 0;
}

/**
 * Queues "continue" for the thread, once per `clientMessageId`, inside the resume's transaction: the thread leaves
 * the parked set and its message is queued in one commit. Throws when it isn't queued.
 */
export type SendContinue = (tx: Tx, team: string, thread: ThreadKey, clientMessageId: string, taskId?: string) => Promise<void | "task">;

const refuse: SendContinue = async (_tx, _team, thread) => {
  throw new ToolError("failed", `No "continue" was sent to ${thread.machineId}/${thread.threadId}: this instance has no write queue to send it.`);
};

export const continues = perInstance((_service): { send: SendContinue } => ({ send: refuse }));
