// machine_remove: a machine leaves the team at any time, never blocked because it runs a lead. What only it has of its
// bots' work is copied first (./bring.ts); while something can't be, nothing is removed until `force` says so. Then its
// node key is revoked, any bots keyed under it are re-keyed to `RUNNER_ID` with their chats, memory, orders, and session
// copies intact (./move.ts), any leads currently running on it carry on immediately at the next eligible place
// (`leads.move` with `removed: true` when they have a conversation copy, or fresh on their next/held message), and the
// machine's own rows go (./forget.ts).
import type { SetupStep } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, append, byKey, type Call, perInstance, type Tx } from "../area.ts";
import { held } from "../chat/messages.ts";
import { LEAD_MESSAGE_JOB } from "../chat/ports.ts";
import { MOVE_JOB } from "../leads/failover.ts";
import { START_WAITING_JOB } from "../leads/follow.ts";
import { needsDraftLead } from "../leads/lead_wakes.ts";
import { adoptDrafts, legacyDrafts } from "../leads/legacy_drafts.ts";
import { moveWrites, removedQueue } from "../leads/move_writes.ts";
import { links, removeMachine } from "../link/area.ts";
import { machineGone } from "../plugs/machines.ts";
import { bring, type Brought, cameSince, leftBehind, wouldLose } from "./bring.ts";
import { forget } from "./forget.ts";
import { admin } from "./join.ts";
import { moveBots, sayMoved } from "./move.ts";
import { finishDeletes, lockDeletes } from "../projects/remove.ts";
import { lockSettings } from "../projects/picks.ts";
import { hiddenFrom } from "../seeing.ts";
import { botKey } from "../viewer.ts";
import { settingsPath } from "../settings_path.ts";
import { machineGone as variablesGone } from "../vault/deliver.ts";

export { KEEPS, MACHINE_TABLES } from "./forget.ts";

/** What was run on a machine before it left: its steps, what to say of them, and what to forget once it has left. */
export type TakenOff = { steps: SetupStep[]; said: string[]; gone(): void };

/** Set by a self-hosted fleetd, which sets machines up over SSH: stops fleetd on one of those before it leaves, or says
 * nothing of any other. Unset where no machine is set up that way. */
export const takesOff = perInstance((): { off?: (machineId: string, how: { force: boolean; purge: boolean }) => Promise<TakenOff | undefined> } => ({}));

/** Throws when a bot came to `m` that `bring` hasn't looked at. */
async function sameBots(tx: Tx, m: string, { looked }: Brought): Promise<void> {
  if (await cameSince(tx, m, looked)) throw new ToolError("invalid", `Nothing was removed yet: a bot came to ${m} while its bots' work was copied.`, `Remove ${m} again.`);
}

export async function machineRemove({ tx, caller, clock, service }: Call, input: { machineId: string; force?: boolean; purge?: boolean }, off?: TakenOff, brought?: Brought) {
  admin(caller);
  const m = input.machineId;
  // The team's hosted machine is no computer to remove: the service serves it.
  if (m === RUNNER_ID) {
    throw new ToolError(
      "invalid",
      "fleetd's computers are the service's own, not a computer of the workspace's: they can't be removed.",
      `Disconnect every provider in ${settingsPath()} › Machines › Providers and delete the bots that run there; the workspace then stops running them.`,
    );
  }
  const pending = await lockDeletes(tx, m);
  // Before any row or event: a change of the AI settings holds this, then takes the leads' rows, as this does below.
  await lockSettings(tx);
  const said = off ? [...off.said] : [`${m} was not set up by fleetd machine add from this workspace, so only its key is revoked here; stop its node by hand.`];
  const { revoked } = await removeMachine(tx, m, clock.now());
  if (brought) await sameBots(tx, m, brought);
  const notices = await finishDeletes(tx, clock, pending);

  // Capture every lead currently running on `m` (both bots keyed under `m` and bots keyed elsewhere via `thread_machine`).
  const displaced = await tx<{ machine_id: string; project_id: string; thread_id: string; survives: boolean }[]>`
    select machine_id, project_id, thread_id, exists (select 1 from projects p where p.machine_id = l.machine_id and p.project_id = l.project_id) as survives
    from leads l where coalesce(thread_machine, machine_id) = ${m} order by machine_id, project_id for update`;
  for (const lead of displaced) {
    if (!lead.survives) continue;
    const bot = { machineId: lead.machine_id, projectId: lead.project_id };
    await adoptDrafts(tx, service, bot, "retire");
    const from = { machineId: m, threadId: lead.thread_id };
    if (await moveWrites(tx, clock, bot, from, { ...from, machineId: removedQueue(m) })) {
      await tx`update leads set thread_machine = ${removedQueue(m)} where machine_id = ${bot.machineId} and project_id = ${bot.projectId}`;
    }
  }

  if (legacyDrafts(service).enabled) {
    const homes = await tx`select distinct project_id from workstreams where machine_id = ${m} and state = 'open'
      and draft_event is null and not (data ? 'brief') order by project_id`;
    for (const home of homes) await adoptDrafts(tx, service, { machineId: m, projectId: home.project_id }, "retire");
  }
  const bots = await moveBots(tx, clock, m);
  // This sees every bot, whoever removes the computer: it names back only those they see.
  const unseen = await hiddenFrom(tx, byKey(caller), bots.map((b) => ({ machineId: RUNNER_ID, projectId: b.projectId })));
  const moved = bots.filter((b) => !unseen.has(botKey({ machineId: RUNNER_ID, projectId: b.projectId }))).map((b) => b.title);
  const movedSet = new Set(bots.map((b) => b.projectId));

  // For each lead that was running on `m`, either queue an immediate move (when it has a session copy) or clear its
  // stale lead row and deliver any held chat messages so it starts fresh on the next eligible place, with the recent
  // chat (../leads/start.ts `startsAgain`).
  for (const d of displaced) {
    const r = { machineId: d.machine_id === m && movedSet.has(d.project_id) ? RUNNER_ID : d.machine_id, projectId: d.project_id };
    const [keptLead] = await tx<{ thread_machine: string }[]>`
      select thread_machine from leads where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_machine in (${m}, ${removedQueue(m)})`;
    const [hasCopy] = await tx`
      select 1 from lead_copies where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_id = ${d.thread_id}`;
    if (keptLead && (hasCopy || keptLead.thread_machine === removedQueue(m))) {
      await addJob(tx, MOVE_JOB, { projectRef: r, fromMachine: keptLead.thread_machine, threadId: d.thread_id, removed: true });
      continue;
    }
    if (d.machine_id !== m) {
      await tx`delete from leads where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_machine = ${m}`;
    }
    const waiting = await held(tx, r);
    const newest = waiting.at(-1);
    if (newest) {
      await addJob(tx, LEAD_MESSAGE_JOB, { projectRef: r, messageId: newest.messageId, now: false });
    } else if (await needsDraftLead(tx, r)) {
      await addJob(tx, START_WAITING_JOB, { machineId: r.machineId, projectRef: r });
    }
  }

  for (const tell of notices) await tell();
  // The variables it still has, with what other machines hold of them (src/vault/deliver.ts), before its other rows.
  await variablesGone(tx, m);
  const rows = await forget(tx, m);
  said.push(revoked ? `revoked ${m}'s node key; the workspace refuses that node from now on.` : `the workspace held no node key for ${m}.`);
  if (moved.length === 1) said.push(`moved ${m}'s bot ${moved[0]} off ${m}, with its chat, memory, skills, settings and orders; its folder stays on ${m}.`);
  else if (moved.length > 1) said.push(`moved ${m}'s ${moved.length} bots (${moved.join(", ")}) off ${m}, with their chats, memory, skills, settings and orders; their folders stay on ${m}.`);
  if (brought?.lost.length) said.push(leftBehind(m, brought.lost));
  if (rows > 0) said.push(`the workspace forgot ${m}'s sessions, checkouts and settings; the factory metrics stay as history.`);
  // The bots told it joined are told it left.
  await machineGone(tx, clock, m);
  // Every open app drops it and its projects.
  await append(tx, clock, { at: isoMs(clock.now()), type: "machine.removed", machineId: m, summary: `${m} was removed from the workspace` });
  return { machineId: m, steps: off?.steps ?? [], revoked, next: said.join("\n"), moved: bots.map((b) => b.projectId) };
}

/**
 * The tool: what only the machine has of its bots' work is brought first, or the removal refused before anything
 * changed. Then the removal in its own transaction, then, once it committed, the holder of a link it still has closes it,
 * and each bot moved off it records an Activity item in a transaction of its own.
 */
export async function machineRemoveTool(call: Omit<Call, "tx">, input: { machineId: string; force?: boolean; purge?: boolean }) {
  admin(call.caller);
  const brought = await bring(call, input.machineId);
  if (brought.lost.length > 0 && input.force !== true) throw wouldLose(input.machineId, brought.lost);
  // Before its node is stopped; the removal itself looks once more, with the machine's row held.
  await call.service.db.transaction(call.team, (tx) => sameBots(tx, input.machineId, brought));
  const off = await takesOff(call.service).off?.(input.machineId, { force: input.force === true, purge: input.purge === true });
  const { moved, ...removed } = await call.service.db.transaction(call.team, (tx) => machineRemove({ ...call, tx }, input, off, brought));
  off?.gone();
  // Never throws: a holder that doesn't hear closes the link at its next heartbeat.
  if (removed.revoked) await links(call.service).removed(call.team, removed.machineId);
  for (const projectId of moved) {
    await call.service.db
      .transaction(call.team, (tx) => sayMoved(tx, call.clock, removed.machineId, projectId))
      .catch((error) => console.warn(`machine_remove: ${projectId}'s activity not told it moved: ${error instanceof Error ? error.message : String(error)}`));
  }
  return removed;
}
