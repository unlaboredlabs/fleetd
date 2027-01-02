// The hub's decisions (its hub/ledger): writing one, taking one back, and searching them.
//
// What the hub leans on that an instance doesn't have:
// - One write transaction at a time, which keeps a key to one active decision per scope. Here a write first takes
//   the team's next decision number, whose counter row stays locked until commit: a team's decisions are written
//   one after another whichever instances take the calls, and each reads what the one before it committed.
// - An event appended after the commit, from memory. Here it is a row of the same transaction (src/events.ts).
// - SQLite's FTS5 table. Here the words are a column of the row, matched on the team's active
//   decisions: the best match comes first by ts_rank, where the hub has bm25.
//
// The ledger's rules and words are the hub's (fleetd/hub/ledger/rules), imported; its files that hold the SQLite
// aren't. The retired event stays written here: it names the decision as the call typed its id. A lead isn't woken with a decision yet (the leads' module). A lead's own calls are in
// ./lead_calls.ts.
import type {
  Decision,
  DecisionOrder,
  DecisionScope,
  DecisionsListInput,
  DecisionsListOutput,
  DecisionsOverturnInput,
  DecisionsOverturnOutput,
  DecisionsRecordInput,
  DecisionsRecordOutput,
  DecisionsSearchInput,
  DecisionsSearchOutput,
  ProjectRef,
} from "fleetd/contracts";
import {
  type Actor,
  GLOBAL_REFUSED,
  NO_MATCH,
  notActive,
  overturnedNext,
  projectKey,
  type RecordInput,
  recordedEvent,
  recordedNext,
  scopeColumns,
  searchWords,
  unknownWorkstream,
} from "fleetd/hub/ledger/rules";
import { isoMs } from "fleetd/hub/store/time";
import { POLICY_TZ_KEY, QUIET_HOURS_KEY } from "fleetd/hub/attention/quiet";
import { AT_KEY } from "fleetd/hub/memory/refresh_rules";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { allows, allowsEverywhere, append, type Caller, isHuman, next, numberOf, projectExists, requireHuman, requireRole, type Tx, unknownProject } from "../area.ts";
import { wakeRefresh } from "../artifacts/refresh_tick.ts";

const refreshPolicy = new Set([POLICY_TZ_KEY, QUIET_HOURS_KEY, AT_KEY]);

/** Who is writing: the human for a human key (a person's device), else the agent; a lead's call writes as the lead. */
export type { Actor };
const actorOf = (caller: Caller): Actor =>
  isHuman(caller) ? { source: "human", by: `human:${caller.name}`, ...(caller.person ? { person: caller.person } : {}) } : { source: "agent", by: caller.name };

export { projectKey };

/** A tsquery matching any of the words in `text`, the hub's choice of words; undefined when none is worth matching. */
export function searchQuery(text: string): string | undefined {
  const kept = searchWords(text);
  return kept.length > 0 ? kept.join(" | ") : undefined;
}

type WorkstreamRow = { n: string; machine_id: string; project_id: string; title: string | null };

/** The team's workstreams of these ids, by id; one that doesn't exist isn't there. */
async function workstreams(tx: Tx, ids: string[]): Promise<Map<string, { projectRef: ProjectRef; title: string }>> {
  const numbers = [...new Set(ids.map((id) => numberOf("W", id)).filter((n) => n !== undefined))];
  const found = new Map<string, { projectRef: ProjectRef; title: string }>();
  if (numbers.length === 0) return found;
  // Every order named, in one read.
  const rows = await tx<WorkstreamRow[]>`select n, machine_id, project_id, data ->> 'title' as title from workstreams where n in (select jsonb_array_elements_text(${numbers}::jsonb)::bigint)`;
  for (const row of rows) found.set(`W${row.n}`, { projectRef: { machineId: row.machine_id, projectId: row.project_id }, title: row.title ?? "" });
  return found;
}

/** The project a decision scope belongs to: undefined for global, a not_found for an unknown workstream. */
async function decisionProject(tx: Tx, scope: DecisionScope): Promise<ProjectRef | undefined> {
  if (scope.kind === "global") return undefined;
  if (scope.kind === "project") return scope.projectRef;
  const found = (await workstreams(tx, [scope.workstreamId])).get(scope.workstreamId);
  if (!found) throw unknownWorkstream(scope.workstreamId);
  return found.projectRef;
}

/** Those of `decisions` the key may read: the global ones, and those of a project on a machine it reads. */
async function readable(tx: Tx, caller: Caller, decisions: Decision[]): Promise<Decision[]> {
  if (decisions.every((d) => d.scope.kind === "global")) return decisions;
  const orders = await workstreams(tx, decisions.flatMap((d) => (d.scope.kind === "workstream" ? [d.scope.workstreamId] : [])));
  return decisions.filter((d) => {
    if (d.scope.kind === "global") return true;
    const r = d.scope.kind === "project" ? d.scope.projectRef : orders.get(d.scope.workstreamId)?.projectRef;
    return r !== undefined && allows(caller, "read", r.machineId);
  });
}

const projectFields = (r: ProjectRef | undefined) => (r ? { machineId: r.machineId, projectId: r.projectId } : {});

export async function get(tx: Tx, id: string, lock = false): Promise<Decision | undefined> {
  const n = numberOf("D", id);
  if (n === undefined) return undefined;
  const [row] = await (lock ? tx<{ data: Decision }[]>`select data from decisions where n = ${n} for update` : tx<{ data: Decision }[]>`select data from decisions where n = ${n}`);
  return row?.data;
}

/** Writes an active decision and its event; the active one on the same key and scope becomes superseded. */
export async function record(tx: Tx, clock: Clock, input: RecordInput, project: ProjectRef | undefined, actor: Actor): Promise<Decision> {
  // First, and held until commit: from here no other write of the team's decisions runs beside this one.
  const n = await next(tx, "decisions");
  const [kind, id] = scopeColumns(input.scope);
  const previous = await tx<{ n: string }[]>`
    select n from decisions where key = ${input.key} and scope_kind = ${kind} and scope_id = ${id} and state = 'active' for update`;
  for (const old of previous) await tx`update decisions set state = 'superseded', data = jsonb_set(data, '{state}', '"superseded"') where n = ${old.n}`;
  const now = clock.now();
  const decision: Decision = {
    decisionId: `D${n}`,
    key: input.key,
    scope: input.scope,
    value: input.value,
    ...(input.why !== undefined ? { why: input.why } : {}),
    source: actor.source,
    by: actor.by,
    ...(actor.person ? { person: actor.person } : {}),
    ...(previous[0] ? { supersedes: `D${previous[0].n}` } : {}),
    state: "active",
    at: isoMs(now),
  };
  await tx`insert into decisions (n, key, scope_kind, scope_id, project_key, state, source, at_ms, data)
    values (${n}, ${input.key}, ${kind}, ${id}, ${project ? projectKey(project) : null}, 'active', ${actor.source}, ${now}, ${decision}::jsonb)`;
  await append(tx, clock, recordedEvent(decision, project));
  if (kind === "global" && refreshPolicy.has(input.key)) await wakeRefresh(tx);
  return decision;
}

/** Only what the asker sees: decisions are of the bots of whoever searches, and the workspace's. */
export async function decisionsSearch(tx: Tx, caller: Caller, input: DecisionsSearchInput): Promise<DecisionsSearchOutput> {
  if (input.scope) {
    const r = await decisionProject(tx, input.scope);
    if (r) requireRole(caller, "read", r.machineId);
  }
  const query = searchQuery(input.query);
  const lim = input.limit ?? 10;
  const found =
    query === undefined
      ? []
      : input.scope === undefined
        ? await tx<{ data: Decision }[]>`
            select data from decisions
            where state = 'active' and fts @@ to_tsquery('simple', ${query})
            order by ts_rank(fts, to_tsquery('simple', ${query})) desc, n desc limit ${lim}`
        : (() => {
            const [kind, id] = scopeColumns(input.scope);
            return tx<{ data: Decision }[]>`
              select data from decisions
              where state = 'active' and fts @@ to_tsquery('simple', ${query}) and scope_kind = ${kind} and scope_id = ${id}
              order by ts_rank(fts, to_tsquery('simple', ${query})) desc, n desc limit ${lim}`;
          })();
  const resolved = await found;
  const visible = await readable(tx, caller, resolved.map((row) => row.data));
  return { decisions: visible, ...(visible.length === 0 ? { next: NO_MATCH } : {}) };
}

export async function decisionsRecord(tx: Tx, caller: Caller, input: DecisionsRecordInput, clock: Clock): Promise<DecisionsRecordOutput> {
  const project = await decisionProject(tx, input.scope);
  if (!project) {
    if (!allowsEverywhere(caller, "operate")) throw new ToolError("forbidden", GLOBAL_REFUSED, "Record it at project scope, or use a key with an operate grant on * machines.");
  } else {
    requireRole(caller, "operate", project.machineId);
    if (input.scope.kind === "project" && !(await projectExists(tx, project))) throw unknownProject(project);
  }
  const decision = await record(tx, clock, input, project, actorOf(caller));
  return { decision, next: recordedNext(decision) };
}

/** The project's project- and workstream-scoped decisions in every state, newest first. */
export async function decisionsList(tx: Tx, caller: Caller, input: DecisionsListInput): Promise<DecisionsListOutput> {
  const r = input.projectRef;
  requireRole(caller, "read", r.machineId);
  const limit = input.limit ?? 50;
  const [exists, rows] = await Promise.all([
    projectExists(tx, r),
    tx<{ data: Decision }[]>`
      select data from decisions where project_key = ${projectKey(r)} and scope_kind in ('project', 'workstream') order by n desc limit ${limit}`,
  ]);
  if (!exists) throw unknownProject(r);
  const found = rows.map((row) => row.data);
  const titled = await workstreams(tx, found.flatMap((d) => (d.scope.kind === "workstream" ? [d.scope.workstreamId] : [])));
  const orders: DecisionOrder[] = [...titled].map(([workstreamId, w]) => ({ workstreamId, title: w.title }));
  return { decisions: found, orders, ...(found.length >= limit ? { truncated: true } : {}) };
}

/** The order's active decisions, newest first, in one read by its scope (what an order's page shows). */
export async function orderDecisions(tx: Tx, caller: Caller, r: ProjectRef, workstreamId: string, limit: number): Promise<Decision[]> {
  requireRole(caller, "read", r.machineId);
  return activeOrderDecisions(tx, r, workstreamId, limit);
}

export async function activeOrderDecisions(tx: Tx, r: ProjectRef, workstreamId: string, limit: number | null = null): Promise<Decision[]> {
  const rows = await tx<{ data: Decision }[]>`
    select data from decisions where project_key = ${projectKey(r)} and scope_kind = 'workstream' and scope_id = ${workstreamId} and state = 'active'
    order by n desc limit ${limit}`;
  return rows.map((row) => row.data);
}

/**
 * A person's revoke or new value, in one write. Never an agent's key: agents and leads record decisions, only a
 * person overturns one. With `value`, a new decision on its key and scope supersedes it; without, it is retired
 * with who and why, and its key goes unanswered again.
 */
export async function decisionsOverturn(tx: Tx, caller: Caller, input: DecisionsOverturnInput, clock: Clock): Promise<DecisionsOverturnOutput> {
  requireHuman(caller, "decisions_overturn");
  const id = input.decisionId;
  // A replacement takes the team's writes' turn before the row, as every record does: never the two the other way.
  if (input.value !== undefined) await tx`select 1 from counters where name = 'decisions' for update`;
  const old = await get(tx, id, true);
  if (!old || (await readable(tx, caller, [old])).length === 0) throw new ToolError("not_found", `No decision ${id}.`, "Call decisions_list for the bot's decisions.");
  const project = await decisionProject(tx, old.scope);
  if (project) requireRole(caller, "operate", project.machineId);
  else if (!allowsEverywhere(caller, "operate")) throw new ToolError("forbidden", GLOBAL_REFUSED, "Use a key with an operate grant on * machines.");
  if (old.state !== "active") throw notActive(id, old.state);
  const actor = actorOf(caller);
  if (input.value === undefined) {
    const overturned: Decision = { ...old, state: "retired", retired: { by: actor.by, ...(actor.person ? { person: actor.person } : {}), at: isoMs(clock.now()), why: input.why } };
    await tx`update decisions set state = 'retired', data = ${overturned}::jsonb where n = ${numberOf("D", id) ?? null}`;
    if (old.scope.kind === "global" && refreshPolicy.has(old.key)) await wakeRefresh(tx);
    await append(tx, clock, {
      at: overturned.retired?.at ?? overturned.at,
      type: "decision.retired",
      ...projectFields(project),
      summary: `${id} ${old.key} revoked`,
      data: { decisionId: id, key: old.key, scope: old.scope },
    });
    return { overturned, next: overturnedNext(old, undefined) };
  }
  const decision = await record(tx, clock, { key: old.key, scope: old.scope, value: input.value, why: input.why }, project, actor);
  return { overturned: { ...old, state: "superseded" }, decision, next: overturnedNext(old, decision) };
}
