// Which bots an app's list has: every one its key may read, archived ones too, newest activity first. Nothing in a chat,
// and nothing its reader did, decides it, so a bot is already there when something new comes. The snapshot's bots, their
// chat states and the phones' numbers all take these.
import type { AgentKeyInfo, ProjectSummary } from "../../shared/contracts.ts";
import { isHuman } from "../api/grants.ts";
import { cap, LIMITS } from "../api/refusals.ts";
import { allows } from "../auth/index.ts";

/** Those of `every` bot shown (`projectsShown`) in the list of whoever holds `key`. An agent reads its list as text, so it has only the newest. */
export const listedFor = (key: AgentKeyInfo, every: readonly ProjectSummary[]) =>
  cap(every.filter((bot) => allows(key, "read", bot.machineId)), isHuman(key) ? LIMITS.APP_PROJECTS : LIMITS.PROJECTS);
