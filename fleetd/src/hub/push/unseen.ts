// The number on a phone's app icon by the apps' own rule for it (app/desktop/src/shared/chatUnseen.ts): the chats with
// a message its person hasn't seen on any of their devices, or a card still open for them. Each phone has its own, as
// what it muted or marked unread by hand is known to it alone and sent with its registration. A phone whose app is from
// before the read marks sends none of that, and keeps the number it had (index.ts `badge`).
import { countsOnIcon } from "../../../../app/desktop/src/shared/chatUnseen.ts";
import type { AgentKeyInfo, PersonId, ProjectRef, PushChats } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { allows } from "../auth/index.ts";
import { chat } from "../chat/index.ts";
import { readsOf } from "../chat_reads/store.ts";
import { HIDDEN_SECTION } from "../chat_sections/rules.ts";
import { sectionsOf } from "../chat_sections/store.ts";
import { store } from "../store/hub_store.ts";

/** Whose number, on which phone: `key` is what the phone may read with. */
export type IconFor = { person: PersonId; key: AgentKeyInfo; chats: PushChats };

const id = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** Each one's number, in their order. */
export function iconNumbers(hub: Hub, phones: readonly IconFor[]): number[] {
  if (phones.length === 0) return [];
  const bots = store(hub).projectsShown();
  const states = chat(hub).unseen(bots);
  const people = new Map<PersonId, { seen: Map<string, number>; hidden: Set<string> }>();
  for (const { person } of phones) {
    if (people.has(person)) continue;
    people.set(person, {
      seen: new Map(readsOf(hub.db.conn, person).map((r) => [id(r.projectRef), r.seq])),
      hidden: new Set(sectionsOf(hub.db.conn, person).flatMap((s) => (s.id === HIDDEN_SECTION ? s.chats.map(id) : []))),
    });
  }
  return phones.map(({ person, key, chats }) => {
    const { seen, hidden } = people.get(person)!;
    const muted = new Set(chats.muted.map(id));
    const unread = new Set(chats.unread.map(id));
    return bots.filter((bot, i) => {
      if (!allows(key, "read", bot.machineId)) return false;
      const k = id(bot);
      const quiet = bot.archivedAt !== undefined || hidden.has(k) || muted.has(k);
      return countsOnIcon(states[i], { me: person, seen: seen.get(k), quiet, markedUnread: unread.has(k) });
    }).length;
  });
}

/** A phone's `chats` as kept; undefined for one whose app sends none. */
export function readChats(raw: string | null): PushChats | undefined {
  if (raw === null) return undefined;
  try {
    const o = JSON.parse(raw) as Partial<PushChats> | null;
    return Array.isArray(o?.muted) && Array.isArray(o.unread) ? { muted: o.muted, unread: o.unread } : undefined;
  } catch {
    return undefined;
  }
}

export const keptChats = (chats: PushChats | undefined): string | null => {
  if (chats === undefined) return null;
  const refs = (list: readonly ProjectRef[]) => list.map((r) => ({ machineId: r.machineId, projectId: r.projectId }));
  return JSON.stringify({ muted: refs(chats.muted), unread: refs(chats.unread) });
};
