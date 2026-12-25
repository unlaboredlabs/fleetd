// The line under a chat's name in its header, as a chat app's "online": the link's word while it isn't live, then
// what the lead does, then whether it stopped or waits on you, then whether its machine is offline, then its agents at
// work, else where the bot runs. Pure, so each case is unit-tested.

import { WAITS_FOR_COMPUTER, type LeadStart } from "./desktop";

export interface ChatStatusIn {
  /** The link's state in the header's words (link.ts linkStatus): busy while it dials. */
  readonly link: { readonly busy: boolean } | undefined;
  /** "Connecting…", "Updating…" while it dials (hubWord.ts); undefined: nothing for a restart's first seconds. */
  readonly linkWord: string | undefined;
  /** The chat state's leadWorking. */
  readonly working: boolean;
  /** Where the lead's start stands (leadStart): the header says what the thread does. */
  readonly start?: LeadStart | undefined;
  /** The bot's machine is offline: the lead's "working" is stale until it is back, and a message can't start it. */
  readonly machineOffline: boolean;
  /** The team has no machine of its own (machines.ts oursOnly): what is offline is fleetd's computers. */
  readonly ours?: boolean;
  readonly waitsOnMe: boolean;
  /** Its agents at work, said while its lead isn't. */
  readonly agents?: number | undefined;
  /** It stopped until a person acts on its model's account. */
  readonly stopped?: boolean;
  /** "on devbox": where the bot runs. */
  readonly quiet: string | undefined;
}

/** The line, and whether the header shows the lead at work (its spinner). */
export const chatStatus = (i: ChatStatusIn): { readonly text: string | undefined; readonly busy: boolean } => {
  if (i.link?.busy === true) return { text: i.linkWord ?? i.quiet, busy: false };
  if (i.link !== undefined) return { text: "Offline", busy: false };
  // No eligible machine is online: never "Working…" beside a bot waiting for a machine.
  const offline = i.ours === true ? "Computers offline" : "No machine online";
  if (i.stopped === true && !i.working) return { text: "Stopped", busy: false };
  if (i.working && i.machineOffline) return { text: offline, busy: false };
  if (i.start === "waiting") return { text: WAITS_FOR_COMPUTER, busy: false };
  if (i.start === "failed") return { text: "Couldn’t start", busy: false };
  if (i.working) return { text: i.start === "starting" ? "Starting…" : "Working…", busy: true };
  if (i.waitsOnMe || i.machineOffline) return { text: i.waitsOnMe ? "Waiting for you" : offline, busy: false };
  const agents = i.agents ?? 0;
  return { text: i.quiet ?? (agents === 0 ? undefined : agents === 1 ? "1 agent working" : `${String(agents)} agents working`), busy: false };
};
