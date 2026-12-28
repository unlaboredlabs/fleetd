// What the hub's chat loop (chat/loops.ts `run`) and approvals' followers (approvals/serve.ts, started from
// usage/loops.ts) follow in the event log, as one job per team: `chat.follow` reads the team's followed events past
// its cursor (`chat_follow`) and acts on each, in the job's transaction, so an event is acted on once whichever
// instance runs it, and an instance dying mid-way leaves the job to its lease.
//
// - `agents.cap`: a project's max-agents change, one quiet line in its chat.
// - `write.expired`: a chat message the offline queue gave up on is held again, to go when it can, no longer said to
//   wait for its machine.
// - `write.waiting`, `write.delivered`: a person's message the machine may already have, past the queue's limit, shows
//   as waiting for that machine to come back online (`waitingOn`, the hub's `waitsForMachine`); its delivery clears it.
// - `machine.linked`, `machine.online`, `machine.degraded`: a machine linked again. Its held messages go to their
//   leads again, and its approved commands in flight are checked (`chat.gated_check`): one sent on the link before
//   is asked of the node again.
// - `project.removed`: the project's open requests are closed.
// - `browser.session`: a session that isn't live any more: every open sign-in form of the team whose session ended
//   is withdrawn, telling no one (./requests.ts `closeEndedSignIns`, the hub's sweep on each such event). The hub's
//   sweep at its start is, here, one per team on an instance's first run of its follower: no idle team is looked at.
// - `thread.*` (approvals' THREAD_EVENTS): a prompt a session asked, or a thread with an open prompt's request that
//   moved on, queues the thread's `chat.prompt` (./prompts.ts).
//
// Not here, with its area: the lead's turns and replies (`thread.*`, `lead.started`) are the leads area's to land in
// the chat (./messages.ts `add`, `finish`). A request's item is shown in its own transaction (./requests.ts), so
// `request.*` isn't followed.
//
// What wakes the job: an instance's `events` hook, for a team with new events. It looks past the cursor for a
// followed one and, when there is, marks the follower due and queues the job, once: whoever flips `due` adds it.
import type { HubEvent, ProjectRef } from "fleetd/contracts";
import { THREAD_EVENTS } from "fleetd/hub/approvals/permissions";
import { addJob, afterCommit, type Job, perInstance, type Run, type Service, soonKind, type Tx, walked } from "../area.ts";
import { follower } from "../follower.ts";
import { recordActivity } from "./activity.ts";
import { told } from "./flow.ts";
import { byId, held, setHeld, setWaitingOn } from "./messages.ts";
import { LEAD_MESSAGE_JOB, ports } from "./ports.ts";
import { promptEvent } from "./prompts.ts";
import { checkMachine, closeEndedCommands, closeEndedSignIns, closeOpen } from "./requests.ts";
import { forAll } from "../seeing.ts";

export const FOLLOW_JOB = "chat.follow";
const FOLLOWED = ["agents.cap", "write.expired", "write.waiting", "write.delivered", "machine.linked", "machine.online", "machine.degraded", "project.removed", "browser.session", "workstream.done", "workstream.state", ...THREAD_EVENTS];
/** Events a run of the job takes; more are left to the next run. */
const BATCH = 200;

/** The teams whose ended sessions' sign-in forms this instance has withdrawn once, at its first follow of each. */
const swept = perInstance(() => new Set<string>());

/** The `events` hook, which queues the follower when the team has a followed event past its cursor, and the look it makes. */
export const { wake, check } = follower(FOLLOWED, forAll("every bot's events are followed in one pass", look));

async function look(service: Service, team: string): Promise<void> {
  try {
    await service.db.transaction(team, async (tx) => {
      // A team's follower starts at the log's start: the event that woke it the first time is followed too.
      await tx`insert into chat_follow (cursor) values (0) on conflict do nothing`;
      // Locked: while a run of the follower is under way this waits for its end, and then looks past where it got.
      const [row] = await tx<{ cursor: string; due: boolean }[]>`select cursor, due from chat_follow for update`;
      if (!row || row.due) return;
      const [found] = await tx`select 1 from events where seq > ${row.cursor} and type = any (string_to_array(${FOLLOWED.join(",")}, ',')) limit 1`;
      if (!found) return;
      const [flipped] = await tx`update chat_follow set due = true where not due returning 1`;
      if (flipped) await addJob(tx, FOLLOW_JOB, {});
    });
  } catch (error) {
    console.error(`chat: following the events failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** `chat.follow`: the followed events past the cursor, each acted on, and the cursor past them. */
export async function follow(run: Run): Promise<void> {
  const { tx } = run;
  const since = performance.now();
  // First: a notice from now on queues the next run, and waits for this one's end to do it.
  const [row] = await tx<{ cursor: string }[]>`update chat_follow set due = false returning cursor`;
  if (!row) return;
  const events = await tx<{ seq: string; data: Omit<HubEvent, "seq"> }[]>`select seq, data from events
    where seq > ${row.cursor} and type = any (string_to_array(${FOLLOWED.join(",")}, ',')) order by seq limit ${BATCH}`;
  // The forms left by sessions that ended before this instance followed the team, and by each one ending now.
  let sweep = !swept(run.service).has(run.team);
  let commands = sweep;
  // Those it hasn't come to in its time are the next run's, once this one commits (src/jobs.ts `WALK_BUDGET_MS`).
  let acted = 0;
  for (const { seq, data } of events) {
    if (acted > 0 && walked(since)) break;
    acted++;
    if (data.type === "workstream.done" || (data.type === "workstream.state" && (data.data as { state?: string })?.state === "stopped")) commands = true;
    if (data.type === "browser.session" && (data.data as { state?: unknown } | undefined)?.state !== "live") sweep = true;
    // One event's failure is logged and passed over, as the hub's follower does, never the follower's end.
    await tx`savepoint chat_event`;
    try {
      await onEvent(run, Number(seq), data);
      await tx`release savepoint chat_event`;
    } catch (error) {
      await tx`rollback to savepoint chat_event`;
      console.error(`chat: ${data.type} (${seq}) not followed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (commands) await closeEndedCommands(tx, run.clock, run.service);
  if (sweep) {
    await tx`savepoint chat_sweep`;
    try {
      await closeEndedSignIns(tx, run.clock, run.service);
      await tx`release savepoint chat_sweep`;
      const team = run.team;
      afterCommit(tx, () => void swept(run.service).add(team));
    } catch (error) {
      await tx`rollback to savepoint chat_sweep`;
      console.error(`chat: ended sessions' sign-in forms not withdrawn: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const last = events[acted - 1];
  if (last) await tx`update chat_follow set cursor = ${last.seq}`;
  if (acted < events.length || events.length === BATCH) {
    await tx`update chat_follow set due = true`;
    await addJob(tx, FOLLOW_JOB, {});
  }
}

const refOf = (event: Omit<HubEvent, "seq">): ProjectRef | undefined => {
  const p = (event.data as { projectRef?: ProjectRef } | undefined)?.projectRef;
  return typeof p?.machineId === "string" && typeof p.projectId === "string" ? { machineId: p.machineId, projectId: p.projectId } : undefined;
};

/** The chat message a queued write's event is about (its client request id `chat:<messageId>`), if it is one. */
async function queuedMessage(tx: Tx, event: Omit<HubEvent, "seq">) {
  const crid = (event.data as { clientRequestId?: unknown } | undefined)?.clientRequestId;
  if (typeof crid !== "string" || !crid.startsWith("chat:")) return undefined;
  return await byId(tx, crid.slice("chat:".length));
}

async function onEvent({ tx, clock, service }: Run, seq: number, event: Omit<HubEvent, "seq">): Promise<void> {
  const p = ports(service);
  switch (event.type) {
    case "agents.cap": {
      // A fleet-wide change says nothing.
      const r = refOf(event);
      if (!r) return;
      await recordActivity(tx, clock, r, { kind: "cap", label: event.summary, text: event.summary, source: `cap:${seq}` });
      return;
    }
    case "write.expired": {
      const message = await queuedMessage(tx, event);
      if (message) await setHeld(tx, await setWaitingOn(tx, clock, message, undefined), true);
      return;
    }
    case "write.waiting":
    case "write.delivered": {
      const message = await queuedMessage(tx, event);
      if (message) await setWaitingOn(tx, clock, message, event.type === "write.waiting" ? event.machineId : undefined);
      return;
    }
    case "machine.linked":
    case "machine.online":
    case "machine.degraded": {
      const machine = event.machineId ?? (event.data as { machineId?: string } | undefined)?.machineId;
      if (machine === undefined) return;
      await checkMachine(tx, machine);
      await sendHeld(tx, service, machine);
      return;
    }
    case "project.removed": {
      if (event.machineId === undefined || event.projectId === undefined) return;
      await closeOpen(tx, clock, service, { machineId: event.machineId, projectId: event.projectId }, undefined, "the bot was removed");
      await told(tx, clock, p, { machineId: event.machineId, projectId: event.projectId });
      return;
    }
    default:
      if (THREAD_EVENTS.includes(event.type)) await promptEvent(tx, event);
  }
}

/** The job that sends a machine's held messages again (`sendHeld`), as its linking does: a model connected, so a lead
 * that waited for one on fleetd's computers starts now (src/leads/no_model.ts). Its data: `{ machineId }`. */
export const HELD_JOB = "chat.held";
// A person waits on it: they connected a model to get their message answered.
soonKind(HELD_JOB);

/** HELD_JOB, queued once this transaction commits. */
export const sendHeldLater = (tx: Tx, machineId: string) => addJob(tx, HELD_JOB, { machineId });

/** HELD_JOB's work. */
export async function heldJob(run: Run, job: Job): Promise<void> {
  const machineId = (job.data as { machineId?: unknown }).machineId;
  if (typeof machineId === "string") await sendHeld(run.tx, run.service, machineId);
}

/**
 * Held messages for bots whose lead runs on `machineId` (including via `leads.thread_machine`) or bots with no lead yet
 * (any online machine can place them) go to their leads again, oldest first, unless already on their way. A bot with no
 * lead gets one try of its start, with its newest message, unless one of its messages is on its way already.
 */
async function sendHeld(tx: Tx, service: Service, machineId: string): Promise<void> {
  const p = ports(service);
  const projects = await tx<{ machine_id: string; project_id: string }[]>`
    select distinct c.machine_id, c.project_id from chat_messages c
    left join leads l on l.team_id = c.team_id and l.machine_id = c.machine_id and l.project_id = c.project_id
    where c.held = 1 and (l.thread_id is null or coalesce(l.thread_machine, l.machine_id) = ${machineId})`;
  for (const { machine_id, project_id } of projects) {
    const r = { machineId: machine_id, projectId: project_id };
    const waiting = await held(tx, r);
    const [lead] = await tx`select 1 from leads where machine_id = ${machine_id} and project_id = ${project_id}`;
    if (!lead) {
      const [going] = await tx`select 1 from jobs where kind = ${LEAD_MESSAGE_JOB} and data -> 'projectRef' ->> 'machineId' = ${machine_id}
        and data -> 'projectRef' ->> 'projectId' = ${project_id} limit 1`;
      const newest = waiting.at(-1);
      if (!going && newest) await p.leads.deliver(tx, r, newest, { now: false });
      continue;
    }
    for (const message of waiting) {
      const [going] = await tx`select 1 from jobs where data ->> 'messageId' = ${message.messageId} and kind = ${LEAD_MESSAGE_JOB} limit 1`;
      if (!going) await p.leads.deliver(tx, r, message, { now: false });
    }
  }
}
