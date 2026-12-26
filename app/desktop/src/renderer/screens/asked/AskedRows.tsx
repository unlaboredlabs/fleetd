// The work a bot asked of other bots that is still open, a group at the foot of its Plan (checklist/ChecklistPane): each
// by its order's title, linked to the order's page, with where it stands, the bot it was asked of and how long ago. Read
// from the hub's project_asks for this project, again whenever the order board changes, since the same events move both.
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { callKey } from "../../src/data/queries";
import { useToolQuery } from "../../src/data/react";
import { PROJECT_TOOLS } from "../projects/model";
import { orderRoute } from "../automations/model";
import { useHref } from "../shell/navigation";
import type { ProjectKey } from "../shell/routes";
import { age, fullWhen } from "../live/when";
import type { OpenAsk } from "./askedModel";
import s from "./asked.module.css";

const BOARD = {} as const;

/** This project's asks. */
export const useAskedWork = (project: ProjectKey, enabled = true) => {
  const client = useQueryClient();
  const input = useMemo(() => ({ project: { machineId: project.machineId, projectId: project.projectId } }), [project.machineId, project.projectId]);
  const query = useToolQuery(PROJECT_TOOLS.asks, input, { enabled });
  // An order opening, merging or closing moves the board and this read alike: refresh whenever the board moved since
  // `project_asks` was last read (including while this tab was unmounted) or updates while open, without refiring on
  // a remount when the board hasn't changed.
  const board = useToolQuery("orders_board", BOARD).dataUpdatedAt;
  const lastSeen = useRef<{ key: string; board: number }>({ key: "", board: 0 });
  useEffect(() => {
    if (!enabled || board <= 0) return;
    const key = `${project.machineId}/${project.projectId}`;
    const prev = lastSeen.current.key === key ? lastSeen.current.board : 0;
    if (prev === board) return;
    lastSeen.current = { key, board };
    const stale = query.dataUpdatedAt > 0 && board > query.dataUpdatedAt;
    if (stale || prev > 0) {
      void client.invalidateQueries({ queryKey: callKey(PROJECT_TOOLS.asks, input), exact: true });
    }
  }, [client, input, project.machineId, project.projectId, enabled, board, query.dataUpdatedAt]);
  return query;
};

/** The open work, newest first, under the Plan list's own label. */
export function AskedRows({ rows, now }: { rows: readonly OpenAsk[]; now: number }) {
  const href = useHref();
  return (
    <ul className={s.rows} aria-label="Asked of other bots">
      {rows.map((r) => (
        <li key={r.workstreamId}>
          <a className={s.row} href={href(orderRoute(r.workstreamId))}>
            <span className={s.title}>{r.title}</span>
            {r.headline === undefined ? null : <span className={s.headline}>{r.headline}</span>}
            <span className={s.meta}>
              <span className={s.to}>{r.toTitle}</span>
              <span aria-hidden>·</span>
              <span className={s.when} title={fullWhen(r.at)}>
                asked {ago(r.at, now)}
              </span>
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

/** "3h ago"; under a minute, "just now". */
const ago = (iso: string, now: number): string => {
  const a = age(now - new Date(iso).getTime());
  return a === "<1m" ? "just now" : `${a} ago`;
};
