// The ledger's lead calls, `decide` and `decisions_search` (the hub's hub/ledger/calls.ts and the end of its
// ledger/tools.ts), for a caller the link attributed to its project: what `fleetd decide` and `fleetd decisions search`
// send. The leads area answers the machine link's `lead_call` by op and hands these theirs, decoded.
//
// A lead's decision is written as the lead (`source: "lead"`, `by: lead:<machineId>/<projectId>`), in the same one
// write per team as every other (./decisions.ts `record`). A lead reads its own project's decisions and the global
// ones, never another project's.
import type { Decision, DecisionScope, ProjectRef } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { SEARCH_LIMIT } from "fleetd/hub/ledger/rules";
import { ToolError } from "fleetd/shared/errors";
import { numberOf, type Service, type Tx } from "../area.ts";
import { workstreamGet, workstreamsList } from "../orders/workstreams.ts";
import { get, projectKey, record, searchQuery } from "./decisions.ts";

/** A lead call this area answers: in the team of the machine that made it, for the agent the link found. */
export type LeadCallHandler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** `fleetd decide`'s call (the hub's `DecideCall`), as the link decoded it. */
type DecideCall = { key: string; value: string; why?: string; scope?: "project" | "workstream"; workstreamId?: string };
/** `fleetd decisions search`'s call. */
type DecisionsSearchCall = { query: string };

const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** `fleetd decide` without --workstream: the project's only open workstream, else the caller must say. */
async function decideWorkstream(tx: Tx, r: ProjectRef, id: string | undefined): Promise<string> {
  if (id !== undefined) {
    // A workstream named in a call must be one of the caller's own.
    const owner = (await workstreamGet(tx, id))?.projectRef;
    if (owner && sameProject(owner, r)) return id;
    throw new ToolError("not_found", `There is no workstream ${id} in your bot.`, "Use a workstream id from the digest at the top of your last wake.");
  }
  const open = await workstreamsList(tx, { projectRef: r, state: "open", limit: 2 });
  if (open.length === 1) return (open[0] as { workstreamId: string }).workstreamId;
  throw new ToolError(
    "invalid",
    open.length === 0 ? "Your bot has no open workstream to scope this decision to." : "Your bot has several open workstreams.",
    "Pass workstreamId W<n> from your digest, or scope project for a bot-wide decision.",
  );
}

async function decide(service: Service, team: string, caller: LeadCaller, call: DecideCall): Promise<{ decision: Decision }> {
  const r = caller.projectRef;
  return await service.db.transaction(team, async (tx) => {
    const scope: DecisionScope = call.scope === "project" ? { kind: "project", projectRef: r } : { kind: "workstream", workstreamId: await decideWorkstream(tx, r, call.workstreamId) };
    const input = { key: call.key, scope, value: call.value, ...(call.why !== undefined ? { why: call.why } : {}) };
    return { decision: await record(tx, service.clock, input, r, { source: "lead", by: caller.by }) };
  });
}

/** The decision `id` when it is global or recorded in `r` (project or workstream scope), in any state. */
async function getIn(tx: Tx, id: string, r: ProjectRef): Promise<Decision | undefined> {
  const [row] = await tx<{ data: Decision }[]>`
    select data from decisions where n = ${numberOf("D", id) ?? 0} and (scope_kind = 'global' or project_key = ${projectKey(r)})`;
  return row?.data;
}

/** Within the project's chain (its own decisions and the global ones), or one decision by its id, whole. */
async function decisionsSearch(service: Service, team: string, caller: LeadCaller, call: DecisionsSearchCall): Promise<{ decisions: Decision[] }> {
  const r = caller.projectRef;
  const query = call.query.trim();
  return await service.db.transaction(team, async (tx) => {
    if (numberOf("D", query) !== undefined) {
      const decision = await getIn(tx, query, r);
      if (decision) return { decisions: [decision] };
      if (await get(tx, query)) throw new ToolError("forbidden", `${query} is another bot's decision.`, "Search this bot's decisions; ask your lead about another bot's.");
      throw new ToolError("not_found", `No decision ${query}.`);
    }
    const words = searchQuery(call.query);
    if (words === undefined) return { decisions: [] };
    const rows = await tx<{ data: Decision }[]>`
      select data from decisions
      where state = 'active' and fts @@ to_tsquery('simple', ${words}) and (scope_kind = 'global' or project_key = ${projectKey(r)})
      order by ts_rank(fts, to_tsquery('simple', ${words})) desc, n desc limit ${SEARCH_LIMIT}`;
    return { decisions: rows.map((row) => row.data) };
  });
}

export const LEAD_CALLS: Record<"decide" | "decisions_search", LeadCallHandler> = {
  decide: (service, team, caller, call) => decide(service, team, caller, call as unknown as DecideCall),
  decisions_search: (service, team, caller, call) => decisionsSearch(service, team, caller, call as unknown as DecisionsSearchCall),
};
