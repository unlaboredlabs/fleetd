// How far each person has read each chat, the same on all their devices: one row per person and chat, only ever moved
// forward.
import type { Database } from "bun:sqlite";
import type { ChatRead, PersonId, ProjectRef } from "../../shared/contracts.ts";

/** A person's marks, in the order of their chats' refs. */
export function readsOf(db: Database, person: PersonId): ChatRead[] {
  return db
    .query<{ m: string; p: string; seq: number }, [string]>(
      "SELECT machine_id AS m, project_id AS p, seq FROM chat_reads WHERE person_id = ? ORDER BY machine_id, project_id",
    )
    .all(person)
    .map((r) => ({ projectRef: { machineId: r.m, projectId: r.p }, seq: r.seq }));
}

/** Moves a person's mark in a chat to `seq`, unless it is that far already. Whether it moved. */
export function putRead(db: Database, person: PersonId, r: ProjectRef, seq: number): boolean {
  return (
    db
      .query(
        `INSERT INTO chat_reads (person_id, machine_id, project_id, seq) VALUES (?, ?, ?, ?)
         ON CONFLICT (person_id, machine_id, project_id) DO UPDATE SET seq = excluded.seq WHERE excluded.seq > seq`,
      )
      .run(person, r.machineId, r.projectId, seq).changes > 0
  );
}

/** The person's mark in a chat, if any. */
export const readOf = (db: Database, person: PersonId, r: ProjectRef): number | undefined =>
  db
    .query<{ seq: number }, [string, string, string]>(
      "SELECT seq FROM chat_reads WHERE person_id = ? AND machine_id = ? AND project_id = ?",
    )
    .get(person, r.machineId, r.projectId)?.seq;
