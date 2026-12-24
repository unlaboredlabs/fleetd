// The orders' rows, read only (`workstreams_list` and what
// the ledger reads of them). The leads area writes `workstreams`.
import type { Database } from "bun:sqlite";
import type { ProjectRef, Workstream, WorkstreamId, WorkstreamState } from "../../shared/contracts.ts";

/** `W12` → 12; 0 for anything else, as the Rust hub reads it. */
export function workstreamNumber(id: WorkstreamId): number {
  const digits = id.slice(1);
  return /^\+?\d+$/.test(digits) ? Number(digits) : 0;
}

export function workstreamGet(c: Database, id: WorkstreamId): Workstream | undefined {
  const row = c.query<{ data: string }, [number]>("SELECT data FROM workstreams WHERE n = ?").get(workstreamNumber(id));
  return row ? (JSON.parse(row.data) as Workstream) : undefined;
}

/** Several at once, by id; one that isn't there is left out. */
export function workstreamsGet(c: Database, ids: readonly WorkstreamId[]): Map<WorkstreamId, Workstream> {
  const rows = c.query<{ data: string }, [string]>("SELECT data FROM workstreams WHERE n IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids.map(workstreamNumber)));
  return new Map(rows.map((r) => JSON.parse(r.data) as Workstream).map((w) => [w.workstreamId, w]));
}

export type WorkstreamFilter = { projectRef?: ProjectRef; state?: WorkstreamState; limit: number };

/**
 * Newest first. Only the given filters are in the query, so a bot's are read through `workstreams_by_project` and every
 * bot's open ones through `workstreams_by_state`; an `$x IS NULL OR` term for an absent one walked every order.
 */
export function workstreamsList(c: Database, filter: WorkstreamFilter): Workstream[] {
  const where: string[] = [];
  const params: Record<string, string | number> = { limit: filter.limit };
  if (filter.projectRef) {
    where.push("machine_id = $machine AND project_id = $project");
    params.machine = filter.projectRef.machineId;
    params.project = filter.projectRef.projectId;
  }
  if (filter.state !== undefined) {
    where.push("state = $state");
    params.state = filter.state;
  }
  return c
    .query<{ data: string }, Record<string, string | number>>(
      `SELECT data FROM workstreams${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY n DESC LIMIT $limit`,
    )
    .all(params)
    .map((r) => JSON.parse(r.data) as Workstream);
}

/** The project a workstream belongs to. */
export const projectOf = (c: Database, id: WorkstreamId) => workstreamGet(c, id)?.projectRef;

/** A project's open workstreams, newest first. */
export const openIn = (c: Database, r: ProjectRef, limit: number) =>
  workstreamsList(c, { projectRef: r, state: "open", limit }).map((w) => w.workstreamId);
