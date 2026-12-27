// The task lists the board, the status rows and the pull request list join their rows from: as lanes read a task, its
// prompt left out (and, but for a failed one, its result's tail), and kept between calls by version (../kept_rows.ts).
import type { Task } from "fleetd/contracts";
import type { Tx } from "../area.ts";
import { keptRows } from "../kept_rows.ts";

export type LaneRow = { num: string; version: string; body: string | null };

export function lanePage(tx: Tx, view: "status" | "board" | "order" | "prs") {
  const kept = keptRows<Task>(tx, `tasks/${view}`);
  return {
    version: tx`${kept.version} as version`,
    columns: tx`t.n::text as num, t.version,
      ${kept.body(
        tx`t.n::text`,
        tx`t.version`,
        tx`case when t.state = 'failed' then jsonb_set(t.data, '{prompt}', '""')::text
           else jsonb_set(jsonb_set(t.data, '{prompt}', '""'), '{result,tail}', '""', false)::text end`,
      )} as body`,
    task: ({ num, version, body }: LaneRow): Task => kept.take({ key: num, version, body }),
  };
}
