// Which bots an app's list has: the 50 newest its key may read, and every older one with a card still open or a message
// its person hasn't seen, so what counts on the app's icon can always be found. The snapshot's bots, their chat states
// and the phones' numbers all take these.
import type { AgentKeyInfo, PersonId, ProjectRef, ProjectSummary } from "../../shared/contracts.ts";
import { countsOnIcon, type UnseenChat } from "../../../../app/desktop/src/shared/chatUnseen.ts";
import type { Hub } from "../api/hub.ts";
import { LIMITS } from "../api/refusals.ts";
import { allows } from "../auth/index.ts";
import { readsOf } from "../chat_reads/store.ts";
import { HIDDEN_SECTION } from "../chat_sections/rules.ts";
import { sectionsOf } from "../chat_sections/store.ts";
import { store } from "../store/hub_store.ts";
import { chat } from "./index.ts";

export type Listed = { bot: ProjectSummary; unseen: UnseenChat };

/** Every bot, newest activity first, with what its chat adds to an icon's number: `listedFor` picks one key's. */
export function everyBot(hub: Hub): Listed[] {
  const bots = store(hub).projectsShown();
  const unseen = chat(hub).unseen(bots);
  return bots.map((bot, i) => ({ bot, unseen: unseen[i]! }));
}

/** How far a person has read each chat, and the chats they hid, by `chatId`. */
export type Own = { seen: ReadonlyMap<string, number>; hidden: ReadonlySet<string> };

export const chatId = (r: ProjectRef): string => `${r.machineId}/${r.projectId}`;

/** `person`'s; nothing for a key with no person. */
export function ownOf(hub: Hub, person: PersonId | undefined): Own {
  if (person === undefined) return { seen: new Map(), hidden: new Set() };
  return {
    seen: new Map(readsOf(hub.db.conn, person).map((r) => [chatId(r.projectRef), r.seq])),
    hidden: new Set(sectionsOf(hub.db.conn, person).flatMap((s) => (s.id === HIDDEN_SECTION ? s.chats.map(chatId) : []))),
  };
}

/** The ones in the list of whoever holds `key`, whose marks are `own`. */
export function listedFor(key: AgentKeyInfo, every: readonly Listed[], own: Own): Listed[] {
  return every
    .filter(({ bot }) => allows(key, "read", bot.machineId))
    .filter(({ bot, unseen }, i) => {
      const id = chatId(bot);
      // With no `me`, a card for anyone keeps its bot in the list.
      return i < LIMITS.PROJECTS || countsOnIcon(unseen, { seen: own.seen.get(id), quiet: bot.archivedAt !== undefined || own.hidden.has(id) });
    });
}
