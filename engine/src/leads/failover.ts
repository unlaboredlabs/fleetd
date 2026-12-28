// A bot's lead moves to the next eligible computer when its place is unreachable for 2 minutes (`FAILOVER_AFTER_MS`)
// or removed: the same placement rule as agents — the workspace's own machines that
// take agents first in deterministic order, then fleetd's computers when the workspace has them.
//
// Sticky placement, never moving back: once moved, the lead stays where it runs until THAT place is unreachable for
// 2 minutes or removed. Displaced threads on the old machine (`lead_orphans`) are stopped as soon as it reconnects
// (./back.ts), so at most one lead holds a bot and no old agent writes beside its replacement.
//
// Event-driven, never a poll: `machine.offline` (45 s after the machine's last word) queues one `leads.failover` due
// 2 minutes after that last word. `machine_remove` queues `leads.move` immediately (`removed: true`). When a machine
// comes online (`machine.online`), any lead stranded on a removed machine or one offline >= 2 minutes moves onto it
// (`moveStranded`).
//
// `leads.move` holds the bot's lease (./start.ts `locked`), so it never runs beside another start of the same lead.
// Its session on `target` is named deterministically by `(team, bot, oldThread, target)`: run again, it is the same
// session and dedupes. In order:
// 1. On an own-machine target: set up the bot's workspace (fresh repo clone or folder + synced no-repo folder restore) and
//    record `project_checkouts` BEFORE `project_upsert` so snapshots never duplicate the bot (./folders.ts).
// 2. Stage the masked conversation copy (./copies.ts) rehomed to `sessionId`: into object storage for fleetd's computers
//    (via the `keepTranscript` plug), or in `SESSION_COPY_PIECE` chunks via `session_restore` on an own machine.
// 3. Launch the lead on `target` (`restore: true` when a copy was staged), opening with its move note and any messages
//    handed on after the copy's last pull (`handedOn` minus `holds`). With no copy it can resume (its model has none, or
//    changed since), the note says so and the recent chat follows, as Restart lead gives it (./fresh.ts
//    `startedAgainText`), its unanswered messages marked there instead. A lead whose row went with its removed computer
//    reads the same in its next start (./start.ts `startsAgain`).
// 4. `settle` (holding `leads for update` so concurrent `chat_send` serializes cleanly): record old lead & agent
//    threads in `lead_orphans`, restart live agents off `fromMachine`, re-address `queued_writes` to `(target,
//    sessionId)`, queue delivery of any `held` chat messages, and emit a `chat.activity` record (no fixed system lines
//    in chat).
import type { ProjectRef } from "fleetd/contracts";
import { moveWrites, removedSource } from "./move_writes.ts";
import { uuidFrom } from "fleetd/hub/executor/ids";
import { leadMovedPrompt, movedChat, movedLine, offlineWaits, withMoved } from "fleetd/hub/leads/moved";
import { parseMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { CAP_FOLDER_RESTORE, CAP_GIT_HISTORY, CAP_SESSION_RESTORE } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { isConnectionModel } from "fleetd/shared/connections";
import { isDatabase, rehomeTranscript, SESSION_COPY_PIECE } from "fleetd/shared/session_copy";
import { addJob, eventsFirst, failure, type Job, outsideJob, type Run, type Service, type Tx } from "../area.ts";
import { recordActivity, stoppedAfter } from "../chat/activity.ts";
import { held } from "../chat/messages.ts";
import { LEAD_MESSAGE_JOB } from "../chat/ports.ts";
import { hostRepo } from "../projects/store.ts";
import { machine, machineLink } from "../link/area.ts";
import { ownMachinesOnly } from "../machines/own.ts";
import { keepTranscript } from "../plugs/leads.ts";
import { pickOf } from "../plugs/tasks.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { movedOff } from "../tasks/follow.ts";
import { textsOf } from "./chat.ts";
import { copyGet, copyPieces, handedOn, type LeadCopy } from "./copies.ts";
import { NO_FOLDER } from "./folder_copies.ts";
import { ensureOnOwnMachine, hasFolderCopy, hasGitHubRepo } from "./folders.ts";
import { startedAgainText } from "./fresh.ts";
import { historyGet } from "./history.ts";
import { leadGet, type StoredLead, threadOf } from "./lead_wakes.ts";
import { ports } from "./ports.ts";
import { eligiblePlaces, noPlaceOffline } from "./place.ts";
import { replayTurns } from "./recovery.ts";
import type { Origin } from "./requester.ts";
import { launchElsewhere, locked } from "./start.ts";

export const FAILOVER_JOB = "leads.failover";
export const MOVE_JOB = "leads.move";

/** How long a machine that holds a lead is unreachable before its leads move: fixed, never a guess. */
export const FAILOVER_AFTER_MS = 2 * 60_000;

export { movedChat, movedLine, offlineWaits };

/** Short activity heading emitted when a lead moves to another computer (never a persistent chat line). */
export const LEAD_MOVED_LABEL = "Lead moved to another computer";

/** What an agent of the moved bot waits with while it starts again elsewhere (`movedOff`). */
export const agentMovedLine = (machine: string, target: string = RUNNER_ID) =>
  target === RUNNER_ID
    ? `${machine} is offline, so it starts again on fleetd's computers from its branch as pushed: what it hadn't pushed stayed on ${machine}`
    : `${machine} is offline, so it starts again on another computer from its branch as pushed: what it hadn't pushed stayed on ${machine}`;

/** Every lead currently running on `machine` (either its bot's own machine or via `thread_machine`). */
export async function leadsOn(tx: Tx, m: string): Promise<{ projectRef: ProjectRef; threadId: string }[]> {
  const rows = await tx<{ machine_id: string; project_id: string; thread_id: string }[]>`
    select machine_id, project_id, thread_id from leads
    where coalesce(thread_machine, machine_id) = ${m}
    order by machine_id, project_id`;
  return rows.map((r) => ({ projectRef: { machineId: r.machine_id, projectId: r.project_id }, threadId: r.thread_id }));
}

/** One switch to disable automatic failover moves in tests or emergencies. */
export const failoverSwitch = { on: true };

/** On `machine.offline`: queues the machine's failover due FAILOVER_AFTER_MS after its last word, when it runs any lead. */
export async function onOffline(tx: Tx, nowMs: number, m: string, lastSeenAt: string | undefined): Promise<void> {
  if (!failoverSwitch.on) return;
  if (m === RUNNER_ID || (await leadsOn(tx, m)).length === 0) return;
  const seen = Date.parse(lastSeenAt ?? "");
  const due = (Number.isNaN(seen) ? nowMs : seen) + FAILOVER_AFTER_MS;
  await addJob(tx, FAILOVER_JOB, { machineId: m, lastSeenAt: lastSeenAt ?? new Date(nowMs).toISOString() }, Math.max(0, due - nowMs) / 1000);
}

/**
 * Whether machine `m` is still in the outage that began after `lastSeenAt` (or was removed since): unlinked, offline,
 * and no word since.
 */
async function stillAway(tx: Tx, m: string, lastSeenAt?: string): Promise<"removed" | "offline" | undefined> {
  if ((await machineLink(tx, m))?.linked === true) return undefined;
  const stored = await machine(tx, m);
  if (!stored) return "removed";
  if (lastSeenAt === undefined || (stored.status === "offline" && (stored.lastSeenAt ?? lastSeenAt) === lastSeenAt)) return "offline";
  return undefined;
}

/** Whether bot `r` has a queued write or held chat message waiting on `(on, threadId)`. */
async function hasWaitingWork(tx: Tx, r: ProjectRef, on: string, threadId: string): Promise<boolean> {
  const [row] = await tx`
    select 1 where exists (select 1 from queued_writes where machine_id = ${on} and thread_id = ${threadId} and send_schedule -> 'retrySeq' is null)
      or exists (select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and held = 1)`;
  return row !== undefined;
}

/**
 * Picks the next eligible place to move bot `r` off `fromMachine`: own machines first (requiring `CAP_SESSION_RESTORE`
 * when restoring a conversation copy, and preferring one with `CAP_FOLDER_RESTORE` for a no-repo bot that has a synced
 * folder copy), then fleetd's computers when the workspace has them.
 */
export async function pickMoveTarget(tx: Tx, nowMs: number, fromMachine: string, r: ProjectRef, hasCopy: boolean): Promise<string | undefined> {
  if (await ownMachinesOnly(tx, r)) return undefined;
  const baseCaps = hasCopy ? [CAP_SESSION_RESTORE] : [];
  // For a no-repo bot with synced folder files in object storage, prefer a target that can restore those files.
  const needsFolder = !(await hasGitHubRepo(tx, r)) && (await hasFolderCopy(tx, r.projectId));
  if (needsFolder) {
    // And its kept Git history, which a node too old for it refuses (./folders.ts).
    const history = (await historyGet(tx, r.projectId)) ? [CAP_GIT_HISTORY] : [];
    const withFolder = await eligiblePlaces(tx, nowMs, { exclude: [fromMachine], requireCaps: [...baseCaps, CAP_FOLDER_RESTORE, ...history] });
    if (withFolder.length > 0) return withFolder[0];
  }
  const places = await eligiblePlaces(tx, nowMs, { exclude: [fromMachine], requireCaps: baseCaps });
  return places[0];
}

/**
 * Checks whether a lead currently assigned to `on` cannot take a message because `on` was removed or has been offline
 * for at least `FAILOVER_AFTER_MS`. When another eligible place exists, queues `MOVE_JOB` so the message is answered
 * there once the move lands. Returns true when `deliverHeld` should keep the message held rather than queueing to `on`.
 */
export async function awayForMove(tx: Tx, nowMs: number, r: ProjectRef, on: string, threadId: string): Promise<boolean> {
  if (on === RUNNER_ID) return false;
  const stored = await machine(tx, on);
  if (!stored) {
    // Minimal unit tests that insert no `machines` rows at all leave delivery alone.
    const [anyMachine] = await tx`select 1 from machines limit 1`;
    if (!anyMachine) return false;
    const copy = await copyGet(tx, r);
    const target = await pickMoveTarget(tx, nowMs, on, r, copy?.threadId === threadId);
    if (target !== undefined) await addJob(tx, MOVE_JOB, { projectRef: r, fromMachine: on, threadId, removed: true });
    return true;
  }
  const [moving] = await tx`select 1 from jobs where kind = ${MOVE_JOB} and data @> ${{ acceptedRemoval: true, projectRef: r, threadId }}::jsonb
    and coalesce(data ->> 'fromMachine', data #>> '{projectRef,machineId}') = ${on} limit 1`;
  if (moving) return true;
  if (!failoverSwitch.on) return false;
  if (stored.status !== "offline" || (await machineLink(tx, on))?.linked === true) return false;
  const seen = parseMs(stored.lastSeenAt);
  if (seen === undefined || nowMs - seen < FAILOVER_AFTER_MS) return false;
  const copy = await copyGet(tx, r);
  const target = await pickMoveTarget(tx, nowMs, on, r, copy?.threadId === threadId);
  if (target === undefined) return false;
  await addJob(tx, MOVE_JOB, { projectRef: r, fromMachine: on, threadId, lastSeenAt: stored.lastSeenAt });
  return true;
}

/**
 * Whether `lead`'s computer was removed and the lead isn't off it yet: it can't be reached there. Its move is under way,
 * or it ended with no place to go and is queued again here once there is one.
 */
export async function onRemoved(tx: Tx, nowMs: number, lead: StoredLead): Promise<boolean> {
  const { machineId: on, threadId } = threadOf(lead);
  if (on === RUNNER_ID) return false;
  const move = { projectRef: lead.projectRef, fromMachine: on, threadId, removed: true };
  if ((await tx`select 1 from jobs where kind = ${MOVE_JOB} and data @> ${move}::jsonb limit 1`).length > 0) return true;
  // A removal leaves the lead on the computer by name (`thread_machine`) and deletes its `machines` row. Its link's row
  // says nothing here: it goes later, or never when the instance holding the link died (src/link/enrol.ts `removeMachine`).
  if (lead.runsOn === undefined || (await machine(tx, on))) return false;
  const copy = await copyGet(tx, lead.projectRef);
  if ((await pickMoveTarget(tx, nowMs, on, lead.projectRef, copy?.threadId === threadId)) !== undefined) await addJob(tx, MOVE_JOB, move);
  return true;
}

/**
 * On `machine.online`: moves any leads currently stranded on a removed machine or a machine offline >= FAILOVER_AFTER_MS
 * (for example, when an outage happened while no other computer was online and a computer just came back).
 */
export async function moveStranded(tx: Tx, clock: Clock): Promise<void> {
  if (!failoverSwitch.on) return;
  const nowMs = clock.now();
  const rows = await tx<{ machine_id: string; project_id: string; thread_id: string; on_machine: string }[]>`
    select machine_id, project_id, thread_id, coalesce(thread_machine, machine_id) as on_machine from leads order by machine_id, project_id`;
  for (const row of rows) {
    const on = row.on_machine;
    if (on === RUNNER_ID) continue;
    const r = { machineId: row.machine_id, projectId: row.project_id };
    const stored = await machine(tx, on);
    if (!stored) {
      const copy = await copyGet(tx, r);
      const hasCopy = copy?.threadId === row.thread_id;
      if (!hasCopy && !(await hasWaitingWork(tx, r, on, row.thread_id))) continue;
      if ((await pickMoveTarget(tx, nowMs, on, r, hasCopy)) !== undefined) {
        await addJob(tx, MOVE_JOB, { projectRef: r, fromMachine: on, threadId: row.thread_id, removed: true });
      }
      continue;
    }
    if (stored.status !== "offline" || (await machineLink(tx, on))?.linked === true) continue;
    const seen = parseMs(stored.lastSeenAt);
    if (seen === undefined || nowMs - seen < FAILOVER_AFTER_MS) continue;
    const copy = await copyGet(tx, r);
    const hasCopy = copy?.threadId === row.thread_id;
    if (!hasCopy && !(await hasWaitingWork(tx, r, on, row.thread_id))) continue;
    if ((await pickMoveTarget(tx, nowMs, on, r, hasCopy)) !== undefined) {
      await addJob(tx, MOVE_JOB, { projectRef: r, fromMachine: on, threadId: row.thread_id, lastSeenAt: stored.lastSeenAt });
    }
  }
}

/** `leads.failover`: the machine is still away 2 minutes after its last word: move its leads to the next eligible place. */
export async function failover({ tx, clock }: Run, job: Job): Promise<void> {
  const { machineId: m, lastSeenAt } = job.data as { machineId: string; lastSeenAt: string };
  if (!(await stillAway(tx, m, lastSeenAt))) return;
  const leads = await leadsOn(tx, m);
  if (leads.length === 0) return;
  for (const lead of leads) {
    const r = lead.projectRef;
    const copy = await copyGet(tx, r);
    const hasCopy = copy?.threadId === lead.threadId;
    const target = await pickMoveTarget(tx, clock.now(), m, r, hasCopy);
    if (target !== undefined) {
      // Avoid unnecessary cold starts: only eagerly move leads with a copy or waiting messages; unrun idle leads place
      // fresh when their next message arrives.
      if (hasCopy || (await hasWaitingWork(tx, r, m, lead.threadId))) {
        await addJob(tx, MOVE_JOB, { projectRef: r, fromMachine: m, threadId: lead.threadId, lastSeenAt });
      }
      continue;
    }
    const pinned = await ownMachinesOnly(tx, r);
    const detail = pinned ? `This bot's lead waits for ${r.machineId} to come online.` : offlineWaits(m);
    await recordActivity(tx, clock, r, {
      kind: "lead",
      tone: "warning",
      label: pinned ? `Waiting for ${r.machineId}` : "Waiting for a computer to come online",
      detail,
      text: detail,
      source: `lead_offline:${m}:${lastSeenAt}`,
    });
  }
}

/** The deterministic session a move of `threadId` of bot `r` starts on `target`: identical on retry. */
export const movedSession = (team: string, r: ProjectRef, threadId: string, target: string = RUNNER_ID) => {
  const clientRequestId = `fleetd-lead-move:${team}:${r.machineId}/${r.projectId}:${threadId}`;
  return { clientRequestId, sessionId: uuidFrom(`session\n${target}\n${clientRequestId}`) };
};

type MoveData = {
  projectRef: ProjectRef;
  fromMachine?: string;
  threadId: string;
  lastSeenAt?: string;
  removed?: boolean;
  acceptedRemoval?: true;
};

/** `leads.move`: starts the bot's lead on the next eligible place from its session copy (and no-repo files / repo clone). */
export const moveJob = outsideJob(
  async ({ team, service }, job) => {
    const data = job.data as MoveData;
    const r = data.projectRef;
    const fromMachine = data.fromMachine ?? r.machineId;
    try {
      await locked(
        service,
        team,
        r,
        async () => {
          const ready = await service.db.transaction(team, (tx) => readyToMove(tx, service, team, r, fromMachine, data, job.jobId));
          if (ready?.kind === "moved") await settle(service, team, r, fromMachine, data.threadId, ready.target, ready.sessionId, { removed: ready.removed });
          else if (ready?.kind === "ready") await move(service, team, r, fromMachine, data.threadId, ready);
        },
        undefined,
        // Renew lease while moving so no start of the same lead runs concurrently.
        { renew: true },
      );
    } catch (error) {
      console.warn(`leads: ${team}: the lead of ${r.projectId} didn't move off ${fromMachine}: ${failure(error)}`);
      throw error;
    }
  },
  { key: (job) => `${MOVE_JOB}:${(job.data as MoveData).projectRef.machineId}/${(job.data as MoveData).projectRef.projectId}` },
);

type Ready =
  | { kind: "moved"; target: string; sessionId: string; removed: boolean }
  | { kind: "ready"; target: string; copy: LeadCopy | undefined; generation: number; removed: boolean };

/**
 * Decides whether this move still applies:
 * - "moved" if an earlier run of this exact move already launched the lead on a target (finish `settle` idempotently).
 * - "ready" if the lead still points at `(fromMachine, threadId)`, `fromMachine` is still away/removed, and a target exists.
 * - undefined if the machine came back, another move/restart replaced it, or no target is available now.
 */
async function readyToMove(tx: Tx, service: Service, team: string, r: ProjectRef, fromMachine: string, data: MoveData, jobId: string): Promise<Ready | undefined> {
  const lead = await leadGet(tx, r);
  if (!lead) return undefined;
  const curOn = threadOf(lead).machineId;
  const removal = data.removed === true || data.acceptedRemoval === true;
  if (curOn !== fromMachine && lead.threadId === movedSession(team, r, data.threadId, curOn).sessionId) {
    return { kind: "moved", target: curOn, sessionId: lead.threadId, removed: removal };
  }
  if (curOn !== fromMachine || lead.threadId !== data.threadId) return undefined;
  if (removal && !data.acceptedRemoval && (await machine(tx, fromMachine))) return undefined;
  const away = removal ? "removed" : await stillAway(tx, fromMachine, data.lastSeenAt);
  if (!away) return undefined;
  const copy = await copyGet(tx, r);
  const matchedCopy = copy?.threadId === data.threadId ? copy : undefined;
  const target = await pickMoveTarget(tx, service.clock.now(), fromMachine, r, matchedCopy !== undefined);
  if (target === undefined) return undefined;
  if (!matchedCopy && !(await hasWaitingWork(tx, r, fromMachine, data.threadId)) && data.removed !== true) return undefined;
  const removed = away === "removed";
  if (removed && !data.acceptedRemoval) await tx`update jobs set data = data || '{"removed":true,"acceptedRemoval":true}'::jsonb where job_id = ${jobId}`;
  return { kind: "ready", target, copy: matchedCopy, generation: lead.sessionGeneration + 1, removed };
}

async function move(
  service: Service,
  team: string,
  r: ProjectRef,
  fromMachine: string,
  threadId: string,
  ready: Extract<Ready, { kind: "ready" }>,
): Promise<void> {
  const { target, generation, removed } = ready;
  const copy = ready.copy && (await readsCopy(service, team, r, ready.copy)) ? ready.copy : undefined;
  const { clientRequestId, sessionId } = movedSession(team, r, threadId, target);

  // 1. On an own-machine target, prepare its workspace (repo clone or no-repo folder restore) and register checkout.
  if (target !== RUNNER_ID) await ensureOnOwnMachine(service, team, r, target, { refreshFolder: true });

  // 2. Collect messages handed on after the copy's last pull so none are lost across the move.
  const opening = await service.db.transaction(team, (tx) => (copy ? resumed(tx, r, copy) : withoutCopy(tx, r)));

  // 3. Stage the rehomed transcript copy on `target`.
  if (copy) {
    if (target === RUNNER_ID) {
      await keepTranscript(service, team, sessionId, rehomed(copyPieces(service, team, copy), sessionId));
    } else {
      let offset = 0;
      for await (const piece of rehomed(copyPieces(service, team, copy), sessionId)) {
        for (let at = 0; at < piece.length; at += SESSION_COPY_PIECE) {
          const part = piece.subarray(at, at + SESSION_COPY_PIECE);
          await executors(service).call(
            team,
            target,
            "read",
            { op: "session_restore", sessionId, offset, dataB64: Buffer.from(part).toString("base64") },
            READ_TIMEOUT_MS,
          );
          offset += part.length;
        }
      }
    }
  }

  // 4. Launch the lead on `target`.
  const lead = await launchElsewhere(service, team, r, generation, opening.text, {
    on: target,
    clientRequestId,
    removed,
    ...(copy ? { restore: true } : {}),
  }, opening.origin);

  // 5. Settle orphans, agents, queued writes, held messages, and Activity.
  await settle(service, team, r, fromMachine, threadId, target, lead.threadId, { removed });
  const where = target === RUNNER_ID ? "fleetd's computers" : target;
  console.info(`leads: ${team}: the lead of ${r.projectId} moved off ${fromMachine} to ${where} (session ${lead.threadId})`);
}

/**
 * Final steps once the lead runs as `sessionId` on `target`: idempotent and safe to run again. `agents: false` leaves
 * the bot's agents where they run (when its old place still runs them); `text`, what Activity says.
 */
export async function settle(
  service: Service,
  team: string,
  r: ProjectRef,
  fromMachine: string,
  threadId: string,
  target: string,
  sessionId: string,
  opts: { agents?: boolean; text?: string; removed?: boolean } = {},
): Promise<void> {
  const { clock } = service;
  await service.db.transaction(team, async (tx) => {
    // Lock `leads` exclusively so any concurrent `deliverHeld` / `wakeFlush` holding it commits its `queued_writes`
    // row before we re-address them below. The events counter before it (./lead_wakes.ts `leadStill`).
    await eventsFirst(tx);
    await leadGet(tx, r, "update");

    // Record displaced lead thread to stop when `fromMachine` reconnects (if it still belongs to the workspace).
    const fromExists = !opts.removed && fromMachine !== RUNNER_ID && (await machine(tx, fromMachine)) !== undefined;
    if (fromExists) {
      await tx`insert into lead_orphans (machine_id, thread_id, bot_machine_id, bot_project_id, created_ms)
        values (${fromMachine}, ${threadId}, ${r.machineId}, ${r.projectId}, ${clock.now()})
        on conflict (team_id, machine_id, thread_id) do nothing`;
    }

    // Restart agents whose thread ran on `fromMachine` from their pushed branch when placement allows moving them.
    if (opts.agents !== false && !(await ownMachinesOnly(tx, r)) && (target !== RUNNER_ID || (await pickOf(tx)) !== "own_only")) {
      const agents = await movedOff(tx, clock, r, (m) => agentMovedLine(m, target), fromMachine);
      if (fromExists) {
        for (const a of agents) {
          await tx`insert into lead_orphans (machine_id, thread_id, bot_machine_id, bot_project_id, created_ms)
            values (${a.machineId}, ${a.threadId}, ${r.machineId}, ${r.projectId}, ${clock.now()})
            on conflict (team_id, machine_id, thread_id) do nothing`;
        }
      }
    }

    // Re-address messages queued for the old session to the new session, each once.
    await moveWrites(tx, clock, r, { machineId: fromMachine, threadId }, { machineId: target, threadId: sessionId }, opts.removed);

    // Deliver any messages left held during the move or machine removal.
    for (const message of await held(tx, r)) {
      const [going] = await tx<{ data: unknown; claimed: boolean }[]>`select data, claim is not null as claimed from jobs
        where data ->> 'messageId' = ${message.messageId} and kind = ${LEAD_MESSAGE_JOB}
          and data -> 'projectRef' = ${r}::jsonb order by claimed limit 1`;
      if (!going) await addJob(tx, LEAD_MESSAGE_JOB, { projectRef: r, messageId: message.messageId, now: false });
      else if (opts.removed && going.claimed) await addJob(tx, LEAD_MESSAGE_JOB, going.data);
    }

    // Passing status + Activity history only — never a persistent chat line.
    const movedText = opts.text ?? movedChat(removedSource(fromMachine));
    await recordActivity(tx, clock, r, {
      kind: "lead",
      label: LEAD_MOVED_LABEL,
      detail: movedText,
      text: movedText,
      source: `lead_moved:${sessionId}`,
    });
  });
}

/** How a lead that resumes `copy` opens: the move's line, then the messages handed on that the copy doesn't hold. */
async function resumed(tx: Tx, r: ProjectRef, copy: LeadCopy): Promise<Opening> {
  const holds = new Set(copy.holds);
  const { first, later } = replayTurns((await handedOn(tx, r, CARRIED_MAX)).filter((m) => !holds.has(m.messageId)));
  const line = await leadLine(tx, r);
  if (first.length === 0) return { text: line, origin: undefined };
  return { text: withMoved(line, `${CARRIED}\n\n${await textsOf(tx, r, first)}`), origin: { kind: "unknown", asked: first.map((m) => m.messageId), later } };
}

/**
 * How a lead with no copy to resume opens: the line that says so, then what a restarted lead reads, which marks the
 * person's unanswered messages. That says nothing of the agents' unanswered ones, so those follow it whole.
 */
async function withoutCopy(tx: Tx, r: ProjectRef): Promise<Opening> {
  const agents = (await handedOn(tx, r, CARRIED_MAX)).filter((m) => m.author === "agent");
  const again = await startedAgainText(tx, r, new Set([...agents.map((m) => m.messageId), ...(await leftOut(tx, r))]));
  const text = withMoved(await uncopiedLine(tx, r), again.text);
  if (agents.length === 0) return { text, origin: again.origin };
  const asked = [...(again.origin?.asked ?? []), ...agents.map((m) => m.messageId)];
  return { text: `${text}\n\n${CARRIED_AGENTS}\n\n${await textsOf(tx, r, agents)}`, origin: { kind: "unknown", asked, later: again.origin?.later ?? [] } };
}

/**
 * The person's messages the recent chat leaves out for a session on another computer: those since the lead's last
 * answer that a Stop ended (as `handedOn`), and an order's message still in the queue, which follows by itself.
 */
export async function leftOut(tx: Tx, r: ProjectRef): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    select c.data ->> 'messageId' as id from chat_messages c
    where c.machine_id = ${r.machineId} and c.project_id = ${r.projectId} and c.data ->> 'author' = 'human'
      and (exists (select 1 from steers s where c.source = 'steer:' || s.n and s.task_id is null and s.stage = 'queued')
        or (c.seq > coalesce((select max(seq) from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'lead'), 0)
          and ${stoppedAfter(tx)}))`;
  return rows.map((row) => row.id);
}

type Opening = { text: string; origin: Origin | undefined };

/** What came with a moved lead of `r`: its repos cloned again, its bot's folder as last saved, or no folder at all. */
async function leadLine(tx: Tx, r: ProjectRef): Promise<string> {
  if ((await hostRepo(tx, r)) !== undefined) return leadMovedPrompt();
  return (await hasFolderCopy(tx, r.projectId)) ? leadMovedPrompt({ noRepo: true }) : `You moved to another computer, with this conversation as it was. ${NO_FOLDER} If the move cut off your last reply, answer the message it was for.`;
}

/** `leadLine` for a lead whose working conversation didn't come with it. */
export async function uncopiedLine(tx: Tx, r: ProjectRef): Promise<string> {
  const lost = "Your working conversation isn't here: go by the state and the recent chat in this message, and look up anything else before you rely on it.";
  if ((await hostRepo(tx, r)) !== undefined) return `You moved to another computer, with a fresh clone of the bot's repos. ${lost} Unpushed edits, local tools and files outside the repos stayed on the previous computer.`;
  return (await hasFolderCopy(tx, r.projectId))
    ? `You moved to another computer, with the bot's folder files as they were last saved. ${lost} Local tools and files outside the bot's folder stayed on the previous computer.`
    : `You moved to another computer. ${lost} ${NO_FOLDER}`;
}

/** What the moved lead's first message says before the messages it carries (handed on, not in the copy). */
export const CARRIED = "These messages reached you on the machine after the copy you resumed from, and have no answer yet: answer them.";

/** The same for a lead with no copy, before the agents' messages it carries. */
export const CARRIED_AGENTS = "These messages from agents reached you on the previous computer and have no answer yet: act on them.";

/** How many messages a moved lead's first message carries at most: the newest. */
const CARRIED_MAX = 12;

/** Re-export for callers handling stranded waits when no eligible place exists. */
export { noPlaceOffline };

/** Whether the model the lead starts on now reads the copy: OpenCode's database for one on a model endpoint the team
 * added, Claude's lines for the others. A lead whose model was changed over that line since starts without it. */
async function readsCopy(service: Service, team: string, r: ProjectRef, copy: LeadCopy): Promise<boolean> {
  const { model } = await service.db.transaction(team, (tx) => ports(service).starts.leadProfile(tx, service.clock, r));
  for await (const first of copyPieces(service, team, copy)) return isDatabase(first) === isConnectionModel(model ?? "");
  return false;
}

/** Each piece's lines as session `sessionId`'s own. A piece is whole lines (./copies.ts), so each is rehomed alone. An
 * OpenCode conversation's database goes byte for byte: its computer finds the conversation in it. */
async function* rehomed(pieces: AsyncIterable<Uint8Array>, sessionId: string): AsyncIterable<Uint8Array> {
  let database: boolean | undefined;
  for await (const piece of pieces) yield (database ??= isDatabase(piece)) ? piece : new TextEncoder().encode(rehomeTranscript(new TextDecoder().decode(piece), sessionId));
}
