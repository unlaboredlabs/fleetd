// Synchronous SQL over the ledger tables. Callers compose these inside one
// write transaction and emit events after the commit; nothing here opens a transaction itself.
import type { Database } from "bun:sqlite";
import type { Decision, DecisionRetired, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isoMs } from "../store/time.ts";
import { type Actor, type DecisionFilter, decisionN, ftsQuery, projectKey, type RecordInput, scopeColumns } from "./rules.ts";

export {
  type Actor,
  type Chain,
  type DecisionFilter,
  decisionN,
  decisionStateText,
  ftsQuery,
  projectKey,
  type RecordInput,
  searchWords,
} from "./rules.ts";

const decode = (data: string) => JSON.parse(data) as Decision;

/** The Rust struct's field order, so a row reads the same as one the Rust hub wrote. */
function encode(d: Decision): string {
  const out: Record<string, unknown> = { decisionId: d.decisionId, key: d.key, scope: d.scope, value: d.value };
  if (d.why !== undefined) out.why = d.why;
  out.source = d.source;
  if (d.by !== undefined) out.by = d.by;
  if (d.person !== undefined) out.person = d.person;
  if (d.supersedes !== undefined) out.supersedes = d.supersedes;
  out.state = d.state;
  out.at = d.at;
  if (d.retired !== undefined) out.retired = d.retired;
  return JSON.stringify(out);
}

export function getDecision(db: Database, id: string): Decision | undefined {
  const n = decisionN(id);
  if (n === undefined) return undefined;
  const row = db.query<{ data: string }, [number]>("SELECT data FROM decisions WHERE n = ?").get(n);
  return row ? decode(row.data) : undefined;
}

function putDecision(db: Database, n: number, d: Decision): void {
  db.query("UPDATE decisions SET data = ?, state = ? WHERE n = ?").run(encode(d), d.state, n);
}

/** Inserts an active decision, superseding the active one on the same key and scope. */
export function recordDecision(db: Database, input: RecordInput, actor: Actor, nowMs: number): Decision {
  const [kind, id] = scopeColumns(input.scope);
  const previous = db
    .query<{ n: number; data: string }, [string, string, string]>(
      "SELECT n, data FROM decisions WHERE key = ? AND scope_kind = ? AND scope_id = ? AND state = 'active'",
    )
    .get(input.key, kind, id);
  const projectRef =
    input.scope.kind === "project" ? input.scope.projectRef : input.scope.kind === "workstream" ? input.projectRef : undefined;
  const inserted = db
    .query<{ n: number }, [string, string, string, string | null, string, string, number]>(
      `INSERT INTO decisions (key, scope_kind, scope_id, project_key, state, source, at_ms, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, '') RETURNING n`,
    )
    .get(input.key, kind, id, projectRef ? projectKey(projectRef) : null, "active", actor.source, nowMs);
  const n = inserted?.n as number;
  let supersedes: string | undefined;
  if (previous) {
    const old = decode(previous.data);
    putDecision(db, previous.n, { ...old, state: "superseded" });
    supersedes = old.decisionId;
  }
  const decision: Decision = {
    decisionId: `D${n}`,
    key: input.key,
    scope: input.scope,
    value: input.value,
    ...(input.why !== undefined ? { why: input.why } : {}),
    source: actor.source,
    by: actor.by,
    ...(actor.person ? { person: actor.person } : {}),
    ...(supersedes ? { supersedes } : {}),
    state: "active",
    at: isoMs(nowMs),
  };
  putDecision(db, n, decision);
  db.query("INSERT INTO decisions_fts (rowid, key, value, why) VALUES (?, ?, ?, ?)").run(n, input.key, input.value, input.why ?? "");
  return decision;
}

/** `retired`: who took it back and why, for a person's revoke. */
export function retireDecision(db: Database, id: string, retired: DecisionRetired | undefined): Decision {
  const decision = getDecision(db, id);
  if (!decision) throw new ToolError("not_found", `No decision ${id}.`);
  if (decision.state !== "active") {
    throw new ToolError("invalid", `${id} is already ${decision.state}.`, "Forget the decision that replaced it instead.");
  }
  const out: Decision = { ...decision, state: "retired" };
  if (retired) out.retired = retired;
  else delete out.retired;
  putDecision(db, decisionN(id) as number, out);
  return out;
}

/** The decision `id` when it is global or recorded in `projectRef` (project or workstream scope), in any state. */
export function getDecisionIn(db: Database, id: string, projectRef: ProjectRef): Decision | undefined {
  const n = decisionN(id);
  if (n === undefined) return undefined;
  const row = db
    .query<{ data: string }, [number, string]>(
      "SELECT data FROM decisions WHERE n = ? AND (scope_kind = 'global' OR project_key = ?)",
    )
    .get(n, projectKey(projectRef));
  return row ? decode(row.data) : undefined;
}

/** Batch lookup of decisions by numeric id when global or recorded in `projectRef`, in any state. */
export function getDecisionsInByIds(db: Database, ids: number[], projectRef: ProjectRef): Decision[] {
  if (ids.length === 0) return [];
  const pk = projectKey(projectRef);
  const out: Decision[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = db
      .query<{ data: string }, (number | string)[]>(
        `SELECT data FROM decisions WHERE n IN (${placeholders}) AND (scope_kind = 'global' OR project_key = ?)`,
      )
      .all(...chunk, pk);
    for (const r of rows) out.push(decode(r.data));
  }
  return out;
}

/** Active decisions in `projectRef`'s chain whose `key` is in `keys`, using `decisions_active_by_key`. */
export function activeByKeysInChain(db: Database, keys: string[], projectRef: ProjectRef): Decision[] {
  if (keys.length === 0) return [];
  const pk = projectKey(projectRef);
  const out: Decision[] = [];
  for (let i = 0; i < keys.length; i += 500) {
    const chunk = keys.slice(i, i + 500);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = db
      .query<{ data: string }, string[]>(
        `SELECT data FROM decisions WHERE state = 'active' AND key IN (${placeholders}) AND (scope_kind = 'global' OR project_key = ?)`,
      )
      .all(...chunk, pk);
    for (const r of rows) out.push(decode(r.data));
  }
  return out;
}

/** The trimmed value of the active global decision on `key`, using `decisions_active_by_key`. */
export function getGlobalValue(db: Database, key: string): string | undefined {
  const row = db
    .query<{ data: string }, [string]>(
      "SELECT data FROM decisions WHERE key = ? AND scope_kind = 'global' AND scope_id = '' AND state = 'active' ORDER BY n DESC LIMIT 1",
    )
    .get(key);
  return row ? decode(row.data).value.trim() : undefined;
}

/** Every decision recorded in the project at project or workstream scope, in any state, newest first. */
export function historyInProject(db: Database, projectRef: ProjectRef, limit: number): Decision[] {
  return db
    .query<{ data: string }, [string, number]>(
      "SELECT data FROM decisions WHERE project_key = ? AND scope_kind IN ('project', 'workstream') ORDER BY n DESC LIMIT ?",
    )
    .all(projectKey(projectRef), limit)
    .map((r) => decode(r.data));
}

export function searchDecisions(db: Database, query: string, filter: DecisionFilter): Decision[] {
  const q = ftsQuery(query);
  if (q === undefined) return [];
  const [kind, id] = filter.scope ? scopeColumns(filter.scope) : [null, null];
  const project = filter.chain ? projectKey(filter.chain.projectRef) : null;
  return db
    .query<{ data: string }, Record<string, string | number | null>>(
      `SELECT d.data FROM decisions_fts f JOIN decisions d ON d.n = f.rowid
         WHERE decisions_fts MATCH :q AND d.state = 'active'
           AND (:project IS NULL OR d.scope_kind = 'global' OR d.project_key = :project)
           AND (:kind IS NULL OR (d.scope_kind = :kind AND d.scope_id = :id))
         ORDER BY bm25(decisions_fts), d.n DESC LIMIT :limit`,
    )
    .all({ q, project, kind, id, limit: filter.limit ?? 10 })
    .map((r) => decode(r.data));
}

export function listDecisions(db: Database, filter: DecisionFilter): Decision[] {
  const since = filter.sinceMs ?? 0;
  const limit = filter.limit ?? 50;
  const sourceClause = filter.source !== undefined ? " AND source = :source" : "";
  const baseParams: Record<string, string | number> = {
    since,
    limit,
    ...(filter.source !== undefined ? { source: filter.source } : {}),
  };

  if (filter.scope) {
    const [kind, id] = scopeColumns(filter.scope);
    if (kind === "global") {
      return db
        .query<{ data: string }, Record<string, string | number>>(
          `SELECT data FROM decisions
             WHERE state = 'active' AND project_key IS NULL AND scope_kind = 'global' AND scope_id = ''${sourceClause} AND at_ms >= :since
             ORDER BY n DESC LIMIT :limit`,
        )
        .all(baseParams)
        .map((r) => decode(r.data));
    }
    if (kind === "project") {
      if (filter.chain && projectKey(filter.chain.projectRef) !== id) return [];
      return db
        .query<{ data: string }, Record<string, string | number>>(
          `SELECT data FROM decisions
             WHERE state = 'active' AND project_key = :id AND scope_kind = 'project' AND scope_id = :id${sourceClause} AND at_ms >= :since
             ORDER BY n DESC LIMIT :limit`,
        )
        .all({ ...baseParams, id })
        .map((r) => decode(r.data));
    }
    if (filter.chain) {
      return db
        .query<{ data: string }, Record<string, string | number>>(
          `SELECT data FROM decisions
             WHERE state = 'active' AND project_key = :project AND scope_kind = 'workstream' AND scope_id = :id${sourceClause} AND at_ms >= :since
             ORDER BY n DESC LIMIT :limit`,
        )
        .all({ ...baseParams, project: projectKey(filter.chain.projectRef), id })
        .map((r) => decode(r.data));
    }
    return db
      .query<{ data: string }, Record<string, string | number>>(
        `SELECT data FROM decisions
           WHERE state = 'active' AND scope_kind = 'workstream' AND scope_id = :id${sourceClause} AND at_ms >= :since
           ORDER BY n DESC LIMIT :limit`,
      )
      .all({ ...baseParams, id })
      .map((r) => decode(r.data));
  }

  if (filter.chain) {
    return db
      .query<{ data: string }, Record<string, string | number>>(
        `SELECT data FROM decisions
           WHERE state = 'active' AND (scope_kind = 'global' OR project_key = :project)${sourceClause} AND at_ms >= :since
           ORDER BY n DESC LIMIT :limit`,
      )
      .all({ ...baseParams, project: projectKey(filter.chain.projectRef) })
      .map((r) => decode(r.data));
  }

  return db
    .query<{ data: string }, Record<string, string | number>>(
      `SELECT data FROM decisions
         WHERE state = 'active'${sourceClause} AND at_ms >= :since
         ORDER BY n DESC LIMIT :limit`,
    )
    .all(baseParams)
    .map((r) => decode(r.data));
}
