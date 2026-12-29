// One lead per project (the hub's hub/leads/index.ts and tools.ts): what other areas read of a
// project's lead, `workstream_list`, and `project_set` (the profiles a project's agents may run on, and its lead's
// own, which the projects area's profiles keep).
import type { ChatMessage, Lead, ProjectRef, ProjectSetInput, ProjectSetOutput, ThreadRef, ThreadSummary, WorkstreamListInput, WorkstreamListOutput } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { leadState } from "fleetd/hub/leads/lead_state";
import { cheapOff } from "fleetd/hub/tasks/cheap_rules";
import { speedFlags, speedOf } from "fleetd/shared/ai_models";
import { ToolError } from "fleetd/shared/errors";
import { allows, append, type Call, outside, requireRole, type Service, together, type Tx, unknownProject } from "../area.ts";
import { offered, picksOf, setPick } from "../projects/picks.ts";
import { type ServedModels, servedModels } from "../projects/models.ts";
import { profiles, runsOnLabel, seed } from "../projects/profiles.ts";
import { hostNames, mergeModeNext, setHowItMerges, setWhoMerges, whoMergesNext } from "../projects/settings.ts";
import { cheapHelpersOn, setCheapHelpers } from "../projects/store.ts";
import { restartWaiting } from "./chat.ts";
import { switchSoon } from "./fresh.ts";
import { leadGet, type LeadRow, leadOf as storedLead, leadsList, type StoredLead, threadOf } from "./lead_wakes.ts";
import { ports, SOURCE_ROWS } from "./ports.ts";

/** A project's lead as it is now: its state is read off its thread; stopped once its project is gone. */
async function withState(tx: Tx, service: Service | undefined, lead: StoredLead): Promise<Lead> {
  const sources = service === undefined ? SOURCE_ROWS : ports(service).sources;
  const [thread, project] = await together(sources.thread(tx, threadOf(lead)), sources.project(tx, lead.projectRef));
  return stated(lead, leadState(thread, project === undefined));
}

const stated = (lead: StoredLead, state: Lead["state"]): Lead => ({
  state,
  projectRef: lead.projectRef,
  threadId: lead.threadId,
  startedAt: lead.startedAt,
  ...(lead.lastWakeAt === undefined ? {} : { lastWakeAt: lead.lastWakeAt }),
  sessionGeneration: lead.sessionGeneration,
});

/** The project's lead with its state, or undefined when it has none. What orders and chat read. */
export async function leadOf(tx: Tx, service: Service, r: ProjectRef): Promise<Lead | undefined> {
  const lead = await leadGet(tx, r);
  return lead ? await withState(tx, service, lead) : undefined;
}

/** The project's lead with its state, and its thread on the machine it runs on (`threadOf`); undefined when it has none. */
export async function leadWithThread(tx: Tx, service: Service, r: ProjectRef): Promise<{ lead: Lead; thread: ThreadRef } | undefined> {
  const lead = await leadGet(tx, r);
  return lead ? { lead: await withState(tx, service, lead), thread: threadOf(lead) } : undefined;
}

/** The project's lead with its state, read off the rows: for an area that reads it with no instance at hand (orders). */
export async function leadRead(tx: Tx, r: ProjectRef): Promise<Lead | undefined> {
  const lead = await leadGet(tx, r);
  return lead ? await withState(tx, undefined, lead) : undefined;
}

/**
 * The profile the project's current lead session started on: the team's default for one started before fleetd kept
 * it, as the hub's `lookups` reads it (fleetd/hub/orders/index.ts).
 */
export async function leadProfileOf(tx: Tx, r: ProjectRef): Promise<string | undefined> {
  const [row] = await tx<{ profile: string | null }[]>`
    select coalesce(profile, (select name from profiles where is_default = 1)) as profile from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row?.profile ?? undefined;
}

/**
 * These projects' leads, each with its state (read off its thread and its project's row, as `leadRead`) and the
 * profile its session started on (the team's default for one started before fleetd kept it, as `leadProfileOf`), and its thread on the machine it runs on: one statement however many projects, for a
 * read that shows many (the orders board).
 */
export async function leadsRead(tx: Tx, refs: readonly ProjectRef[]): Promise<{ lead: Lead; profile: string | undefined; thread: ThreadRef }[]> {
  if (refs.length === 0) return [];
  const keys = refs.map((r) => ({ m: r.machineId, p: r.projectId }));
  const rows = await tx<(LeadRow & { profile: string | null; thread: ThreadSummary | null; present: boolean })[]>`
    select l.machine_id, l.project_id, l.thread_id, l.started_at, l.last_wake_at, l.session_generation, l.thread_machine,
      coalesce(l.profile, (select name from profiles where is_default = 1)) as profile, t.data as thread,
      exists (select 1 from projects p where p.machine_id = l.machine_id and p.project_id = l.project_id) as present
    from jsonb_to_recordset(${keys}::jsonb) as r(m text, p text)
    join leads l on l.machine_id = r.m and l.project_id = r.p
    left join threads t on t.machine_id = coalesce(l.thread_machine, l.machine_id) and t.thread_id = l.thread_id`;
  return rows.map((row) => {
    const lead = storedLead(row);
    return { lead: stated(lead, leadState(row.thread ?? undefined, !row.present)), profile: row.profile ?? undefined, thread: threadOf(lead) };
  });
}

/** Every project's lead, by machine and project. */
export async function leads(tx: Tx, service: Service): Promise<Lead[]> {
  // Every lead's thread and project read together, not one lead after another.
  return await together(...(await leadsList(tx)).map((lead) => withState(tx, service, lead)));
}

export async function workstreamList({ tx, caller, service }: Call, input: WorkstreamListInput): Promise<WorkstreamListOutput> {
  if (input.machineId !== undefined) requireRole(caller, "read", input.machineId);
  const limit = input.limit ?? 50;
  const r = input.machineId !== undefined && input.projectId !== undefined ? { machineId: input.machineId, projectId: input.projectId } : undefined;
  const listed = await ports(service).sources.orders(tx, { limit: r ? limit + 1 : 1000, ...(r ? { projectRef: r } : {}), ...(input.state ? { state: input.state } : {}) });
  const all = listed.filter(
    (w) =>
      allows(caller, "read", w.projectRef.machineId) &&
      (input.machineId === undefined || input.machineId === w.projectRef.machineId) &&
      (input.projectId === undefined || input.projectId === w.projectRef.projectId),
  );
  const truncated = all.length > limit;
  return { workstreams: all.slice(0, limit), ...(truncated ? { next: "Narrow the list with machineId, projectId or state.", truncated: true } : {}) };
}

/**
 * `project_set`: saves who merges its PRs (`merges`) and how (`mergeMode`), each a person's pick only, what the project allows besides the default
 * (`profiles`), the profile its lead starts on (`leadProfile`; `leadDefault` drops it, back to the team's), and starts
 * its lead again on it (`leadRestart`), and tells the clients. Outside a transaction: a Restart lead of a bot with no
 * lead whose messages wait starts that lead before it answers, once the settings committed (./chat.ts
 * `restartWaiting`), and answers how it went, or refuses with why it didn't start.
 */
export const projectSet = outside<"project_set">(async ({ caller, team, clock, service }, input) => {
  const served = input.leadProfile !== undefined || input.leadDefault === true || input.cheapHelpers === true ? await servedModels(service, team) : undefined;
  const set = await service.db.transaction(team, (tx) => projectSetIn({ tx, team, caller, clock, service }, input, served));
  if (!set.starting) return set.out;
  // A bot with no lead whose messages wait: its lead starts now, with no transaction open, and Restart says how it went.
  const said = await restartWaiting(service, team, { machineId: input.machineId, projectId: input.projectId }, set.starting);
  return { ...set.out, next: set.out.next === NOTHING ? said : `${set.out.next} ${said}` };
});

const NOTHING = "Nothing changed.";

/** `project_set` in its transaction; `starting`: the waiting message a Restart lead starts the bot's lead with, once it commits. */
async function projectSetIn({ tx, caller, clock, service }: Call, input: ProjectSetInput, served?: ServedModels): Promise<{ out: ProjectSetOutput; starting?: ChatMessage }> {
  requireRole(caller, "operate", input.machineId);
  const r = { machineId: input.machineId, projectId: input.projectId };
  const project = await ports(service).sources.project(tx, r);
  if (!project) throw unknownProject(r);
  await seed(tx, clock);
  const said: string[] = [];
  if (input.merges !== undefined) {
    await setWhoMerges(tx, clock, caller, project, input.merges);
    said.push(whoMergesNext(input.merges, await hostNames(tx, r)));
  }
  if (input.mergeMode !== undefined) {
    await setHowItMerges(tx, clock, caller, project, input.mergeMode);
    said.push(mergeModeNext(input.mergeMode));
  }
  // Its cheap-helpers switch (../tasks/ladder.ts), an admin's (../projects/admin_only.ts): on only where the models it
  // runs on are, as the catalog ships Sonnet and Haiku switched off.
  if (input.cheapHelpers !== undefined) {
    const off = input.cheapHelpers ? cheapOff(await offered(tx, served)) : undefined;
    if (off !== undefined) throw new ToolError("invalid", `${off}.`, "Switch it on in Settings › AI & models, then turn cheap helpers on again.");
    if (input.cheapHelpers !== (await cheapHelpersOn(tx, r))) {
      await setCheapHelpers(tx, r, input.cheapHelpers);
      console.info(`projects: ${r.projectId}'s cheap helpers turned ${input.cheapHelpers ? "on" : "off"}`);
    }
    said.push(input.cheapHelpers ? "Its routine jobs start on Sonnet, moving up to its Agents pick on a failure." : "Its cheap helpers are off: every job runs on its Agents pick.");
  }
  let blocked: string | undefined;
  // An app from before Settings › AI still sends what a bot allows: every model may run now, so it changes nothing.
  if (input.leadProfile !== undefined || input.leadDefault === true) {
    const name = input.leadDefault === true ? undefined : input.leadProfile;
    const picked = name === undefined ? undefined : await profiles.byName(tx, name);
    if (name !== undefined && picked === undefined) throw new ToolError("invalid", `No profile is named ${name}.`, "Pick its model on the bot's Models instead.");
    await setPick(tx, clock, r, "leads", picked ? { model: picked.model, ...speedFlags(speedOf(picked)), reasoning: picked.effort } : null, served);
    const lead = await profiles.leadProfileFor(tx, clock, r, served);
    const [status] = await tx<{ switch_error: string | null }[]>`select switch_error from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    blocked = status?.switch_error ?? undefined;
    await append(tx, clock, {
      at: isoMs(clock.now()),
      type: "project.settings",
      machineId: r.machineId,
      projectId: r.projectId,
      summary: `${project.title}: saved ${runsOnLabel(lead)} for the lead`,
      data: { leadProfile: picked?.name ?? null },
    });
    said.push(blocked ? `Saved ${runsOnLabel(lead)}. ${blocked}` : `Its lead runs on ${runsOnLabel(lead)}${input.leadRestart === true ? "" : " automatically, keeping its chat, memory and orders"}.`);
  }
  let starting: ChatMessage | undefined;
  if (input.leadRestart === true && !blocked) {
    const did = await switchSoon(tx, service, r);
    if (did === "switching") said.push("Its lead starts again on it now, its turn under way stopped first; it keeps its chat, memory and orders.");
    else if (did === "none") said.push("It has no lead yet: its first message starts it.");
    else starting = did.starting;
  }
  const own = (await picksOf(tx, r)).leads;
  const allowed = (await profiles.list(tx)).map((p) => p.name);
  const out = { profiles: allowed, ...(own ? { leadProfile: (await profiles.leadProfileFor(tx, clock, r, served)).name } : {}), next: said.join(" ") || NOTHING };
  return starting ? { out, starting } : { out };
}
