// The leads loop (the hub's hub/leads/loops.ts `start`): what it follows in the event log, as one job per team.
// `leads.follow` reads the team's followed events past its cursor (`lead_follow`) and acts on each in the job's
// transaction, so an event is acted on once whichever instance runs it.
//
// - `lead.started`, `thread.started`: catch up a chat whose lead went to work before the bot knew its thread.
// - `thread.failed`, `thread.interrupted`, `thread.completed`: a lead whose turn was cut off carries on by itself
//   (the package's leads/cut_off.ts). Its node going away wakes it every time; its own turn ending badly wakes it once
//   until a turn completes, which the hub keeps in memory (`carriedOn`) and this keeps as a `lead_carried` row, but
//   after every turn its provider didn't answer, waiting longer each time (`carryOn`); a turn
//   the stall watchdog stopped also says so in its chat, once per run, and whether it carries on (`stalledLine`). One
//   whose claude never started (no sandbox came up for it) wakes nothing now: its chat gets the package's line saying
//   why and when it tries again, once per run, and a `leads.start_retry` job wakes it once that wait is over
//   (./lead_wakes.ts), at most START_RETRIES times in a row. One whose turn its account was refused for something only
//   a person can end (no credit, a key revoked, a sign-in gone: src/vault/account_stop.ts) wakes nothing, which would
//   be refused the same way: the account's row says it, its chat says what ends it, once per run, and waits on whoever
//   can (`saidStopped`), and it carries on once the account answers again (./signed_in.ts). One whose turn
//   the model declined (the API's stop reason `refusal`) wakes nothing either: its node dropped that turn from the
//   lead's conversation, and its chat gets the package's line saying so, once per run. One whose turn failed before it
//   replied for anything else the package wakes nothing for (a request the API won't take) wakes
//   nothing either, which would fail the same way: its chat says why and what to do, once per run, and the person's
//   message stops waiting on it (`failedLine`).
// - `project.removed`: its open orders are stopped, and its live tasks cancelled by a `leads.cancel_work` job, with no
//   transaction open while their machines answer (the hub's `reconcile`); so are other projects' tasks in a repo
//   whose checkout it was (`endRemovedRepos`).
// - `machine.online`: the leads the machine's waiting orders need are started (the hub's `startWaiting`), by a
//   `leads.start_waiting` job: a start waits on the machine, which this job's transaction must not. Its leads'
//   replies said while nobody could read it land in their chats (./mirror.ts), its write queue flushes, and its leads
//   marked to switch profiles switch (the hub's `switchLeads`, by `leads.switch` jobs, ./fresh.ts).
// - `machine.offline`: a machine that holds a lead and is still away 2 minutes after its last word has its leads moved
//   to fleetd's computers, or their chats say they wait for it (`leads.failover`, ./failover.ts).
// - `machine.linked`: a machine that linked again, perhaps before it was ever taken for offline: its write queue
//   flushes. On it and on `machine.online`, a lead moved off the machine moves back at its next idle moment
//   (`leads.back`, ./back.ts); so does each end of a moved lead's turn while its machine is linked.
// - `usage.resumed` that cleared a pause (beyond the hub, which waits for `machine.online`): the leads the
//   machine's waiting orders need, refused while the pause held, start by the same `leads.start_waiting` job. The
//   usage layer raises it at the pause's reset by its own tick, so a reset that passes with no other event is followed
//   too.
// - `write.expired`, `write.delivered` of a write to a lead's session while research is owed an answer (./owed.ts): the
//   session is read again (`leads.mirror`), so an ask held while the write was queued, or one the queue gave up on,
//   goes with no other turn needed.
// - A lead's turn ending, however it ended, lands its replies in the chat (`leads.mirror`, ./mirror.ts), and one
//   marked to switch profiles switches (`leads.switch`, the hub's `switchIfDue` on a turn's end).
//
// What wakes the job: an instance's `events` hook, for a team with new events, as chat's follower. A team's first run
// starts past the events older than FRESH_MS, so an imported team's history wakes no lead.
//
// A repo taken out of its project ends its live tasks (`endRemovedRepos`, which the projects area's repo removal calls),
// cancelled by a `leads.cancel_work` job once the removal commits.
import type { HubEvent, ProjectRef, Task, ThreadRef } from "fleetd/contracts";
import { death, DECLINED_LINE, notStartedLine, retryWaitMs, signedOutLine, unansweredLine } from "fleetd/hub/leads/cut_off";
import { managedFailure, providerOf, unansweredWaitMs } from "fleetd/hub/tasks/recovery";
import { oneLine } from "fleetd/hub/tasks/render";
import { parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, eventsFirst, failure, type Job, perInstance, type Run, type Service, soonKind, type Tx, walked } from "../area.ts";
import { follower } from "../follower.ts";
import { activityBySource, recordActivity, stopOf, takeStop } from "../chat/activity.ts";
import { loginFile } from "../link/rows.ts";
import { add, bySource, saidWorking, state, tellState } from "../chat/messages.ts";
import { forEveryBot } from "../hidden.ts";
import { stopOrder } from "../orders/workstreams.ts";
import { machineBack } from "../tasks/queue/index.ts";
import { answered, heldOn, refused, stoppedOn, stopOfEvent, stopWords } from "../vault/account_stop.ts";
import { failedStarts, leadEnd, leadGet, leadOfThread, leadsList, needsDraftLead, resumePayerWakes, START_RETRY_JOB, startStopped, type StoredLead, threadOf, wakeLead } from "./lead_wakes.ts";
import { CANCEL_JOB } from "./chat.ts";
import { COPY_JOB, handedOn, SENT_MAX } from "./copies.ts";
import { onBack } from "./back.ts";
import { moveStranded, onOffline } from "./failover.ts";
import { FOLDER_COPY_JOB, hasGitHubRepo } from "./folders.ts";
import { hasFallbackPlace } from "./place.ts";
import { providedOn } from "../plugs.ts";
import { notStartedWords } from "../plugs/leads.ts";
import { outage, outageWait } from "../projects/outage.ts";
import { servedBy } from "../projects/connections.ts";
import { kept, repos } from "../projects/store.ts";
import { resumeLater } from "../projects/intro.ts";
import { retrySwitches, sessionRetired, SWITCH_JOB, switchCapacity, switchDue, switchSoon } from "./fresh.ts";
import { cutOffReason, cutOffUnanswered, heldTurns, markNotAnswered } from "./unanswered.ts";
import { endsRecovery, finishRecovery, stoppedSince } from "./recovery.ts";
import { interruptedLines } from "./interrupted.ts";
import { leadWorking, MIRROR_JOB } from "./mirror.ts";
import { ANSWERS_LINE, wakeSignedOut } from "./signed_in.ts";
import { ports } from "./ports.ts";
import { adoptDrafts } from "./legacy_drafts.ts";
import { AccountWait, autoStart, startAhead } from "./start.ts";
import { lateStop } from "./stop.ts";
import { checkPendingAcks } from "./steer.ts";
import { CREDIT_REFUSED } from "./run_failed.ts";
import { forAll } from "../seeing.ts";

export const FOLLOW_JOB = "leads.follow";
// A person waits on what it follows (a lead's reply lands only once its turn's end is followed): it doesn't wait for
// the jobs loop's next round.
soonKind(FOLLOW_JOB);
export const START_WAITING_JOB = "leads.start_waiting";
export const STOPPED_REASON = "its bot was removed";
const FOLLOWED = ["lead.started", "thread.started", "thread.failed", "thread.usage_limited", "thread.interrupted", "thread.completed", "project.removed", "machine.online", "machine.linked", "machine.offline", "usage.resumed", "write.expired", "write.delivered"];
/** How old an event may be and still be followed by a team's first run of the loop. */
export const FRESH_MS = 10 * 60_000;
/** Events a run of the job takes; more are left to the next run. */
const BATCH = 200;
/** Orders read per project to stop a removed one's, or to find a machine's waiting ones. */
const SCAN = 10_000;

/** The `events` hook, which queues the follower when the team has a followed event past its cursor, and the look it makes. */
export const { wake, check } = follower(FOLLOWED, forAll("every bot's events are followed in one pass", look));

async function look(service: Service, team: string): Promise<void> {
  try {
    await service.db.transaction(team, async (tx) => {
      // A team's follower starts past its old history (an imported team's, or one's from before this release), never
      // acting on stale events; the events of the last FRESH_MS are followed, so the one that woke it is too.
      await tx`insert into lead_follow (cursor)
        values (coalesce((select max(seq) from events where created_ms < ${service.clock.now() - FRESH_MS}), 0)) on conflict do nothing`;
      // Locked: while a run is under way this waits for its end, and then looks past where it got.
      const [row] = await tx<{ cursor: string; due: boolean }[]>`select cursor, due from lead_follow for update`;
      if (!row || row.due) return;
      const [found] = await tx`select 1 from events where seq > ${row.cursor} and type = any (string_to_array(${FOLLOWED.join(",")}, ',')) limit 1`;
      if (!found) return;
      const [flipped] = await tx`update lead_follow set due = true where not due returning 1`;
      if (flipped) await addJob(tx, FOLLOW_JOB, {});
    });
  } catch (error) {
    console.error(`leads: following the events failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** `leads.follow`: the followed events past the cursor, each acted on, and the cursor past them. */
export async function follow(run: Run): Promise<void> {
  const { tx } = run;
  const since = performance.now();
  // First: a notice from now on queues the next run, and waits for this one's end to do it.
  const [row] = await tx<{ cursor: string }[]>`update lead_follow set due = false returning cursor`;
  if (!row) return;
  const events = await tx<{ seq: string; data: Omit<HubEvent, "seq"> }[]>`select seq, data from events
    where seq > ${row.cursor} and type = any (string_to_array(${FOLLOWED.join(",")}, ',')) order by seq limit ${BATCH}`;
  // Those it hasn't come to in its time are the next run's, once this one commits (src/jobs.ts `WALK_BUDGET_MS`).
  let acted = 0;
  for (const { seq, data } of events) {
    if (acted > 0 && walked(since)) break;
    acted++;
    // One event's failure is logged and passed over, as the hub's follower does, never the follower's end.
    await tx`savepoint lead_event`;
    try {
      await onEvent(run, { ...data, seq: Number(seq) } as HubEvent);
      await tx`release savepoint lead_event`;
    } catch (error) {
      await tx`rollback to savepoint lead_event`;
      console.error(`leads: ${data.type} (${seq}) not followed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const last = events[acted - 1];
  if (last) await tx`update lead_follow set cursor = ${last.seq}`;
  if (acted < events.length || events.length === BATCH) {
    await tx`update lead_follow set due = true`;
    await addJob(tx, FOLLOW_JOB, {});
  }
}

export async function followEarlyEnd(run: Run, machine: string, thread: string, cut: number): Promise<void> {
  const { tx } = run;
  const [end] = await tx<{ seq: string; data: HubEvent }[]>`select seq, data from events
    where machine_id = ${machine} and thread_id = ${thread} and seq > ${cut} and seq <= (select cursor from lead_follow)
      and type in ('thread.failed', 'thread.usage_limited', 'thread.completed', 'thread.interrupted') order by seq desc limit 1`;
  if (end) await onEvent(run, { ...end.data, seq: Number(end.seq) });
}

/**
 * The end of a lead's turn that came while a switch was due, which was left to the new lead (`onEvent`): what was left
 * out is done now if that lead stays, its switch cancelled, refused or waiting for work. Else its chat would never say
 * what became of the turn. A turn since says how the lead stands, and a retired session's messages are the next one's.
 */
export async function followSkippedEnd(run: Run, r: ProjectRef, ended: { threadId: string; seq: number }): Promise<void> {
  const { tx } = run;
  const own = await leadGet(tx, r);
  if (own?.threadId !== ended.threadId || (await sessionRetired(tx, r))) return;
  const [row] = await tx<{ data: HubEvent }[]>`select data from events where seq = ${ended.seq}`;
  if (!row) return;
  const event = { ...row.data, seq: ended.seq } as HubEvent;
  const [newer] = await tx`select 1 from events where machine_id = ${event.machineId!} and thread_id = ${ended.threadId} and seq > ${ended.seq}
    and type in ('thread.started', 'thread.failed', 'thread.usage_limited', 'thread.interrupted', 'thread.completed')
    and data #>> '{data,runId}' is distinct from ${(event.data as { runId?: string } | undefined)?.runId ?? null} limit 1`;
  if (newer) return;
  const stop = await stopOfEvent(tx, event);
  // Its account's row was told as the turn ended. One that takes work again since goes on now.
  const over = stop?.account !== undefined && (await heldOn(tx, stop.account, event.machineId!)) && !(await stoppedOn(tx, stop.account)) ? "over" : undefined;
  if (event.type !== "thread.usage_limited") await afterEnd(run, event, own, leadEnd(event, await leadsList(tx)), stop, over);
  else if (!(await switchCapacity(run, own, event)) && stop) await saidStopped(run, own, event, stop, over);
  // What it left to go on with may be what a sleeping lead's switch waits for.
  if (await switchDue(tx, r)) await addJob(tx, SWITCH_JOB, { projectRef: r });
}

async function onEvent(run: Run, event: HubEvent): Promise<void> {
  const { tx, clock } = run;
  switch (event.type) {
    case "lead.started":
    case "thread.started": {
      // The machine stream and the launch reply commit separately. If they overlap, the stream's asleep sink
      // can miss the lead even when its thread commits second. Follow both: the later event sees both rows.
      if (event.machineId === undefined || event.threadId === undefined) return;
      const lead = event.type === "thread.started"
        ? await leadOfThread(tx, { machineId: event.machineId, threadId: event.threadId })
        : event.projectId !== undefined && (await leadGet(tx, { machineId: event.machineId, projectId: event.projectId }));
      if (!lead || lead.threadId !== event.threadId) return;
      if (event.type === "lead.started") {
        // A session of its own began since the lead stopped (another model or account picked): the stop was the old one's.
        // No wake: what starts the session gives it what the refused turn held (./fresh.ts `switchIfDue`).
        const stop = await stopOf(tx, lead.projectRef);
        if (stop?.stopped && stop.stopped.threadId !== lead.threadId) {
          await eventsFirst(tx);
          if (await takeStop(tx, stop.n)) await tellState(tx, clock, await state(tx, clock, lead.projectRef, await leadWorking(tx, lead.projectRef)));
        }
      }
      if (await saidWorking(tx, lead.projectRef)) return;
      // Only publish work still under way, never an old start after a reply. Idle is the mirror's to announce.
      await eventsFirst(tx);
      if (await leadWorking(tx, lead.projectRef)) await tellState(tx, clock, await state(tx, clock, lead.projectRef, true));
      return;
    }
    case "thread.usage_limited": {
      if (!event.machineId || !event.threadId) return;
      const runId = (event.data as { runId?: unknown } | undefined)?.runId;
      const lead = await leadOfThread(tx, { machineId: event.machineId, threadId: event.threadId });
      if (!lead) return;
      const stop = await stopOfEvent(tx, event);
      const over = stop && (await refused(tx, clock, stop.account, stop.stop, event));
      if (stop) {
        if (typeof runId === "string") await checkPendingAcks(tx, clock, runId);
        await lateStop(run, lead.projectRef, event);
        const on = threadOf(lead).machineId;
        if (on !== RUNNER_ID && typeof runId === "string") {
          await eventsFirst(tx);
          await tx`update leads set linked_dispatch = null where machine_id = ${lead.projectRef.machineId}
            and project_id = ${lead.projectRef.projectId} and thread_id = ${lead.threadId} and linked_dispatch = ${runId}`;
        }
        if ((await tx`select 1 from queued_writes where machine_id = ${on} and thread_id = ${lead.threadId} and sent_ms is null limit 1`).length) await machineBack(tx, on);
        if (await switchDue(tx, lead.projectRef)) {
          await addJob(tx, MIRROR_JOB, { projectRef: lead.projectRef, ended: { threadId: event.threadId, seq: event.seq } });
          await addJob(tx, SWITCH_JOB, { projectRef: lead.projectRef, ended: { threadId: event.threadId, seq: event.seq } });
          return;
        }
      }
      if ((await switchCapacity(run, lead, event)) || !stop) return;
      await addJob(tx, MIRROR_JOB, { projectRef: lead.projectRef, ended: { threadId: event.threadId, seq: event.seq } });
      await saidStopped(run, lead, event, stop, over);
      return;
    }
    case "thread.failed":
    case "thread.interrupted":
    case "thread.completed": {
      if (event.type === "thread.interrupted" && (event.data as { reason?: string })?.reason === "usage_stopped") return;
      const runId = (event.data as { runId?: unknown } | undefined)?.runId;
      if (typeof runId === "string") await checkPendingAcks(tx, clock, runId);
      const leads = await leadsList(tx);
      const found = leadEnd(event, leads);
      // Whatever the end, a lead's turn ending lands its replies in the chat.
      const thread = event.threadId ?? (event.data as { threadId?: string } | undefined)?.threadId;
      const own = leads.find((l) => threadOf(l).machineId === event.machineId && l.threadId === thread);
      if (own) await addJob(tx, MIRROR_JOB, { projectRef: own.projectRef, ...(thread ? { ended: { threadId: thread, seq: event.seq } } : {}) });
      if (own) await lateStop(run, own.projectRef, event);
      // A turn of a lead running on any own machine ends: catch up its masked transcript copy (and no-repo folder copy)
      // whenever the workspace has another place it could move to (another own machine or fleetd's computers).
      const on = own ? threadOf(own).machineId : undefined;
      if (own && on !== undefined) {
        if (on !== RUNNER_ID && typeof runId === "string") {
          // Match the queue acknowledgement even when this end precedes the batch's first event write.
          await eventsFirst(tx);
          await tx`update leads set linked_dispatch = null where machine_id = ${own.projectRef.machineId}
            and project_id = ${own.projectRef.projectId} and thread_id = ${own.threadId} and linked_dispatch = ${runId}`;
        }
        if ((await tx`select 1 from queued_writes where machine_id = ${on} and thread_id = ${own.threadId} and sent_ms is null limit 1`).length) await machineBack(tx, on);
      }
      if (own && on !== undefined && on !== RUNNER_ID && (await hasFallbackPlace(tx, clock.now(), on))) {
        const sent = (await handedOn(tx, own.projectRef, SENT_MAX)).map((m) => m.messageId);
        await addJob(tx, COPY_JOB, { projectRef: own.projectRef, threadId: own.threadId, sent });
        if (!(await hasGitHubRepo(tx, own.projectRef))) {
          await addJob(tx, FOLDER_COPY_JOB, { projectRef: own.projectRef, threadId: own.threadId });
        }
      }
      // Its account refused it: the account's row says so first, whatever becomes of this turn.
      const stop = own ? await stopOfEvent(tx, event) : undefined;
      const over = stop && (await refused(tx, clock, stop.account, stop.stop, event));
      if (event.type === "thread.completed") {
        const was = own && (await stopOf(tx, own.projectRef));
        // It answered, on this account or another: what the refused turn held is above it.
        if (was) await takeStop(tx, was.n);
        const account = await answered(tx, event);
        if (account !== undefined) await wakeSignedOut(tx, clock, account);
      }
      // Retirement owns the interrupted turn: don't synthesize another recovery wake for it. A switch that retires
      // nothing has the rest done after it (`followSkippedEnd`).
      if (own && (await switchDue(tx, own.projectRef))) {
        await addJob(tx, SWITCH_JOB, { projectRef: own.projectRef, ended: { threadId: own.threadId, seq: event.seq } });
        return;
      }
      return afterEnd(run, event, own, found, stop, over);
    }
    case "project.removed": {
      if (event.machineId === undefined || event.projectId === undefined) return;
      await reconcile(run, { machineId: event.machineId, projectId: event.projectId });
      // A project that was another's repo checkout takes that repo with it: the other's tasks in it end too.
      await endRemovedRepos(tx);
      return;
    }
    case "machine.offline": {
      // A machine away for 45 s: its leads move to fleetd's computers once it is away for 2 minutes (./failover.ts).
      if (event.machineId !== undefined) await onOffline(tx, clock.now(), event.machineId, (event.data as { lastSeenAt?: string } | undefined)?.lastSeenAt);
      return;
    }
    case "machine.linked": {
      // A node that redialled before it was taken for offline (a drain, a restart, a blip) says only this: what waited
      // in the write queue for it goes out.
      if (event.machineId === undefined) return;
      await machineBack(tx, event.machineId);
      await resumePayerWakes(tx, event.machineId);
      await retrySwitches(run, event.machineId);
      // A lead moved off it moves back at its next idle moment (./back.ts).
      await onBack(tx, event.machineId);
      return;
    }
    case "usage.resumed": {
      // A usage pause lifted (at its reset, by a resume, or a check that cleared it): the leads its waiting orders
      // needed, refused while it held, start now, as the refusal promised. The hub waits for the machine's
      // next `machine.online`; this goes beyond it. A lead started meanwhile is left as it is.
      const cleared = (event.data as { breakerCleared?: unknown } | undefined)?.breakerCleared === true;
      if (cleared && event.machineId !== undefined) {
        await addJob(tx, START_WAITING_JOB, { machineId: event.machineId });
        await resumeLater(tx);
        await retrySwitches(run, event.machineId);
      }
      return;
    }
    case "write.expired":
    case "write.delivered": {
      // A write to a lead's session left the queue while research is owed an answer (./owed.ts): asking waited on it, a
      // write the queue gave up on (an ask, or the result's wake) never reached the lead, and a resent one whose run had
      // already ended starts no turn. The session is read now, so the ask goes with no other turn needed.
      const thread = event.threadId ?? (event.data as { threadId?: string } | undefined)?.threadId;
      const own = (await leadsList(tx)).find((l) => threadOf(l).machineId === event.machineId && l.threadId === thread);
      if (!own) return;
      const r = own.projectRef;
      const request = (event.data as { clientRequestId?: string } | undefined)?.clientRequestId;
      if (event.type === "write.expired" && request?.startsWith("fleetd-wake:")) {
        const [carry] = await tx`select 1 from lead_carried where machine_id = ${r.machineId} and project_id = ${r.projectId} and wake_request = ${request}`;
        if (carry && await cutOffUnanswered(tx, clock, r, threadOf(own), event.seq, { undelivered: request }, await leadWorking(tx, r))) {
          await tellState(tx, clock, await state(tx, clock, r, false), true);
        }
      }
      if ((await tx`select 1 from lead_owed where machine_id = ${r.machineId} and project_id = ${r.projectId} limit 1`).length > 0) {
        await addJob(tx, MIRROR_JOB, { projectRef: r });
      }
      return;
    }
    case "machine.online": {
      if (event.machineId === undefined) return;
      await addJob(tx, START_WAITING_JOB, { machineId: event.machineId });
      // Any new bot's intro held while no machine could run its lead (src/projects/intro.ts).
      await resumeLater(tx);
      // What waited in the write queue for it goes out, and any displaced threads left on it stop (./back.ts).
      await machineBack(tx, event.machineId);
      await resumePayerWakes(tx, event.machineId);
      await onBack(tx, event.machineId);
      // Any lead stranded on a removed machine or one offline >= 2 minutes can carry on now.
      await moveStranded(tx, clock);
      // The replies its leads said while nobody could read the machine; and its leads marked to switch profiles switch.
      for (const lead of await leadsList(tx)) if (threadOf(lead).machineId === event.machineId) await addJob(tx, MIRROR_JOB, { projectRef: lead.projectRef });
      await retrySwitches(run, event.machineId);
      return;
    }
  }
}

/** What follows the end of a lead's turn once it is no switch's to go on with: what the chat says of it, and the wake that carries it on. */
async function afterEnd(run: Run, event: HubEvent, own: StoredLead | undefined, found: ReturnType<typeof leadEnd>, stop: Awaited<ReturnType<typeof stopOfEvent>>, over: Awaited<ReturnType<typeof refused>>): Promise<void> {
  const { tx, clock } = run;
  const thread = event.threadId ?? (event.data as { threadId?: string } | undefined)?.threadId;
  const on = own ? threadOf(own).machineId : undefined;
  if (own && event.type === "thread.failed" && await switchCapacity(run, own, event)) return;
  // Older nodes may report an HTTP 503 as an unclassified error, which leadEnd treats as fatal.
  if (!found && own && outage(event)) {
    const lost = unansweredTurn(event);
    if (lost && !await stoppedSince(tx, own.projectRef, event.seq)) {
      return carryOn(run, own.projectRef, threadOf(own), event, lost, "The model was unavailable. Continue the interrupted turn without repeating completed actions.");
    }
  }
  if (own && endsRecovery(event)) await finishRecovery(tx, own.projectRef, event.type === "thread.completed" ? { thread: threadOf(own), seq: event.seq } : undefined);
  if (stop && own) return saidStopped(run, own, event, stop, over);
  if (!found) {
    // A turn refused before it could reply (a request the API won't take): the package's
    // cut_off wakes nothing for it. Unsaid, the chat would wait on a lead that has stopped.
    if (own && event.type === "thread.failed") await saidFailed(run, own, event);
    return;
  }
  const r = found.project;
  if (found.end.kind === "completed") return;
  if (found.end.kind === "not_started") {
    // Where the service provides the computers, the chat says what the workspace itself can act on.
    const words = notStartedWords(found.end.message, await providedOn(tx));
    if (on === RUNNER_ID && own) {
      const failed = found.end.runId ?? String(event.seq);
      const [last] = await tx<{ id: string }[]>`select data ->> 'messageId' as id from chat_messages
        where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'human' and data -> 'history' is null
        order by seq desc limit 1`;
      const endsWait = last && (await heldTurns(tx, r, [last.id], threadOf(own), { interrupted: [failed] })).has(last.id);
      const reason = oneLine(words, 300).replace(/[.\s]+$/, "");
      const text = `The lead couldn't start${reason ? `: ${reason}` : ""}. This start won't be retried automatically. Send your message again to retry.`;
      const said = await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: "Lead couldn't start", detail: text, text,
        source: `lead_failed:${failed}`, ...(endsWait ? { endsWait: true } : {}) });
      if (said.created) await markNotAnswered(tx, clock, r, [failed], threadOf(own));
      return;
    }
    // Its claude never started (no sandbox came up for it): the chat says why and when it tries again, once per
    // run, and nothing is woken now, as the hub does: the node set the provider aside, so a wake now would fail
    // the same way, and it keeps the person's message. Once the wait for that many starts in a row is over, the
    // lead is woken again (`leads.start_retry`); past START_RETRIES, the person's next message tries again.
    if (own && await startStopped(tx, own, event.seq)) return;
    const run = own ? await failedStarts(tx, own) : undefined;
    const text = notStartedLine(words, run?.n ?? 1);
    await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: "Lead couldn't start", detail: text, text, source: `lead_start:${found.end.runId ?? event.seq}` });
    const wait = run && run.seq === event.seq ? retryWaitMs(run.n, found.end.message) : undefined;
    if (own && run && wait !== undefined) {
      const due = (parseMs(run.at) ?? clock.now()) + wait;
      await addJob(tx, START_RETRY_JOB, { projectRef: r, threadId: own.threadId, seq: run.seq }, Math.max(0, due - clock.now()) / 1000);
    }
    return;
  }
  // A session the lead has left since: the lead isn't stopped by it.
  if (found.end.kind === "signed_out") return;
  if (found.end.kind === "declined") {
    // The model declined the turn (the API's stop reason `refusal`): its node dropped that turn from the lead's
    // conversation, so the person's next message is answered. Recorded once per run; no wake, which would
    // be declined the same way.
    const said = await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: DECLINED_LINE, text: DECLINED_LINE, source: `lead_declined:${found.end.runId ?? event.seq}`, endsWait: true });
    if (said.created) await tellState(tx, clock, await state(tx, clock, r, await leadWorking(tx, r)), true);
    return;
  }
  let fold: string | undefined;
  if (found.end.kind === "own") {
    await eventsFirst(tx);
    if (await stoppedSince(tx, r, event.seq)) return;
    const lost = unansweredTurn(event);
    if (lost !== undefined) {
      await carryOn(run, r, threadOf(found.lead), event, lost, found.end.text);
      return;
    }
    const fresh = (await carries(tx, r, threadOf(found.lead), event.seq, false)) !== undefined;
    let carriesOn = fresh;
    if (fresh) fold = `cut_off:${event.seq}`;
    // A turn the watchdog stopped for no progress: recorded once per run, never "working" with nothing.
    // It carries on too, after another end of its own, unless it stalled already since its last completed turn.
    const stalled = stalledRun(event);
    if (stalled !== undefined) {
      const on = own ? threadOf(own).machineId : r.machineId;
      const stalledSource = `lead_stalled:${stalled}`;
      if (await bySource(tx, r, stalledSource)) {
        await restartFrozen(run, r, on, thread, stalled);
        return;
      }
      carriesOn ||= !(await stalledSince(tx, r, on, thread));
      const text = stalledLine(carriesOn);
      const said = await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: text, text, source: stalledSource, ...(carriesOn ? {} : { endsWait: true }) });
      if (!said.created) {
        await restartFrozen(run, r, on, thread, stalled);
        return;
      }
      await keepStopped(tx, clock, r, text, stalledSource);
      if (!carriesOn) await tellState(tx, clock, await state(tx, clock, r, await leadWorking(tx, r)), true);
    }
    if (!carriesOn) {
      // Carried on once already and cut off again: nothing wakes it now, so the person's message it took and left
      // with no reply is said to have none, once (a stall said its own line above).
      if (stalled === undefined) {
        const at = threadOf(found.lead);
        const why = cutOffReason(death(event.type, event.data as Record<string, unknown> | undefined, at.machineId).kind);
        const working = await leadWorking(tx, r);
        if (await cutOffUnanswered(tx, clock, r, at, event.seq, why, working)) {
          // Nor will anything say what became of the messages its Send Now set aside (./interrupted.ts).
          await interruptedLines(tx, clock, r, working);
          await tellState(tx, clock, await state(tx, clock, r, working), true);
        }
      }
      return;
    }
  }
  await wakeLead(tx, clock, r, { kind: "line", line: "cut_off", text: found.end.text, fold });
}

/** The run the stall watchdog stopped (src/tasks/watchdog), or undefined for any other end. */
const stalledRun = (event: HubEvent): string | undefined => {
  const data = event.data as { reason?: unknown; runId?: unknown } | undefined;
  return data?.reason === "stalled" ? String(data.runId ?? event.seq) : undefined;
};

/** The run and model of a lead's turn its provider didn't answer, as the hub reads it (its leads/loops.ts): the turn
 * failed on it, or was silent until the watchdog stopped it, which names the model only then. */
const unansweredTurn = (event: HubEvent): { run: string; model?: string; managed: boolean } | undefined => {
  const data = event.data as { reason?: unknown; runId?: unknown; model?: unknown; error?: { class?: unknown; message?: unknown } } | undefined;
  const model = typeof data?.model === "string" ? data.model : undefined;
  const managed = managedFailure(data?.error?.message, data?.error?.class);
  const failed = managed || data?.error?.class === "overloaded" || data?.error?.class === "network" || outage(event);
  if (typeof data?.runId !== "string" || !(failed || (data.reason === "stalled" && model !== undefined))) return undefined;
  return { run: data.runId, managed, ...(model === undefined ? {} : { model }) };
};

/**
 * Keeps that a lead carries on after event `seq` ended its turn, with the runs lost before it, whose messages it still
 * owes an answer: how many turns in a row its provider didn't answer. After another end of its own only once until a
 * turn completes (undefined), those of its provider aside.
 */
async function carries(tx: Tx, r: ProjectRef, at: ThreadRef, seq: number, lost: boolean): Promise<number | undefined> {
  const [row] = await tx<{ unanswered: number }[]>`insert into lead_carried as c (machine_id, project_id, cut_seq, unanswered)
    values (${r.machineId}, ${r.projectId}, ${seq}, ${lost ? 1 : 0})
    on conflict (team_id, machine_id, project_id) do update set cut_seq = excluded.cut_seq, wake_seq = null, wake_request = null,
      unanswered = case when excluded.unanswered = 0 then 0 else c.unanswered + 1 end,
      prior_runs = coalesce(c.prior_runs, '{}') || array(select e.data #>> '{data,runId}' from events e
        where e.seq >= c.cut_seq and e.seq < excluded.cut_seq and (e.seq = c.cut_seq or (e.machine_id = ${at.machineId} and e.thread_id = ${at.threadId}))
          and e.type in ('thread.failed', 'thread.interrupted') and e.data #>> '{data,runId}' is not null)
      where excluded.unanswered > 0 or c.unanswered > 0
    returning unanswered`;
  return row?.unanswered;
}

/**
 * A lead whose provider doesn't answer carries on after every turn lost to it, as an agent does, however long that lasts
 * (the hub's leads/loops.ts). During a model outage it waits even before the first retry. The chat says so once,
 * until a turn completes.
 */
async function carryOn({ tx, clock, ...run }: Run, r: ProjectRef, at: ThreadRef, event: HubEvent, lost: { run: string; model?: string; managed: boolean }, text: string): Promise<void> {
  const stalled = stalledRun(event);
  const [told] = await tx`select 1 from lead_carried c join events e on e.seq = c.cut_seq
    where c.machine_id = ${r.machineId} and c.project_id = ${r.projectId} and e.data #>> '{data,runId}' = ${lost.run}`;
  if (told) {
    // Told twice of one run: a frozen one its interrupt didn't end, or a node back on its link.
    if (stalled !== undefined) await restartFrozen({ tx, clock, ...run }, r, at.machineId, at.threadId, stalled);
    return;
  }
  const n = (await carries(tx, r, at, event.seq, true)) ?? 1;
  const wait = await outageWait(tx, event);
  if (n > 1) {
    await addJob(tx, UNANSWERED_JOB, { projectRef: r, seq: event.seq, text }, (wait ?? unansweredWaitMs(n - 1)) / 1000);
    return;
  }
  const name = lost.managed || lost.model === undefined ? undefined : await servedBy(tx, lost.model);
  const [label, source] = stalled === undefined
    ? [unansweredLine(lost.managed ? undefined : providerOf(lost.model, name === undefined ? undefined : () => name)), `lead_unanswered:${lost.run}`]
    : [stalledLine(true), `lead_stalled:${stalled}`];
  await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label, text: label, source });
  if (stalled !== undefined) await keepStopped(tx, clock, r, label, source);
  if (wait !== undefined) await addJob(tx, UNANSWERED_JOB, { projectRef: r, seq: event.seq, text }, wait / 1000);
  else await wakeLead(tx, clock, r, { kind: "line", line: "cut_off", text, fold: `cut_off:${event.seq}` });
}

export const UNANSWERED_JOB = "leads.unanswered";

/** The wait of a lead whose provider doesn't answer is over: it carries on, unless a turn completed, was cut off again
 * or was stopped meanwhile. */
export async function unansweredDue({ tx, clock }: Run, job: Job): Promise<void> {
  const { projectRef: r, seq, text } = job.data as { projectRef: ProjectRef; seq: number; text: string };
  const [still] = await tx`select 1 from lead_carried where machine_id = ${r.machineId} and project_id = ${r.projectId} and cut_seq = ${seq} and wake_seq is null`;
  if (!still || (await stoppedSince(tx, r, seq))) return;
  await wakeLead(tx, clock, r, { kind: "line", line: "cut_off", text, fold: `cut_off:${seq}` });
}

/** Whether a stall was recorded since the lead's thread last completed a turn. */
async function stalledSince(tx: Tx, r: ProjectRef, on: string, threadId: string | undefined): Promise<boolean> {
  const [row] = await tx`select 1 from (
      select created_ms from chat_activity
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and source like 'lead_stalled:%'
      union all
      select created_ms from chat_messages
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and source like 'lead_stalled:%'
    ) s
    where s.created_ms > coalesce((select max(e.created_ms) from events e
      where e.machine_id = ${on} and e.type = 'thread.completed' and e.thread_id = ${threadId ?? ""}), 0)
    limit 1`;
  return row !== undefined;
}

/**
 * A lead's turn its account refused for a reason only a person can end: its chat says which and what ends it, once per
 * run, and waits on whoever can (`stop`, src/chat/messages.ts). No wake, which would be refused the same way: on an
 * account of the workspace's or a person's it goes on by itself once that answers (./signed_in.ts), so nothing the
 * turn held is marked "Not answered". `over`: "over" when that person signed in again meanwhile, and it goes on now.
 */
async function saidStopped({ tx, clock }: Run, own: StoredLead, event: HubEvent, { stop, account, person }: NonNullable<Awaited<ReturnType<typeof stopOfEvent>>>, over: Awaited<ReturnType<typeof refused>>): Promise<void> {
  const r = own.projectRef;
  if (over === "over") return wakeLead(tx, clock, r, { kind: "line", line: "cut_off", text: ANSWERS_LINE, fold: "account_over" });
  const data = event.data as { runId?: unknown; error?: { message?: unknown } } | undefined;
  const runId = typeof data?.runId === "string" ? data.runId : String(event.seq);
  const on = threadOf(own).machineId;
  const credit = stop.why === "credit";
  const text =
    account === undefined && credit
      ? failedLine(typeof data?.error?.message === "string" ? data.error.message : "")
      : account !== undefined || stop.provider !== "claude"
        ? stopWords(stop)
        : // On the machine's own login, a key set in a file there (claude.env) is replaced there, not with `claude auth login`.
          signedOutLine(undefined, on, await loginFile(tx, on));
  const said = await recordActivity(tx, clock, r, {
    // `lead_failed` marks what the turn held "Not answered", and keeps it from the lead's next session.
    kind: "lead", tone: "danger", label: text, text, source: `${account === undefined && credit ? "lead_failed" : "lead_auth"}:${runId}`, endsWait: true,
    stop, stopped: { threadId: own.threadId, ...(account !== undefined ? { account } : {}), ...(person !== undefined ? { person } : {}) },
  });
  if (!said.created) return;
  if (account === undefined && credit) await markNotAnswered(tx, clock, r, [runId], threadOf(own));
  // Told whatever its key: a turn refused within a second was never said to be working (`saidFailed`).
  await tellState(tx, clock, await state(tx, clock, r, await leadWorking(tx, r)), true);
}

/** The failure classes of a lead's turn that nothing else says in its chat: a limit or a pool is the usage layer's. */
const UNSAID = new Set(["invalid_request", "content_safety", "other", ""]);

/**
 * The chat's line for a lead's turn that failed before it replied, in plain words with what to do: a key out of credit
 * named as such (otherwise a turn failing on "Credit balance is too low" in a second leaves the chat silent and the app
 * stuck on "Waiting for the lead to start"); any other, its own words. The workspace's own keys have their own line (`saidStopped`).
 */
export const failedLine = (message: string): string => {
  const retry = "pick another model in Settings › AI & models";
  if (CREDIT_REFUSED.test(message)) {
    return `The lead couldn’t answer: the Anthropic API key it runs on is out of credit (Anthropic said “Credit balance is too low”). Buy credits or turn on auto-reload in that key’s Anthropic Console (Billing) or ${retry}, then send your message again.`;
  }
  const said = oneLine(message, 300);
  return `The lead couldn’t answer: its turn failed before it replied${said === "" ? "" : ` (“${said}”)`}. Send your message again; if it fails the same way, ${retry}.`;
};

/** A lead's own turn that failed with nothing else to say it (`UNSAID`): its chat says why, once per run, and the
 * person's message stops waiting on it (`endsWait`). No wake: the same request would fail the same way. */
async function saidFailed({ tx, clock }: Run, own: StoredLead, event: HubEvent): Promise<void> {
  const data = event.data as { runId?: unknown; error?: { class?: unknown; message?: unknown } } | undefined;
  const on = threadOf(own).machineId;
  if (death(event.type, data as Record<string, unknown> | undefined, on).kind !== "fatal") return;
  const cls = typeof data?.error?.class === "string" ? data.error.class : "";
  if (!UNSAID.has(cls)) return;
  const message = typeof data?.error?.message === "string" ? data.error.message : "";
  const r = own.projectRef;
  const runId = typeof data?.runId === "string" ? data.runId : String(event.seq);
  const text = failedLine(message);
  const said = await recordActivity(tx, clock, r, { kind: "lead", tone: "danger", label: text, text, source: `lead_failed:${runId}`, endsWait: true });
  if (!said.created) return;
  // The person's messages this turn held stay marked "Not answered" after the line is gone.
  await markNotAnswered(tx, clock, r, [runId], threadOf(own));
  // The apps hear the lead stopped (`leadIdleAt`) only in `chat.waiting`, which a turn refused within a second, never
  // said to be working, changes nothing of: told whatever its key, or the reply's place still waits under this line.
  await tellState(tx, clock, await state(tx, clock, r, await leadWorking(tx, r)), true);
  console.warn(`leads: the lead of ${r.machineId}/${r.projectId} failed before it replied (${cls || "unclassed"}); its chat says why`);
}

/** The chat's line for a lead's turn the watchdog stopped: that it carries on by itself, or what starts it again. */
export const stalledLine = (carriesOn: boolean): string =>
  `The lead stopped making progress, so fleetd stopped its turn. ${carriesOn ? "It carries on by itself." : "Your next message starts it again."}`;

/** The chat's line when a lead's stopped run never ended on its machine and fleetd started the lead again. */
export const FROZEN_LINE = "The lead's machine didn't end the turn fleetd stopped, so fleetd started the lead again.";

/** How many times in a row a frozen lead is started again by itself before telling the person to step in. */
export const STALL_RESTARTS_MAX = 2;

/** The chat's line once a frozen lead stalled again past STALL_RESTARTS_MAX (or couldn't restart): what's wrong, and what to do. */
export const stuckLine = (machine: string): string =>
  `The lead keeps stalling on ${machine}, so fleetd stopped starting it again. Restart the lead from the bot's settings to try once more, or check ${machine}.`;

/** Keeps in the chat why fleetd cut a turn off: the activity alone is gone in seconds, and that turn's work just ends.
 * The same words, so the apps show them once. */
const keepStopped = (tx: Tx, clock: Clock, r: ProjectRef, text: string, source: string) => add(tx, clock, r, { author: "system", stop: true, text, source });

/** Consecutive frozen-lead restarts since the bot's last human/lead message, stuck notice or completed turn. */
async function restartsSince(tx: Tx, r: ProjectRef, on: string, threadId: string | undefined): Promise<number> {
  // Both chat_messages.n and chat_activity.n draw from fleetd_next('chat_messages'), so comparing `n` preserves exact order even within one millisecond.
  const [row] = await tx<{ n: string }[]>`select count(*)::text as n from (
      select n, created_ms from chat_activity
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and source like 'lead_restarted:%'
      union all
      select n, created_ms from chat_messages
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and source like 'lead_restarted:%'
    ) m
    where m.n > coalesce((
      select max(n) from (
        select n from chat_messages
        where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and (data ->> 'author' in ('human', 'lead') or source like 'lead_stuck:%')
        union all
        select n from chat_activity
        where machine_id = ${r.machineId} and project_id = ${r.projectId}
          and source like 'lead_stuck:%'
      ) c
    ), 0)
      and m.created_ms > coalesce((select max(e.created_ms) from events e
        where e.machine_id = ${on} and e.type = 'thread.completed' and e.thread_id = ${threadId ?? ""}), 0)`;
  return Number(row?.n ?? 0);
}

/**
 * A lead whose stalled run never ended after the first interrupt (watchdog fired again on the same run): start a fresh
 * session up to STALL_RESTARTS_MAX times in a row, else tell the person in Activity/status and stop waiting.
 */
async function restartFrozen({ tx, clock, service }: Run, r: ProjectRef, on: string, threadId: string | undefined, stalled: string): Promise<void> {
  if (
    (await activityBySource(tx, r, `lead_restarted:${stalled}`)) ||
    (await bySource(tx, r, `lead_restarted:${stalled}`)) ||
    (await activityBySource(tx, r, `lead_stuck:${stalled}`)) ||
    (await bySource(tx, r, `lead_stuck:${stalled}`))
  ) return;
  if ((await kept(tx, r))?.archivedAt !== undefined) return;
  const tellStuck = async () => {
    const [m] = await tx<{ name: string | null }[]>`select data ->> 'name' as name from machines where machine_id = ${on}`;
    const text = stuckLine(m?.name ?? on);
    const said = await recordActivity(tx, clock, r, { kind: "lead", tone: "danger", label: text, text, source: `lead_stuck:${stalled}`, endsWait: true });
    if (!said.created) return;
    await keepStopped(tx, clock, r, text, `lead_stuck:${stalled}`);
    await tellState(tx, clock, await state(tx, clock, r, false), true);
  };
  if ((await restartsSince(tx, r, on, threadId)) >= STALL_RESTARTS_MAX) {
    await tellStuck();
    return;
  }
  await tx`savepoint lead_frozen`;
  try {
    const did = await switchSoon(tx, service, r);
    await tx`release savepoint lead_frozen`;
    if (did === "switching") {
      await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: "Restarted stalled lead", detail: FROZEN_LINE, text: FROZEN_LINE, source: `lead_restarted:${stalled}` });
    }
  } catch (error) {
    await tx`rollback to savepoint lead_frozen`;
    console.warn(`leads: the frozen lead of ${r.machineId}/${r.projectId} not started again: ${failure(error)}`);
    await tellStuck();
  }
}

/** Why a task in a repo no longer its project's ends (the hub's REPO_REASON). */
export const REPO_REASON = "its repo was removed from the bot";

/**
 * The live tasks whose repo is no longer in any project (the hub's `endRemovedRepos`), in the caller's transaction:
 * each is cancelled by a job once it commits, with no transaction open while its machine stops it. The ids of those the
 * caller sees.
 */
export async function endRemovedRepos(tx: Tx): Promise<string[]> {
  const gone = await forEveryBot(tx, "a repo that is gone is gone for every bot", async () => {
    const live = await tx<{ data: Task }[]>`select data from tasks where state in ('queued', 'running', 'idle') and data ? 'repoId' order by n`;
    const out: Task[] = [];
    for (const { data: t } of live) if (t.repoId !== undefined && !(await repos.get(tx, t.repoId))) out.push(t);
    return out;
  });
  const ended = new Map<string, { r: ProjectRef; ids: string[] }>();
  for (const t of gone) {
    const key = `${t.projectRef.machineId}/${t.projectRef.projectId}`;
    const at = ended.get(key) ?? { r: t.projectRef, ids: [] };
    at.ids.push(t.taskId);
    ended.set(key, at);
  }
  for (const { r, ids } of ended.values()) await addJob(tx, CANCEL_JOB, { projectRef: r, reason: `Cancelled: ${REPO_REASON}.`, taskIds: ids });
  const ids = [...ended.values()].flatMap((e) => e.ids);
  const seen = new Set((await tx<{ id: string }[]>`select 'T' || n as id from tasks where 'T' || n = any(${tx.array(ids, "text")})`).map((row) => row.id));
  return ids.filter((id) => seen.has(id));
}

/** Ends a removed project's live work: its tasks cancelled, its open orders stopped. A project still there is left. */
async function reconcile({ tx, clock, service }: Run, r: ProjectRef): Promise<void> {
  const { sources } = ports(service);
  if (await sources.project(tx, r)) return;
  // A cancel waits on the task's machine: a job of its own does it, with no transaction open.
  await addJob(tx, CANCEL_JOB, { projectRef: r, reason: `Cancelled: ${STOPPED_REASON}.` });
  for (const w of await sources.orders(tx, { projectRef: r, state: "open", limit: SCAN })) {
    await stopOrder(tx, clock, w.workstreamId, STOPPED_REASON, `Stopped: ${STOPPED_REASON}.`);
  }
}

/** Every bot with draft waiting orders and no lead yet: any machine coming online can place its lead. */
async function waiting(tx: Tx, service: Service, only?: ProjectRef, signIn = false) {
  const { sources } = ports(service);
  const rows = await tx<{ machine_id: string; project_id: string }[]>`
    select p.machine_id, p.project_id from projects p
    where not exists (select 1 from leads l where l.machine_id = p.machine_id and l.project_id = p.project_id)
      ${only ? tx`and p.machine_id = ${only.machineId} and p.project_id = ${only.projectId}` : tx``}
      and not exists (select 1 from repos r where r.checkout_machine_id = p.machine_id
        and r.checkout_project_id = p.project_id and not (r.machine_id = p.machine_id and r.project_id = p.project_id))`;
  const out: { r: ProjectRef; orders: string[] }[] = [];
  for (const row of rows) {
    const r = { machineId: row.machine_id, projectId: row.project_id };
    await adoptDrafts(tx, service, r, "waiting");
    const pending = await needsDraftLead(tx, r);
    if (only && !pending && !signIn) continue;
    const open = await sources.orders(tx, { projectRef: r, state: "open", limit: 100, prompt: "start" });
    const oldest = new Map<string | undefined, string>();
    for (const order of open.reverse()) {
      const person = order.startedBy?.personId;
      if (order.brief === undefined && !oldest.has(person)) oldest.set(person, order.workstreamId);
    }
    if (oldest.size || pending) out.push({ r, orders: [...oldest.values()] });
  }
  return out;
}

/** The starts this instance has under way off a job's transaction. */
const starting = perInstance(() => new Set<Promise<void>>());

/**
 * `leads.start_waiting`: the leads waiting orders need. The job only reads which projects wait; their starts run after
 * its transaction, each opening its own, so no job holds a connection while a start waits for another. A start this instance doesn't finish (it
 * stops) is made again at the next machine coming online.
 */
export async function startWaiting({ tx, team, service }: Run, job: Job): Promise<void> {
  const { machineId, projectRef, signIn } = job.data as { machineId: string; projectRef?: ProjectRef; signIn?: boolean };
  const projects = await waiting(tx, service, projectRef, signIn);
  if (projects.length === 0) return;
  const under = starting(service);
  const run = (async () => {
    // The job's transaction ends before the first start asks for a connection.
    await Bun.sleep(0);
    for (const { r, orders } of projects) {
      if (!orders.length) {
        await startAhead(service, team, r, true);
        continue;
      }
      for (const workstreamId of orders) {
        const out = await autoStart(service, team, r, undefined, false, { kind: "order", workstreamId });
        if (out.kind !== "held") break;
        if (!(out.error instanceof AccountWait)) {
          console.info(`waiting orders: the lead of ${r.projectId} on ${machineId} still not started: ${out.message}`);
          break;
        }
        await service.db.transaction(team, async tx => {
          const [intent] = await tx`select min(n) as n from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId}
            and trigger ->> 'kind' = 'intent' and trigger ->> 'workstreamId' = ${workstreamId}`;
          await recordActivity(tx, service.clock, r, { kind: "lead", tone: "warning", label: "Lead waiting", detail: out.message, text: out.message, source: `lead_wait:${intent?.n ?? workstreamId}` });
        });
      }
    }
  })()
    .catch((error: unknown) => console.error(`waiting orders: leads on ${machineId} not started: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => under.delete(run));
  under.add(run);
}

/** The starts this instance has under way: a stopping instance and the tests wait for them. */
export async function startsSettled(service: Service): Promise<void> {
  await Promise.all([...starting(service)]);
}
