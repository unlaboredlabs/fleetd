// Which bots an app socket's person sees, for what an area sends that socket later: a live lane, a screen's picture. The
// channel keeps the list, read anew when who is on a bot changes and with every check of its sockets, and hands each
// app message's handler `sees`, which answers from it at that moment.
import type { ProjectRef } from "fleetd/contracts";
import type { AppHandler } from "../area.ts";

export type Sees = (bot: ProjectRef) => boolean;
export type From = Parameters<AppHandler>[0] & { sees?: Sees; listed?: () => Promise<void> };

/** What `from`'s person sees; nothing for a socket that can't say. */
export const seesOf = (from: From): Sees => from.sees ?? (() => false);

/**
 * Resolves once the socket is registered and the list `from.sees` answers from is read, or it closed (one that can't
 * be registered is closed): a message sent right after signing in may come a moment before, when every bot is still a
 * no and the beat takes the socket for one that is gone.
 */
export const listed = async (from: From): Promise<void> => from.listed?.();
