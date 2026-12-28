// project_get (the hub's executor/tools.ts, with what the leads and train areas add through its hooks): without a
// projectId the projects the key reads; with one, the project's outcome: its threads as its machine's stream last
// wrote them (stale while the machine isn't live), its lead, profiles and open orders, and its repos' trains.
//
// No area of the hub leaves task threads out of the list, so neither does this.
import { cap } from "fleetd/hub/api/refusals";
import type { ProjectGetInput, ProjectGetOutput, ProjectRef } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import { allows, type Call, type Caller, requireRole, type Service, together, type Tx, unknownProject } from "../../area.ts";
import { memorySessions, sessionKey } from "../../artifacts/memory_sessions.ts";
import { workstreamsList } from "../../orders/workstreams.ts";
import { trains, trainState } from "../../train/records.ts";
import { threadsOf } from "../executor/store.ts";
import { freshness, LIMITS, markStale } from "./fresh.ts";
import type { Sources } from "./sources.ts";

async function projectsList(tx: Tx, caller: Caller, input: ProjectGetInput, sources: Sources): Promise<ProjectGetOutput> {
  if (input.machineId !== undefined) requireRole(caller, "read", input.machineId);
  const projects = (await sources.projects(tx, { machineId: input.machineId, query: input.query, shown: true })).filter((p) => allows(caller, "read", p.machineId));
  const shown = cap(projects, LIMITS.PROJECTS);
  return { projects: shown.items, ...(shown.truncated ? { truncated: true, next: "Narrow the list with machineId or query." } : {}) };
}

/** What the train area adds: the trains of the project's repos. */
async function trainsOf(tx: Tx, r: ProjectRef): Promise<{ fields: Partial<ProjectGetOutput>; truncated?: boolean }> {
  const own = (await trains(tx)).filter((t) => t.projectRef.machineId === r.machineId && t.projectRef.projectId === r.projectId);
  const states = await together(...own.slice(0, LIMITS.TRAINS).map((t) => trainState(tx, t.repo)));
  return { fields: states.length > 0 ? { trains: states } : {}, ...(own.length > LIMITS.TRAINS ? { truncated: true } : {}) };
}

/** What the leads area adds: the lead, the profiles its agents may run on, its open orders. */
async function leadOf(service: Service, tx: Tx, clock: Clock, r: ProjectRef, sources: Sources): Promise<{ fields: Partial<ProjectGetOutput>; truncated?: boolean }> {
  const [lead, profiles, open] = await together(
    sources.lead(service, tx, r),
    sources.profiles(tx, clock, r),
    workstreamsList(tx, { projectRef: r, state: "open", limit: LIMITS.OUTCOME_WORKSTREAMS + 1 }),
  );
  const fields: Partial<ProjectGetOutput> = {};
  if (lead) fields.lead = lead.lead;
  if (profiles) fields.profiles = profiles;
  if (open.length > 0) fields.workstreams = open.slice(0, LIMITS.OUTCOME_WORKSTREAMS);
  return { fields, ...(open.length > LIMITS.OUTCOME_WORKSTREAMS ? { truncated: true } : {}) };
}

export async function projectGet({ tx, caller, clock, service }: Call, input: ProjectGetInput, sources: Sources): Promise<ProjectGetOutput> {
  const { machineId, projectId } = input;
  if (machineId === undefined || projectId === undefined) return await projectsList(tx, caller, input, sources);
  requireRole(caller, "read", machineId);
  const r: ProjectRef = { machineId, projectId };
  const [{ stale, asOf }, project, trainExtra, leadExtra, rawThreads] = await together(
    freshness(tx, clock, machineId),
    sources.project(tx, r),
    trainsOf(tx, r),
    leadOf(service, tx, clock, r, sources),
    threadsOf(tx, r, LIMITS.OUTCOME_THREAD_SCAN),
  );
  if (!project) throw unknownProject(r);
  const extras = [trainExtra, leadExtra];
  const hidden = await memorySessions(tx, rawThreads);
  const threads = cap(
    rawThreads.filter((t) => !hidden.has(sessionKey(t))).map((t) => markStale(t, stale, asOf)),
    LIMITS.OUTCOME_THREADS,
  );
  const next = stale ? `Cached as of ${asOf}: ${machineId} is offline.` : "Call thread_tail for a thread's latest messages and actions.";
  const out: ProjectGetOutput = { project, threads: threads.items, stale, asOf, next };
  for (const extra of extras) Object.assign(out, extra.fields);
  if (threads.truncated || extras.some((e) => e.truncated)) out.truncated = true;
  return out;
}
