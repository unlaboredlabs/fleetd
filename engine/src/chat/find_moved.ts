// Gives each message of a bot moved off a removed machine the search token of where the bot is now, as a move does
// (src/machines/move.ts `movedWords`): a message's words hold `~c<team>/<machine>/<bot>`, and a search ANDs in the token
// of the bot's machine (./find.ts).
//
// Queued once per workspace. It walks the workspace's words by message number, WALK_BATCH a run, each run its own
// transaction, and writes only the rows of bots on fleetd's computers (where a moved bot goes) whose own token isn't in
// them. A row put right isn't one of those any more, so a run repeated, or cut off and begun again, writes nothing
// twice. A row someone else is writing is passed by, never waited for: that write gives it its token.
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, type Run } from "../area.ts";

export const FIND_MOVED_JOB = "chat.find_moved";
/** Messages a run looks at. */
export const WALK_BATCH = 2000;

export async function findMovedJob({ tx }: Run, data: { after?: number }): Promise<void> {
  if ((await tx`select 1 from projects where machine_id = ${RUNNER_ID} limit 1`).length === 0) return;
  const [walked] = await tx<{ rows: string; last: string | null }[]>`
    with page as materialized (select n from chat_find_words where n > ${data.after ?? 0} order by n limit ${WALK_BATCH}),
    stale as (
      select w.n from page join chat_find_words w on w.n = page.n
      where w.machine_id = ${RUNNER_ID} and '~c' || w.team_id || '/' || w.machine_id || '/' || w.project_id <> all (tsvector_to_array(w.fts))
      order by w.n for update of w skip locked
    ),
    righted as (
      update chat_find_words w
      set fts = ts_delete(w.fts, array(select t.lexeme from unnest(w.fts) t where starts_with(t.lexeme, '~c' || w.team_id || '/')))
        || array_to_tsvector(array['~c' || w.team_id || '/' || w.machine_id || '/' || w.project_id])
      from stale where w.n = stale.n
    )
    select count(*) as rows, max(n) as last from page`;
  if (Number(walked?.rows) === WALK_BATCH) await addJob(tx, FIND_MOVED_JOB, { after: Number(walked?.last) });
}
