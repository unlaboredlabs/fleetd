// Waking a project's lead (the hub's hub/leads/lead_wakes.ts and api/leads.ts): other areas
// raise a trigger (a new order, a task's result, a line of the train's…), the triggers of a stretch are coalesced,
// and the lead gets one wake: the digest of its project and one line per trigger, sent through the write queue.
//
// What the hub keeps in memory, and where it is here:
// - The debouncer, a map of pending triggers per project with a timer each. Here each trigger is a `lead_triggers`
//   row, inserted in the transaction of whoever raised it, with a `leads.wake_flush` job naming it. The job of the
//   project's newest trigger flushes; the older ones' find a newer one and end. So one wake goes however many
//   instances raise triggers or run jobs.
// - The quiet lines held for the next wake: trigger rows marked quiet, which add no job and go with the next flush.
// - One flush at a time in the process. Here a flush holds the project's `lead_wakes` row, which keeps when the last
//   wake went and the idle stretch the lead was shown. Only a flush locks it, and what holds landings back
//   (`holdLanding`), before it appends any event: whoever else raises a trigger takes no lock a flush holds, so a
//   caller that appends its own event first (and takes the team's events counter) never waits on a flush that holds
//   the row and appends `lead.woken`.
// - A wake held by a usage pause waits on a promise for the hold to clear. Here its triggers stay and the flush looks
//   again in HELD_RETRY_SECONDS.
// - A lead whose start didn't come up, started again by itself once its wait is over (the hub's leads/start_retry.ts
//   `retryWhenDue`, a sleep in its process). Here a `leads.start_retry` job at that time, which ./follow.ts queues with
//   the failed start's event; how many starts in a row failed is read off the event log (`failedStarts`), as the hub's.
import { OWED_LINE, wakeFacts } from "fleetd/hub/leads/owed_rules";
import type { ChatMessage, HubEvent, ProjectRef, ProjectSummary, ThreadRef, Workstream } from "fleetd/contracts";
import { type LineKind, quiet as hubQuiet, type ReviewLimitNotice, trainLine, type Trigger as HubTrigger } from "fleetd/hub/api/lead_lines";
import { idleLine, renderLeadDigest, type WorkstreamFacts } from "fleetd/hub/leads/digest";
import { end, failedRun, RETRY_LINE, retryWaitMs } from "fleetd/hub/leads/cut_off";
import { type AgentsLine, agentsLineText, renderEvent } from "fleetd/hub/leads/events";
import { leadState } from "fleetd/hub/leads/lead_state";
import type { StoredLead as HubStoredLead } from "fleetd/hub/leads/stored";
import type { PromptSet } from "fleetd/hub/prompts/set";
import { isoMs } from "fleetd/hub/store/time";
import { type HeldLandings, landingLines, LANDINGS_TOLD } from "fleetd/hub/work/landing_rules";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, append, eventsFirst, type Job, type Run, type Service, together, type Tx } from "../area.ts";
import { conflicted, failure } from "../log.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import * as stranded from "../train/stranded.ts";
import { currentFollowUp, type Evidence, followUpSent } from "../orders/follow_up.ts";
import { INCIDENT_LINE, type IncidentOrder, isIncident, pokeIncident } from "../orders/incident.ts";
import { providerOfModel } from "../tasks/model_provider.ts";
import { FRESH_JOB, freshDue, switchOwnsRefresh, waitingToSwitch } from "./fresh.ts";
import { adoptDrafts, legacyDrafts, stoppedDraft } from "./legacy_drafts.ts";
import { START_WAITING_JOB } from "./follow.ts";
import { aheadNote } from "./start.ts";
import { onRemoved } from "./failover.ts";
import { ports, SOURCE_ROWS, type Sources } from "./ports.ts";
import { prompts } from "./prompts.ts";
import { askBack, askGoing, askSent, owedAsk, resultSent } from "./owed.ts";
import { recordActivity, stopOf } from "../chat/activity.ts";
import { stoppedOn } from "../vault/account_stop.ts";
import { questions, reminderWait, retell } from "../chat/messages.ts";
import { directTurnPerson, payer, turnRoute } from "./dispatch.ts";
import { bindSend, wakeOrigin } from "./requester.ts";
import { stillUnanswered } from "./unanswered.ts";
import { recoveryLine, recoveryQuestions, replayLater, replayTurns, stoppedSince, waitingForReply } from "./recovery.ts";
import { redNotice, validRedTriggers } from "../train/main_red.ts";
import { currentLimit, type LimitTrigger, releaseLimits } from "../train/review_lead.ts";

export type { LineKind };
type Line = Omit<Extract<HubTrigger, { kind: "line" }>, "reviewLimit">;
/** Task follow-ups carry the stored order separately from their rendered text. */
/** `changeId`: the train change a `train` line is about, never authority beyond that change (./requester.ts). */
export type Trigger = (Extract<HubTrigger, { kind: "intent" }> | Line) & { workstreamId?: string; changeId?: string; reviewLimit?: LimitTrigger | ReviewLimitNotice; funding?: (string | null)[]; researchResult?: string; followUp?: Evidence[]; retrySeq?: number; freshJobId?: string; held?: HeldLandings };
const quiet = ({ reviewLimit: _, ...trigger }: Trigger) => hubQuiet(trigger);

export const WAKE_DEBOUNCE_MS = 10_000;
/** A steady trigger stream still wakes the lead this long after the first pending trigger. */
export const WAKE_MAX_WAIT_MS = 60_000;
/** How long a wake to an idle lead still waits for what comes right behind it. */
export const WAKE_COALESCE_MS = 5_000;
/** How often a wake held by a usage pause looks whether the hold cleared. */
export const HELD_RETRY_SECONDS = 30;
/** Even on a continuously busy lead let one digest through after five minutes, not one per debounce. */
const BUSY_MAX_MS = 5 * 60_000;
export const FLUSH_JOB = "leads.wake_flush";
export const START_RETRY_JOB = "leads.start_retry";
/** How far back the lead's thread's ends are read for a run of starts that didn't come up (the hub's SCAN). */
const START_SCAN = 2_000;
/** The longest order said in one line, as the order event quotes it. */
const ORDER_LINE = 300;

export type LeadRow = {
  machine_id: string;
  project_id: string;
  thread_id: string;
  started_at: string;
  last_wake_at: string | null;
  session_generation: string;
  thread_machine?: string | null;
};

/**
 * A lead as stored, and the machine its thread runs on when that isn't its bot's (`runsOn`): a lead moved to fleetd's
 * computers while its bot's machine is unreachable (`leads.thread_machine`). Every read of its thread goes through
 * `threadOf`, never its bot's machine.
 */
export type StoredLead = HubStoredLead & { runsOn?: string };

export const leadOf = (row: LeadRow): StoredLead => ({
  projectRef: { machineId: row.machine_id, projectId: row.project_id },
  threadId: row.thread_id,
  startedAt: row.started_at,
  ...(row.last_wake_at === null ? {} : { lastWakeAt: row.last_wake_at }),
  sessionGeneration: Number(row.session_generation),
  ...(row.thread_machine == null || row.thread_machine === row.machine_id ? {} : { runsOn: row.thread_machine }),
});

/** The lead's thread: on the machine it runs on, its bot's unless it moved. */
export const threadOf = (lead: Pick<StoredLead, "projectRef" | "threadId" | "runsOn">): ThreadRef => ({ machineId: lead.runsOn ?? lead.projectRef.machineId, threadId: lead.threadId });

/** The bot's lead's current thread, on the machine it runs on; undefined for a bot with no lead. */
export async function leadThread(tx: Tx, r: ProjectRef): Promise<ThreadRef | undefined> {
  const [row] = await tx<{ thread_id: string; on: string }[]>`
    select thread_id, coalesce(thread_machine, machine_id) as on from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row ? { machineId: row.on, threadId: row.thread_id } : undefined;
}

export async function leadGet(tx: Tx, r: ProjectRef, lock?: "share" | "update"): Promise<StoredLead | undefined> {
  const [row] =
    lock === "share"
      ? await tx<LeadRow[]>`
          select machine_id, project_id, thread_id, started_at, last_wake_at, session_generation, thread_machine from leads
          where machine_id = ${r.machineId} and project_id = ${r.projectId} for share`
      : lock === "update"
        ? await tx<LeadRow[]>`
            select machine_id, project_id, thread_id, started_at, last_wake_at, session_generation, thread_machine from leads
            where machine_id = ${r.machineId} and project_id = ${r.projectId} for update`
        : await tx<LeadRow[]>`
            select machine_id, project_id, thread_id, started_at, last_wake_at, session_generation, thread_machine from leads
            where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row ? leadOf(row) : undefined;
}

/** The lead whose thread is `thread`, on the machine it runs on: undefined for any other thread. */
export async function leadOfThread(tx: Tx, thread: ThreadRef): Promise<StoredLead | undefined> {
  const [row] = await tx<LeadRow[]>`
    select machine_id, project_id, thread_id, started_at, last_wake_at, session_generation, thread_machine from leads
    where thread_id = ${thread.threadId} and coalesce(thread_machine, machine_id) = ${thread.machineId} order by machine_id, project_id limit 1`;
  return row ? leadOf(row) : undefined;
}

/** Only what the asker sees: the leads are of the bots of whoever asks. */
export async function leadsList(tx: Tx): Promise<StoredLead[]> {
  return (
    await tx<LeadRow[]>`select machine_id, project_id, thread_id, started_at, last_wake_at, session_generation, thread_machine from leads order by machine_id, project_id`
  ).map(leadOf);
}

/** One event line per trigger, in the order they came. */
export function triggerLines(triggers: Trigger[]): string[] {
  return triggers.map((t) => {
    if (t.kind === "line") return t.text;
    if (t.text.includes("\n") || [...t.text].length > ORDER_LINE) {
      // An order that says more than a line goes in whole: the one line would cut it.
      const body = t.text
        .trim()
        .split("\n")
        .map((l) => `  ${l}`.trimEnd());
      return `- new order ${t.workstreamId}, in full:\n${body.join("\n")}`;
    }
    return renderEvent({ kind: "order", workstream: t.workstreamId, text: t.text });
  });
}

export const renderWake = (set: PromptSet, digest: string, triggers: Trigger[]) => set.render("lead.wake", { state: digest, events: triggerLines(triggers).join("\n") });

/** A wake's request id, which names its run on the node: `at` is the wake's `lastWakeAt`. */
export const wakeRequestId = (r: ProjectRef, sessionGeneration: number, at: string) => `fleetd-wake:${r.machineId}/${r.projectId}:${sessionGeneration}:${at}`;

const num = (v: string | null | undefined) => (v === null || v === undefined ? undefined : Number(v));

/** What the flush keeps of the project's wakes; read without a lock by everyone else. */
async function wakeState(tx: Tx, r: ProjectRef): Promise<{ flushed?: number; idleShown?: number }> {
  const [row] = await tx<{ flushed_ms: string | null; idle_shown: string | null }[]>`
    select flushed_ms, idle_shown from lead_wakes where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const flushed = num(row?.flushed_ms);
  const idleShown = num(row?.idle_shown);
  return { ...(flushed === undefined ? {} : { flushed }), ...(idleShown === undefined ? {} : { idleShown }) };
}

/** Takes the project's row for this flush: one flush of a project at a time. */
export async function lockWakes(tx: Tx, r: ProjectRef): Promise<void> {
  await tx`insert into lead_wakes (machine_id, project_id) values (${r.machineId}, ${r.projectId}) on conflict do nothing`;
  await tx`select 1 from lead_wakes where machine_id = ${r.machineId} and project_id = ${r.projectId} for update`;
}

/**
 * The lead's thread is idle as the hub last saw it: not mid-turn, not waiting on a person, not starting. Read from
 * the rows whoever calls, so an area with no Service at hand wakes a lead too.
 */
async function leadIdle(tx: Tx, sources: Sources, r: ProjectRef): Promise<boolean> {
  // Without a lock: this only times the wake, and the flush looks at the lead again. A lock kept from here to the
  // caller's end would come before the events counter the caller's next event takes (`leadStill`).
  const lead = await leadGet(tx, r);
  if (!lead) return false;
  return leadState(await sources.thread(tx, threadOf(lead)), false) === "idle";
}

/** How long a wake waits whose lead moved while it was written: the move has committed, so the next try sees it. */
const LEAD_MOVED_RETRY_MS = 1_000;

/**
 * Holds the lead as `lead`, which was read without a lock, until this transaction's end. One that moved or took a
 * fresh session since ends the try with all it wrote, and the wake goes again to the lead as it now is: it is never
 * stranded on an old thread. The project's wake row (`lockWakes`) comes first, then the events counter, then the
 * lead's row, as in a reply landing (./mirror.ts) and a Stop (./chat.ts): taken in another order, they deadlock. The
 * counter is the whole team's, so this comes once the wake is written, never before the reads of its digest.
 */
async function leadStill(tx: Tx, clock: Clock, lead: StoredLead): Promise<void> {
  await eventsFirst(tx);
  const now = await leadGet(tx, lead.projectRef, "update");
  if (now && now.threadId === lead.threadId && now.runsOn === lead.runsOn && now.sessionGeneration === lead.sessionGeneration) return;
  throw Object.assign(new Error("the lead moved while its wake was written; sent again shortly"), { retryAtMs: clock.now() + LEAD_MOVED_RETRY_MS });
}

/**
 * Takes the project's triggers with fold `fold` out (the hub's `Debouncer.drop`): whether one of them would have woken
 * the lead. The wake it was due then still goes, as the hub's pending flush does, with the trigger taking its place.
 */
async function unfold(tx: Tx, clock: Clock, r: ProjectRef, fold: string): Promise<boolean> {
  const gone = await tx<{ quiet: boolean; reminder: string | null }[]>`
    delete from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and coalesce(trigger ->> 'fold', case when trigger ->> 'line' = 'unanswered' then 'unanswered' end) = ${fold}
    returning quiet, trigger ->> 'waitMessage' as reminder`;
  for (const row of gone) if (row.reminder) await reminderWait(tx, clock, row.reminder);
  return gone.some((row) => !row.quiet);
}

/**
 * Wakes the project's lead with `trigger`, in the caller's transaction: once no new trigger has arrived for
 * WAKE_DEBOUNCE, or WAKE_MAX_WAIT after the first; to an idle lead not woken within WAKE_DEBOUNCE, WAKE_COALESCE after
 * it. A quiet trigger rides along with the wake on its way, or is held for the next one. What other areas call: it
 * writes a trigger row and, for one that wakes, a flush job, which go with the caller's transaction.
 */
export async function wakeLead(tx: Tx, clock: Clock, r: ProjectRef, trigger: Trigger): Promise<void> {
  const at = clock.now();
  // News of an urgent incident's order (a task of it ended or asks) has its stall looked at now (orders/incident.ts),
  // its own wake aside.
  if (trigger.workstreamId !== undefined && !(trigger.kind === "line" && trigger.line === INCIDENT_LINE)) await pokeIncident(tx, trigger.workstreamId);
  // A newer state of the same thing (a task's turn end or result, or an unanswered ask) stands in for an older one
  // still held or pending; it wakes the lead when the one it replaces would have.
  const fold = trigger.kind === "line" ? (trigger.fold ?? (trigger.line === "unanswered" ? "unanswered" : undefined)) : undefined;
  const woke = fold !== undefined && (await unfold(tx, clock, r, fold));
  if (quiet(trigger) && !woke) {
    await tx`insert into lead_triggers (machine_id, project_id, trigger, quiet, at_ms) values (${r.machineId}, ${r.projectId}, ${trigger}::jsonb, true, ${at})`;
    return;
  }
  // What is pending already, as committed: when its first trigger came, and when a wake to the idle lead goes.
  const [pending] = await tx<{ first: string | null; now_at: string | null }[]>`
    select min(at_ms) as first, max(now_at_ms) as now_at from lead_triggers
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and not quiet`;
  const firstMs = num(pending?.first) ?? at;
  let nowAt = num(pending?.now_at);
  const { flushed } = await wakeState(tx, r);
  const quietWindow = flushed === undefined || at - flushed >= WAKE_DEBOUNCE_MS;
  if (nowAt === undefined && quietWindow && (await leadIdle(tx, SOURCE_ROWS, r))) nowAt = at + WAKE_COALESCE_MS;
  const [row] = await tx<{ n: string }[]>`
    insert into lead_triggers (machine_id, project_id, trigger, quiet, at_ms, now_at_ms)
    values (${r.machineId}, ${r.projectId}, ${trigger}::jsonb, false, ${at}, ${nowAt ?? null}) returning n`;
  // The quiet window, cut short so the latest flush never comes past the max-wait deadline.
  const due = nowAt ?? at + WAKE_DEBOUNCE_MS;
  const delay = Math.max(Math.min(due, firstMs + WAKE_MAX_WAIT_MS) - at, 0);
  await addJob(tx, FLUSH_JOB, { projectRef: r, n: Number(row?.n) }, delay / 1000);
}

/**
 * Holds a line on what landed on `scope` for the end of the read that finds it (`tellLandings`), with those held
 * before: a long read, of several scans too, wakes the lead once. They are one quiet trigger, so a wake that goes
 * meanwhile takes them along. The project's wake row is locked, so none is both in that wake and still held: called
 * before the caller's first event (`leadStill` says the order).
 */
export async function holdLanding(tx: Tx, clock: Clock, r: ProjectRef, scope: LandScope, add: { line: string } | { unsure: string }): Promise<void> {
  await lockWakes(tx, r);
  const fold = landingFold(scope);
  const [row] = await tx<{ held: HeldLandings }[]>`
    select trigger -> 'held' as held from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId} and quiet and trigger ->> 'fold' = ${fold}`;
  const before = row?.held ?? { count: 0, newest: [] };
  const held = "line" in add ? { ...before, count: before.count + 1, newest: [...before.newest, add.line].slice(-LANDINGS_TOLD) } : { ...before, unsure: add.unsure };
  await wakeLead(tx, clock, r, { kind: "line", line: "quiet", text: landingLines(scope, held).join("\n"), fold, held });
}

/** Wakes each lead landings on `scope` are held for with them. */
export async function tellLandings(tx: Tx, clock: Clock, scope: LandScope): Promise<void> {
  const fold = landingFold(scope);
  const waiting = await tx<{ machine_id: string; project_id: string }[]>`
    select machine_id, project_id from lead_triggers where quiet and trigger ->> 'fold' = ${fold} order by machine_id, project_id`;
  for (const { machine_id, project_id } of waiting) {
    const r = { machineId: machine_id, projectId: project_id };
    await lockWakes(tx, r);
    const [row] = await tx<{ held: HeldLandings }[]>`
      delete from lead_triggers where machine_id = ${machine_id} and project_id = ${project_id} and quiet and trigger ->> 'fold' = ${fold} returning trigger -> 'held' as held`;
    if (row) for (const line of landingLines(scope, row.held)) await wakeLead(tx, clock, r, trainLine(line));
  }
}

type LandScope = { repoKey: string; base: string };
const landingFold = (scope: LandScope) => `landings:${scope.repoKey}:${scope.base}`;

/**
 * A section another area's rows give: one whose read fails is warned about and left out, and the wake goes on, as the
 * hub's work and checklist hooks do. Under a savepoint, since a failed statement would end the wake's transaction.
 */
async function section<T>(tx: Tx, what: string, read: () => Promise<T | undefined>): Promise<T | undefined> {
  // The savepoint goes out with the section's first read, not a round trip before it: a connection runs its
  // statements in the order they were sent.
  const saved = tx`savepoint digest_section`.execute();
  try {
    const [, out] = await together(saved, read());
    await tx`release savepoint digest_section`;
    return out;
  } catch (error) {
    await tx`rollback to savepoint digest_section`;
    console.warn(`leads: the digest's ${what} not read: ${failure(error)}`);
    return undefined;
  }
}

/** A section's name in the warning when its read fails, and its read. */
type Section<T> = { what: string; read: () => Promise<T | undefined> };

/**
 * The digest's sections sent together under one savepoint, not two round trips or more each: when one fails, the
 * savepoint is rolled back and each is read again under its own (`section`), so only the one that fails is left out.
 */
async function sections<T extends readonly unknown[]>(tx: Tx, ...reads: { [K in keyof T]: Section<T[K]> }): Promise<{ [K in keyof T]: T[K] | undefined }> {
  const saved = tx`savepoint digest_sections`.execute();
  try {
    const [, ...out] = await together<unknown[]>(saved, ...reads.map((s) => s.read()));
    await tx`release savepoint digest_sections`;
    return out as { [K in keyof T]: T[K] | undefined };
  } catch {
    await tx`rollback to savepoint digest_sections`;
    await tx`release savepoint digest_sections`;
    const out: unknown[] = [];
    for (const s of reads) out.push(await section(tx, s.what, s.read));
    return out as { [K in keyof T]: T[K] | undefined };
  }
}

export function ordersForTurn(orders: Workstream[], person?: string | null) {
  return orders.filter(order => order.brief || order.startedBy?.personId === person);
}

/**
 * The digest, and the idle stretch whose line it carries. `fresh`: for a new session, as of no wake, whatever the last
 * session was last woken at (its cutoff would hide running agents behind "+N more" from a session that never saw them).
 * `known`: the project, when the caller read it already in this transaction. `wakeFollows`: the lead's pending wake is
 * held until this message went (`onRemoved`), so an agent's end that wake says is left to it, not told twice.
 */
export async function digestToSend(
  tx: Tx,
  clock: Clock,
  sources: Sources,
  r: ProjectRef,
  idleShown: number | undefined,
  fresh = false,
  known?: { project?: ProjectSummary; open?: Workstream[]; person?: string | null; personalComputerOwner?: string; wakeFollows?: boolean },
): Promise<{ text: string; idleSince?: number; deferredRed: string[] }> {
  // By itself: the places left are counted over every bot's agents, the hidden ones' too.
  const agents = await sources.agents(tx, r, clock.now());
  const sinceRead = fresh ? Promise.resolve(undefined) : leadGet(tx, r).then((lead) => lead?.lastWakeAt);
  // Its reads sent together, not one round trip each; the sections below, each under its savepoint, one at a time.
  // The usage gate is not a section left out when its read fails, as on the hub: without it the idle line could ask
  // for agents while the login is paused. The wake waits for its next try instead.
  const [project, workstreams, since, requests, asks, decisions, tasks, usage, queued] = await together(
    known?.project ? Promise.resolve(known.project) : sources.project(tx, r),
    known?.open ? Promise.resolve(known.open.slice(0, 50)) : sources.orders(tx, { projectRef: r, state: "open", limit: 50, prompt: fresh ? "start" : "wake" }).then(orders => ordersForTurn(orders, known?.person)),
    sinceRead,
    sources.openRequests(tx, r, 50),
    questions(tx, r),
    sources.decisions(tx, r, 500),
    sinceRead.then((at) => sources.tasks(tx, r, at, 50, clock.now(), known?.wakeFollows)),
    sources.usageGate(tx, r, clock.now()),
    sources.queuedOrders(tx, r),
  );
  let idle: string | undefined;
  let idleSince: number | undefined;
  if (agents) {
    // An order whose next agent already queues (for a slot, or the disk guard before one, which the slots' count
    // misses) is no work to spawn: the line counts only the others, as self-hosted fleetd counts its `held` orders.
    const line = idleLine(agents, workstreams.filter((w) => !queued.has(w.workstreamId)), requests, usage !== undefined);
    if (line !== undefined && idleShown !== agents.idleSinceMs) {
      idle = line;
      idleSince = agents.idleSinceMs;
    }
  }
  const deferredRed: string[] = [];
  const [train, elsewhere, checklist, stalled, where, personal] = await sections(
    tx,
    { what: "Merge train section", read: () => sources.train(tx, r, since, fresh ? undefined : deferredRed) },
    { what: "Elsewhere lines", read: () => sources.elsewhere(tx, r, clock.now()) },
    { what: "checklist", read: () => sources.checklist(tx, r, clock.now()) },
    { what: "stalled orders", read: () => sources.stalled(tx, r, workstreams, requests, clock.now()) },
    { what: "where agents run", read: () => sources.where(tx, r, clock.now()) },
    { what: "personal computers", read: () => sources.personalComputers?.(tx, known?.personalComputerOwner) ?? Promise.resolve(undefined) },
  );
  const rendered = renderLeadDigest({
    projectRef: r,
    title: project?.title ?? r.projectId,
    at: isoMs(clock.now()),
    workstreams,
    openRequests: requests,
    questions: asks.open,
    ...(asks.inbox ? { inbox: true } : {}),
    decisions,
    ...(agents ? { agents } : {}),
    ...(idle === undefined ? {} : { idle }),
    ...(usage === undefined ? {} : { usage }),
    ...(tasks ? { tasks } : {}),
    ...(train ? { train } : {}),
    ...(elsewhere ? { elsewhere } : {}),
    ...(checklist ? { checklist } : {}),
    ...(stalled ? { stalled } : {}),
    facts: await workstreamFacts(tx, sources, workstreams),
    // While the bot checks changes on screens, its lead is asked for user steps (the digest's PROOF_LINE).
    proofByUse: project?.proofByUse === true,
  });
  let text = withAgentsLine(rendered, agents);
  if (where !== undefined) text = withHeadLine(text, where);
  if (personal !== undefined) text = withHeadLine(text, personal);
  return { text, deferredRed, ...(idleSince === undefined ? {} : { idleSince }) };
}

/**
 * The agents line and where agents run, as of now, for the end of a person's message to a lead already running: a
 * message carries no state, and the lead would answer "how many at once" and "which machines" from an old turn.
 * Empty when neither reads.
 */
export async function liveFacts(tx: Tx, clock: Clock, sources: Sources, r: ProjectRef, personId?: string): Promise<string> {
  // By itself, as the digest's.
  const agents = await section(tx, "agents line", () => sources.agents(tx, r, clock.now()));
  const [where, personal] = await sections(
    tx,
    { what: "where agents run", read: () => sources.where(tx, r, clock.now()) },
    { what: "personal computers", read: () => sources.personalComputers?.(tx, personId) ?? Promise.resolve(undefined) },
  );
  const lines = [
    ...(agents ? [agentsLine(agents)] : []),
    ...(where === undefined ? [] : [where]),
    ...(personal === undefined ? [] : [personal]),
  ];
  return lines.length === 0 ? "" : `\n\nState now (newer than anything earlier in this chat):\n${lines.join("\n")}`;
}

/**
 * The agents line: the bot's agents running and queued against its max, and the slots of that max neither takes. The
 * package's line says 0 free whenever one queues, which reads as the bot's max being used up while nothing of it runs
 * (it may be a machine's own cap that holds the queued one back): here an agent queued takes a slot of the
 * max as one running does, and the rest are free.
 */
export const agentsLine = (a: AgentsLine): string =>
  `agents: ${a.running} running of ${a.cap} (${a.source}), ${a.queued} queued, ${Math.max(a.cap - a.running - a.queued, 0)} free`;

/** The digest with its agents line as `agentsLine` says it, in the package's line's place. */
export const withAgentsLine = (text: string, a: AgentsLine | undefined): string => (a === undefined ? text : text.replace(agentsLineText(a), agentsLine(a)));

/** `line` at the end of the digest's head, under its agents line: the package's renderer has no place for it. */
export function withHeadLine(text: string, line: string): string {
  const end = text.indexOf("\n\n");
  return end < 0 ? `${text}\n${line}` : `${text.slice(0, end)}\n${line}${text.slice(end)}`;
}

/**
 * The idle line of stretch `since` reached the lead: later digests leave it out until the next stretch. A flush's and a
 * lead start's, each in a transaction that takes this row before the team's events counter.
 */
export async function idleSent(tx: Tx, r: ProjectRef, since: number | undefined): Promise<void> {
  if (since === undefined) return;
  await tx`insert into lead_wakes (machine_id, project_id, idle_shown) values (${r.machineId}, ${r.projectId}, ${since})
    on conflict (team_id, machine_id, project_id) do update set idle_shown = excluded.idle_shown`;
}

/** Per order with a brief: its steers. */
async function workstreamFacts(tx: Tx, sources: Sources, workstreams: Workstream[]): Promise<Map<string, WorkstreamFacts>> {
  const facts = new Map<string, WorkstreamFacts>();
  for (const w of workstreams.filter((x) => x.brief !== undefined)) {
    const steers = await sources.steers(tx, w.workstreamId);
    facts.set(w.workstreamId, steers === undefined ? {} : { steers });
  }
  return facts;
}

/** Display only: a structured order of this bot. Never extract ids from quoted or generated text. */
async function triggerWorkstreams(tx: Tx, sources: Sources, r: ProjectRef, triggers: Trigger[]): Promise<string[]> {
  const out: string[] = [];
  for (const id of new Set(triggers.flatMap((t) => t.workstreamId ?? []))) {
    const w = await sources.order(tx, id);
    if (w?.workstreamId === id && w.projectRef.machineId === r.machineId && w.projectRef.projectId === r.projectId) out.push(id);
  }
  return out;
}

/**
 * Triggers a fresh session couldn't take (./fresh.ts) back into an ordinary wake, at once: written again and flushed by
 * a job that doesn't look for a fresh session again, so a launch that fails never comes round in a loop.
 */
export async function rewake(tx: Tx, clock: Clock, r: ProjectRef, triggers: Trigger[]): Promise<void> {
  let n = 0;
  for (const trigger of triggers) {
    const [row] = await tx<{ n: string }[]>`
      insert into lead_triggers (machine_id, project_id, trigger, quiet, at_ms) values (${r.machineId}, ${r.projectId}, ${trigger}::jsonb, false, ${clock.now()}) returning n`;
    n = Number(row?.n);
  }
  if (n > 0) await addJob(tx, FLUSH_JOB, { projectRef: r, n, fresh: false });
}

/** The trigger's kind as `lead.woken` lists it. */
const triggerKind = (t: Trigger) => (t.kind === "intent" ? "intent" : t.line);

/** Chat's `leads.wake` job: a line for the lead (a request's outcome), queued in the chat's transaction. */
export async function chatWake(run: Run, job: Job): Promise<void> {
  const { projectRef, line, text } = job.data as { projectRef: ProjectRef; line: LineKind; text: string };
  await wakeLead(run.tx, run.clock, projectRef, { kind: "line", line, text });
}

/** A FIFO host must receive chat before a routine digest. Once chat is durably queued,
 * give an overdue batch another chance behind that send, even across a run of busy turns.
 * This is an extra job: don't replace the pending batch's ordinary idle retry. */
export async function afterChat(tx: Tx, clock: Clock, r: ProjectRef, thread: ThreadRef): Promise<void> {
  const [batch] = await tx<{ n: string }[]>`select max(n) as n from lead_triggers
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and not quiet
    having min(at_ms) <= ${clock.now() - BUSY_MAX_MS}`;
  if (batch) await addJob(tx, FLUSH_JOB, { projectRef: r, n: Number(batch.n), afterChat: thread, fresh: false });
}

export async function needsDraftLead(tx: Tx, r: ProjectRef): Promise<boolean> {
  return !!(await tx`select 1 from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and state = 'open' and not (data ? 'brief') and not draft_retired
    and ((draft_event is not null and (draft_owner like 'wake:%' or draft_owner like 'fresh:%')) or
      exists (select 1 from lead_triggers where trigger ->> 'kind' = 'intent' and trigger ->> 'workstreamId' = 'W' || workstreams.n)) limit 1`).length;
}

export async function afterFirstLaunch(tx: Tx, r: ProjectRef): Promise<void> {
  await lockWakes(tx, r);
  const [batch] = await tx`select max(n) as n from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and not quiet having bool_or(trigger ? 'freshJobId' or trigger ->> 'kind' = 'intent')`;
  if (batch) await addJob(tx, FLUSH_JOB, { projectRef: r, n: Number(batch.n), fresh: false });
}

const routineLine = (trigger: Trigger) => trigger.kind === "line" && trigger.line !== "human" && trigger.line !== "unanswered" && trigger.line !== "cut_off";

export async function resumePayerWakes(tx: Tx, machine: string): Promise<void> {
  const pending = await tx`select t.machine_id, t.project_id, max(t.n) as n from lead_triggers t
    join leads l using (team_id, machine_id, project_id) where coalesce(l.thread_machine, l.machine_id) = ${machine} and not t.quiet
    group by t.machine_id, t.project_id having bool_or(t.trigger ? 'payerWait')`;
  for (const row of pending) await addJob(tx, FLUSH_JOB, { projectRef: { machineId: row.machine_id, projectId: row.project_id }, n: Number(row.n), fresh: false });
}

export async function restorePayerWake(tx: Tx, request: string): Promise<void> {
  const [bot] = await tx`update lead_triggers set quiet = false, trigger = trigger - 'payerRequest'
    where trigger ->> 'payerRequest' = ${request} returning machine_id, project_id`;
  if (!bot) return;
  const projectRef = { machineId: bot.machine_id, projectId: bot.project_id };
  const [batch] = await tx`select max(n) as n from lead_triggers where machine_id = ${bot.machine_id} and project_id = ${bot.project_id} and not quiet`;
  if (batch?.n) await addJob(tx, FLUSH_JOB, { projectRef, n: Number(batch.n), fresh: false }, HELD_RETRY_SECONDS);
}

type WakeBatch = { projectRef: ProjectRef; n: number; fresh?: boolean; afterChat?: ThreadRef; waiting?: string[] };

export async function resumeSwitchedWake(run: Run, r: ProjectRef, before: number) {
  const [batch] = await run.tx`select max(n) as n from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and not quiet having bool_or(trigger ? 'payerWait' and at_ms <= ${before})`;
  if (batch) await flushBatch(run, { projectRef: r, n: Number(batch.n), fresh: false }, { before });
}

/** The job: the project's wake, when its trigger is still the project's newest. */
export async function wakeFlush(run: Run, job: Job): Promise<void> {
  const { tx } = run;
  const data = job.data as WakeBatch;
  const { projectRef: r, n } = data;
  await lockWakes(tx, r);
  const [newest] = await tx<{ n: string | null }[]>`
    select max(n) as n from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId} and not quiet`;
  // A later trigger's job flushes, or this one's wake already went.
  if (num(newest?.n) !== n) return;
  await flushBatch(run, data, job);
}

async function flushBatch(run: Run, data: WakeBatch, source: Job | { before: number }) {
  const { tx, clock } = run;
  const { projectRef: r, n, fresh, afterChat, waiting = [] } = data;
  const separate = legacyDrafts(run.service).enabled;
  if (separate && !(await adoptDrafts(tx, run.service, r, "wake"))) {
    await addJob(tx, FLUSH_JOB, data, HELD_RETRY_SECONDS);
    return;
  }
  // Every row of the project committed by now: quiet lines that came after the newest trigger ride along with it.
  const all = await tx<{ n: string; trigger: Trigger; quiet: boolean; at_ms: string }[]>`
    select n, trigger, quiet, at_ms from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and not (trigger ? 'payerRequest') order by n`;
  const rows = "before" in source
    ? all.filter(row => !row.quiet && "payerWait" in row.trigger && Number(row.at_ms) <= source.before)
    : all.filter(row => !waiting.includes(row.n));
  if ("before" in source && !rows.length) return;
  // A cut-off or unanswered turn may have no identifiable requester. Never let it consume a task's
  // follow-up, or borrow the task's order. Keep the other rows in the durable queue for their own wake.
  const reminder = (t: Trigger) => t.kind === "line" && t.retrySeq === undefined && (t.line === "cut_off" || t.line === "unanswered");
  const recovery = rows.filter(({ trigger }) => reminder(trigger));
  const waking = rows.filter((row) => !row.quiet);
  const asks = waking.filter(({ trigger }) => trigger.kind === "line" && trigger.line === OWED_LINE && trigger.workstreamId !== undefined);
  const split = recovery.length > 0 && waking.some(({ trigger }) => !reminder(trigger) && trigger.workstreamId);
  const unanswered = recovery.filter(({ trigger }) => trigger.kind === "line" && trigger.line === "unanswered");
  const carry = recovery.filter((row) => cutOffSeq(row.trigger) !== undefined);
  let batch = asks.length === waking.length ? asks : rows;
  if (unanswered.length) batch = unanswered;
  else if (carry.length) batch = carry;
  else if (split) batch = recovery;
  const intent = batch.find((row) => row.trigger.kind === "intent" && (row.trigger.freshJobId || separate));
  if (intent) batch = [intent];
  const at = clock.now();
  if (asks.length > 0 && waking.length > 1 && waking.every(({ trigger }) => routineLine(trigger))) {
    const [oldest] = await tx<{ id: string }[]>`select o.workstream_id as id from lead_owed o
      join workstreams w on w.machine_id = o.machine_id and w.project_id = o.project_id and 'W' || w.n = o.workstream_id
      where o.machine_id = ${r.machineId} and o.project_id = ${r.projectId} and w.state = 'done' and o.raised_ms <= ${at - BUSY_MAX_MS}
        and o.workstream_id in ${tx(asks.map(({ trigger }) => trigger.workstreamId!))} order by o.raised_ms, o.workstream_id limit 1`;
    if (oldest) batch = asks.filter(({ trigger }) => trigger.workstreamId === oldest.id);
  }
  for (const row of waking) if (row.trigger.retrySeq !== undefined && !batch.includes(row)) batch.push(row);
  if (batch.some(({ trigger }) => trigger.followUp || trigger.retrySeq !== undefined)) batch = batch.filter((row) => !row.quiet);
  const first = batch.find(row => !row.quiet);
  if (first && batch.length > 1) {
    const orders = [...new Set(batch.flatMap(row => row.trigger.workstreamId ?? []))];
    // An order a new mail started goes apart too: its turn hands nothing to other orders (./mail_turn.ts), so the lead
    // couldn't act on another's news in it.
    const starters = new Map((orders.length ? await tx<{ id: string; person: string | null; mail: boolean }[]>`select 'W' || n as id, data #>> '{startedBy,personId}' as person, from_mail as mail
      from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId} and 'W' || n = any(${tx.array(orders, "text")})` : []).map(row => [row.id, `${row.mail ? "mail" : ""} ${row.person ?? ""}`]));
    const owner = (trigger: Trigger) => starters.get(trigger.workstreamId ?? "") ?? " ";
    batch = batch.filter(row => owner(row.trigger) === owner(first.trigger));
  }
  const firstMs = Math.min(...batch.filter((row) => !row.quiet).map((row) => Number(row.at_ms)));
  const { idleShown } = await wakeState(tx, r);
  await tx`update lead_wakes set flushed_ms = ${at} where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const discarded: LimitTrigger[] = [];
  const held = await flush(run, r, batch, isoMs(Number.isFinite(firstMs) ? firstMs : at), idleShown, fresh !== false, discarded, afterChat);
  if (held === "unpublished") return;
  // A held wake's triggers stay for its next look; take only rows in the batch that went.
  if (held) {
    if (held === "account" && waking.some(row => !batch.includes(row))) {
      await addJob(tx, FLUSH_JOB, { projectRef: r, n, fresh, waiting: [...waiting, ...batch.map(row => row.n)] });
      return;
    }
    if (held === "usage" || !afterChat) await addJob(tx, FLUSH_JOB, { projectRef: r, n, fresh: held === "usage" || fresh }, HELD_RETRY_SECONDS);
    return;
  }
  await releaseLimits(tx, at, discarded);
  await tx`delete from lead_triggers where n = any (string_to_array(${batch.map((row) => row.n).join(",")}, ',')::bigint[]) and not (trigger ? 'payerRequest')`;
  for (const { trigger } of batch) if ("waitMessage" in trigger && typeof trigger.waitMessage === "string") await reminderWait(tx, clock, trigger.waitMessage);
  if (batch.some(({ trigger }) => "researchWait" in trigger || "payerWait" in trigger && typeof trigger.payerWait === "string")) await retell(tx, clock, r);
  if (all.some(row => !row.quiet && !batch.includes(row))) {
    // The rows held back keep their numbers, so they stay in the order they came and an update to one meanwhile (a cut
    // reply's whole text, by its fold) still lands. A flush job queued for one of them before this flush would wake the
    // lead with them at once, ahead of the follow-up below: it goes instead. One already claimed and waiting on this
    // flush's lock then finds its job gone at its end, and what it did is undone.
    const pending = all.filter((row) => !batch.includes(row) && !row.quiet).map((row) => Number(row.n));
    await tx`delete from jobs where kind = ${FLUSH_JOB} and job_id is distinct from ${"jobId" in source ? source.jobId : null}
      and data -> 'projectRef' ->> 'machineId' = ${r.machineId} and data -> 'projectRef' ->> 'projectId' = ${r.projectId}
      and data ->> 'n' = any (string_to_array(${pending.join(",")}, ','))`;
    if (pending.length > 0) await addJob(tx, FLUSH_JOB, { projectRef: r, n: Math.max(...pending), fresh }, WAKE_COALESCE_MS / 1000);
  }
}

/** Keep routine events together in lead_triggers, not in the host's FIFO in front of the person's next
 * chat message. Let a long-waiting batch through even during continuous chat, but only one per turn:
 * wait for a new start after the previous wake before handing the host another. */
async function busy(tx: Tx, seams: ReturnType<typeof ports>, lead: StoredLead, firstAt: string, now: number, afterChat?: ThreadRef): Promise<boolean> {
  const r = lead.projectRef;
  const thread = threadOf(lead);
  const current = await seams.sources.thread(tx, thread);
  const openai = providerOfModel(current?.model ?? "") === "openai";
  // An offline machine cannot drain its FIFO. Keep the triggers here until reconnect,
  // so any chat sent meanwhile is handed on before the digest.
  if (openai && !(await seams.machines.linked(tx, thread.machineId))) return true;
  const overdue = now - Date.parse(firstAt) >= BUSY_MAX_MS;
  if (!current?.stale && (current?.status === "running" || current?.status === "waiting")) {
    if (!overdue) return true;
    // One long-running OpenAI turn must not accumulate a queue ahead of the next chat.
    // But if chat keeps the thread running across turns, bound the passes at three.
    if (openai) {
      if (afterChat?.machineId !== thread.machineId || afterChat.threadId !== thread.threadId) return true;
      const starts = await tx`select 1 from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
        and type = 'thread.started' and created_ms > ${Date.parse(firstAt)} limit 3`;
      // This separate write follows the already-inserted chat on the same thread.
      // A timer alone can never put the digest in front of a future follow-up.
      return starts.length < 3;
    } else if (lead.lastWakeAt) {
      const [started] = await tx`select 1 from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
        and type = 'thread.started' and created_ms > ${Date.parse(lead.lastWakeAt)} limit 1`;
      if (!started) return true;
    }
  }
  // The write queue and a chat still preparing its files can be ahead of the thread's summary.
  const [pending] = await tx`select 1 where exists (
    select 1 from queued_writes where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
  ) or (not ${overdue && !openai} and exists (
    select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and held = 1 and data ->> 'author' = 'human'
  ))`;
  return !!pending;
}

export const cutOffSeq = (trigger: { kind: string; line?: string; fold?: string }) => trigger.kind === "line" && trigger.line === "cut_off" && trigger.fold?.startsWith("cut_off:")
  ? Number(trigger.fold.slice("cut_off:".length)) : undefined;

export async function recoveryFor(tx: Tx, r: ProjectRef, service: Service, inputs: Trigger[], eligible = true, reminded?: string[]) {
  const now = service.clock.now();
  const discarded: LimitTrigger[] = [];
  for (const trigger of inputs) {
    if (trigger.reviewLimit && "changeId" in trigger.reviewLimit && !await currentLimit(tx, service, trigger.reviewLimit)) {
      discarded.push(trigger.reviewLimit);
      inputs = inputs.filter((item) => item !== trigger);
    }
  }
  inputs = await currentFollowUp(tx, r, now, inputs);
  const recovery = (trigger: Trigger) => trigger.kind === "line" && trigger.line === "train" && trigger.fold?.startsWith("stranded:");
  const cut = inputs.reduce((latest, trigger) => Math.max(latest, cutOffSeq(trigger) ?? 0), 0);
  let questions = cut ? await recoveryQuestions(tx, r, cut) : reminded;
  let later: ChatMessage[][] | undefined;
  if (questions && questions.length > 1) {
    const messages = await tx<{ data: ChatMessage }[]>`select data from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and data ->> 'messageId' = any(${tx.array(questions, "text")}) order by seq`;
    const turns = replayTurns(messages.map(row => row.data));
    questions = turns.first.map(message => message.messageId);
    later = turns.later;
    if (!cut && later.length) {
      const text = recoveryLine(questions);
      inputs = inputs.map(trigger => trigger.kind === "line" && trigger.line === "unanswered" ? { ...trigger, text } : trigger);
    }
  }
  if (cut) inputs = inputs.filter((trigger) => cutOffSeq(trigger) === undefined || (questions && cutOffSeq(trigger) === cut));
  const candidates = eligible ? await stranded.pending(tx, r, now, stranded.wakeSource(wakeOrigin(inputs))) : [];
  const scoped = inputs.some(recovery);
  const notices = scoped ? candidates.filter((notice) =>
    inputs.some((trigger) => trigger.kind === "line" && trigger.fold === stranded.fold(notice.id, notice.key))) : candidates;
  const triggers = inputs.flatMap((trigger): Trigger[] => {
    if (trigger.kind !== "line" || !recovery(trigger)) return [trigger];
    const notice = notices.find((item) => trigger.fold === stranded.fold(item.id, item.key));
    return notice ? [{ ...trigger, text: notice.text }] : [];
  });
  const lines = scoped ? [] : notices.map((notice) => notice.text);
  if (cut && questions?.length) lines.push(recoveryLine(questions));
  return { triggers, notices, lines, questions, later, discarded };
}

/** A closed order's ask went alone and its run hasn't ended: the session is going, or the ask's send is still queued. */
async function askTurn(tx: Tx, seams: ReturnType<typeof ports>, thread: ThreadRef, r: ProjectRef): Promise<boolean> {
  if (!(await askGoing(tx, r, thread))) return false;
  const current = await seams.sources.thread(tx, thread);
  if (!current?.stale && (current?.status === "running" || current?.status === "waiting")) return true;
  return (await tx`select 1 from queued_writes where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} limit 1`).length > 0;
}

/** The wake itself; true when held for another try. */
async function flush(run: Run, r: ProjectRef, rows: { n: string; trigger: Trigger }[], firstAt: string, idleShown: number | undefined, mayFresh: boolean, discarded: LimitTrigger[], afterChat?: ThreadRef): Promise<boolean | "unpublished" | "account" | "usage"> {
  const { tx, clock, service } = run;
  const all = rows.map((row) => row.trigger).filter((trigger) => trigger.retrySeq === undefined);
  if (all.some(cutOffSeq)) await eventsFirst(tx);
  const seams = ports(service);
  const { sources } = seams;
  const key = `${r.machineId}/${r.projectId}`;
  if (await sources.archived(tx, r)) {
    await validRedTriggers(tx, r, all, true);
    console.info(`lead wake of ${key} dropped: its folder is another bot's repo`);
    return false;
  }
  // Read without a lock: `leadStill` holds it before anything written for it commits.
  const lead = await leadGet(tx, r);
  // No lead yet: its first message carries the digest, which shows the same state.
  if (!lead) {
    if (await needsDraftLead(tx, r)) {
      await addJob(tx, START_WAITING_JOB, { machineId: r.machineId, projectRef: r });
      return "unpublished";
    }
    await validRedTriggers(tx, r, all, true);
    console.info(`lead wake of ${key} dropped: project has no lead`);
    return false;
  }
  // An archived project's lead takes no turns.
  if ((await sources.project(tx, r))?.archivedAt !== undefined) {
    await validRedTriggers(tx, r, all, true);
    console.info(`lead wake of ${key} dropped: archived`);
    return false;
  }
  const thread = threadOf(lead);
  // Its computer was removed (./failover.ts): held until the lead has moved off it, as a chat message is.
  if (await onRemoved(tx, clock.now(), lead)) return true;
  if (all.some(cutOffSeq) && await waitingForReply(tx, r)) return true;
  // An unanswered ask whose message was answered (or whose next turn is already running) before delivery is dropped.
  const inputs: Trigger[] = [];
  const alone: Trigger[] = [];
  let unansweredChecked: boolean | string[] | undefined;
  for (const t of await validRedTriggers(tx, r, all)) {
    if ("payerWait" in t && t.workstreamId && (await sources.order(tx, t.workstreamId))?.state !== "open") continue;
    if (t.kind === "intent") {
      const [draft] = await tx`select draft_owner, draft_retired, state from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and 'W' || n = ${t.workstreamId} and (draft_event is not null or ${stoppedDraft(tx)}) and not (data ? 'brief') for update`;
      if (t.freshJobId ? !draft || draft.draft_owner !== `wake:${t.freshJobId}` || draft.state !== "open" || draft.draft_retired : draft) continue;
      const w = await sources.order(tx, t.workstreamId);
      if (w?.state === "stopped") continue;
      if (w && !t.freshJobId) {
        if (!w.brief && w.state === "open" && !(await tx`select 1 from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and ${w.workstreamId} = any(launch_intents) limit 1`).length) inputs.push(t);
      } else inputs.push(t);
    } else if (t.line === "unanswered") {
      const selected = rows.find((row) => row.trigger === t);
      if (!selected || !(await tx`select 1 from lead_triggers where n = ${selected.n}`).length) continue;
      if (unansweredChecked === undefined) {
        const status = (await sources.thread(tx, thread))?.status;
        unansweredChecked = await stillUnanswered(tx, r, thread, status === "running" || status === "waiting");
      }
      if (unansweredChecked) inputs.push(Array.isArray(unansweredChecked) ? { ...t, text: recoveryLine(unansweredChecked) } : t);
    } else if (t.line === OWED_LINE) {
      // An ask for research's answer goes only while it is still owed, worded for the order as it is now: the person
      // may have stopped the order meanwhile, or its agents be live again, when it is given back, to go once they end.
      const ask = t.workstreamId === undefined ? undefined : await owedAsk(tx, clock, r, t.workstreamId);
      if (ask) (ask.alone ? alone : inputs).push({ ...t, text: ask.text });
      else if (t.workstreamId !== undefined) await askBack(tx, r, t.workstreamId);
    } else if (t.line === INCIDENT_LINE && t.workstreamId !== undefined) {
      // A stall held while the lead was busy is dropped once its order closed or stopped meanwhile.
      const w = await sources.order(tx, t.workstreamId);
      if (w && isIncident(w as IncidentOrder)) inputs.push(t);
    } else {
      inputs.push(t);
    }
  }
  const reminded = Array.isArray(unansweredChecked) ? unansweredChecked : undefined;
  const { triggers: batch, notices, lines, questions, later, discarded: stale } = await recoveryFor(tx, r, service, inputs, true, reminded);
  discarded.push(...stale);
  let triggers = batch;
  // A closed order's ask goes in a wake of its own, to a lead not mid-turn, so the run that takes it is bound to it alone
  // and its reply is its answer. Otherwise it is given back unspent: the next turn's end asks again.
  if (alone.length > 0) {
    const status = triggers.length === 0 ? (await sources.thread(tx, thread))?.status : undefined;
    const goes = triggers.length === 0 && status !== "running" && status !== "waiting" ? alone.slice(0, 1) : [];
    for (const t of alone.slice(goes.length)) await askBack(tx, r, t.workstreamId!);
    triggers.push(...goes);
  }
  let retry: number | undefined;
  if (!triggers.length) {
    const seq = rows.reduce((latest, row) => Math.max(latest, row.trigger.retrySeq ?? 0), 0);
    if (!seq || !(await retryCurrent(tx, lead, seq))) return false;
    retry = seq;
  }
  if (triggers.some(redNotice) && !(await seams.machines.linked(tx, thread.machineId))) {
    if (triggers.every((trigger) => redNotice(trigger) || quiet(trigger))) return true;
    triggers = await validRedTriggers(tx, r, triggers, true);
  }
  // Human orders, steers, unanswered messages and recovery of a cut-off turn keep their own urgency.
  const routine = retry === undefined && triggers.every(routineLine);
  if (routine && (await busy(tx, seams, lead, firstAt, clock.now(), afterChat))) return true;
  // A closed order's ask is the lead's turn going: routine news, overdue or not, waits for its end, so that run is the
  // ask's alone and its reply the ask's answer (./owed.ts `askGoing`).
  if (routine && (await askTurn(tx, seams, thread, r))) return true;
  // An ask about a message with no reply names that message, the one its row keeps: no authority, only which message a
  // failure of this turn held (./unanswered.ts `failedTurnFor`), whether the turn is a send or a fresh session's first.
  const [ask] = triggers.some((t) => t.kind === "line" && t.line === "unanswered")
    ? await tx<{ id: string }[]>`select message_id as id from lead_unanswered where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq > 0`
    : [];
  const asked = questions ?? (ask ? [ask.id] : undefined);
  // A lead due a fresh session gets its events in that session's first message, started off this transaction.
  const intent = triggers.find((trigger) => trigger.kind === "intent");
  const raw = legacyDrafts(service).enabled && intent?.freshJobId && rows.some((row) => intent.freshJobId === `trigger:${row.n}`);
  const origin = retry === undefined ? wakeOrigin(triggers, asked) : { kind: "unknown" as const };
  const person = await payer(tx, r, origin);
  const route = retry === undefined ? await turnRoute(tx, thread, r, person, clock) : {};
  const change = route.wait && await waitingToSwitch(tx, r, route.wait);
  // A lead started ahead whose bot got its repos since: the repos as they are now go ahead of its first wake.
  const note = await aheadNote(tx, service, lead);
  const switching = (note === false || !!change) && (await switchOwnsRefresh(tx, r));
  if (switching) {
    // A switch that is due owns the lead's next session, whatever holds the old one's account, and a sleeping lead's
    // switch waits for something to do: this wake, as a person's message does (./chat.ts `queueMessage`). Not
    // `payerWait`: that drops a closed order's news.
    if (!change) await waitingToSwitch(tx, r, "");
    await tx`update lead_triggers set trigger = trigger || ${{ switchWait: true }}::jsonb
      where n = any(${tx.array(rows.map((row) => Number(row.n)), "int8")}) and not quiet and not trigger ? 'switchWait'`;
    if (note === false) return "usage";
  }
  if (!route.moved && !change && ((await seams.turns.usageHold(tx, clock, thread)) !== undefined || (await stopped(tx, r, thread.threadId)))) return true;
  if (change) {
    await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: "Lead waiting", detail: change, text: change, source: `lead_wait:${rows[0]!.n}` });
    const ids = tx.array(rows.map(row => Number(row.n)), "int8");
    if (ask) {
      await tx`update lead_triggers set trigger = trigger || ${{ waitMessage: ask.id }}::jsonb
        where n = any(${ids}) and trigger ->> 'line' = 'unanswered' and trigger ->> 'waitMessage' is distinct from ${ask.id}`;
      await reminderWait(tx, clock, ask.id, change);
    }
    const changed = await tx`update lead_triggers set trigger = trigger || case when trigger ->> 'line' = ${OWED_LINE}
      then ${{ researchWait: change }}::jsonb else ${{ payerWait: change }}::jsonb end
      where n = any(${ids}) and not quiet and coalesce(trigger ->> 'researchWait', trigger ->> 'payerWait') is distinct from ${change}
      and trigger ? 'workstreamId' and (trigger ->> 'line' in ('task_waiting', 'task_result', ${OWED_LINE}) or trigger ->> 'kind' = 'intent')
      and (not ${switching} or trigger ->> 'line' = ${OWED_LINE} or exists (select 1 from workstreams w where w.machine_id = ${r.machineId} and w.project_id = ${r.projectId}
        and w.state = 'open' and 'W' || w.n = trigger ->> 'workstreamId')) returning n`;
    if (changed.length) await retell(tx, clock, r);
    await leadStill(tx, clock, lead);
    return "account";
  }
  if (retry === undefined && (!intent?.freshJobId || raw) && mayFresh && (await freshDue(tx, service, clock, r))) {
    const pending = raw ? triggers.map(({ freshJobId: _, ...trigger }) => trigger) : triggers;
    const id = await addJob(tx, FRESH_JOB, { projectRef: r, triggers: pending, firstAt, ...(asked ? { asked: reminded ?? asked } : {}) });
    if (raw && intent) await tx`update workstreams set draft_owner = ${`fresh:${id}`} where 'W' || n = ${intent.workstreamId}
      and draft_owner = ${`wake:${intent.freshJobId}`}`;
    await leadStill(tx, clock, lead);
    return false;
  }
  const set = await prompts(tx).forThread(r.machineId, lead.threadId);
  // Separate batches can flush in one clock tick. Their send ids must not collide.
  const at = isoMs(Math.max(clock.now(), (lead.lastWakeAt ? Date.parse(lead.lastWakeAt) || 0 : 0) + 1));
  const personalComputerOwner = await directTurnPerson(tx, r, origin);
  const { text: state, idleSince, deferredRed } = await digestToSend(tx, clock, sources, r, idleShown, false, { person, personalComputerOwner });
  if (note === false) return "usage";
  if (note || deferredRed.length || lines.length) retry = undefined;
  if (retry !== undefined) triggers.push({ kind: "line", line: "cut_off", text: RETRY_LINE, retrySeq: retry });
  const wake = renderWake(set, [state, ...deferredRed, ...lines].join("\n"), triggers);
  const message = note ? `${note}\n\n${wake}` : wake;
  let queued: boolean;
  try {
    // Through the offline write queue, so a wake to an offline machine waits for it instead of being dropped.
    queued = (await seams.turns.send(run, thread, message, wakeRequestId(r, lead.sessionGeneration, at))).queued;
  } catch (error) {
    // A deadlock ended the transaction with it: the job's next try, a second on, sends it.
    if (conflicted(error)) throw error;
    console.warn(`lead wake of ${key} not delivered, held for retry: ${error instanceof Error ? error.message : String(error)}`);
    return true;
  }
  // Before the rows below, which a reply landing writes too, the counter in hand.
  await leadStill(tx, clock, lead);
  const request = wakeRequestId(r, lead.sessionGeneration, at);
  if (retry !== undefined) await tx`update queued_writes set send_schedule = ${{ retrySeq: retry }}::jsonb where client_request_id = ${request} and sent_ms is null`;
  const cut = questions && !ask ? triggers.map(cutOffSeq).find((seq) => seq !== undefined) : undefined;
  await bindSend(tx, r, thread, request, origin, asked, cut);
  await replayLater(run, r, thread, later);
  const red = deferredRed.length > 0 || triggers.some(redNotice);
  if (notices.length || red) {
    const ordinary = renderWake(set, questions?.length ? `${state}\n${recoveryLine(questions)}` : state, triggers.filter((trigger) => !redNotice(trigger) && (trigger.kind !== "line" || !trigger.fold?.startsWith("stranded:"))));
    const base = note ? `${note}\n\n${ordinary}` : ordinary;
    if (red) await tx`update queued_writes set message = ${base}, main_red_only = ${triggers.every(redNotice)} where client_request_id = ${request} and sent_ms is null`;
    await stranded.offered(tx, notices, sendRunId(thread, request), { request, base });
  }
  await askSent(tx, r, thread, triggers.flatMap((t) => (t.kind === "line" && t.line === OWED_LINE && t.workstreamId !== undefined ? [t.workstreamId] : [])), request);
  await resultSent(tx, r, thread, sendRunId(thread, request), triggers);
  await idleSent(tx, r, idleSince);
  await woken(tx, clock, sources, r, lead.threadId, triggers, firstAt, at, queued, request);
  const waiting = rows.filter(({ trigger }) => trigger.workstreamId && !trigger.freshJobId && triggers.includes(trigger)
    && (trigger.kind === "intent" || trigger.line === "task_waiting" || trigger.line === "task_result"));
  if (waiting.length) {
    await tx`update lead_triggers set quiet = true, trigger = trigger || ${{ payerWait: true, payerRequest: request }}::jsonb
      where n = any(${tx.array(waiting.map(row => Number(row.n)), "int8")})
        and exists (select 1 from workstreams w where w.machine_id = ${r.machineId} and w.project_id = ${r.projectId}
          and w.state = 'open' and 'W' || w.n = trigger ->> 'workstreamId')
        and exists (select 1 from queued_writes where client_request_id = ${request})`;
  }
  return false;
}

/**
 * The wake went to the lead's session `threadId` at `at` (a turn, or a fresh session's first message): its time is
 * the lead's last wake, and `lead.woken` names what woke it.
 */
export async function woken(tx: Tx, clock: Clock, sources: Sources, r: ProjectRef, threadId: string, triggers: Trigger[], firstAt: string, at: string, queued = false, request = ""): Promise<void> {
  for (const trigger of triggers) {
    if (trigger.followUp) await followUpSent(tx, r, trigger.followUp, request);
    const notice = redNotice(trigger);
    if (notice) await tx`update train_main_red set notified_request = ${request} where notice = ${notice}`;
    if (request && trigger.kind === "intent") {
      if (trigger.freshJobId) {
        const [write] = await tx`update queued_writes set draft_id = ${trigger.workstreamId} where client_request_id = ${request}
          and thread_id = ${threadId} and draft_id is null and sent_ms is null returning 1`;
        if (!write) throw new Error("Missing queued draft write");
        await tx`update workstreams set draft_owner = null where 'W' || n = ${trigger.workstreamId} and draft_owner = ${`wake:${trigger.freshJobId}`}`;
      }
      await tx`update train_fix_orders set wake_request = ${request} where workstream_id = ${trigger.workstreamId}`;
    }
  }
  // The counter before the lead's row (`leadStill`).
  await eventsFirst(tx);
  await tx`update leads set last_wake_at = ${at} where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const n = triggers.length;
  const data: Record<string, unknown> = { triggers: triggers.map(triggerKind), firstTriggerAt: firstAt, workstreamIds: await triggerWorkstreams(tx, sources, r, triggers) };
  if (queued) data.queued = true;
  // The orders it was bound to and whether it only asked for owed research: what a reply is attributed by (./owed.ts).
  Object.assign(data, wakeFacts(triggers));
  await append(tx, clock, {
    at,
    type: "lead.woken",
    machineId: r.machineId,
    projectId: r.projectId,
    threadId,
    summary: `Lead of ${r.projectId} ${queued ? "wake queued" : "woken"} with ${n} trigger${n === 1 ? "" : "s"}`,
    data,
  });
  const cut = triggers.map(cutOffSeq).find((seq) => seq !== undefined);
  if (cut !== undefined) await tx`update lead_carried set wake_seq = (select value from counters where name = 'events'), wake_request = ${request || null}
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and cut_seq = ${cut}`;
}

/** The lead's thread's ends (`thread.failed`, `thread.completed`) in the event log, newest first, as far back as
 * START_SCAN (the hub's leads/start_retry.ts `newestFirst`). */
export async function threadEnds(tx: Tx, lead: StoredLead): Promise<HubEvent[]> {
  const rows = await tx<{ seq: string; data: Omit<HubEvent, "seq"> }[]>`
    select seq, data from events where machine_id = ${threadOf(lead).machineId} and thread_id = ${lead.threadId}
      and type in ('thread.failed', 'thread.completed') order by seq desc limit ${START_SCAN}`;
  return rows.map((row) => ({ ...row.data, seq: Number(row.seq) }) as HubEvent);
}

/** The lead's starts in a row that didn't come up (the package's `failedRun`), off its thread's ends in the event log. */
export async function failedStarts(tx: Tx, lead: StoredLead): Promise<ReturnType<typeof failedRun>> {
  return failedRun(await threadEnds(tx, lead), atThread(lead));
}

export async function startRoot(tx: Tx, bot: ProjectRef, thread: ThreadRef, seq: number) {
  const [failed] = await tx<{ run: string | null; since: string | null }[]>`select coalesce(i.input::jsonb ->> 'retryOf', e.data #>> '{data,runId}') as run,
      i.input::jsonb ->> 'retrySince' as since
    from events e left join lead_run_inputs i on i.machine_id = ${bot.machineId} and i.project_id = ${bot.projectId}
      and i.thread_machine = e.machine_id and i.thread_id = e.thread_id and i.run_id = e.data #>> '{data,runId}'
    where e.seq = ${seq} and e.machine_id = ${thread.machineId} and e.thread_id = ${thread.threadId} and e.type in ('thread.failed', 'thread.usage_limited')`;
  return { retryOf: failed?.run, retrySince: Number(failed?.since ?? seq) };
}

export async function startStopped(tx: Tx, lead: StoredLead, seq: number): Promise<boolean> {
  const root = await startRoot(tx, lead.projectRef, threadOf(lead), seq);
  return stoppedSince(tx, lead.projectRef, root.retrySince);
}

export async function pendingStart(tx: Tx, lead: StoredLead): Promise<ReturnType<typeof failedRun>> {
  const thread = threadOf(lead);
  if (thread.machineId === RUNNER_ID) return;
  const failed = await failedStarts(tx, lead);
  if (!failed || await startStopped(tx, lead, failed.seq)) return;
  if ((await tx`select 1 from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
    and seq > ${failed.seq} and type in ('thread.started', 'thread.interrupted', 'thread.failed', 'thread.completed') limit 1`).length) return;
  return failed;
}

export async function retryCurrent(tx: Tx, lead: StoredLead, seq: number): Promise<boolean> {
  const failed = await pendingStart(tx, lead);
  if (failed?.seq !== seq || retryWaitMs(failed.n, failed.message) === undefined) return false;
  const thread = threadOf(lead);
  return !!(await tx`select 1 from leads where machine_id = ${lead.projectRef.machineId} and project_id = ${lead.projectRef.projectId}
    and thread_id = ${thread.threadId} and coalesce(thread_machine, machine_id) = ${thread.machineId}
    and switch_due = 0 and linked_dispatch is null`).length;
}

/** The lead as the package's thread matchers read it (`end`, `failedRun`): its project named on the machine its thread runs on. */
const atThread = (lead: StoredLead): StoredLead => (lead.runsOn === undefined ? lead : { ...lead, projectRef: { machineId: lead.runsOn, projectId: lead.projectRef.projectId } });

/** The package's `end` of a lead's thread (cut_off.ts), for leads whose thread may run on another machine than their bot: `project` is the bot. */
export function leadEnd(event: HubEvent, leads: StoredLead[]): { lead: StoredLead; project: ProjectRef; end: NonNullable<ReturnType<typeof end>>["end"] } | undefined {
  const at = leads.map(atThread);
  const found = end(event, at);
  if (!found) return undefined;
  const i = at.findIndex((l) => l.projectRef.machineId === found.project.machineId && l.projectRef.projectId === found.project.projectId);
  const lead = leads[i];
  return lead === undefined ? undefined : { lead, project: lead.projectRef, end: found.end };
}

/** The lead's session is stopped on an account that is still refused: a wake would be too, so what woke it waits, and
 * goes with the wake that ends the stop (./signed_in.ts). */
async function stopped(tx: Tx, r: ProjectRef, threadId: string): Promise<boolean> {
  const on = (await stopOf(tx, r))?.stopped;
  return on?.account !== undefined && on.threadId === threadId && (await stoppedOn(tx, on.account)) !== undefined;
}

/**
 * `leads.start_retry`: the lead whose start didn't come up is woken (the node sends the person's kept message ahead
 * of the wake), unless something else ended its thread meanwhile: a turn, another failed start (which queued its own
 * retry), or a fresh lead.
 */
export async function startRetry({ tx, clock }: Run, job: Job): Promise<void> {
  const { projectRef: r, threadId, seq } = job.data as { projectRef: ProjectRef; threadId: string; seq: number };
  // Shared lock on the lead row: a concurrent move that updates `leads` waits until our `queued_writes` row commits,
  // or we see the moved lead's new thread — a wake is never stranded on an old thread mid-move.
  const lead = await leadGet(tx, r, "share");
  if (!lead || lead.threadId !== threadId || !(await retryCurrent(tx, lead, seq))) return;
  console.info(`leads: the lead of ${r.projectId} is started again by itself after its start didn't come up`);
  await wakeLead(tx, clock, r, { kind: "line", line: "cut_off", text: RETRY_LINE, retrySeq: seq });
}
