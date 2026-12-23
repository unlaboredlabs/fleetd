// Which bots an app's list has: every one its key may read, archived ones too, newest activity first. Nothing its reader
// did decides it, so a bot is already there when something new comes. The snapshot's bots, their chat states and the
// phones' numbers all take these.
import type { AgentKeyInfo, ProjectSummary } from "../../shared/contracts.ts";
import { isHuman } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import { cap, LIMITS } from "../api/refusals.ts";
import { allows } from "../auth/index.ts";
import { chat } from "./index.ts";

/**
 * Those of `every` bot shown (`projectsShown`) in the list of whoever holds `key`. Past a person's limit, one with a card
 * still open stays, as the card has to be found. An agent reads its list as text, so it has only the newest.
 */
export function listedFor(hub: Hub, key: AgentKeyInfo, every: readonly ProjectSummary[]): { items: ProjectSummary[]; truncated?: true } {
  const mine = every.filter((bot) => allows(key, "read", bot.machineId));
  if (!isHuman(key)) return cap(mine, LIMITS.PROJECTS);
  const list = cap(mine, LIMITS.APP_PROJECTS);
  if (!list.truncated) return list;
  const older = mine.slice(LIMITS.APP_PROJECTS);
  const states = chat(hub).unseen(older);
  return { ...list, items: [...list.items, ...older.filter((_, i) => (states[i]?.openItems?.length ?? 0) > 0)] };
}
