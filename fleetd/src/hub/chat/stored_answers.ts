// The person's messages a lead bubble's `[m12]` names, as the hub's chat store finds them (answers.ts has the rules):
// for a final lead message the hub saves, and for one an older hub saved with an opening id left in, read again.
import type { Database } from "bun:sqlite";
import type { ChatAnswers, ChatMessage } from "../../shared/contracts.ts";
import { answerFor, unmarkedStored } from "./answers.ts";
import { parse } from "./rules.ts";

/** Finds, for `m`'s bubbles, the answer each id gives by answerFor's rule, reading the chat once at most for each. */
export function answerFinder(c: Database, m: ChatMessage): (messageId: string) => ChatAnswers | undefined {
  const { machineId, projectId } = m.projectRef;
  let latest: number | null | undefined;
  let many: boolean | undefined;
  return (id) => {
    const row = c.query<{ data: string }, [number]>("SELECT data FROM chat_messages WHERE n = ?1").get(Number.parseInt(id.slice(1), 10) || 0);
    const answered = row ? parse(row.data) : undefined;
    latest ??= c
      .query<{ seq: number | null }, [string, string, number]>(
        `SELECT MAX(seq) AS seq FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2 AND seq < ?3
         AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL`,
      )
      .get(machineId, projectId, m.seq)?.seq;
    many ??=
      (c
        .query<{ n: number }, [string, string]>(
          `SELECT COUNT(DISTINCT json_extract(data, '$.person.personId')) AS n FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
           AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL`,
        )
        .get(machineId, projectId)?.n ?? 0) > 1;
    return answerFor(m, answered, latest ?? undefined, many);
  };
}

/** A stored message as the chat reads it: a lead bubble's leftover opening id cut, and quoted when it saved no quote. */
export const readStored = (c: Database, data: string): ChatMessage => {
  const m = parse(data);
  let find: ((messageId: string) => ChatAnswers | undefined) | undefined;
  return unmarkedStored(m, (id) => (find ??= answerFinder(c, m))(id));
};
