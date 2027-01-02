// A lead's fresh session and its profile switch (the hub's hub/leads/index.ts `cold`, `mcpChanged`, `accountMoved`,
// `freshDue`, `freshIfDue`, `profileChanged`, `switchReady`, `switchIfDue` and `markProfileSwitches`):
// a lead idle for over an hour (its prompt cache is gone), or whose MCP servers changed, or whose Claude
// account moved (a team key saved since its bot was made without one), or whose profile switch is due,
// takes its next wake or chat message in a new session, which starts with the chat's recent lines (one whose node no
// longer has its thread counts as cold); a lead marked to switch profiles starts again on the current one without waiting for idle,
// with the chat's recent lines and the hub's started-again line, the person's messages it never answered marked
// so (a Restart lead mid-turn waits, bounded, for the stopped turn to settle first). Beyond the hub: a lead
// whose session is dead (`dead`: also one its node refused a write to as unknown) takes the next chat message in a new
// session the same way, with every message for the lead since it last answered (`unanswered`), oldest first: what its
// dead session was handed and never answered goes in again, and the chat's recent lines leave those out. One whose
// start didn't come up but whose node still has its session is not dead: its node keeps the person's message and
// sends it with the next write.
//
// What the hub keeps, and where it is here:
// - Its one promise chain around a start: the project's lease (./start.ts `locked`), so one fresh session starts.
// - What a session's MCP servers were (`lead_mcp`, as the hub's row, kept as it launches: ./start.ts `launch`) and
//   what it was launched with (`leads.profile_launched`), and the switch mark (`leads.switch_due`).
// - The marking itself, which the hub does only as it restarts from Settings (`markProfileSwitches`): the service has
//   no restart of its own, so a change of the profile leads run on marks them instead, once it has
//   committed (`leads.mark_switches`, queued by the projects area's profile tools). Beyond the hub.
//   A bot's own pick (`project_set` leadProfile) is such a change too: its lead
//   switches immediately, with writes held until the replacement owns the row.
// - A lead started ahead of its first message (./start.ts `startAhead`) in another role than its bot has now, before
//   its first turn (`aheadStale`): its next turn is a fresh session too, as the hub's `freshDue` says. One whose bot
//   only got its repos since keeps its session (./start.ts `aheadNote`).
// - Each fresh session logs why it started (`due`), with its team, for the logs.
// - A wake that finds a fresh session due: the hub starts it in the wake's own step. Here the wake's job holds a
//   transaction, so it hands its triggers to `leads.fresh`, an outside job; one that finds it no longer due, or whose
//   launch fails, gives them back to an ordinary wake.
import { offClaude } from "../tasks/model_provider.ts";
import type { AiModelRef, ChatMessage, HubEvent, Lead, ProjectRef, ThreadRef, ThreadSummary } from "fleetd/contracts";
import { capacityLostFor } from "../vault/account_stop.ts";
import type { RunInfo } from "fleetd/shared/sessions";
import { projectKey } from "fleetd/hub/approvals/request";
import { POLICY_TZ_KEY, zone } from "fleetd/hub/attention/quiet";
import { leadState } from "fleetd/hub/leads/lead_state";
import { recap, startedAgain, unanswered as unansweredOf } from "fleetd/hub/leads/recap";
import type { ResultLines } from "./owed.ts";
import { chatOrigin, type Origin, wakeOrigin } from "./requester.ts";
import type { StoredLead } from "./lead_wakes.ts";
import type { Zone } from "fleetd/hub/leads/zone_text";
import type { LeadMcpSet } from "fleetd/hub/mcp_servers/model";
import { calledIn, newSince } from "fleetd/hub/mcp_servers/model";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { companyOf, type RunsOn, speedFlags, speedOf } from "fleetd/shared/ai_models";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { ToolError } from "fleetd/shared/errors";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { machineLink } from "../link/area.ts";
import { offerTo } from "../machines/node_update.ts";
import { executors } from "../tasks/executor/index.ts";
import { tracked } from "../tasks/executor/store.ts";
import { chatRequestId, machineBack } from "../tasks/queue/index.ts";
import { TICK as USAGE_TICK } from "../tasks/usage/usage.ts";
import { addJob, append, eventsFirst, failure, jobNow, outsideJob, soonKind, type Run, type Service, together, type Tx } from "../area.ts";
import { nowOf } from "../db.ts";
import { forEveryBot } from "../hidden.ts";
import { globalValue } from "../automations/seams.ts";
import { connectionBrokenWake, recordActivity, stopOf } from "../chat/activity.ts";
import { ports as chatPorts } from "../chat/ports.ts";
import { finishDraft } from "../orders/draft_delivery.ts";
import { adoptDrafts, legacyDrafts } from "./legacy_drafts.ts";
import { privateMemory } from "../chat/memory_events.ts";
import { held, leadAsleep, retell, setDelivery } from "../chat/messages.ts";
import { payer } from "./dispatch.ts";
import type { Addressed } from "../chat/whom.ts";
import { type LeadSet, leadSet } from "../mcp_servers/store.ts";
import { failedFor } from "../mcp_servers/tests.ts";
import { computerSessions, computerStarts, heldAt } from "../plugs.ts";
import { leaveLine, moveOpen, nextInLine, onlyWaits, takeBackYeses } from "../plugs/leads.ts";
import { heldSaid, stoppedFor } from "../plugs/tasks.ts";
import { type CapacitySwitch, replacement, reset } from "../projects/capacity.ts";
import { endpointReached } from "../projects/connections.ts";
import { cachedServed, type ServedModels, servedModels } from "../projects/models.ts";
import { agentsPin, profileFor } from "../projects/picks.ts";
import { kept } from "../projects/store.ts";
import { leadMoved } from "../vault/claude_accounts.ts";
import { folderHeads, folderPaths } from "./folder_copies.ts";
import { followSkippedEnd } from "./follow.ts";
import { unsentAgain } from "./move_writes.ts";
import { providerReason } from "./run_failed.ts";
import { failedTurnFor, markFailedTurns } from "./unanswered.ts";
import { leadGet, recoveryFor, renderWake, rewake, threadOf, type Trigger, wakeLead, woken } from "./lead_wakes.ts";
import { releaseLimits } from "../train/review_lead.ts";
import * as stranded from "../train/stranded.ts";
import { validRedTriggers } from "../train/main_red.ts";
import { launchedSettings, type LeadProfile, ports, type ThreadKey } from "./ports.ts";
import { textsOf } from "./chat.ts";
import { ownAgain, ownNext, ownWaiting } from "./own_turn.ts";
import { prompts } from "./prompts.ts";
import { replayTurns, stoppedSince } from "./recovery.ts";
import { carriedInto } from "./reply.ts";
import { aheadStale, aheadUnrun, endAhead, endReplaced, launchedOf, launchRefusal, locked, moveBusy, relaunch, sessionSettings, stagedFolderChanged, switchBlocker, switchLaunch } from "./start.ts";

/** A lead idle this long has lost its prompt cache: its next turn starts a fresh session (the hub's LEAD_FRESH_AFTER_MS). */
export const FRESH_AFTER_MS = 3_600_000;
/** The most a Restart lead waits for the turn it stopped to settle before the new session starts (the hub's). */
const SETTLE_MS = 10_000;
/** How often it looks. */
const SETTLE_POLL_MS = 200;

export const FRESH_JOB = "leads.fresh";
export const SWITCH_JOB = "leads.switch";
// Only workers that understand capacity waits may start or resume a hosted Google switch.
export const SWITCH_WAIT_JOB = "leads.switch_wait";
export const MARK_JOB = "leads.mark_switches";

async function queueSwitch(tx: Tx, projectRef: ProjectRef, on: string, model?: string) {
  const google = on === RUNNER_ID && model && companyOf(model) === "google";
  await addJob(tx, google ? SWITCH_WAIT_JOB : SWITCH_JOB, { projectRef });
  // An older worker may already hold a leads.switch job for the previous pick. Leave it nothing
  // due until a wait-aware worker holds the lead lock. Reserve the launch id without starting its timer.
  if (google) await tx`update leads set switch_due = 0, switch_candidate = gen_random_uuid()
    where machine_id = ${projectRef.machineId} and project_id = ${projectRef.projectId}
      and switch_id is null and switch_candidate_ms is null`;
}

soonKind(SWITCH_JOB, true);
soonKind(SWITCH_WAIT_JOB, true);
soonKind(MARK_JOB, true);

const confirmationWait = { ms: 45_000 };
type Row = { capacity_switch: CapacitySwitch | null; model_rejected: boolean; model_handoff: string | null; switch_id: string | null; switch_candidate: string | null; switch_candidate_ms: string | null; switch_recovery: string | null; switch_target: string | null; switch_error: string | null; switch_resume: boolean; profile: string | null; profile_launched: string | null; switch_due: string };
type Changed = { before: LeadMcpSet; now: LeadMcpSet };

// `asking`, `judged`: what a lead of a bot that asks was told to ask for (../mcp_servers/store.ts `leadSet`). Absent
// from a row of a lead that started without them, on Never or before leads had them: it differs by them and starts
// afresh once, as for a connection that changed, with nothing of its chat lost.
// `accounts`: the address its Google connections were signed in with, which its tools say; one of a release before that
// is kept as it runs (the hub's `sameSet`).
// `agents`: the model its agents were pinned to when its prompt was written. Absent on Auto and from a row of a release
// before it: a lead of a bot with a pin starts afresh once, as what its session was told isn't known.
const canon = (s: LeadSet, before = s) =>
  JSON.stringify({ userServers: s.userServers, servers: Object.fromEntries(Object.entries(s.servers).sort(([a], [b]) => (a < b ? -1 : 1))), ...(s.asking?.length ? { asking: [...s.asking].sort(), judged: s.judged } : {}), ...(before.accounts ? { accounts: Object.entries(s.accounts ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)) } : {}), ...(s.agents ? { agents: s.agents } : {}) });

async function rowOf(tx: Tx, r: ProjectRef): Promise<Row | undefined> {
  const [row] = await tx<Row[]>`select capacity_switch, profile, profile_launched, switch_due, switch_id, switch_candidate, switch_candidate_ms, switch_recovery, switch_target, switch_error, switch_resume, model_handoff, model_rejected from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row;
}

export async function launchProfile(tx: Tx, service: Service, bot: ProjectRef, served?: ServedModels, fresh = false): Promise<LeadProfile> {
  const picked = await ports(service).starts.leadProfile(tx, service.clock, bot, served);
  return sessionProfile(picked, await rowOf(tx, bot), service.clock, fresh);
}

function sessionProfile(picked: LeadProfile, row: Row | undefined, clock: Clock, fresh = false): LeadProfile {
  const change = row?.capacity_switch;
  if (!change || change.original !== launchedOf(picked)) return picked;
  if (fresh && (!change.limited[0]?.until || reset(change, clock))) return picked;
  return change.profile;
}

export async function switchCapacity({ tx, clock, service, team }: Run, lead: StoredLead, event: HubEvent): Promise<boolean> {
  if (!capacityLostFor(event)) return false;
  const bot = lead.projectRef;
  const thread = threadOf(lead);
  const on = thread.machineId;
  if (on === RUNNER_ID && (await heldSaid(tx) || await heldAt(tx, clock.now()) || await stoppedFor(tx, { projectId: bot.projectId }))) return false;
  const current = await leadGet(tx, bot, "update");
  if (current?.threadId !== thread.threadId || threadOf(current).machineId !== on || await stoppedSince(tx, bot, event.seq)) return false;
  const row = await rowOf(tx, bot);
  if (!row || Number(row.switch_due) || row.switch_candidate || row.switch_id || row.model_rejected || await moveOpen(tx, bot)) return false;
  const last = await tracked(tx, thread);
  const run = (event.data as { runId?: string } | undefined)?.runId;
  const latest = last?.activeRunId ?? last?.runId;
  if (run && latest && run !== latest) return false;
  const served = cachedServed(service, team);
  const picked = await ports(service).starts.leadProfile(tx, clock, bot, served);
  const launched = launchedSettings(row.profile_launched) ?? picked;
  const actual = { model: last?.leadModel ?? last?.summary.model ?? launched.model, effort: last?.summary.effort ?? launched.effort };
  const caps = (await machineLink(tx, on))?.capabilities;
  const project = await ports(service).sources.project(tx, bot);
  if (!project) return false;
  const next = await replacement(tx, clock, event, bot, "leads", actual, launchedOf(picked), row.capacity_switch, served, async ({ model }) =>
    !switchBlocker(on, caps, model) && !(await launchRefusal(tx, service, bot, "switched", { project, launchModel: model, alternative: true }, on)));
  if (!next) return false;
  await tx`update leads set capacity_switch = ${next}::jsonb, switch_due = 1, switch_resume = true, switch_error = null,
    switch_target = null, switch_recovery = null, switch_candidate = null, switch_candidate_ms = null
    where machine_id = ${bot.machineId} and project_id = ${bot.projectId}`;
  await queueSwitch(tx, bot, on, next.profile.model);
  return true;
}

/** The lead's switch mark (the hub's `switchMark`): 1 while its profile switch is due, 2 when a person asked it to start
 * again (`project_set` leadRestart, whatever its profile), 3 for a rejected runner identity, 0 for none. */
const markOf = async (tx: Tx, r: ProjectRef): Promise<number> => Number((await rowOf(tx, r))?.switch_due ?? 0);

/** A deferred pick leaves the previous session serving; an idle refresh must not bypass the compatibility gate. */
export async function switchOwnsRefresh(tx: Tx, r: ProjectRef): Promise<boolean> {
  const row = await rowOf(tx, r);
  return !!row && (Number(row.switch_due) === 1 || Number(row.switch_due) === 3 || row.switch_candidate !== null || row.switch_error !== null);
}

/** A marked lead still has a reason to start again: a person asked, or its profile changed since its session started. */
async function switchWanted(tx: Tx, service: Service, clock: Clock, r: ProjectRef, lead: StoredLead, served?: ServedModels): Promise<boolean> {
  const row = await rowOf(tx, r);
  return Number(row?.switch_due) === 2 || !row?.profile_launched || (await profileChanged(tx, service, clock, r, lead, served));
}

/** While the lead is idle, or its node no longer has its thread (`gone`): since when its thread last moved. */
async function idle(tx: Tx, service: Service, r: ProjectRef, lead: StoredLead): Promise<{ since?: number; gone?: true } | undefined> {
  const thread = await ports(service).sources.thread(tx, threadOf(lead));
  if (!thread || (!thread.stale && leadState(thread, false) !== "idle")) return undefined;
  const since = parseMs(thread.lastProgressAt);
  return { ...(since === undefined ? {} : { since }), ...(thread.stale ? { gone: true as const } : {}) };
}

/**
 * Whether the lead's last turn failed (its thread's status): no turn is under way, so a profile switch reaches it as it
 * reaches an idle lead. Else a lead whose every turn fails (for example, its key is out of credit) stays on the session
 * that fails, whatever profile the workspace or its bot picked.
 */
async function lastFailed(tx: Tx, service: Service, lead: StoredLead): Promise<boolean> {
  return (await ports(service).sources.thread(tx, threadOf(lead)))?.status === "failed";
}

/**
 * Whether the lead's thread runs off Claude (the hub's `threadOffClaude`): by its model as the thread last had it, else
 * the one its session was launched with. Such a lead runs on that provider's sign-in or key, which Claude's account
 * changes don't move, whether or not its thread recorded that account (one on a bot's own key or a machine's sign-in
 * records none, or a Claude account's).
 */
async function threadOffClaude(tx: Tx, service: Service, r: ProjectRef, lead: StoredLead): Promise<boolean> {
  return offClaude(await threadModel(tx, service, r, lead));
}

/** The model the lead's thread last had, else the one its session was launched with; undefined when neither names one. */
export async function threadModel(tx: Tx, service: Service, r: ProjectRef, lead: StoredLead): Promise<string | undefined> {
  const model = (await ports(service).sources.thread(tx, threadOf(lead)))?.model;
  if (model !== undefined) return model;
  const launched = (await rowOf(tx, r))?.profile_launched;
  try {
    return launched == null ? undefined : ((JSON.parse(launched) as { model?: string | null }).model ?? undefined);
  } catch {
    return undefined;
  }
}

/** While the lead is idle and its MCP servers, or the model its agents are pinned to, differ from those its session
 * started with: before and now. */
async function mcpChanged(tx: Tx, r: ProjectRef, lead: StoredLead, isIdle: boolean): Promise<Changed | undefined> {
  const [set, pin] = await together(leadSet(tx, r), agentsPin(tx, r));
  const now: LeadSet = { ...set, ...pin };
  const [row] = await tx<{ thread_id: string; data: LeadSet }[]>`select thread_id, data from lead_mcp where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (!row || row.thread_id !== lead.threadId) {
    await tx`insert into lead_mcp (machine_id, project_id, thread_id, data) values (${r.machineId}, ${r.projectId}, ${lead.threadId}, ${now}::jsonb)
      on conflict (team_id, machine_id, project_id) do update set thread_id = excluded.thread_id, data = excluded.data`;
    return undefined;
  }
  return canon(row.data) !== canon(now, row.data) && isIdle ? { before: row.data, now } : undefined;
}

/**
 * Whether the project's lead profile (its bot's pick, else the team's) is another, or has another model, effort or
 * fast mode, than the lead's session started on. A session from before the service kept what it was launched with: its
 * profile's name differs, or the profile was edited since the session started.
 */
export async function profileChanged(tx: Tx, service: Service, clock: Clock, r: ProjectRef, lead: StoredLead, served?: ServedModels): Promise<boolean> {
  const row = await rowOf(tx, r);
  const now = sessionProfile(await ports(service).starts.leadProfile(tx, clock, r, served), row, clock);
  if (row?.profile_launched != null) return sessionSettings(row.profile_launched) !== sessionSettings(launchedOf(now));
  return (row?.profile != null && row.profile !== now.name) || (parseMs(now.updatedAt ?? "") ?? 0) > (parseMs(lead.startedAt) ?? 0);
}

function switchFailure(error: ThreadSummary["lastError"]): string | undefined {
  if (providerReason(error?.message)) return "This model’s account is out of credit.";
  if (error?.class === "usage_limit" || error?.class === "rate_limit") return "This model’s account has reached its usage limit. Try again later or choose another model.";
  if (error?.class === "pool_exhausted") return "No account is available for this model. Choose another model.";
  if (error?.class === "network") return "The computer couldn't reach the provider. Check its connection or choose another model.";
  return undefined;
}

/** Session identity comes from the machine's summary, never from the picker. In particular a hosted launch
 * acknowledgement precedes the box starting. An asleep bot has no running model and no switch to wait on. */
export async function switchState(tx: Tx, service: Service, r: ProjectRef, served?: ServedModels): Promise<{
  leadRunning?: AiModelRef; leadRestarting?: true; leadSwitchError?: string;
}> {
  const lead = await leadGet(tx, r);
  if (!lead) return {};
  const row = await rowOf(tx, r);
  const thread = await ports(service).sources.thread(tx, threadOf(lead));
  if (row?.switch_error) return { leadSwitchError: row.switch_error };
  if (row?.switch_candidate && row.switch_candidate_ms !== null && !Number(row.switch_due)) {
    const running = row.profile_launched && thread && !thread.asleep && !thread.stale && launchedModel(row.profile_launched);
    return { leadRestarting: true, ...(running ? { leadRunning: running } : {}) };
  }
  if (thread?.asleep && !row?.switch_id && thread.status !== "failed") return {};
  const switching = !!Number(row?.switch_due) || (await profileChanged(tx, service, service.clock, r, lead, served));
  if (switching) return { leadRestarting: true };
  if (row?.model_handoff && thread?.status === "failed") return { leadSwitchError: switchFailure(thread.lastError) ?? "The lead’s last turn failed. Check the provider in Settings › AI & models, then select the model again." };
  if (threadOf(lead).machineId === RUNNER_ID) {
    const [box] = await tx<{ state: string; starting: boolean; failed: boolean; reason: string | null }[]>`select s.state, b.session_id is not null as starting, (b.error is not null and b.capacity_ms is null) as failed, b.reason
      from ${computerSessions(tx)} s left join ${computerStarts(tx)} b using (team_id, session_id) where s.session_id = ${lead.threadId}`;
    // Held for something it only waits for: no model's failure, and the chat says what holds it.
    if (box?.failed && onlyWaits(box.reason ?? "")) return {};
    if (box?.failed) return { leadSwitchError: "The lead's computer couldn't start. Check the provider in Settings › AI & models. Fleetd will retry." };
    if (box?.starting || box?.state === "starting") return { leadRestarting: true };
    if (box?.state !== "live") return {};
  }
  if (thread?.stale || !row?.profile_launched) return {};
  const actual = (await tracked(tx, threadOf(lead)))?.leadModel;
  if (!actual) {
    if (!row.model_handoff) return {};
    const [last] = await tx<{ type: string; error: ThreadSummary["lastError"] }[]>`
      select type, data #> '{data,error}' as error from events where machine_id = ${threadOf(lead).machineId} and thread_id = ${lead.threadId}
        and type in ('thread.started', 'thread.completed', 'thread.interrupted', 'thread.failed', 'thread.usage_limited')
      order by seq desc limit 1`;
    // A provider names its model only once a turn begins, so an idle switch would read as switching until somebody
    // wrote. Until a turn has ended without that, the session that is up runs what it was launched on.
    const ended = thread?.lastError || (last !== undefined && last.type !== "thread.started" && last.type !== "thread.interrupted");
    const launched = ended ? undefined : launchedModel(row.profile_launched);
    if (launched) return { leadRunning: launched };
    if (service.clock.now() - (parseMs(lead.startedAt) ?? 0) < 60_000) return { leadRestarting: true };
    return { leadSwitchError: switchFailure(thread?.lastError ?? last?.error) ?? "The computer hasn't confirmed this model. Try again or choose another model." };
  }
  const started = launchedModel(row.profile_launched);
  if (!started) return {};
  if (started.model !== actual) return { leadSwitchError: "The computer reported a different model. Update the computer or choose another model." };
  return { leadRunning: started };
}

/** The model a session was launched on, with its speed; none when its launch named none. */
function launchedModel(launched: string): AiModelRef | undefined {
  try {
    const started = JSON.parse(launched) as AiModelRef;
    return started?.model ? { model: started.model, ...speedFlags(speedOf(started)) } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What makes the lead's next turn a fresh session: it is cold, its MCP servers changed, its Claude account moved, its
 * switch is due, or it was started ahead in another role than its bot has now; with why, for the log.
 */
async function due(tx: Tx, service: Service, clock: Clock, r: ProjectRef, served?: ServedModels): Promise<{ lead: StoredLead; why: string; changed?: Changed; unrun?: true } | undefined> {
  const lead = await leadGet(tx, r);
  if (!lead) return undefined;
  // Never bypass the switch barrier with an ordinary chat or wake refresh.
  if (await switchOwnsRefresh(tx, r)) return undefined;
  const quiet = await idle(tx, service, r, lead);
  const changed = await mcpChanged(tx, r, lead, quiet !== undefined);
  // Its thread gone counts as cold: its prompt cache went with it (the hub's `cold`).
  const cold = quiet?.gone === true || (quiet?.since !== undefined && clock.now() - quiet.since > FRESH_AFTER_MS);
  // A lead whose last turn failed counts as well as an idle one: no turn is under way. A turn Claude refused for its
  // sign-in ends so, and so does each turn on a key out of credit, which only a switch of profile gets it out of.
  const settled = quiet !== undefined || (await lastFailed(tx, service, lead));
  const switching = settled && (await markOf(tx, r)) !== 0 && (await switchWanted(tx, service, clock, r, lead, served));
  // It would launch now on another Claude account than its thread did: a team key saved since its bot was made
  // without one (the hub's `accountMoved`), so the next turn runs on the key, never in the session that had no login.
  // A Gemini or OpenAI lead runs on that provider's account, which Claude's changes don't move: by its model, or by
  // its thread's account (`leadMoved`).
  const moved = settled && !(await threadOffClaude(tx, service, r, lead)) && (await leadMoved(tx, threadOf(lead).machineId, lead.threadId));
  const stale = await aheadStale(tx, service, lead);
  if (!changed && !cold && !switching && !moved && !stale) return undefined;
  // Why, for the log a fresh session leaves (`freshIf`): a restart nobody can explain is a bug nobody can find.
  const why = [
    cold ? (quiet?.gone ? "its session is gone from its machine" : "it was idle over an hour") : undefined,
    changed ? "its MCP servers or its agents' model changed" : undefined,
    switching ? "its profile switch is due" : undefined,
    moved ? "its Claude account moved" : undefined,
    stale ? `its ${stale} changed after it was started ahead` : undefined,
  ].filter((x) => x !== undefined);
  // A session started ahead that never ran a turn, whatever makes the next one fresh (its role changed, or an hour
  // passed): it ends once the fresh one is up.
  return { lead, why: why.join(", "), ...(changed ? { changed } : {}), ...((await aheadUnrun(tx, lead)) !== undefined ? { unrun: true as const } : {}) };
}

/** Whether the lead's next turn starts a fresh session (the hub's `freshDue`). */
export async function freshDue(tx: Tx, service: Service, clock: Clock, r: ProjectRef, served?: ServedModels): Promise<boolean> {
  return (await due(tx, service, clock, r, served)) !== undefined;
}

/** The chat's zone as the hub's leads/zone.ts `ofChat`: its last human writer's own, else `policy.tz`, else UTC. */
export async function zoneOf(tx: Tx, r: ProjectRef): Promise<Zone> {
  const [mine] = await tx<{ tz: string | null }[]>`
    select p.tz from chat_messages m join people p on p.person_id = m.data #>> '{person,personId}'
    where m.machine_id = ${r.machineId} and m.project_id = ${r.projectId} and m.data ->> 'author' = 'human'
    order by m.seq desc limit 1`;
  const own = mine?.tz ? zone(mine.tz) : undefined;
  if (own) return { tz: own, source: "device" };
  const policy = await globalValue(tx, POLICY_TZ_KEY);
  const team = policy === undefined ? undefined : zone(policy);
  return team ? { tz: team, source: "policy" } : { tz: "UTC", source: "hub" };
}

const separateOrderHistory = (tx: Tx) => tx`exists (select 1 from workstreams where chat_messages.data ->> 'history' = 'order'
  and chat_messages.source = 'order:W' || workstreams.n and workstreams.machine_id = chat_messages.machine_id
  and workstreams.project_id = chat_messages.project_id and not (workstreams.data ? 'brief'))`;

/** The most messages a lead that starts takes as unanswered (`unanswered`): the newest; older ones stay in its recap. */
const UNANSWERED_MAX = 12;

/**
 * The chat's messages for its lead from after the lead's last reply up to `message`, oldest first, `message` left out:
 * those no turn answered (a person's, or another bot's lead's or an agent's held for it; never a note of what this
 * lead sent elsewhere, nor what the person's own Stop ended), less those a capacity move's launch carried to a machine removed since (`openOf`) and those
 * whose turn failed before it replied. At most UNANSWERED_MAX, the newest.
 */
export async function unanswered(tx: Tx, r: ProjectRef, message: ChatMessage): Promise<ChatMessage[]> {
  const rows = await tx<{ data: ChatMessage; held: string }[]>`
    select data, held from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq < ${message.seq}
      and seq > coalesce((select max(seq) from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'lead'), 0)
      and data ->> 'author' in ('human', 'agent') and (data #>> '{lead,to}') is null and not data ? 'turnStopped'
      and not ${separateOrderHistory(tx)}
      and not exists (select 1 from queued_writes q where q.client_request_id = ${chatRequestId("")} || (chat_messages.data ->> 'messageId'))
      and not exists (select 1 from lead_unsent_messages u where u.bot_machine_id = ${r.machineId} and u.bot_project_id = ${r.projectId}
        and u.message_id = chat_messages.data ->> 'messageId')
    order by seq desc limit ${UNANSWERED_MAX}`;
  // Less those whose turn failed before it replied: the chat told the person to send them again (./unanswered.ts `failedTurnFor`).
  const failed = await failedTurnFor(tx, r, rows.map((row) => row.data.messageId));
  const own = await ownWaiting(tx, r);
  return rows.filter((row) => row.data.person?.personId === message.person?.personId).map((row) => row.data).filter((m) => !failed.has(m.messageId) && !own.has(m.messageId)).reverse();
}

/**
 * The person's messages no lead answer follows, of `rows` newest first (the hub's recap.ts `unanswered`), where a reply
 * that names the messages it answers (`addressed`, ../chat/whom.ts) answers only those: it is passed over, and the walk
 * stops at a message one names (the recap's rule), so a reply to an earlier question never closes a newer one.
 */
function walkOpen(rows: readonly ChatMessage[]): Set<string> {
  const named = new Set<string>();
  const kept: ChatMessage[] = [];
  for (const m of rows) {
    const addressed = m.author === "lead" ? (m as Addressed).addressed : undefined;
    if (addressed !== undefined) {
      for (const id of addressed) named.add(id);
      continue;
    }
    if (named.has(m.messageId)) break;
    kept.push(m);
  }
  return unansweredOf(kept);
}

/**
 * The person's messages no answer follows (the hub's `unanswered`), less those a capacity move's launch carried to a
 * machine removed since (./move_writes.ts `unsentAgain`): they may have run there, so no start carries them again; and
 * less those whose turn failed before it replied, which the chat already told the person to send again, and those whose
 * person's own turn waits in the queue (./own_turn.ts), or goes on in the session that `replaces` the lead's.
 */
async function openOf(tx: Tx, r: ProjectRef, rows: ChatMessage[], replaces?: ThreadRef): Promise<Set<string>> {
  const open = walkOpen(rows);
  if (open.size === 0) return open;
  const unsent = await unsentAgain(tx, r);
  // Nor those whose turn failed before it replied: the chat told the person what to do (./unanswered.ts `failedTurnFor`).
  const failed = await failedTurnFor(tx, r, [...open]);
  const own = replaces ? await ownNext(tx, r, replaces) : await ownWaiting(tx, r);
  return new Set([...open].filter((id) => !unsent.has(id) && !failed.has(id) && !own.has(id)));
}

/** `openOf` for a session that replaces the lead's. */
async function openForNext(tx: Tx, r: ProjectRef, rows: ChatMessage[]): Promise<Set<string>> {
  const lead = await leadGet(tx, r);
  return openOf(tx, r, rows, lead && threadOf(lead));
}

/** The chat's messages a recap reads (the hub's), newest first; held ones left out. */
async function recentRows(tx: Tx, r: ProjectRef): Promise<ChatMessage[]> {
  const rows = await tx<{ data: ChatMessage }[]>`
    select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 0
      and not ${separateOrderHistory(tx)}
      and not exists (select 1 from queued_writes q where q.client_request_id = ${chatRequestId("")} || (chat_messages.data ->> 'messageId'))
      and not exists (select 1 from lead_unsent_messages u where u.bot_machine_id = ${r.machineId} and u.bot_project_id = ${r.projectId}
        and u.message_id = chat_messages.data ->> 'messageId' and u.unconfirmed_run is not null)
    order by seq desc limit 200`;
  return rows.map((row) => row.data).filter((m) => !privateMemory(m));
}

export async function openQuestions(tx: Tx, r: ProjectRef): Promise<string[]> {
  const rows = await recentRows(tx, r);
  const named = new Set(rows.flatMap((message) => message.author === "lead" ? (message as Addressed).addressed ?? [] : []));
  const open = await openOf(tx, r, rows.filter((message) => !named.has(message.messageId)));
  return rows.filter((message) => message.author === "human" && message.history === undefined && open.has(message.messageId)).map((message) => message.messageId).reverse();
}

/**
 * The chat's recent lines, for a fresh session (the hub's recap.ts `recap`), the person's messages no answer follows
 * marked; undefined when it has none. `skip`: messages the session takes as its first instead.
 */
export async function recentChat(tx: Tx, r: ProjectRef, skip: ReadonlySet<string>, origin?: Origin) {
  const rows = await recentRows(tx, r);
  const open = await openForNext(tx, r, rows);
  const priorInputs = rows.filter(message => open.has(message.messageId) && !skip.has(message.messageId));
  const shown = rows.filter(message => !skip.has(message.messageId));
  const zone = await zoneOf(tx, r);
  if (origin?.kind !== "chat" || !priorInputs.length) return { tail: recap(shown, zone), origin };
  const { first, later } = replayTurns(priorInputs.toReversed(), { person: await payer(tx, r, origin) });
  const unanswered = new Set(first.map(message => message.messageId));
  const tail = recap(shown.filter(message => !open.has(message.messageId) || unanswered.has(message.messageId)), zone, { unanswered });
  // The recap explicitly asks the lead to answer these too. It may narrow, never confer, authority.
  const prior = chatOrigin(r, priorInputs);
  if (prior.kind === "chat") {
    return { tail, origin: { kind: "chat" as const, messageIds: [...prior.messageIds, ...origin.messageIds], carried: prior.messageIds, later } };
  }
  return { tail, origin: { kind: "unknown" as const } };
}

/**
 * A session started again with no wake behind it (Restart lead, a profile switch): the chat's recent lines, the
 * person's messages no lead message follows marked unanswered (a stopped turn posts none: ./mirror.ts), then the hub's
 * last line (`startedAgain`): answer those now, or the chat above was handled. `skip`: messages the session is given
 * besides.
 */
export async function startedAgainText(tx: Tx, r: ProjectRef, skip: ReadonlySet<string> = new Set()) {
  const rows = (await recentRows(tx, r)).filter((message) => !skip.has(message.messageId));
  const open = await openForNext(tx, r, rows);
  // A replay, like a cut-off reminder, must not create new work using a default account.
  const { first, later } = replayTurns(rows.filter(message => open.has(message.messageId)).reverse());
  const asked = new Set(first.map(message => message.messageId));
  const history = rows.filter(message => !open.has(message.messageId) || asked.has(message.messageId));
  const text = startedAgain(recap(history, await zoneOf(tx, r), { unanswered: asked, keepOpen: true }), asked);
  return { text, origin: asked.size ? { kind: "unknown" as const, asked: [...asked], later } : undefined };
}

/**
 * After a Restart lead stopped the turn under way: waits until its thread no longer runs (its stop settled, its
 * partial reply and tags landed), at most SETTLE_MS, with no transaction open. One that hasn't settled by then is
 * left: the new session starts anyway, as Restart lead promises.
 */
async function stopSettled(service: Service, team: string, thread: { machineId: string; threadId: string }): Promise<void> {
  const deadline = Date.now() + SETTLE_MS;
  for (;;) {
    const now = await service.db.transaction(team, (tx) => ports(service).sources.thread(tx, thread));
    if (!now || now.stale || (now.status !== "running" && now.status !== "waiting")) return;
    if (Date.now() >= deadline) return void console.info(`leads: the stopped turn of ${thread.machineId}/${thread.threadId} hadn't settled; the new session starts anyway`);
    await Bun.sleep(SETTLE_POLL_MS);
  }
}

/** Splits newly added MCP servers into working ones (activity status) and failed ones (activity + wake lead). `called`: how the status names one. */
export function connectedSplit(names: string[], failed: ReadonlyMap<string, string> = new Map(), called = (name: string) => name): { connected?: string; broken: { name: string; why: string }[] } {
  const working = names.filter((n) => !failed.has(n)).map(called);
  const last = working[working.length - 1];
  const rest = working.slice(0, -1);
  const connected = last === undefined ? undefined : rest.length === 0 ? `${last} connected` : `${rest.join(", ")} and ${last} connected`;
  const broken = names
    .filter((n) => failed.has(n))
    .map((n) => ({ name: n, why: (failed.get(n) ?? "").trim().replace(/[.!?]+$/u, "") }));
  return { ...(connected !== undefined ? { connected } : {}), broken };
}

/**
 * Why the lead's session can't take a message any more, undefined while it can: its machine's snapshot no longer has
 * it (a runner's home rebuilt), or its node refused a write to it as unknown (`refused`). A session that failed before
 * it ever started is not dead while its node has it: the node keeps the message for it.
 */
export function dead(thread: ThreadSummary | undefined, refused: boolean): string | undefined {
  if (refused) return "its node has no session for it";
  if (thread?.stale === true) return "its machine no longer has its session";
  return undefined;
}

/** The lead and why its session is dead (`dead`), when it is; `refused`, the thread its node refused as unknown. */
export async function deadLead(tx: Tx, service: Service, r: ProjectRef, refused?: string): Promise<{ lead: StoredLead; why: string } | undefined> {
  const lead = await leadGet(tx, r);
  if (!lead) return undefined;
  const why = dead(await ports(service).sources.thread(tx, threadOf(lead)), lead.threadId === refused);
  return why === undefined ? undefined : { lead, why };
}

/**
 * When fresh is due: a fresh lead session instead, from the digest as of no wake, then the chat's recent lines and
 * `first`. Undefined when it isn't due. Holds the project's lease and no transaction while the machine starts it.
 */
export async function freshIfDue(service: Service, team: string, r: ProjectRef, first: string, origin?: Origin, asked?: readonly string[], claim?: string, results?: ResultLines): Promise<Lead | undefined> {
  const served = await servedModels(service, team);
  return await freshIf(service, team, r, first, (tx) => due(tx, service, service.clock, r, served), undefined, origin, asked, claim, results);
}

/**
 * When the lead's session is dead (`deadLead`; `refused`, the thread its node refused as unknown): a fresh session
 * instead, as `freshIfDue` starts one. Undefined when it isn't dead any more (another start replaced it meanwhile).
 * `taken`: the messages `first` holds besides its own, which the recap leaves out.
 */
export async function freshIfDead(service: Service, team: string, r: ProjectRef, first: string, refused?: string, taken: string[] = [], origin?: Origin): Promise<Lead | undefined> {
  return await freshIf(service, team, r, first, (tx) => deadLead(tx, service, r, refused), new Set(taken), origin);
}

async function freshIf(
  service: Service,
  team: string,
  r: ProjectRef,
  first: string,
  when: (tx: Tx) => Promise<{ lead: StoredLead; why: string; changed?: Changed; unrun?: true } | undefined>,
  taken: ReadonlySet<string> = new Set(),
  origin?: Origin,
  asked?: readonly string[],
  claim?: string,
  results?: ResultLines,
): Promise<Lead | undefined> {
  const { db, clock } = service;
  return await locked(service, team, r, async () => {
    const plan = await db.transaction(team, async (tx) => {
      if (await switchOwnsRefresh(tx, r)) return undefined;
      await adoptDrafts(tx, service, r, "launch");
      const intents = results?.flatMap((line) => line.kind === "intent" && line.workstreamId ? [line.workstreamId] : []);
      if (intents?.length && (await tx`select 1 from workstreams where 'W' || n = any(${tx.array(intents, "text")}) and draft_event is not null`).length) return;
      const d = await when(tx);
      return d && { ...d, ...(await recentChat(tx, r, taken, origin)), failed: d.changed ? await failedFor(tx, r) : new Map<string, string>() };
    });
    if (!plan) return undefined;
    console.info(`leads: ${team}: the lead of ${r.machineId}/${r.projectId} starts a fresh session: ${plan.why}${plan.unrun ? " (its session started ahead ends unrun)" : ""}`);
    const text = plan.tail === undefined ? first.trim() : `${plan.tail}\n\n${first.trim()}`;
    const lead = await relaunch(service, team, r, plan.lead.sessionGeneration + 1, text, plan.origin, asked, claim, results);
    // The session before ends, off the message's way: one started ahead never ran a turn, and its computer goes with it.
    void (plan.unrun ? endAhead : endReplaced)(service, team, plan.lead);
    const changed = plan.changed;
    const called = (name: string) => (changed ? calledIn(changed.now, name) : name);
    const split = changed ? connectedSplit(newSince(changed.now, changed.before), plan.failed, called) : undefined;
    if (split && (split.connected !== undefined || split.broken.length > 0)) {
      await db
        .transaction(team, async (tx) => {
          if (split.connected !== undefined) {
            await recordActivity(tx, clock, r, { kind: "connection", label: split.connected, text: `${split.connected}.` });
          }
          for (const { name: server, why } of split.broken) {
            const name = called(server);
            const detail = `${name} isn't working: its last Test failed (${why}). Fix it in Connections and pass Test again.`;
            await recordActivity(tx, clock, r, { kind: "connection", tone: "warning", label: `${name} isn't working`, detail, text: detail });
            await wakeLead(tx, clock, r, { kind: "line", line: "request", text: connectionBrokenWake(server, `isn't working: its last Test failed (${why})`, "Connections") });
          }
        })
        .catch((error: unknown) => console.warn(`the lead's new MCP servers were not recorded in activity: ${failure(error)}`));
    }
    return lead;
  });
}

/** Exclude unsent chat from the recap: it moves with the queue, not as a second copy in the start prompt. */
async function handoffText(tx: Tx, clock: Clock, lead: StoredLead, runs: RunInfo[]) {
  const r = lead.projectRef;
  const thread = threadOf(lead);
  // The runs as the switch read them may show a link to a failed run its mirror never saw: marked before reading.
  await markFailedTurns(tx, clock, r, thread, runs);
  // A node acknowledgement removes queued_writes before the run actually starts. A final drained above
  // can be later in chat order than such a question, but belongs to an earlier run. Match by run, not seq.
  const completedThrough = runs.reduce((n, run) => run.status === "completed" ? Math.max(n, run.ordinal) : n, 0);
  const outstanding = new Set(runs.filter((run) => run.ordinal > completedThrough).map((run) => run.id));
  // Include both queued and just-started interrupted inputs outside the recap window. A delivery changes held
  // and inserts its queued write in the same commit, so exclude queued inputs within this same snapshot.
  const recent = await tx<{ data: ChatMessage }[]>`with recent as (
      select seq, data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 0
        and not ${separateOrderHistory(tx)} order by seq desc limit 200
    ), waiting as (
      select data #>> '{data,clientRequestId}' as request from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
        and type = 'write.delivered' and data #>> '{data,runId}' in (select jsonb_array_elements_text(${[...outstanding]}::jsonb))
    ) select c.data from (
      select seq, data from recent union
      select seq, data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 0
        and not ${separateOrderHistory(tx)}
        and ${chatRequestId("")} || (data ->> 'messageId') in (select request from waiting)
    ) c where not exists (select 1 from queued_writes q where q.client_request_id = ${chatRequestId("")} || (c.data ->> 'messageId'))
      and not exists (select 1 from lead_unsent_messages u where u.bot_machine_id = ${r.machineId} and u.bot_project_id = ${r.projectId}
        and u.message_id = c.data ->> 'messageId' and u.unconfirmed_run is not null)
    order by c.seq desc`;
  const rows = recent.map((m) => m.data);
  const open = await openOf(tx, r, rows);
  if (outstanding.size) {
    const unsent = await unsentAgain(tx, r);
    for (const m of rows) {
      if ((m.author === "human" || m.author === "agent") && outstanding.has(sendRunId(thread, chatRequestId(m.messageId))) && !unsent.has(m.messageId)) open.add(m.messageId);
    }
    // A run after the last completed one may be one that failed before it replied: the chat told the person to send
    // its message again, so no new session takes it up (./unanswered.ts `failedTurnFor`).
    for (const id of await failedTurnFor(tx, r, [...open], thread)) open.delete(id);
    for (const id of await ownWaiting(tx, r)) open.delete(id);
  }
  // The recap clips long messages. Carry unanswered requests in full instead, with their sender and attachments.
  const { first: waiting, later } = replayTurns(rows.filter(message => open.has(message.messageId)).reverse());
  const history = recap(rows.filter((m) => !open.has(m.messageId)), await zoneOf(tx, r));
  const unanswered = waiting.length ? `\n\nUnanswered messages (continue, don't start over):\n${await textsOf(tx, r, waiting)}` : "";
  const calls = await tx<{ op: string | null }[]>`select distinct answer #>> '{result,op}' as op from lead_calls_once
    where machine_id = ${thread.machineId} and session_id = ${thread.threadId} and (answer is null or answer ? 'result')`;
  const effects = calls.map(({ op }) => op ?? "a call still in flight").join(", ");
  const caution = `Continue the existing work, not the original request from scratch. Check the current state before acting. Never repeat a completed or pending action or ask for an approval twice.${effects ? ` Recent calls: ${effects}.` : ""}`;
  return { text: `${caution}\n\n${startedAgain(history, open)}${unanswered}`, carried: waiting.map(message => message.messageId), later };
}

type Handoff = { id: string; target: string; resume: boolean };

async function beginRetirement(tx: Tx, lead: StoredLead, change: Handoff) {
  const r = lead.projectRef;
  const [retired] = await tx`update leads set switch_due = 1, switch_id = ${change.id}, switch_target = ${change.target}, switch_resume = ${change.resume},
    switch_candidate = null, switch_candidate_ms = case when coalesce(switch_id, switch_candidate) = ${change.id} then switch_candidate_ms end
    where machine_id = ${r.machineId} and project_id = ${r.projectId} returning capacity_switch ->> 'thread' = thread_id as capacity`;
  if (retired?.capacity) await addJob(tx, USAGE_TICK, {});
  await tx`update requests q set lead_handoff = 1 where project_key = ${projectKey(r)} and kind = 'approval'
    and data #>> '{permission,threadId}' = ${lead.threadId} and lead_handoff = 0
    and (state = 'open' or exists (select 1 from jobs j where j.kind = 'chat.prompt_answer'
      and j.data ->> 'requestId' = q.data ->> 'requestId'))`;
}

// A computer can wait much longer than the confirmation timeout. Keep its start and release the
// lead lease and the old lead's queue. The same launch id resumes once the start can go ahead.
type WaitingCandidate = { id: string; threadId: string };
class WaitingForComputer extends Error {}

// The start wakes this job when it leaves capacity. The timer also works across a rolling deploy,
// when the computer may start on a holder that predates that wake. Lock against a concurrent wake.
async function waitForComputer(tx: Tx, clock: Clock, projectRef: ProjectRef, waiting: WaitingCandidate): Promise<boolean> {
  const nextMs = await nextInLine(tx, waiting.threadId);
  if (nextMs === undefined) return false;
  await addJob(tx, SWITCH_WAIT_JOB, { projectRef, waiting }, Math.max(1, (nextMs - clock.now()) / 1000));
  return true;
}

async function endUnusedCandidate(service: Service, team: string, r: ProjectRef, { id, threadId }: WaitingCandidate) {
  const [kept] = await service.db.transaction(team, (tx) => tx`select 1 from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and (switch_candidate = ${id} or switch_id = ${id} or thread_id = ${threadId})`);
  if (!kept) await endAhead(service, team, { projectRef: r, threadId, runsOn: RUNNER_ID });
}

async function googleConfirmed(service: Service, team: string, r: ProjectRef, id: string, threadId: string, model: string, startedMs: number) {
  const deadline = Date.now() + confirmationWait.ms - Math.max(0, service.clock.now() - startedMs);
  let interval = SETTLE_POLL_MS;
  for (;;) {
    const [box] = await service.db.transaction(team, (tx) => tx<{ actual: string | null; failed: boolean; live: boolean; waiting: boolean }[]>`
      select s.summary ->> 'leadModel' as actual, s.state = 'live' as live, b.capacity_ms is not null as waiting,
        s.superseded or s.state = 'stopped' or s.summary ->> 'status' = 'failed' or (b.error is not null and b.capacity_ms is null) as failed
      from ${computerSessions(tx)} s left join ${computerStarts(tx)} b using (team_id, session_id) where s.session_id = ${threadId}
        and exists (select 1 from leads where machine_id = ${r.machineId} and project_id = ${r.projectId} and switch_candidate = ${id})`);
    if (!box || box.failed || (box.actual && box.actual !== model)) return false;
    if (box.live && box.actual === model) return true;
    if (box.waiting) return "waiting" as const;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(Math.min(interval, Math.max(0, deadline - Date.now())));
    interval = Math.min(1_000, interval * 2);
  }
}

async function recoverAfterRefusal(tx: Tx, clock: Clock, lead: StoredLead, row: Row, wanted: string, reason: string) {
  const r = lead.projectRef;
  if (!row.switch_id && !row.model_rejected) return deferSwitch(tx, r, RUNNER_ID, reason);
  await switchWait(tx, r, reason);
  const [session] = await tx<{ launch: Partial<RunsOn>; actual: string | null }[]>`select launch, summary ->> 'leadModel' as actual from ${computerSessions(tx)} s where session_id = ${lead.threadId}`;
  const previous: Partial<RunsOn> & { endpoint?: string } | undefined = row.profile_launched ? JSON.parse(row.profile_launched) : session?.launch;
  if (row.model_rejected || row.switch_recovery || !previous?.model || (session?.actual && session.actual !== previous.model)) {
    await tx`update leads set switch_due = 3, switch_error = ${reason}, switch_id = gen_random_uuid(), switch_candidate = null, switch_candidate_ms = null
      where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    return;
  }
  const settings = { model: previous.model, effort: previous.effort ?? "high", fast: previous.fast ?? false, ultrafast: previous.ultrafast, endpoint: previous.endpoint };
  const target = launchedOf({ ...settings, name: await profileFor(tx, clock, settings) });
  await tx`update leads set switch_id = gen_random_uuid(), switch_candidate = null, switch_candidate_ms = null,
    switch_target = ${target}, switch_recovery = ${wanted}, switch_error = ${reason}
    where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  await addJob(tx, SWITCH_JOB, { projectRef: r });
}

/** When the turn of `last` began: the start of its first run, which is the one a follow-up joined (`joinedTo`, as
 * claude takes one in) or the first of those a later message took over (`supersededBy`, as Codex ends a run for one). */
function turnBegan(last: RunInfo, runs: RunInfo[]): number {
  const turn = new Set([last.id, ...carriedInto(last.joinedTo ?? last.id, runs)]);
  return Math.min(...runs.flatMap((run) => (turn.has(run.id) && run.startedAt !== undefined ? [Date.parse(run.startedAt)] : [])));
}

async function retireForSwitch(service: Service, team: string, lead: StoredLead, stop: boolean) {
  const thread = threadOf(lead);
  const { cutShort, lostAtSwitch } = await import("../chat/prompts.ts");
  // A yes still kept for the old lead's unlinked computer never reached it: taken back before the stop, which forgets it.
  if (thread.machineId === RUNNER_ID) await service.db.transaction(team, async (tx) =>
    lostAtSwitch(tx, service.clock, chatPorts(service), lead.projectRef, thread.threadId, await takeBackYeses(tx, thread.threadId)));
  if (stop) await ports(service).starts.interrupt(service, team, thread);
  const runs = (await ports(service).starts.retire(service, team, lead.projectRef, thread)) ?? [];
  const completed = new Set(runs.filter((run) => run.status === "completed").map((run) => run.id));
  // The last turn the old lead began. One that didn't end by itself was cut off, by this stop or before it.
  const last = runs.filter((run) => run.startedAt !== undefined).sort((a, b) => b.ordinal - a.ordinal)[0];
  return service.db.transaction(team, async (tx) => {
    await adoptDrafts(tx, service, lead.projectRef, "launch");
    const sent = await tx<{ write_id: string; client_request_id: string; draft_id: string | null }[]>`select write_id, client_request_id, draft_id from queued_writes
      where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and sent_ms is not null
        and (${completed.size > 0} or draft_id is not null) for update`;
    for (const write of sent) {
      const done = completed.has(sendRunId(thread, write.client_request_id));
      if (!done && !write.draft_id) continue;
      await tx`delete from queued_writes where write_id = ${write.write_id}`;
      if (done && write.client_request_id.startsWith("fleetd-wake:")) await tx`delete from lead_triggers where trigger ->> 'payerRequest' = ${write.client_request_id}`;
      if (write.draft_id) await finishDraft(tx, write.draft_id, done ? "accepted" : "uncertain");
    }
    await ownAgain(tx, service.clock, lead.projectRef, thread, runs);
    const handed = await handoffText(tx, service.clock, lead, runs);
    // What the person approved in a turn that was cut off can't be trusted to have been done, or not: the new lead
    // reads it first, before the messages it is to answer (../chat/prompts.ts `cutShort`).
    // A lead that ended no turn hands on what it was given this way itself: a second pick came before it had looked.
    const unsure = await cutShort(tx, lead.projectRef, thread.threadId, last && last.status !== "completed" ? turnBegan(last, runs) : undefined, completed.size > 0);
    return unsure ? { ...handed, text: `${unsure}\n\n${handed.text}` } : handed;
  });
}

/** Why a switch under way failed, in a person's words. A computer's own refusal ("fleetd on … refused the stop
 * request") names requests and tools only an agent knows. The old model's session may have stopped by now, so it is
 * never said to still run; the switch job tries again by itself. */
function switchProblem(error: unknown): string {
  if (error instanceof ToolError && error.code === "machine_offline") return "The bot's computer is offline. The switch goes on by itself once it is back, and your messages wait for it.";
  if (!(error instanceof ToolError) || error.code === "failed") return "The bot's computer didn't finish the change in time. fleetd is trying again by itself, and your messages wait for it.";
  return [error.message, error.personFix ?? error.fix].filter(Boolean).join(" ");
}

/** A durable intent becomes a stable node request before any external operation. All retries re-read the pick;
 * neither a late launch nor an old job can clear a newer one. A sleeping computer stays asleep until work arrives. */
export async function switchIfDue(service: Service, team: string, r: ProjectRef, waiting?: WaitingCandidate): Promise<Lead | undefined> {
  const { db, clock } = service;
  return await locked(service, team, r, async () => {
    const served = await servedModels(service, team);
    const go = await db.transaction(team, async (tx) => {
      const lead = await leadGet(tx, r, "update");
      const row = await rowOf(tx, r);
      if (!lead || !row || Number(row.switch_due) === 3) return;
      const reserved = !row.switch_id && row.switch_candidate_ms === null ? row.switch_candidate : null;
      if (waiting) {
        if (row.switch_candidate !== waiting.id || await waitForComputer(tx, clock, r, waiting)) return;
      } else if (!Number(row.switch_due) && !row.switch_error && !reserved) return;
      // A capacity move under way owns the lead's next session: nothing is retired, the job tries again.
      if (await moveOpen(tx, r)) throw moveBusy(r);
      const thread = threadOf(lead);
      const project = await ports(service).sources.project(tx, r);
      if (!project || (await kept(tx, r))?.archivedAt !== undefined || (!row.switch_id && !row.model_rejected && !(await switchWanted(tx, service, clock, r, lead, served)))) {
        await tx`update leads set switch_due = 0, switch_error = null, switch_id = null, switch_candidate = null, switch_candidate_ms = null, switch_recovery = null, switch_target = null, switch_resume = false where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
        await machineBack(tx, thread.machineId);
        return;
      }
      const status = (await ports(service).sources.thread(tx, thread))?.status;
      const stop = status === "running" || status === "waiting";
      if (Number(row.switch_due) === 2 && !row.switch_id) {
        // A troubleshooting restart without a model change still works on older machines.
        if (await launchRefusal(tx, service, r, "restarted", { project }, undefined, (await startedAgainText(tx, r)).origin)) {
          await tx`update leads set switch_due = 0 where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
          await machineBack(tx, thread.machineId);
          return;
        }
        return { lead, stop };
      }
      const profile = sessionProfile(await ports(service).starts.leadProfile(tx, clock, r, served), row, clock);
      if (!row.switch_id && (await unsupported(tx, r, thread.machineId, profile.model, service))) return;
      // Its last turn was refused by its account: what that turn held goes on in the new session, once, by itself.
      const goesOn = row.switch_resume || (await stopOf(tx, r))?.stopped?.threadId === lead.threadId;
      if (!waiting && !row.switch_id && !goesOn && !row.model_rejected && !stop && (await leadAsleep(tx, r)) && !(await tx`select 1 where
        exists (select 1 from queued_writes where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and send_schedule -> 'retrySeq' is null)
        or exists (select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 1 and data ? 'payerWait')
        or exists (select 1 from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId} and not quiet and (trigger ? 'payerWait' or trigger ? 'switchWait'))`).length) return;
      if (!row.switch_id) {
        const refusal = await launchRefusal(tx, service, r, "switched", { project, launchModel: profile.model }, undefined, (await startedAgainText(tx, r)).origin);
        if (refusal) {
          await deferSwitch(tx, r, thread.machineId, refusalText(refusal));
          return;
        }
      }
      // After a crash the old lead may already be stopped. Finish the last supported handoff when a later
      // selection cannot run here; publication retains that selection and its explanation.
      const blocked = row.switch_id && row.switch_target && switchBlocker(thread.machineId, (await machineLink(tx, thread.machineId))?.capabilities, profile.model);
      const wanted = launchedOf(profile);
      const recovery = row.switch_recovery === wanted ? wanted : undefined;
      const target = (blocked || recovery) && row.switch_target ? row.switch_target : wanted;
      const previous = target === row.switch_target ? row.switch_candidate ?? row.switch_id : null;
      const id = previous ?? reserved ?? crypto.randomUUID();
      const resume = goesOn || stop;
      const change = { id, target, resume, recovery };
      const model = (JSON.parse(target) as RunsOn).model;
      if (thread.machineId === RUNNER_ID && model && companyOf(model) === "google") {
        if (!Number(row.switch_due) && row.switch_error && row.switch_target === target) return;
        const startedMs = previous && row.switch_candidate_ms ? Number(row.switch_candidate_ms) : clock.now();
        const beforeRetirement = !row.switch_id || (previous && row.switch_candidate_ms !== null);
        // Older holders don't capture generations when the computer starts. Preserve this snapshot across retries.
        const heads = previous && row.switch_candidate_ms !== null ? tx`switch_folder_heads` : folderHeads(tx, await folderPaths(tx, r));
        await tx`update leads set switch_due = 1, switch_folder_heads = ${heads}, switch_candidate = ${id}, switch_candidate_ms = ${beforeRetirement ? startedMs : null},
          switch_id = case when switch_id is not null then ${id}::uuid end, switch_target = ${target}, switch_recovery = ${recovery ?? null}
          where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
        return { lead, stop, change, candidate: { model, startedMs: waiting ? clock.now() : startedMs, wanted, resume: goesOn } };
      }
      await beginRetirement(tx, lead, change);
      return { lead, stop, change };
    });
    if (!go) return;
    const thread = threadOf(go.lead);
    const change = go.change;
    let staged: string | undefined;
    let retiring = !go.candidate;
    try {
      if (!change) {
        if (go.stop) await ports(service).starts.interrupt(service, team, thread);
        if (go.stop) await stopSettled(service, team, thread);
        const runs = go.stop ? await executors(service).views.runs(team, thread).catch(() => []) : [];
        const first = await db.transaction(team, async (tx) => {
          await adoptDrafts(tx, service, r, "launch");
          await ownAgain(tx, clock, r, thread, runs);
          return startedAgainText(tx, r);
        });
        const lead = await relaunch(service, team, r, go.lead.sessionGeneration + 1, first.text, first.origin);
        void endReplaced(service, team, go.lead);
        return lead;
      }
      const candidate = go.candidate;
      if (candidate) {
        const confirm = async (threadId: string) => {
          staged = threadId;
          const confirmed = await googleConfirmed(service, team, r, change.id, threadId, candidate.model, candidate.startedMs);
          const accepted = await db.transaction(team, async (tx) => {
            await eventsFirst(tx);
            const current = await leadGet(tx, r, "update");
            if (current?.threadId !== thread.threadId || current.sessionGeneration !== go.lead.sessionGeneration || (await rowOf(tx, r))?.switch_candidate !== change.id) return;
            if (launchedOf(await launchProfile(tx, service, r, served)) !== candidate.wanted) return;
            if (confirmed === "waiting") {
              const waiting = { id: change.id, threadId };
              if (!await waitForComputer(tx, clock, r, waiting)) {
                // Capacity cleared between the read and this transaction.
                await addJob(tx, SWITCH_WAIT_JOB, { projectRef: r, waiting });
                return "waiting" as const;
              }
              // Only a switch before retirement can thaw. Never send work back to a retired session.
              const [parked] = await tx`update leads set switch_due = case when switch_id is null then 0 else 1 end
                where machine_id = ${r.machineId} and project_id = ${r.projectId} returning switch_id is null as serving`;
              const label = "Waiting for a computer";
              const serving = parked?.serving && !(await leadAsleep(tx, r));
              const text = serving ? `${label}. Your bot keeps working on its current model until then.` : `${label}. Your bot will switch models when it starts.`;
              await recordActivity(tx, clock, r, { kind: "lead", label, text, source: `switch_wait:${change.id}` });
              if (serving) await machineBack(tx, thread.machineId);
              return "waiting" as const;
            }
            if (!confirmed) throw new ToolError("invalid", "Google didn't confirm the selected lead model. Check the account and select the model again.");
            // Replace a stale candidate while the old lead can still answer.
            if (await stagedFolderChanged(tx, r, { id: change.id, old: current }, threadId, true)) return;
            const status = (await ports(service).sources.thread(tx, thread))?.status;
            const stop = status === "running" || status === "waiting";
            const resume = candidate.resume || stop;
            await beginRetirement(tx, current, { ...change, resume });
            return { resume, stop };
          });
          if (accepted === "waiting") throw new WaitingForComputer();
          if (!accepted) return;
          retiring = true;
          return { ...await retireForSwitch(service, team, go.lead, accepted.stop), resume: accepted.resume };
        };
        return await switchLaunch(service, team, go.lead, undefined, { ...change, carried: [], confirm });
      }
      const first = await retireForSwitch(service, team, go.lead, go.stop);
      return await switchLaunch(service, team, go.lead, first.text, { ...change, resume: change.resume || first.carried.length > 0, carried: first.carried, later: first.later });
    } catch (error) {
      if (error instanceof WaitingForComputer) return;
      if (!change) throw error;
      const message = switchProblem(error);
      const candidate = go.candidate;
      if (!retiring && candidate) {
        await db.transaction(team, async (tx) => {
          await eventsFirst(tx);
          const current = await leadGet(tx, r, "update");
          const row = await rowOf(tx, r);
          if (current?.threadId !== thread.threadId || current.sessionGeneration !== go.lead.sessionGeneration || row?.switch_candidate !== change.id) return;
          if (launchedOf(await launchProfile(tx, service, r, served)) !== candidate.wanted) return;
          const still = row.switch_id ? "" : " The bot still runs on its old model.";
          await recoverAfterRefusal(tx, clock, current, row, candidate.wanted, error instanceof ToolError && error.code !== "failed" ? `${message}${still}` : `Google couldn't start the selected model.${still} Check the connection and select the model again.`);
          await append(tx, clock, { type: "ai_picks.changed", at: isoMs(clock.now()), ...r, summary: "The lead couldn't switch models", data: { projectRef: r, part: "leads" } });
        });
        return;
      }
      await db.transaction(team, async (tx) => {
        await eventsFirst(tx);
        const [failed] = await tx`update leads set switch_error = ${message.slice(0, 500)} where machine_id = ${r.machineId}
          and project_id = ${r.projectId} and switch_id = ${change.id} and switch_target = ${change.target}
          and switch_error is distinct from ${message.slice(0, 500)} returning 1`;
        if (failed) {
          await switchWait(tx, r, message);
          await append(tx, clock, { type: "ai_picks.changed", at: isoMs(clock.now()), ...r, summary: "The lead couldn't switch models", data: { projectRef: r, part: "leads" } });
        }
      });
      throw error; // The outside job retries with backoff; a reconnect or a new selection needn't wait for it.
    } finally {
      if (staged && !retiring && change && staged !== waiting?.threadId) await endUnusedCandidate(service, team, r, { id: change.id, threadId: staged });
    }
  }, undefined, { renew: true });
}

/** No cutover is possible on this version. Save the choice and explanation, not a freeze or an idle job.
 * A new link retries; a pick back to the running model clears the error without disturbing that session. */
/** `service`: none in a pick's own transaction (`switchSelection`). */
async function unsupported(tx: Tx, r: ProjectRef, on: string, model: string | undefined, service?: Service): Promise<boolean> {
  const reason = switchBlocker(on, (await machineLink(tx, on))?.capabilities, model, await offerTo(tx, on, service));
  return reason ? deferSwitch(tx, r, on, reason) : false;
}

/**
 * The switches of the leads on a machine that is back, or whose usage pause lifted, tried again now: one waiting job
 * per lead, not another at every reconnect. One only saved with why it couldn't be done (`deferSwitch`) gets a job
 * once that reason is gone or has changed.
 */
export async function retrySwitches({ tx, service, team }: Run, machineId: string): Promise<void> {
  const marked = await tx<{ machine_id: string; project_id: string; parked: boolean }[]>`select machine_id, project_id, switch_due = 0 as parked
    from leads where coalesce(thread_machine, machine_id) = ${machineId} and (switch_due in (1, 2) or (switch_due = 0 and switch_error is not null))`;
  for (const { machine_id, project_id, parked } of marked) {
    const r = { machineId: machine_id, projectId: project_id };
    if (parked && (await stillRefused(tx, service, team, r))) continue;
    await jobNow(tx, SWITCH_JOB, { projectRef: r });
  }
}

/** Whether a saved switch would be refused again for the very reason it carries: what its job (`switchIfDue`) would find. */
async function stillRefused(tx: Tx, service: Service, team: string, r: ProjectRef): Promise<boolean> {
  const lead = await leadGet(tx, r);
  const row = await rowOf(tx, r);
  const served = cachedServed(service, team);
  const project = await ports(service).sources.project(tx, r);
  if (!lead || !row || !project || !(await switchWanted(tx, service, service.clock, r, lead, served))) return false;
  const on = threadOf(lead).machineId;
  const profile = sessionProfile(await ports(service).starts.leadProfile(tx, service.clock, r, served), row, service.clock);
  const blocked = switchBlocker(on, (await machineLink(tx, on))?.capabilities, profile.model, await offerTo(tx, on, service));
  if (blocked) return blocked === row.switch_error;
  const refusal = await launchRefusal(tx, service, r, "switched", { project, launchModel: profile.model }, undefined, (await startedAgainText(tx, r)).origin);
  return !!refusal && refusalText(refusal) === row.switch_error;
}

const refusalText = (refusal: ToolError) => [refusal.message, refusal.fix].filter(Boolean).join(" ");

async function deferSwitch(tx: Tx, r: ProjectRef, on: string, reason: string): Promise<boolean> {
  // Never thaw an already retired session. Keep the approved switch target and id intact so that the
  // interrupted handoff can finish, including on another instance. The newer choice remains in ai_picks.
  const [kept] = await tx<{ retiring: boolean; capacity: boolean | null }[]>`update leads set switch_error = ${reason}, switch_candidate = null, switch_candidate_ms = null,
      capacity_switch = case when switch_id is null and capacity_switch ->> 'thread' = thread_id then null else capacity_switch end,
      switch_resume = case when switch_id is null and capacity_switch ->> 'thread' = thread_id then false else switch_resume end,
      switch_due = case when switch_id is null then 0 else 1 end
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and switch_due <> 3 and not model_rejected
      and (switch_id is null or switch_target is not null)
    returning switch_id is not null as retiring, old.capacity_switch ->> 'thread' = thread_id as capacity`;
  if (kept?.capacity && !kept.retiring) await addJob(tx, USAGE_TICK, {});
  if (kept && !kept.retiring) await machineBack(tx, on);
  if (kept) await switchWait(tx, r, reason);
  return !!kept;
}

/** Freeze only the changed bot, or only inheriting bots. Compare the effective model, effort and speed, not
 * the profile name. The mark, the pick, and the job are one commit even for profile edits from older apps. */
export const switchSelection = (tx: Tx, r: ProjectRef | undefined, resolve: () => Promise<RunsOn>): Promise<void> =>
  forEveryBot(tx, "the workspace's pick is every bot's that has none of its own", () => switchThem(tx, r, resolve));

async function switchThem(tx: Tx, r: ProjectRef | undefined, resolve: () => Promise<RunsOn>): Promise<void> {
  type Candidate = { machine_id: string; project_id: string; switch_candidate: string | null; thread_machine: string | null; switch_error: string | null; profile_launched: string | null; switch_due: string };
  const rows = r
    ? await tx<Candidate[]>`select machine_id, project_id, switch_candidate, thread_machine, switch_error, profile_launched, switch_due from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`
    : await tx<Candidate[]>`select machine_id, project_id, switch_candidate, thread_machine, switch_error, profile_launched, switch_due from leads l where not exists
        (select 1 from ai_picks p where p.machine_id = l.machine_id and p.project_id = l.project_id and p.part = 'leads') order by machine_id, project_id`;
  if (!rows.length) return;
  const resolved = await resolve();
  const desired = sessionSettings(launchedOf({ name: "", ...resolved, endpoint: await endpointReached(tx, resolved.model) }));
  for (const row of rows) {
    const bot = { machineId: row.machine_id, projectId: row.project_id };
    if (row.switch_candidate) {
      // A new choice releases the previous candidate immediately, even when picking the running model.
      // Lock in the same order as the wait and its wake (lead, start, job).
      await leadGet(tx, bot, "update");
      await leaveLine(tx, tx`select data #>> '{waiting,threadId}' from jobs where kind = ${SWITCH_WAIT_JOB} and data #>> '{waiting,id}' = ${row.switch_candidate}`, Date.now());
      await tx`update jobs set due_at = now() where kind = ${SWITCH_WAIT_JOB} and data #>> '{waiting,id}' = ${row.switch_candidate}`;
    }
    const same = !row.switch_candidate && row.profile_launched && sessionSettings(row.profile_launched) === desired && Number(row.switch_due) !== 1 && Number(row.switch_due) !== 3;
    if (same && row.switch_error) {
      await tx`update leads set switch_error = null where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and switch_due = 0`;
      continue;
    }
    if (!same && (await unsupported(tx, bot, row.thread_machine ?? row.machine_id, resolved.model))) continue;
    if (same) {
      // Selecting the same model again is a retry only if this bot's actual session failed or disagreed.
      if (!r) continue;
      const lead = await leadGet(tx, r);
      if (!lead) continue;
      const last = await tracked(tx, threadOf(lead));
      if (last?.summary.status !== "failed" && (!last?.leadModel || last.leadModel === resolved.model)) continue;
    }
    // A deliberate retry must not retrieve an idempotent node's previously rejected session. Ordinary
    // background retries keep the original request id so that a lost launch acknowledgement stays safe.
    await tx`update leads set capacity_switch = null, switch_due = 1, switch_error = null, switch_candidate = null, switch_candidate_ms = null, switch_recovery = null, switch_target = case when switch_id is null then null else switch_target end,
      switch_id = case when ${!!same} or switch_due = 3 or (switch_id is not null and (switch_error is not null or switch_candidate is not null)) then gen_random_uuid() else switch_id end
      where machine_id = ${row.machine_id} and project_id = ${row.project_id}`;
    await queueSwitch(tx, bot, row.thread_machine ?? row.machine_id, resolved.model);
  }
}

/** A workspace or profile edit marks only existing, affected sessions. */
export async function markSwitches({ tx, team, service }: Run): Promise<void> {
  const served = cachedServed(service, team);
  await forEveryBot(tx, "the workspace's pick or endpoint changed for every bot whose lead runs on it", async () => {
    const leads = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from leads order by machine_id, project_id`;
    for (const row of leads) {
      const r = { machineId: row.machine_id, projectId: row.project_id };
      if ((await kept(tx, r))?.archivedAt === undefined) await switchModel(tx, service, r, served);
    }
  });
}

/** A bot without a lead reads the pick at its first start. Never erase a retirement already begun, even on A→B→A. */
export async function switchModel(tx: Tx, service: Service, r: ProjectRef, served?: ServedModels): Promise<void> {
  const lead = await leadGet(tx, r);
  if (!lead) return;
  const changed = await profileChanged(tx, service, service.clock, r, lead, served);
  if (!changed && (await markOf(tx, r)) !== 1) return;
  const model = changed ? (await launchProfile(tx, service, r, served)).model : undefined;
  if (changed && (await unsupported(tx, r, threadOf(lead).machineId, model, service))) return;
  await tx`update leads set switch_due = 1, switch_error = null, switch_id = case when model_rejected then gen_random_uuid() else switch_id end
    where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  await queueSwitch(tx, r, threadOf(lead).machineId, model);
}

/**
 * `project_set` leadRestart (the hub's `switchSoon`): the project's lead starts again on its lead profile, in the
 * caller's transaction, once it commits: now, a turn under way stopped first as the chat's Stop does; while its machine
 * can't, once its turn ends, its next wake or its machine is back. Its profile needn't have changed: a stuck lead is
 * started again on the one it runs on. Throws why when a launch would be refused now, stopping nothing.
 *
 * A bot with no lead whose messages wait for it (one moved off a removed machine, whose start was refused) answers its
 * newest waiting message: its caller starts the lead with it once this commits (./chat.ts `restartWaiting`), and that
 * start takes the earlier ones along (a start takes the messages before its own). Answers what it did: `switching` a
 * lead it has, the message to start one with, `none` for a bot with neither.
 */
export async function switchSoon(tx: Tx, service: Service, r: ProjectRef): Promise<"switching" | { starting: ChatMessage } | "none"> {
  const lead = await leadGet(tx, r);
  if (!lead) {
    const newest = (await held(tx, r)).at(-1);
    if (!newest) return "none";
    const refused = await launchRefusal(tx, service, r, "started", undefined, undefined, chatOrigin(r, [newest]));
    if (refused) throw refused;
    return { starting: newest };
  }
  const refused = await launchRefusal(tx, service, r, "restarted", undefined, undefined, (await startedAgainText(tx, r)).origin);
  if (refused) throw refused;
  await tx`update leads set switch_due = case when switch_due in (1, 3) or switch_error is not null then 1 else 2 end,
    switch_id = case when model_rejected then gen_random_uuid() else switch_id end where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  await addJob(tx, SWITCH_JOB, { projectRef: r });
  return "switching";
}

/** Whether the project's lead was asked to switch and waits on its turn (`profiles_list` leadRestarting). */
export async function switchDue(tx: Tx, r: ProjectRef): Promise<boolean> {
  return (await markOf(tx, r)) !== 0;
}

/** Whether the lead's session is retired, by a switch that began or for running a wrong model (./receipts.ts): the next one
 * has what its turn held. */
export async function sessionRetired(tx: Tx, r: ProjectRef): Promise<boolean> {
  const row = await rowOf(tx, r);
  return !!row && (row.switch_id !== null || row.model_rejected);
}

const switchFailed = (reason: string) => `The lead couldn't switch models. ${reason}`;

async function switchWait(tx: Tx, r: ProjectRef, reason: string) {
  const clock = { now: () => nowOf(tx) };
  const text = switchFailed(reason);
  for (const message of await held(tx, r)) if (message.payerWait) await setDelivery(tx, clock, message, "queued", text);
  const changed = await tx`update lead_triggers set trigger = trigger || ${{ payerWait: text }}::jsonb
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and not quiet and trigger ? 'payerWait'
      and trigger ->> 'payerWait' is distinct from ${text} returning n`;
  if (changed.length) await retell(tx, clock, r);
}

/** Input waits, held outside the queue: a switch not begun yet goes on for it (`switchIfDue`). Answers what it waits for. */
export async function waitingToSwitch(tx: Tx, r: ProjectRef, wait: string): Promise<string> {
  const row = await rowOf(tx, r);
  const due = Number(row?.switch_due);
  // A Google lead's on fleetd's computers is kept as a candidate, for the job that knows it (`queueSwitch`).
  const reserved = due === 0 && !!row?.switch_candidate && row.switch_candidate_ms === null;
  if (!row?.switch_id && (reserved || (due === 1 && !row?.switch_candidate))) await addJob(tx, reserved ? SWITCH_WAIT_JOB : SWITCH_JOB, { projectRef: r });
  return row?.switch_error ? switchFailed(row.switch_error) : wait;
}

/**
 * What the projects area calls in the transaction that changes the profile a lead runs on (a team's lead profile, a
 * bot's own pick): the marking, once it commits.
 */
export async function leadProfileChanged(tx: Tx): Promise<void> {
  await addJob(tx, MARK_JOB, {});
}

/** `leads.switch`: a marked lead's switch, with no transaction open while its machine starts it. */
export const switchJob = outsideJob(async ({ team, service, clock }, job) => {
  const { projectRef, rejected, waiting, ended } = job.data as { projectRef: ProjectRef; rejected?: ThreadKey; waiting?: WaitingCandidate; ended?: { threadId: string; seq: number } };
  if (rejected) {
    await ports(service).starts.retire(service, team, projectRef, rejected);
    return;
  }
  await switchIfDue(service, team, projectRef, waiting);
  if (waiting) await endUnusedCandidate(service, team, projectRef, waiting);
  if (ended) await service.db.transaction(team, (tx) => followSkippedEnd({ tx, team, service, clock }, projectRef, ended));
}, { key: (job) => {
  const { projectRef, rejected } = job.data as { projectRef: ProjectRef; rejected?: ThreadKey };
  return rejected ? `${SWITCH_JOB}:rejected:${rejected.machineId}/${rejected.threadId}` : `${SWITCH_JOB}:${projectRef.machineId}/${projectRef.projectId}`;
} });

async function handoff(tx: Tx, clock: Clock, jobId: string, pending: Trigger[], separated: boolean) {
  const remaining: Trigger[] = [];
  for (const trigger of pending) {
    const [order] = trigger.kind === "intent" ? await tx`select machine_id, project_id, draft_owner from workstreams
      where 'W' || n = ${trigger.workstreamId} and draft_event is not null for update` : [];
    if (!order) {
      if (!separated || trigger.kind !== "intent") remaining.push(trigger);
    } else if (order.draft_owner === `fresh:${jobId}`) {
      const [moved] = await tx`update workstreams set draft_owner = ${`wake:${jobId}`} where 'W' || n = ${trigger.workstreamId!}
        and not draft_retired and state = 'open' and not (data ? 'brief') returning 1`;
      if (moved) await rewake(tx, clock, { machineId: order.machine_id, projectId: order.project_id }, [{ ...trigger, freshJobId: jobId }]);
    }
  }
  return remaining;
}

/** `leads.fresh`: a wake's triggers into a fresh session; given back to an ordinary wake when it can't be one. */
export const freshJob = outsideJob(async ({ team, clock, service }, job) => {
  const data = job.data as { projectRef: ProjectRef; triggers: Trigger[]; firstAt?: string; asked?: string[] };
  const claim = `fresh:${job.jobId}`;
  const separated = legacyDrafts(service).enabled;
  const plan = await service.db.transaction(team, async (tx) => {
    let current = data;
    if (separated && data.triggers.some((trigger) => trigger.kind === "intent")) {
      await eventsFirst(tx);
      const [live] = "claim" in job ? await tx<{ data: typeof data }[]>`select data from jobs where job_id = ${job.jobId}
        and claim = ${job.claim} and leased_until > now() and kind = ${FRESH_JOB} and attempts = ${job.attempts} for update` : [];
      if (!live || !(await adoptDrafts(tx, service, live.data.projectRef, job))) return;
      current = live.data;
    }
    const { projectRef: r, triggers: pending, firstAt, asked } = current;
    await stranded.undelivered(tx, claim);
    const inputs = await validRedTriggers(tx, r, await handoff(tx, clock, job.jobId, pending, separated));
    const origin = wakeOrigin(inputs);
    const eligible = origin.kind !== "unknown" && !(await openOf(tx, r, await recentRows(tx, r))).size;
    const batch = await recoveryFor(tx, r, service, inputs, eligible, asked);
    await releaseLimits(tx, clock.now(), batch.discarded);
    await stranded.offered(tx, batch.notices, claim);
    return { ...batch, r, firstAt, asked, first: renderWake(await prompts(tx).current(r), batch.lines.join("\n"), batch.triggers) };
  });
  if (!plan?.triggers.length) return;
  const { r, firstAt, asked, first, triggers, notices, questions } = plan;
  let lead: Lead | undefined;
  try {
    const origin = wakeOrigin(triggers, questions ?? asked);
    const input = origin.kind === "unknown" && plan.later?.length ? { ...origin, later: plan.later } : origin;
    lead = await freshIfDue(service, team, r, first, input, questions ?? asked, notices.length ? claim : undefined, triggers);
  } catch (error) {
    console.warn(`fresh lead of ${r.machineId}/${r.projectId} not started; resuming it: ${failure(error)}`);
  }
  if (!lead) return await service.db.transaction(team, async (tx) => {
    if (notices.length) await stranded.undelivered(tx, claim);
    await rewake(tx, clock, r, await handoff(tx, clock, job.jobId, triggers, separated));
  });
  // The fresh session's first message was the wake: its time is the lead's last wake, and `lead.woken` says so.
  const at = isoMs(clock.now());
  await service.db.transaction(team, (tx) => woken(tx, clock, ports(service).sources, r, lead.threadId, triggers, firstAt ?? at, at));
});
