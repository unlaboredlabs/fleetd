// The turn a new bot's lead says hello in (intro.ts), until a person writes: the first message that comes while that
// turn runs and has said nothing yet stops it, so the lead starts on the request instead of asking what the bot is for.
// Its start text tells it to skip the hello then. In memory: a hub that restarted lets the hello finish.
import type { ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";

const hellos = (hub: Hub) => hub.area("hello_turns", () => new Map<string, string>());
const botKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** The lead's thread `threadId` was started to say hello. */
export function saysHello(hub: Hub, r: ProjectRef, threadId: string): void {
  hellos(hub).set(botKey(r), threadId);
}

/** Whether a person's message to thread `threadId` comes before its hello was said; true once. */
export function beforeHello(hub: Hub, r: ProjectRef, threadId: string): boolean {
  const turns = hellos(hub);
  if (turns.get(botKey(r)) !== threadId) return false;
  turns.delete(botKey(r));
  return !chat(hub).leadWrote(r);
}
