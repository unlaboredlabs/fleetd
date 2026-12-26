// How far each person has read each chat, the same on all their devices: one row per person and chat, only ever moved
// forward, and whether they marked it unread by hand since.
import type { Database } from "bun:sqlite";
import type { ChatRead, PersonId, ProjectRef } from "../../shared/contracts.ts";

type Row = { m: string; p: string; seq: number; unread: number };
const mark = (r: Row): ChatRead => ({ projectRef: { machineId: r.m, projectId: r.p }, seq: r.seq, ...(r.unread ? { unread: true } : {}) });

/** A person's marks, in the order of their chats' refs. */
export function readsOf(db: Database, person: PersonId): ChatRead[] {
  return db
    .query<Row, [string]>("SELECT machine_id AS m, project_id AS p, seq, unread FROM chat_reads WHERE person_id = ? ORDER BY machine_id, project_id")
    .all(person)
    .map(mark);
}

/**
 * Moves a person's mark in a chat to `seq`, unless it is past that already; `unread` marks the chat unread by hand, or
 * read again, at the mark it has or a newer one. Reading on clears it. Whether anything changed.
 */
export function putRead(db: Database, person: PersonId, r: ProjectRef, seq: number, unread?: boolean): boolean {
  return (
    db
      .query(
        `INSERT INTO chat_reads (person_id, machine_id, project_id, seq, unread) VALUES (?1, ?2, ?3, ?4, COALESCE(?5, 0))
         ON CONFLICT (person_id, machine_id, project_id) DO UPDATE SET seq = excluded.seq, unread = excluded.unread
         WHERE excluded.seq > seq OR (excluded.seq = seq AND ?5 <> unread)`,
      )
      .run(person, r.machineId, r.projectId, seq, unread === undefined ? null : Number(unread)).changes > 0
  );
}

/** The person's mark in a chat, if any. */
export const readOf = (db: Database, person: PersonId, r: ProjectRef): ChatRead | undefined => {
  const row = db
    .query<Row, [string, string, string]>(
      "SELECT machine_id AS m, project_id AS p, seq, unread FROM chat_reads WHERE person_id = ? AND machine_id = ? AND project_id = ?",
    )
    .get(person, r.machineId, r.projectId);
  return row ? mark(row) : undefined;
};
