// The `requests` table: one row per secret or approval request (`Q<n>` is
// the row's `n`), the record behind the chat item that shows it. Every write goes through `write`, which keeps the
// kind rule.
import type { Database } from "bun:sqlite";
import type {
  HumanRequest,
  RequestState,
} from "../../shared/contracts.ts";
import type { TaskRoute } from "./task_target.ts";
import { type HubDb, runCountingRows } from "../store/db.ts";
import { canonical, kindRule, kindText, type NewRequest as SharedRequest, nOf, projectKey, type RequestFilter, RequestStoreError, settled } from "./request.ts";

export { canonical, kindRule, projectKey, type RequestFilter, RequestStoreError, settled } from "./request.ts";

export type NewRequest = SharedRequest & { taskRoute?: TaskRoute; gatedMachine?: string };

// The node binding is private. On downgrade there is no legacy `gated` payload to run:
// an older reader drops taskGated and the kind rule refuses its write.
function encode(request: HumanRequest, route?: TaskRoute, gatedMachine?: string | null): string {
  if (!route && !request.taskGated) return JSON.stringify(gatedMachine !== undefined ? { ...request, gatedMachine } : request);
  if (!route || !request.taskGated) throw new RequestStoreError("invalid", request.requestId, "missing linked command target");
  return JSON.stringify({ ...request, taskRoute: route });
}

export function readRequest(data: string): { request: HumanRequest; route?: TaskRoute; gatedMachine?: string | null } {
  const { taskRoute, gatedMachine, ...request } = JSON.parse(data) as HumanRequest & { taskRoute?: TaskRoute; gatedMachine?: string | null };
  return { request, route: taskRoute, gatedMachine };
}

export class Requests {
  constructor(private readonly db: HubDb) {}

  create(add: NewRequest): HumanRequest {
    const record = (n: number) =>
      canonical({
        requestId: `Q${n}`,
        projectRef: { machineId: add.projectRef.machineId, projectId: add.projectRef.projectId },
        workstreamId: add.workstreamId,
        kind: add.kind,
        text: add.text,
        state: "open",
        secret: add.secret,
        gated: add.gated,
        taskGated: add.taskGated,
        permission: add.permission,
        purchase: add.purchase,
        secureInput: add.secureInput,
        createdAt: add.at,
      } as HumanRequest);
    // Checked before a number is taken: an invalid request never leaves a row behind.
    const why = kindRule(record(1));
    if (why) throw new RequestStoreError("invalid", "Q0", why);
    return this.db.transaction((c) => {
      const n = Number(
        c
          .query("INSERT INTO requests (project_key, kind, state, created_ms, data) VALUES (?, ?, 'open', ?, '{}')")
          .run(projectKey(add.projectRef), kindText(add.kind), add.atMs).lastInsertRowid,
      );
      const request = record(n);
      c.query("UPDATE requests SET data = ? WHERE n = ?").run(encode(request, add.taskRoute, add.gatedMachine), n);
      return request;
    });
  }

  get(id: string): HumanRequest | undefined {
    return this.record(id)?.request;
  }

  record(id: string) {
    const n = nOf(id);
    if (n === undefined) return undefined;
    const row = this.db.conn.query<{ data: string }, [number]>("SELECT data FROM requests WHERE n = ?").get(n);
    return row ? readRequest(row.data) : undefined;
  }

  /**
   * Newest first. Only the given filters are in the query, so a project's are read through `requests_by_project` and
   * the open ones through `requests_by_state`; an `?1 IS NULL OR` term for an absent one walked every request.
   */
  list(filter: RequestFilter): HumanRequest[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { limit: Math.max(1, Math.min(filter.limit, Number.MAX_SAFE_INTEGER)) };
    if (filter.projectRef) {
      where.push("project_key = $project");
      params.project = projectKey(filter.projectRef);
    }
    if (filter.states?.length === 1 && filter.states[0] === "open") {
      where.push("state = 'open'");
    } else if (filter.states) {
      where.push("state IN (SELECT value FROM json_each($states))");
      params.states = JSON.stringify(filter.states);
    }
    if (filter.kind) {
      where.push("kind = $kind");
      params.kind = kindText(filter.kind);
    }
    if (filter.purchasesOnly) where.push("json_valid(data) AND json_extract(data, '$.purchase') IS NOT NULL");
    const rows = this.db.conn
      .query<{ data: string }, Record<string, string | number>>(
        `SELECT data FROM requests${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY n DESC LIMIT $limit`,
      )
      .all(params);
    return rows.map((r) => readRequest(r.data).request);
  }

  /** Applies `change` to the stored request and saves it, if the result still holds the kind rule. */
  update(id: string, change: (r: HumanRequest, route?: TaskRoute) => void): HumanRequest {
    return this.write(id, undefined, change);
  }

  /**
   * As `update`, only while the request is still `from`: of two answers at once exactly one moves it, and the other
   * gets `moved`. Read and write share one immediate transaction, and the write is guarded by the state.
   */
  updateFrom(id: string, from: RequestState, change: (r: HumanRequest, route?: TaskRoute) => void): HumanRequest {
    return this.write(id, from, change);
  }

  private write(id: string, from: RequestState | undefined, change: (r: HumanRequest, route?: TaskRoute) => void): HumanRequest {
    const n = nOf(id);
    if (n === undefined) throw new RequestStoreError("not_found", id, `no request ${id}`);
    return this.db.transaction((c: Database) => {
      const row = c.query<{ data: string }, [number]>("SELECT data FROM requests WHERE n = ?").get(n);
      if (!row) throw new RequestStoreError("not_found", id, `no request ${id}`);
      const { request, route, gatedMachine } = readRequest(row.data);
      if (from !== undefined && request.state !== from) {
        throw new RequestStoreError("moved", id, settled(id, request.state), request.state);
      }
      const was = request.state;
      change(request, route);
      // Checked like the Rust decoder, so a write can never store a request no reader accepts.
      const saved = canonical(request);
      const why = kindRule(saved);
      if (why) throw new RequestStoreError("invalid", id, why);
      const changed = runCountingRows(c, "UPDATE requests SET state = ?, data = ? WHERE n = ? AND state = ?",
        saved.state, encode(saved, route, gatedMachine), n, was);
      if (changed !== 1) throw new RequestStoreError("moved", id, settled(id, request.state), request.state);
      return saved;
    });
  }
}
