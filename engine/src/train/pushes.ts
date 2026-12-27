// Who works on a PR now: the agent that last pushed to its branch. An agent that takes a PR over pushes to the branch of
// the one that opened it, and nothing else says so: its own branch has no PR, and its lead needn't name one at its
// start. Its finished `git push` does, read off its thread as it comes (../tasks/executor/pushes.ts), and kept as one
// row per branch (`train_waits` of kind `pushed`), which `records.currentWriter` reads.
//
// An agent's pushes to its own branch write nothing until its order has a later writer, which may be on its PR, or
// another pushed there: a PR with one writer has no row.
import type { ThreadRef } from "fleetd/contracts";
import { writersBranch } from "fleetd/hub/tasks/pr";
import type { Tx } from "../area.ts";
import type { Push } from "fleetd/hub/executor/pushes";
import { PUSHED } from "./records.ts";

/** Keeps the thread's writer as the one who last pushed to each branch; read again, or out of order, a push changes nothing. */
export async function pushed(tx: Tx, r: ThreadRef, pushes: Push[]): Promise<void> {
  const [task] = await tx<{ id: string; branch: string | null; alone: boolean }[]>`
    select data ->> 'taskId' as id, data ->> 'branch' as branch, not exists (select 1 from tasks later where later.machine_id = tasks.machine_id
      and later.project_id = tasks.project_id and later.workstream_id = tasks.workstream_id and later.n > tasks.n and later.data ->> 'kind' = 'write') as alone from tasks
    where thread_id = ${r.threadId} and data #>> '{threadRef,machineId}' = ${r.machineId} and data ->> 'kind' = 'write' and data ->> 'integrationOwner' is null`;
  if (!task) return;
  for (const { branch, repo = "", atMs } of pushes) {
    if (task.alone && task.branch && writersBranch(task.id, task.branch, branch) &&
        !(await tx`select 1 from train_waits where kind = ${PUSHED} and state = ${branch} and (repo in ('', ${repo}) or ${repo} = '')`).length) continue;
    await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
      values (${`${PUSHED}:${repo}#${branch}`}, ${PUSHED}, ${repo}, ${task.id}, ${atMs}, ${branch})
      on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms where train_waits.since_ms < excluded.since_ms`;
  }
}
