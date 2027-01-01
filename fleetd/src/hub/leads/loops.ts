// The leads area's start (wiring.rs `wire_area`, and hub/serve: the
// areas' lead calls, `wakes.start`, `prompts::start`): the real lead wakes behind `leadWakes(hub)`, the `brief_create`
// and `close` calls, project_get's lead fields, and the loops: project removals, the leads of orders that wait for
// their machine, and leads whose node cut their turn off.
import { resumeAllIntros, resumeIntros } from "../projects/intro.ts";
import { leadProfileOf, picks } from "../projects/picks.ts";
import { shortName } from "../../shared/ai_models.ts";
import type { HubEventType, ProjectRef } from "../../shared/contracts.ts";
import type { Trigger } from "../api/lead_lines.ts";
import { leadWakes } from "../api/leads.ts";
import type { Hub } from "../api/hub.ts";
import { registerLeadCalls as artifactCalls } from "../artifacts/calls.ts";
import { registerLeadCalls as jobCalls } from "../jobs/tools.ts";
import { registerLeadCalls as checklistCalls } from "../checklist/calls.ts";
import { chat } from "../chat/index.ts";
import { failedHeld, state as chatStateUpdate } from "../chat/flow.ts";
import { mcpDownWake } from "../chat/lead_text.ts";
import { latestRun } from "../executor/sessions.ts";
import { link } from "../link/server.ts";
import { CAP_LAUNCH_AHEAD } from "../../shared/node_link.ts";
import { accounts } from "../claude_accounts/tools.ts";
import { accountFromKey } from "../claude_accounts/setup.ts";
import { providerFor, providerOf } from "../model_accounts/providers.ts";
import { servedBy } from "../connections/index.ts";
import { isConnectionModel } from "../../shared/connections.ts";
import { executors } from "../executor/index.ts";
import { executorHooks } from "../executor/hooks.ts";
import { start as promptsStart } from "../prompts/tools.ts";
import * as repos from "../repos/store.ts";
import { registerLeadCalls as setupCalls } from "../projects/calls.ts";
import { registerLeadCalls as skillCalls } from "../skills/calls.ts";
import { ran } from "../skills/versions.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs, nowMs } from "../store/time.ts";
import { TaskRecords } from "../tasks/records.ts";
import { taskResultLines } from "../tasks/render.ts";
import { managedFailure, providerOf as unansweredBy, unansweredWaitMs } from "../tasks/recovery.ts";
import { trainDigest } from "../train/index.ts";
import { capacityLost, stopIn } from "../usage/classify.ts";
import { stoppedNow } from "../usage/stopped.ts";
import { usage } from "../usage/wire.ts";
import { wakes } from "../wakes/index.ts";
import { registerLeadCalls as leadCallsOfLeads } from "./calls.ts";
import { backLine, skippedLine } from "../../node/mcp_reach.ts";
import type { McpStartChange } from "../../shared/sessions.ts";
import { accountStop, DECLINED_LINE, end, failedLine, failedTurn, type LeadModel, machineSignedOutLine, modelSignedOutLine, notStartedLine, signedOutLine, unansweredLine } from "./cut_off.ts";
import { leads } from "./index.ts";
import { runInput } from "./inputs.ts";
import { beginRecovery, finishRecovery, pendingRecoveries, saveRecovery } from "./recovery.ts";
import { leadWiring } from "./ports.ts";
import { type StoredLead, threadMachineOf, threadOf } from "./stored.ts";
import { stopOrphans, syncAfterTurn } from "./sync.ts";
import { failedStarts, hubSleep, retryWhenDue, type Sleep } from "./start_retry.ts";
import { wire as wirePorts } from "./wiring.ts";
import { intake } from "./workstreams.ts";
import { INCIDENT_CHECK_MS, wakeStalledIncidents } from "./incident.ts";
import { every } from "../sweep/index.ts";

/** The results of the bot's agents that ended since `since`, as each would wake its lead: not a review's, nor a helper's. */
function untold(hub: Hub, r: ProjectRef, since: string): Trigger[] {
  return TaskRecords.forDigest(hub.db.conn, r, since, 50, isoMs(nowMs(hub.clock)))
    .filter((t) => t.result !== undefined && (t.endedAt ?? "") > since && t.kind !== "review" && t.helperOf === undefined)
    .reverse()
    .map((t) => ({ kind: "line", line: "task_result", text: taskResultLines(t.taskId, t.title, t.result!, false), fold: `task:${t.taskId}`, workstreamId: t.workstreamId }));
}

export const STOPPED_REASON = "its bot was removed";
export const REPO_REASON = "its repo was removed from the bot";
const SCAN_LIMIT = 10_000;
const OUTCOME_WORKSTREAMS = 20;

/** Follows events of `types` from the log's head now, until the hub stops. */
function follow(hub: Hub, types: HubEventType[], fn: (e: import("../../shared/contracts.ts").HubEvent) => Promise<void> | void): void {
  const log = events(hub);
  const signal = hub.shutdown.signal;
  let cursor = log.head();
  void (async () => {
    while (!signal.aborted) {
      try {
        const page = await log.wait({ cursor, types, timeoutSec: 3600 }, signal);
        cursor = page.cursor;
        for (const e of page.events) await fn(e);
      } catch (error) {
        if (signal.aborted) return;
        console.warn(`leads: following ${types.join(", ")} failed:`, error);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  })();
}

/**
 * What a lead's start changed of its MCP servers left out because they didn't answer (node/mcp_reach.ts `startChange`,
 * its summary's `mcpChange`, told by the executor as the summary first says so): its chat says so in lines of fleetd's
 * own, never left to the lead to relay. The ones newly left out "didn't answer"; the ones left out before that answered
 * now "answer again"; a server that stays down says nothing. Each line once per start (its source is the start's).
 */
export function mcpSkipped(hub: Hub, thread: { machineId: string; threadId: string }, change: McpStartChange, at: string | undefined): void {
  const lead = leads(hub).records.leadByThread(thread.machineId, thread.threadId);
  if (!lead) return;
  void at;
  if (change.down.length > 0) {
    chat(hub).activity(lead.projectRef, { kind: "connection", tone: "warning", label: skippedLine(change.down) });
    leadWakes(hub).trigger(lead.projectRef, { kind: "line", line: "event", text: mcpDownWake(change.down) });
  }
  if (change.back.length > 0) {
    chat(hub).activity(lead.projectRef, { kind: "connection", label: backLine(change.back) });
  }
}

/** Ends the project's live work if the cache no longer has the project; a no-op otherwise (removals.rs `reconcile`). */
export async function reconcile(hub: Hub, r: ProjectRef): Promise<void> {
  if (store(hub).projectGet(r)) return;
  const tasks = leadWiring(hub).hooks.tasks;
  for (const t of tasks?.live?.(r) ?? []) await tasks?.cancel(r, t.taskId, `Cancelled: ${STOPPED_REASON}.`);
  const records = leads(hub).records;
  for (const w of records.workstreamsList({ projectRef: r, state: "open", limit: SCAN_LIMIT })) {
    const stored = records.workstreamGet(w.workstreamId);
    if (!stored) continue;
    const at = isoMs(nowMs(hub.clock));
    records.workstreamPut({ ...stored, state: "stopped", headline: `Stopped: ${STOPPED_REASON}.`, headlineAt: at, updatedAt: at });
    events(hub).append({
      at,
      type: "workstream.state",
      machineId: r.machineId,
      projectId: r.projectId,
      summary: `${w.workstreamId} is stopped: ${STOPPED_REASON}`,
      data: { workstreamId: w.workstreamId, state: "stopped", reason: STOPPED_REASON },
    });
  }
}

/** Cancels the live tasks whose repo is no longer in `repos`; returns them. */
export async function endRemovedRepos(hub: Hub): Promise<string[]> {
  const tasks = leadWiring(hub).hooks.tasks;
  const ended: string[] = [];
  for (const t of tasks?.liveInRepos?.() ?? []) {
    if (repos.get(hub.db.conn, t.repoId)) continue;
    await tasks?.cancel(t.projectRef, t.taskId, `Cancelled: ${REPO_REASON}.`);
    ended.push(t.taskId);
  }
  return ended;
}

/** The leads' project and repo removals (removals.rs `ProjectRemovals`), for project_repo_remove: `hub.peek("lead_removals")`. */
export type LeadRemovals = { reconcile(r: ProjectRef): Promise<void>; endRemovedRepos(): Promise<string[]> };

export const leadRemovals = (hub: Hub) =>
  hub.area<LeadRemovals>("lead_removals", (h) => ({ reconcile: (r) => reconcile(h, r), endRemovedRepos: () => endRemovedRepos(h) }));

/** Every project with live work, as the records name them. */
function projectsWithLiveWork(hub: Hub): ProjectRef[] {
  const refs = new Map<string, ProjectRef>();
  const add = (r: ProjectRef) => refs.set(`${r.machineId}/${r.projectId}`, r);
  for (const t of leadWiring(hub).hooks.tasks?.live?.(undefined) ?? []) add(t.projectRef);
  for (const w of leads(hub).records.workstreamsList({ state: "open", limit: SCAN_LIMIT })) add(w.projectRef);
  return [...refs.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, r]) => r);
}

/** `sleep`: the waits before a lead whose start didn't come up is started again (tests pass their own). */
export function start(hub: Hub, o: { sleep?: Sleep } = {}): void {
  const area = leads(hub);
  // The executor's launch and the write queue behind the lead's ports.
  wirePorts(hub);
  // The digest's Merge train section: the project's PRs on the train, and what moved since the last wake.
  leadWiring(hub).hooks.trainLines = (r, since) => trainDigest(hub, r, since);
  leadRemovals(hub);
  // The real wakes behind the seam other areas trigger.
  leadWakes(hub).trigger = (r, t) => area.wakes.trigger(r, t);
  // Order intake for the areas that open orders (the train's fixes).
  intake(hub);
  checklistCalls(hub);
  artifactCalls(hub);
  jobCalls(hub);
  skillCalls(hub);
  setupCalls(hub);
  leadCallsOfLeads(hub);
  // Every Skill call a session the hub follows finishes counts as its project's last use of it.
  executors(hub).sinks.skill = (thread, skill) => {
    try {
      ran(hub.db, thread, skill, hub.clock.now());
    } catch (error) {
      console.warn("skills: a use not kept:", error);
    }
  };
  // project_get shows the project's lead, the profiles its tasks may run on, and its open workstreams.
  executorHooks(hub).extendProjectGet((_h, r) => {
    const fields: Record<string, unknown> = {};
    const lead = area.get(r);
    if (lead) fields.lead = lead;
    fields.profiles = area.allowedProfiles(r);
    const open = area.records.workstreamsList({ projectRef: r, state: "open", limit: OUTCOME_WORKSTREAMS + 1 });
    const truncated = open.length > OUTCOME_WORKSTREAMS;
    if (open.length > 0) fields.workstreams = open.slice(0, OUTCOME_WORKSTREAMS);
    return { fields, ...(truncated ? { truncated: true } : {}) };
  });
  try {
    promptsStart(hub);
  } catch (error) {
    console.warn("prompts: start failed:", error);
  }
  wakes(hub).start();
  // Urgent incidents' stalled steps back to their leads, once each (incident.ts).
  if (o.sleep === undefined) every(hub, INCIDENT_CHECK_MS, () => void wakeStalledIncidents(hub));

  // Project removals: catch up at start, then follow project.removed.
  void (async () => {
    for (const r of projectsWithLiveWork(hub)) await reconcile(hub, r).catch((error) => console.warn("project removal catch-up failed:", error));
    await endRemovedRepos(hub).catch((error) => console.warn("repo removal catch-up failed:", error));
  })();
  follow(hub, ["project.removed"], async (e) => {
    if (e.machineId !== undefined && e.projectId !== undefined) {
      await reconcile(hub, { machineId: e.machineId, projectId: e.projectId }).catch((error) => console.warn("project removal failed:", error));
    }
    await endRemovedRepos(hub).catch((error) => console.warn("repo removal failed:", error));
  });
  // Resume durable handoffs at startup and when a computer reconnects, independently for each bot.
  const switchLeads = (machineId?: string) => {
    for (const r of area.records.leadsSwitchDue()) {
      const lead = area.records.leadGet(r);
      if (machineId !== undefined && (lead ? threadMachineOf(lead) : r.machineId) !== machineId) continue;
      void switchLead(r);
    }
  };
  const switchLead = (r: ProjectRef) =>
    area.switchIfDue(r).then(
      () => undefined,
      (error) => console.info(`lead profile switch: ${r.projectId} on ${r.machineId} waits: ${error instanceof Error ? error.message : String(error)}`),
    );
  switchLeads();
  follow(hub, ["usage.resumed"], async (event) => {
    // A limit reset, like a sign-in, may make an owed order's payer usable: it looks again (lead_wakes.ts `wakeOwed`).
    for (const lead of area.records.leadsList()) area.wakes.wakeOwed(lead.projectRef);
    const data = event.data as Record<string, unknown> | undefined;
    if (!event.machineId || data?.breakerCleared !== true) return;
    for (const project of area.records.leadsSwitchDue()) {
      if (area.usageCleared(project, event.machineId)) void switchLead(project);
    }
    await resumeAllIntros(hub);
  });
  const sleep = o.sleep ?? hubSleep(hub);
  // Track already-offline machines at hub start and check failover once online machines link.
  for (const m of store(hub).machinesList()) {
    if (m.status === "offline") area.noteMachineOffline(m.machineId, Date.parse(m.lastSeenAt) || nowMs(hub.clock));
  }
  // A machine comes online: stop any displaced lead threads on it first, place waiting bots, never move back running leads.
  follow(hub, ["machine.online"], async (e) => {
    if (e.machineId === undefined) return;
    area.noteMachineOnline(e.machineId);
    await stopOrphans(hub, e.machineId).catch((error) => console.warn("leads: orphan stop failed:", error));
    switchLeads(e.machineId);
    await area.checkFailover().catch((error) => console.warn("leads: failover catch-up failed:", error));
    await area.startWaiting(e.machineId).catch((error) => console.warn("waiting orders: leads not started:", error));
    // An order waiting while its lead's machine was away looks again (lead_wakes.ts `wakeOwed`).
    for (const lead of area.records.leadsList()) area.wakes.wakeOwed(lead.projectRef);
    // A new bot's intro held until a machine could run Claude (projects/intro.ts).
    await resumeIntros(hub, e.machineId).catch((error) => console.warn("intros: not started:", error));
  });
  // The intro of a bot added before a model was switched on.
  follow(hub, ["ai_connections.changed"], () => resumeAllIntros(hub).catch((error) => console.warn("intros: not started:", error)));
  // A machine goes offline: if already removed, move immediately; else wait `moveAfterMs` (2 min), then move any leads still on it.
  follow(hub, ["machine.offline"], (e) => {
    if (e.machineId === undefined) return;
    const offlineMachine = e.machineId;
    if (store(hub).machineGet(offlineMachine) === undefined) {
      void area.onMachineUnavailable(offlineMachine).catch((error) => console.warn(`leads: failover after ${offlineMachine} removed failed:`, error));
      return;
    }
    area.noteMachineOffline(offlineMachine, nowMs(hub.clock));
    const waitMs = area.moveAfterMs;
    void sleep(waitMs).then(() => {
      if (hub.shutdown.signal.aborted) return;
      void area.checkFailover().catch((error) => console.warn(`leads: failover after ${offlineMachine} offline failed:`, error));
    });
  });
  // Light periodic sweep catches out-of-band CLI `machine remove`, hub restarts past 2 min offline, or transient move retries.
  if (o.sleep === undefined) {
    let sweeping = false;
    const sweep = setInterval(() => {
      if (sweeping || hub.shutdown.signal.aborted) return;
      sweeping = true;
      void area
        .checkFailover()
        .catch((error) => console.warn("leads: failover sweep failed:", error))
        .finally(() => {
          sweeping = false;
        });
    }, 15_000);
    sweep.unref();
    hub.shutdown.signal.addEventListener("abort", () => clearInterval(sweep), { once: true });
  }
  // Leads whose start didn't come up are started again by themselves; after a restart, at the time they were due.
  const retryLater = (r: ProjectRef, lead: StoredLead, seq?: number) =>
    retryWhenDue(hub, r, lead, (p, line) => area.wakes.trigger(p, { kind: "line", line: "cut_off", text: line, startRetry: true }), sleep, () => area.records.leadGet(r), seq);
  for (const lead of area.records.leadsList()) retryLater(lead.projectRef, lead);
  executorHooks(hub).onMcpSkipped((thread, change, at) => mcpSkipped(hub, thread, change, at));
  // A lead whose run the stall watchdog stopped, still on after STALL_GRACE_MS on its machine: started again.
  // As the chat's line said: one that carries on starts with a turn, one that waits for the person starts with none.
  // Each bot's stall-restarts in a row, for the person's message they were for ("" for none); a completed turn ends a row.
  const restarts = new Map<string, { readonly ask: string; readonly n: number }>();
  const restartFrozen = async (r: ProjectRef, run: string, carries: boolean, ask: string) => {
    const lead = area.records.leadGet(r);
    if (lead === undefined) return;
    const thread = threadOf(lead);
    const status = store(hub).threadGet(thread)?.thread.status;
    if ((status !== "running" && status !== "waiting") || latestRun(hub, thread)?.runId !== run) return;
    // A node too old to start a lead with no turn starts it with one: the chat then says it carries on after all, as when a
    // message of the person's waits for an answer as it starts.
    const quiet = !carries && link(hub).can(thread.machineId, CAP_LAUNCH_AHEAD);
    try {
      await area.switchSoon(r, { waitForMessage: quiet });
      // Said only once it really started again: a start that waits (its machine away, a refusal) says nothing yet. One
      // that was to wait for the person but started with a turn (a message of theirs waited for an answer, or its node
      // can't start a lead with none) says it carries on.
      const now = area.records.leadGet(r)?.threadId;
      if (now === undefined || now === lead.threadId) return;
      const key = `${r.machineId}/${r.projectId}`;
      const before = restarts.get(key);
      restarts.set(key, { ask, n: before?.ask === ask ? before.n + 1 : 1 });
      const waits = area.startedQuiet(now) === true;
      chat(hub).activity(r, { kind: "lead", label: carries || waits ? FROZEN_LINE : FROZEN_CARRIES_LINE, source: `lead_restarted:${run}` });
    } catch (error) {
      console.warn(`leads: the frozen lead of ${r.machineId}/${r.projectId} not started again:`, error);
    }
  };
  // Leads whose turn was cut off carry on; one woken after its own turn ended badly waits for a completed turn.
  const carriedOn = new Set<string>();
  // Turns in a row each lead lost to a provider that doesn't answer, until one completes: it carries on after each.
  const unanswered = new Map<string, { run: string; n: number }>();
  for (const lead of area.records.leadsList()) {
    if (lead.removed) continue;
    for (const trigger of pendingRecoveries(hub, lead)) {
      carriedOn.add(`${lead.projectRef.machineId}/${lead.projectRef.projectId}`);
      area.wakes.trigger(lead.projectRef, trigger);
    }
    // An order no turn of its payer's took up before the restart wakes it now, or waits for their account.
    area.wakes.wakeOwed(lead.projectRef);
  }
  // The lead's login was refused for something only a person can end (usage/stop.ts): its chat says so, once per stop,
  // and the wait on the person's message is over: the usage layer goes on with it by itself.
  const tellStopped = async (r: ProjectRef) => {
    await usage(hub).drain();
    const now = stoppedNow(hub, r);
    if (now) chat(hub).activity(r, { kind: "lead", tone: "danger", label: now.label, endsWait: true, stop: now.stop, source: `lead_stop:${now.since}` });
  };
  // The results a lead's stopped login held back died with the hub that held them: they wait for it again.
  void usage(hub).drain().then(() => {
    for (const lead of area.records.leadsList()) {
      if (lead.removed || leadWiring(hub).hooks.usageHold?.(threadOf(lead)) === undefined) continue;
      for (const trigger of untold(hub, lead.projectRef, lead.lastWakeAt ?? lead.startedAt)) area.wakes.trigger(lead.projectRef, trigger);
    }
  }).catch((error) => console.warn("leads: results held by a stopped login not read:", error));
  // A login stopped, or taken again: every bot with work on it reads so at once, in its chat, its row and its dot.
  follow(hub, ["usage.breaker", "usage.resumed"], (e) => {
    if (e.type === "usage.breaker" && !stopIn(e.data as Record<string, unknown> | undefined)) return;
    for (const lead of area.records.leadsList()) if (!lead.removed) chatStateUpdate(hub, lead.projectRef);
  });
  follow(hub, ["task.queued", "thread.usage_limited"], async (e) => {
    if (e.machineId === undefined || e.projectId === undefined || !usage(hub).anyStop()) return;
    await usage(hub).drain();
    chatStateUpdate(hub, { machineId: e.machineId, projectId: e.projectId });
  });
  follow(hub, ["thread.failed", "thread.interrupted", "thread.completed", "thread.usage_limited"], async (e) => {
    // Sync masked conversation copy and (for no-repo bots) folder files at the end of every lead turn.
    const matched =
      e.machineId !== undefined && e.threadId !== undefined
        ? area.records.leadByThread(e.machineId, e.threadId)
        : undefined;
    if (e.machineId !== undefined && e.threadId !== undefined) {
      if (matched && (matched.removed || area.records.handingOff(matched.projectRef))) return;
      if (matched && capacityLost(e) && await area.switchOnLimit(matched, e)) return;
      if (e.type === "thread.usage_limited") {
        if (matched && stopIn(e.data as Record<string, unknown> | undefined)) await tellStopped(matched.projectRef);
        return;
      }
      if (matched && e.type === "thread.failed") area.modelFailure(matched.projectRef);
      if (matched) void syncAfterTurn(hub, matched.projectRef, { machineId: e.machineId, threadId: e.threadId });
    }
    const candidates =
      e.machineId !== undefined && e.threadId !== undefined
        ? (matched ? [matched] : [])
        : area.records.leadsList();
    const found = end(e, candidates);
    if (!found) {
      // A turn that failed before it replied for a reason nothing else says (a key out of credit): the person reads
      // why and what to do, once per run, and their message stops waiting on it. No wake, which would fail the same way.
      const failed = failedTurn(e, candidates);
      if (!failed) return;
      const storedLead = area.records.leadGet(failed.project);
      const runM = storedLead ? threadMachineOf(storedLead) : failed.project.machineId;
      const account = storedLead ? accounts(hub).threadAccount(runM, storedLead.threadId) : undefined;
      chat(hub).activity(failed.project, {
        kind: "lead",
        tone: "danger",
        label: failedLine(failed.message, account?.kind === "hub", leadModel(hub, failed.project)),
        endsWait: true,
        source: `lead_failed:${failed.runId ?? e.seq}`,
      });
      chatStateUpdate(hub, failed.project);
      // What the turn held waits on the person sending it again, as that line says, not on a wake or a restart.
      if (storedLead && failed.runId !== undefined) void failedHeld(hub, failed.project, threadOf(storedLead), failed.runId).catch((error) => console.warn("failed turn's messages not marked:", error));
      return;
    }
    const key = `${found.project.machineId}/${found.project.projectId}`;
    if (found.end.kind === "completed") {
      carriedOn.delete(key);
      unanswered.delete(key);
      restarts.delete(key);
      return switchLead(found.project);
    }
    // Its claude never started: status + Activity say why, and the lead is started again by itself once its provider is
    // offered again, the person's message (which the node keeps) first; not at once, which would fail the same way
    // while the provider is set aside.
    if (found.end.kind === "not_started") {
      const lead = area.records.leadGet(found.project);
      const n = lead ? (failedStarts(hub, lead)?.n ?? 1) : 1;
      const runId = typeof (e.data as { runId?: unknown } | undefined)?.runId === "string" ? (e.data as { runId: string }).runId : String(e.seq);
      chat(hub).activity(found.project, { kind: "lead", tone: "warning", label: notStartedLine(found.end.message, n), source: `lead_start:${runId}` });
      if (lead) retryLater(found.project, lead, e.seq);
      return;
    }
    // Claude refused its sign-in: status + Activity say where to reconnect it, and the lead carries on once they do
    // (./signed_in.ts). No wake, which would be refused the same way.
    if (found.end.kind === "signed_out") {
      const runId = typeof (e.data as { runId?: unknown } | undefined)?.runId === "string" ? (e.data as { runId: string }).runId : String(e.seq);
      const storedLead = area.records.leadGet(found.project);
      const thread = storedLead?.threadId;
      const runM = storedLead ? threadMachineOf(storedLead) : found.project.machineId;
      const accountKey = thread ? accounts(hub).threadAccountKey(runM, thread) : undefined;
      const model = thread ? store(hub).threadGet({ machineId: runM, threadId: thread })?.thread.model : undefined;
      const stop = accountStop("signed_out", found.end.why, model, accountKey);
      const refused = (label: string) => {
        chat(hub).activity(found.project, { kind: "lead", tone: "danger", label, endsWait: true, ...(stop ? { stop } : {}), source: `lead_auth:${runId}` });
        chatStateUpdate(hub, found.project);
      };
      // Another provider's account (`openai:hub`): its node's words and where that one is set up again, never Claude's.
      const other = /^([a-z]+):(.+)$/.exec(accountKey ?? "");
      const provider = other ? providerFor(other[1]) : undefined;
      const theirs = other ? accountFromKey(other[2] ?? "") : undefined;
      if (provider && theirs) return refused(modelSignedOutLine(provider.words, theirs, found.end.why));
      // An added endpoint refused its key.
      if (isConnectionModel(model)) return refused(`${servedBy(hub, model ?? "")} refuses the key. Change it in Settings > AI & models.`);
      // Another provider on the machine's own sign-in: its words too.
      const off = providerOf(model);
      if (off) return refused(machineSignedOutLine(off.title, found.end.why));
      const account = thread ? accounts(hub).threadAccount(runM, thread) : undefined;
      const loginFile = account ? undefined : executors(hub).cachedRunner(runM)?.loginFile;
      return refused(signedOutLine(account, runM, loginFile));
    }
    // The model declined the turn: its node dropped it from the lead's conversation (runner/host/refused.ts), and the
    // person's next message is answered. No wake, which would be declined the same way.
    if (found.end.kind === "declined") {
      const runId = typeof (e.data as { runId?: unknown } | undefined)?.runId === "string" ? (e.data as { runId: string }).runId : String(e.seq);
      chat(hub).activity(found.project, { kind: "lead", tone: "warning", label: DECLINED_LINE, endsWait: true, source: `lead_declined:${runId}` });
      chatStateUpdate(hub, found.project);
      return;
    }
    if (found.end.kind === "own") {
      const failure = e.data as { reason?: unknown; runId?: unknown; model?: unknown; error?: { class?: unknown; message?: unknown } } | undefined;
      const model = typeof failure?.model === "string" ? failure.model : undefined;
      // Its provider failed, or went silent until the watchdog stopped the turn (which names the model only then).
      const managed = managedFailure(failure?.error?.message, failure?.error?.class);
      const noAnswer = managed || failure?.error?.class === "overloaded" || failure?.error?.class === "network" || (failure?.reason === "stalled" && model !== undefined);
      const carries = noAnswer || !carriedOn.has(key);
      const lost = unanswered.get(key);
      const n = (lost?.n ?? 0) + 1;
      if (noAnswer) {
        const run = typeof failure?.runId === "string" ? failure.runId : String(e.seq);
        // Said twice of one run (a node back on its link).
        if (lost?.run === run) return;
        unanswered.set(key, { run, n });
      }
      // A turn the stall watchdog stopped: status + Activity say so, once per run, never "working" with nothing.
      if (e.type === "thread.failed" && failure?.reason === "stalled") {
        const run = typeof failure.runId === "string" ? failure.runId : String(e.seq);
        const r = found.project;
        // Kept in the chat, too: the activity alone is gone in seconds, and this turn's work just ends.
        const say = (text: string, more: { tone: "warning" | "danger"; endsWait?: true; source: string }): void => {
          chat(hub).add(r, { author: "system", stop: true, text, source: more.source });
          chat(hub).activity(r, { kind: "lead", label: text, ...more });
        };
        // Started again STALL_RESTARTS_MAX times in a row for the same message of the person's, and stalled each time:
        // its machine is the trouble. Nothing more starts by itself, and status + Activity say so.
        const ask = area.waitingAsk(r) ?? "";
        const before = restarts.get(key);
        if (before?.ask === ask && before.n >= STALL_RESTARTS_MAX) {
          const runM = area.runMachineOf(r) ?? r.machineId;
          const machine = store(hub).machineGet(runM)?.name ?? runM;
          say(stuckLine(machine), { tone: "danger", endsWait: true, source: `lead_stuck:${run}` });
          chatStateUpdate(hub, r);
          return;
        }
        if (!noAnswer || n === 1) say(stalledLine(carries), { tone: "warning", source: `lead_stalled:${run}` });
        // Its machine may never end the run (a claude frozen, a host that lost it): then the lead starts again, as a
        // person's Restart lead does, so it carries on, takes the next message, and Stop and its orders read it right.
        void sleep(STALL_GRACE_MS).then(() => restartFrozen(r, run, carries, ask));
        // Silent again: it waits as after any other lost answer, and goes on unless a newer turn of its did meanwhile.
        if (noAnswer && n > 1) {
          const { text } = found.end;
          const lead = area.records.leadGet(r);
          if (!lead) return;
          const lost = { thread: threadOf(lead), runId: run, carries };
          saveRecovery(hub, r, lost, text);
          void sleep(unansweredWaitMs(n - 1)).then(() => {
            if (hub.shutdown.signal.aborted) return;
            finishRecovery(hub, r, lost);
            const lead = area.records.leadGet(r);
            if (!lead || unanswered.get(key)?.run !== run || latestRun(hub, threadOf(lead))?.runId !== run) return;
            area.wakes.trigger(r, { kind: "line", line: "cut_off", text });
          });
          return;
        }
      } else if (typeof failure?.runId === "string" && noAnswer) {
        const lead = area.records.leadGet(found.project);
        if (!lead) return;
        const thread = threadOf(lead);
        const runId = failure.runId;
        // A run that carried on after such a failure is the same spell, over a hub restart too.
        const input = runInput(hub, found.project, thread, runId);
        const first = n === 1 && !(input?.kind === "unknown" && input.cutOff !== undefined);
        void beginRecovery(hub, found.project, { thread, runId, carries }, found.end.text).then(async (trigger) => {
          if (!trigger) return;
          // While its node tried again the chat's status said so; once a spell, that nothing is asked of the person.
          if (first) chat(hub).activity(found.project, { kind: "lead", tone: "warning", label: unansweredLine(managed ? undefined : unansweredBy(model, (m) => servedBy(hub, m))), source: `lead_unanswered:${runId}` });
          // The node tries for an hour before a run fails; from the second on it waits too, should they fail at once.
          else await sleep(unansweredWaitMs(Math.max(n - 1, 1)));
          if (!hub.shutdown.signal.aborted) area.wakes.trigger(found.project, trigger);
        }).catch((error) => console.warn("interrupted lead's messages not read:", error));
        return;
      }
      if (!carries) return;
      if (!noAnswer) carriedOn.add(key);
    }
    area.wakes.trigger(found.project, { kind: "line", line: "cut_off", text: found.end.text });
  });
}

/** The chat's line for a lead's turn the stall watchdog stopped: that it carries on by itself, or what starts it again. */
export const stalledLine = (carriesOn: boolean): string =>
  `The lead stopped making progress, so fleetd stopped its turn. ${carriesOn ? "It carries on by itself." : "Your next message starts it again."}`;

/** How long the machine of a lead's run the stall watchdog stopped gets to end it before the lead starts again. */
export const STALL_GRACE_MS = 60_000;

/** The chat's line when a lead's stopped run never ended on its machine and fleetd started the lead again. */
export const FROZEN_LINE = "The lead's machine didn't end the turn fleetd stopped, so fleetd started the lead again.";

/** The same, for a lead that was to wait for the person but started with a turn: a message of theirs waited for an
 * answer, or its node can only start it with one. */
export const FROZEN_CARRIES_LINE = "The lead's machine didn't end the turn fleetd stopped, so fleetd started the lead again, and it carries on.";

/** How many times in a row a lead stalled on the same message of the person's is started again by itself. */
export const STALL_RESTARTS_MAX = 2;

/** The chat's line once a lead stalled again past STALL_RESTARTS_MAX: what's wrong, and what the person can do. */
export const stuckLine = (machine: string): string =>
  `The lead keeps stalling on ${machine}, so fleetd stopped starting it again. Restart the lead from the bot's settings to try once more, or check ${machine}.`;

/** The model a bot's lead runs on and where it was chosen, for a failed turn's line; undefined when not read. */
function leadModel(hub: Hub, r: ProjectRef): LeadModel | undefined {
  try {
    const p = leadProfileOf(hub, r);
    if (p.model === undefined) return undefined;
    const pinned = picks(hub);
    const own = pinned.get(r, "leads");
    const chosen = own !== undefined ? ("model" in own ? "bot" : "auto") : "model" in pinned.resolved(undefined, "leads") ? "workspace" : "auto";
    return { name: shortName(p.model, p.fast === true), chosen };
  } catch {
    return undefined;
  }
}
