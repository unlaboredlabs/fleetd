// Which bots an app's list has: the 50 newest its key may read, and every older one with a card still open, so a card
// that counts on the app's icon can always be found. The snapshot's bots, their chat states and the phones' numbers
// all take these.
import type { AgentKeyInfo, ProjectSummary } from "../../shared/contracts.ts";
import type { UnseenChat } from "../../../../app/desktop/src/shared/chatUnseen.ts";
import type { Hub } from "../api/hub.ts";
import { LIMITS } from "../api/refusals.ts";
import { allows } from "../auth/index.ts";
import { store } from "../store/hub_store.ts";
import { chat } from "./index.ts";

export type Listed = { bot: ProjectSummary; unseen: UnseenChat };

/** Every bot, newest activity first, with what its chat adds to an icon's number: `listedFor` picks one key's. */
export function everyBot(hub: Hub): Listed[] {
  const bots = store(hub).projectsShown();
  const unseen = chat(hub).unseen(bots);
  return bots.map((bot, i) => ({ bot, unseen: unseen[i]! }));
}

/** The ones in the list of whoever holds `key`. */
export function listedFor(key: AgentKeyInfo, every: readonly Listed[]): Listed[] {
  return every
    .filter(({ bot }) => allows(key, "read", bot.machineId))
    .filter(({ unseen }, i) => i < LIMITS.PROJECTS || (unseen.openItems?.length ?? 0) > 0);
}
