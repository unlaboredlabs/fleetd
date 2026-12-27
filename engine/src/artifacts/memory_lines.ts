// Who taught each line of a bot's memory (`memory_lines`), and the lines held for an admin's OK (the hub's
// hub/memory/lines.ts; which lines are held is the hub's hold_rules, imported). A line's author is kept by its words:
// the lead's `remember` records the person its turn is for (none: the lead's own), a person's edit in the app records
// them for each line it adds, and an admin's Keep records whoever taught the held line; a person's line the nightly
// refresh rewords stays that person's. A row outlives its line, so a line put back (an Undo, an edit) shows who taught
// it first; the memory list shows only the rows of the lines a file still has. A held line lives in its chat line
// (`remembered.hold`), the one thing the admin's needs-you and Keep read, and is written to memory only once kept.
import type { ChatMessage, MemoryAuthor, MemoryHeld, PersonId, PersonRef, ProjectRef } from "fleetd/contracts";
import { linesOf } from "fleetd/hub/memory/target";
import { isoMs } from "fleetd/hub/store/time";
import type { Tx } from "../area.ts";

const topicKey = (topic: string | undefined) => topic ?? "";

/** Records `person` (undefined: the lead) as who taught `text` in the project's file `topic`. */
export async function taught(tx: Tx, r: ProjectRef, topic: string | undefined, text: string, person: PersonId | undefined, atMs: number): Promise<void> {
  await tx`insert into memory_lines (machine_id, project_id, topic, text, person_id, at_ms) values (${r.machineId}, ${r.projectId}, ${topicKey(topic)}, ${text}, ${person ?? null}, ${atMs})
    on conflict (team_id, machine_id, project_id, topic, text_md5) do update set person_id = excluded.person_id, at_ms = excluded.at_ms`;
}

/**
 * The person who taught `line`, an entry of the project's file `topic`: one since removed too; undefined when the lead
 * did. A row's words and the line's are compared as entries, without a leading "- " or a space after; the newest counts.
 */
export async function whoTaught(tx: Tx, r: ProjectRef, topic: string | undefined, line: string): Promise<PersonId | undefined> {
  const entry = (text: string) => text.replace(/^(- )+/, "").trimEnd();
  const rows = await tx<{ text: string; person_id: string }[]>`select text, person_id from memory_lines
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and topic = ${topicKey(topic)} and person_id is not null order by at_ms desc`;
  return rows.find((row) => entry(row.text) === entry(line))?.person_id as PersonId | undefined;
}

/** A person by id as others see them, removed ones too (their lines keep their name). */
export async function personRef(tx: Tx, person: PersonId): Promise<PersonRef | undefined> {
  const [row] = await tx<{ name: string }[]>`select name from people where person_id = ${person}`;
  return row ? { personId: person, name: row.name } : undefined;
}

export type AuthorRow = { topic: string; text: string; person_id: string | null; at_ms: string; name: string | null };

/** All authored memory lines of a project across every topic, in one query. */
export async function authorsAll(tx: Tx, r: ProjectRef): Promise<Map<string, AuthorRow[]>> {
  const rows = await tx<AuthorRow[]>`
    select l.topic, l.text, l.person_id, l.at_ms, p.name from memory_lines l left join people p on p.person_id = l.person_id
    where l.machine_id = ${r.machineId} and l.project_id = ${r.projectId}`;
  const byTopic = new Map<string, AuthorRow[]>();
  for (const row of rows) {
    const list = byTopic.get(row.topic);
    if (list) list.push(row);
    else byTopic.set(row.topic, [row]);
  }
  return byTopic;
}

/** Matches preloaded author rows for `topic` against the lines currently in `text`. */
export function authorsFrom(rows: readonly Omit<AuthorRow, "topic">[] | undefined, text: string): MemoryAuthor[] {
  if (!rows || rows.length === 0) return [];
  const byText = new Map(rows.map((row) => [row.text, row]));
  const out: MemoryAuthor[] = [];
  for (const line of linesOf(text)) {
    const entry = line.trimEnd().replace(/^(- )+/, "");
    const row = byText.get(entry);
    if (!row) continue;
    byText.delete(entry);
    const by = row.person_id !== null && row.name !== null ? { personId: row.person_id, name: row.name } : undefined;
    out.push({ text: entry, at: isoMs(Number(row.at_ms)), ...(by ? { by } : {}) });
  }
  return out;
}

/** Who taught each line of the project's file `topic` that `text` (the file) still has, in the file's order. */
export async function authors(tx: Tx, r: ProjectRef, topic: string | undefined, text: string): Promise<MemoryAuthor[]> {
  const rows = await tx<{ text: string; person_id: string | null; at_ms: string; name: string | null }[]>`
    select l.text, l.person_id, l.at_ms, p.name from memory_lines l left join people p on p.person_id = l.person_id
    where l.machine_id = ${r.machineId} and l.project_id = ${r.projectId} and l.topic = ${topicKey(topic)}`;
  return authorsFrom(rows, text);
}

/** The workspace's owners and admins still on it, oldest first: whom a held line waits on. */
export async function admins(tx: Tx): Promise<PersonId[]> {
  const rows = await tx<{ person_id: string }[]>`select person_id from people where removed_ms is null and role in ('owner', 'admin') order by created_ms, person_id`;
  return rows.map((row) => row.person_id);
}

/** Whether the workspace has an owner or admin to keep a held line. */
export const anyAdmin = async (tx: Tx): Promise<boolean> => (await admins(tx)).length > 0;

/** Whether `person` is an owner or admin still on the workspace. */
export async function isAdmin(tx: Tx, person: PersonId | undefined): Promise<boolean> {
  if (person === undefined) return false;
  const [row] = await tx<{ role: string }[]>`select role from people where person_id = ${person} and removed_ms is null`;
  return row?.role === "owner" || row?.role === "admin";
}

/** The project's chat lines of lines held for an admin, oldest first, by the partial index `chat_memory_held`. */
export async function heldLines(tx: Tx, r: ProjectRef, limit = 100): Promise<ChatMessage[]> {
  const rows = await tx<{ data: unknown }[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and (data #>> '{remembered,hold}') = 'waiting' and data #>> '{remembered,scope}' = 'project' order by seq limit ${limit}`;
  return rows.flatMap((row) => {
    try {
      return [(typeof row.data === "string" ? JSON.parse(row.data) : row.data) as ChatMessage];
    } catch {
      return [];
    }
  });
}

/** A held chat line as the memory list shows it. */
export function heldOf(m: ChatMessage): MemoryHeld | undefined {
  const item = m.remembered;
  if (!item || item.hold !== "waiting") return undefined;
  return {
    messageId: m.messageId,
    text: item.text,
    at: m.createdAt,
    ...(item.topic === undefined ? {} : { topic: item.topic }),
    ...(item.replaced === undefined ? {} : { replaced: item.replaced }),
    ...(item.forgotten === undefined ? {} : { forgotten: item.forgotten }),
    ...(item.by === undefined ? {} : { by: item.by }),
  };
}

/** The held lines of `r` for `memory_get`. */
export const held = async (tx: Tx, r: ProjectRef): Promise<MemoryHeld[]> => (await heldLines(tx, r)).flatMap((m) => heldOf(m) ?? []);
