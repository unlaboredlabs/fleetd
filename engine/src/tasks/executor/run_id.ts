import type { ThreadRef } from "fleetd/contracts";
import { uuidFrom } from "fleetd/hub/executor/ids";

/** The run a send to the thread is: the same request names the same run, and the node takes a run it has once. */
export const sendRunId = (r: ThreadRef, clientRequestId: string) => uuidFrom(`send\n${r.machineId}\n${r.threadId}\n${clientRequestId}`);
