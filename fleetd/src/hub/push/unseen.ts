// The number on a phone's app icon by the apps' own rule for it (app/desktop/src/shared/chatUnseen.ts): the chats with
// a message its person hasn't seen on any of their devices, or a card still open for them. Each phone has its own, as
// what it muted or marked unread by hand is known to it alone and sent with its registration. A phone whose app is from
// before the read marks sends none of that, and keeps the number it had (index.ts `badge`).
import { countsOnIcon } from "../../../../app/desktop/src/shared/chatUnseen.ts";
import type { AgentKeyInfo, PersonId, ProjectRef, PushChats } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { chatId as id, everyBot, listedFor, type Own, ownOf } from "../chat/listed.ts";

/** Whose number, on which phone: `key` is what the phone may read with. */
export type IconFor = { person: PersonId; key: AgentKeyInfo; chats: PushChats };

/** Each one's number, in their order. */
export function iconNumbers(hub: Hub, phones: readonly IconFor[]): number[] {
  if (phones.length === 0) return [];
  const every = everyBot(hub);
  const people = new Map<PersonId, Own>();
  for (const { person } of phones) if (!people.has(person)) people.set(person, ownOf(hub, person));
  return phones.map(({ person, key, chats }) => {
    const own = people.get(person)!;
    const { seen, hidden } = own;
    const muted = new Set(chats.muted.map(id));
    const unread = new Set(chats.unread.map(id));
    return listedFor(key, every, own).filter(({ bot, unseen }) => {
      const k = id(bot);
      const quiet = bot.archivedAt !== undefined || hidden.has(k) || muted.has(k);
      return countsOnIcon(unseen, { me: person, seen: seen.get(k), quiet, markedUnread: unread.has(k) });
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
