import type { ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { leads } from "../leads/index.ts";

/**
 * The messages each project's lead was asked to answer (chat/unanswered.ts), by project: each id, and whether its ask is
 * `deferred`. A deferred one wasn't asked yet: its queued ask was dropped because a turn was already running when it
 * flushed, or the turn it came into ended while the lead's next turn already ran. If that next turn also leaves it open,
 * it's asked once (even though it predates the earlier turn's end). In memory: a restart between the ask and its turn's
 * end leaves that turn as it ends, and asks nothing again, since the message is then older than the thread's last end.
 */
export type Asked = Map<string, boolean>;
export const asked = (hub: Hub) => hub.area("chat_unanswered", () => new Map<string, Asked>());
export const askedKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** The lead wake trigger that asks for unanswered messages. */
export const isAsk = (t: { kind: string; line?: string }) => t.kind === "line" && t.line === "unanswered";

/**
 * Whether the person's message `messageId` waits for an ask the lead hasn't had yet: deferred, or in an ask still
 * debouncing (its wake hasn't flushed).
 */
export function askWaits(hub: Hub, r: ProjectRef, messageId: string): boolean {
  const state = asked(hub).get(askedKey(r))?.get(messageId);
  return state === true || (state === false && leads(hub).wakes.pending(r, isAsk));
}
