// The offline write queue, as the tasks area serves it: its jobs and its loop, for src/tasks/area.ts to
// spread, and what other areas call (./queue.ts): `send`, `hasSteer`, `withdrawSteer`, `usageHold`, `machineBack`, and
// the hooks they set (`onSteer`, `onChat`).
import type { AnyJob } from "../../area.ts";
import { EXPIRY_JOB, expiryJob, FLUSH_JOB, flushJob } from "./queue.ts";

export { chatRequestId, handedOver, hasSteer, machineBack, onChat, onSteer, onStopped, REDELIVERY, retireStoppedWakes, send, type SendOpts, type SendResult, usageHold, withdrawSteer, withdrawUnsent, withdrawUsage, WriteError } from "./queue.ts";

export const QUEUE: {
  readonly jobs: Readonly<Record<string, AnyJob>>;
  readonly loops: readonly string[];
} = {
  jobs: { [FLUSH_JOB]: flushJob, [EXPIRY_JOB]: expiryJob },
  loops: ["queue"],
};
