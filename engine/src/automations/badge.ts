// The app icon uses the same visible message and open cards as chatStates. Read only the newest
// visible seq per bot and the partial indexes of open cards, never a tail of unanswered questions.
import { countsOnIcon } from "fleetd/apps/chat_unseen";
import type { ChatMessage, Grant, PersonId, PushChats } from "fleetd/contracts";
import { together, type Tx } from "../area.ts";
import { cardItems, hiddenChats, openCardRows, visibleChat } from "../chat/area.ts";
import { refKey } from "../chat/owners.ts";
import { LIMITS } from "../tasks/reads/fresh.ts";

export type BadgeDevice = { chats: PushChats; grants: readonly Grant[] };
export type Counter = (device: BadgeDevice) => number;

type Project = { machine_id: string; project_id: string; last_activity_at: string; archived: boolean; seen: string | null; unread: string | null; latest: string | null };
type Card = { machine_id: string; project_id: string; data: ChatMessage };
const key = (p: Pick<Project, "machine_id" | "project_id">) => `${p.machine_id}/${p.project_id}`;

function byChat(rows: Card[]) {
  const groups = new Map<string, ChatMessage[]>();
  for (const row of rows) {
    const k = key(row);
    const list = groups.get(k);
    if (list) list.push(row.data);
    else groups.set(k, [row.data]);
  }
  return groups;
}

/**
 * One read per person, even when several phones have different mutes, unread flags or machine grants.
 * Only what the asker sees: a phone's badge is of its person's bots.
 */
export async function badge(tx: Tx, who: PersonId): Promise<Counter> {
  const [projects, cards, holds, members, hidden] = await together(
    tx<Project[]>`
      select p.machine_id, p.project_id, p.last_activity_at, s.archived_ms is not null as archived, mark.seq as seen, mark.unread,
        (select seq from chat_messages where machine_id = p.machine_id and project_id = p.project_id
          and ${visibleChat(tx)} order by seq desc limit 1) as latest
      from projects p
      left join chat_reads mark on mark.team_id = p.team_id and mark.person_id = ${who} and mark.machine_id = p.machine_id and mark.project_id = p.project_id
      left join project_settings s on s.team_id = p.team_id and s.machine_id = p.machine_id and s.project_id = p.project_id
      where not exists (select 1 from project_erases e where e.machine_id = p.machine_id and e.project_id = p.project_id)
        and not exists (select 1 from repos r where r.checkout_machine_id = p.machine_id and r.checkout_project_id = p.project_id
          and not (r.machine_id = p.machine_id and r.project_id = p.project_id))`,
    openCardRows(tx),
    tx<Card[]>`select machine_id, project_id, data from chat_messages
      where data #>> '{remembered,hold}' = 'waiting' and data #>> '{remembered,scope}' = 'project' order by seq`,
    tx<{ person_id: string; role: string }[]>`select person_id, role from people where removed_ms is null order by created_ms, person_id`,
    hiddenChats(tx, who),
  );
  const people = new Set(members.map((p) => p.person_id));
  if (!people.has(who)) return () => 0;
  const owner = members.find((p) => p.role === "owner")?.person_id;
  const admins = members.filter((p) => p.role === "owner" || p.role === "admin").map((p) => p.person_id);
  // Only a team over the app's limit needs the same ordering as fleetd_status.
  if (projects.length > LIMITS.APP_PROJECTS) projects.sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at)
    || a.machine_id.localeCompare(b.machine_id) || a.project_id.localeCompare(b.project_id));
  const open = byChat(cards);
  const held = byChat(holds);
  return ({ chats, grants }) => {
    const muted = new Set(chats.muted.map(refKey));
    const unread = new Set(chats.unread.map(refKey));
    let count = 0;
    let readable = 0;
    for (const p of projects) {
      if (!grants.some((g) => g.machines === "*" || g.machines.includes(p.machine_id))) continue;
      const k = key(p);
      const seen = p.seen === null ? undefined : Number(p.seen);
      const quiet = p.archived || hidden.has(k);
      const chat = { lastSeq: Number(p.latest), openItems: cardItems(open.get(k) ?? [], people, owner, held.get(k) ?? [], admins) };
      if (++readable > LIMITS.APP_PROJECTS && !chat.openItems.length && (p.archived || seen === undefined)) continue;
      if (countsOnIcon(chat, { me: who, seen, quiet: quiet || muted.has(k), markedUnread: Number(p.unread) > 0 || unread.has(k) })) count++;
    }
    return count;
  };
}
