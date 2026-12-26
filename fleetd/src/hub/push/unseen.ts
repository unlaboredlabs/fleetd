// The number on a phone's app icon by the apps' own rule for it (app/desktop/src/shared/chatUnseen.ts): the chats with
// a message its person hasn't seen on any of their devices, or a card still open for them. Each phone has its own, as
// what it muted is known to it alone and sent with its registration (and, from an app older than the hub's own mark for
// it, what it marked unread by hand). A phone whose app is from
// before the read marks sends none of that, and keeps the number it had (index.ts `badge`).
import { countsOnIcon } from "../../../../app/desktop/src/shared/chatUnseen.ts";
import type { AgentKeyInfo, PersonId, ProjectRef, PushChats } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { listedFor } from "../chat/listed.ts";
import { readsOf } from "../chat_reads/store.ts";
import { HIDDEN_SECTION } from "../chat_sections/rules.ts";
import { sectionsOf } from "../chat_sections/store.ts";
import { store } from "../store/hub_store.ts";

const id = (r: ProjectRef): string => `${r.machineId}/${r.projectId}`;

/** Whose number, on which phone: `key` is what the phone may read with. */
export type IconFor = { person: PersonId; key: AgentKeyInfo; chats: PushChats };

/** Each one's number, in their order. */
export function iconNumbers(hub: Hub, phones: readonly IconFor[]): number[] {
  if (phones.length === 0) return [];
  const every = store(hub).projectsShown();
  const states = chat(hub).unseen(every);
  const unseen = new Map(every.map((bot, i) => [id(bot), states[i]]));
  const ofPerson = (person: PersonId) => ({
    marks: new Map(readsOf(hub.db.conn, person).map((r) => [id(r.projectRef), r])),
    hidden: new Set(sectionsOf(hub.db.conn, person).flatMap((s) => (s.id === HIDDEN_SECTION ? s.chats.map(id) : []))),
  });
  const people = new Map([...new Set(phones.map((p) => p.person))].map((person) => [person, ofPerson(person)]));
  return phones.map(({ person, key, chats }) => {
    const { marks, hidden } = people.get(person)!;
    const muted = new Set(chats.muted.map(id));
    const unread = new Set(chats.unread.map(id));
    return listedFor(hub, key, every).items.filter((bot) => {
      const k = id(bot);
      const quiet = bot.archivedAt !== undefined || hidden.has(k) || muted.has(k);
      return countsOnIcon(unseen.get(k), { me: person, seen: marks.get(k)?.seq, quiet, markedUnread: marks.get(k)?.unread === true || unread.has(k) });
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
