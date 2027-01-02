// The `personal_computer` lead call on fleetd cloud.
//
// Turn ownership is bound strictly from dispatch (`lead_run_inputs`) via `personalComputerTurnContext`, never from
// prompt text or model arguments, and re-judged inside the same database transaction that records the run. Commands,
// output, file paths, and file contents are never written to service logs.
import { Masker } from "fleetd/box/mask";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import {
  canReadPersonalComputerResult,
  PC_REFUSE,
  PC_RESULT_KEEP_MS,
  parsePersonalComputerCall,
  pcActionSummary,
  pcActivity,
  pcCommandOutput,
  pcCommandStatus,
  pcFileReadOutput,
  resolvePersonalComputerTurnOwner,
  selectPersonalComputer,
} from "fleetd/shared/personal_computer";
import type { Service, Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { forEveryBot } from "../hidden.ts";
import type { LeadOp } from "../leads/calls.ts";
import { ownTurn } from "../leads/own_turn.ts";
import { personalComputerTurnContext } from "../leads/requester.ts";
import { DEAD_SECONDS } from "../liveness.ts";
import { PersonalLinkError, personalLinks } from "./links.ts";
import {
  getPersonalComputer,
  hasSignedInAccount,
  holder,
  isOwnerActive,
  keepPruned,
  listAllEnabled,
  listEnabledForPerson,
  listSwitchedOff,
  PERSONAL_COMPUTER_NEEDS_ACCOUNT,
  PERSONAL_COMPUTER_NEEDS_ACCOUNT_FIX,
  PERSONAL_COMPUTER_NEEDS_ACCOUNT_MESSAGE,
  type LivePersonalComputer,
} from "./store.ts";
import { type ScreenCall, type ScreenReplyFrame, screenFrame, screenOutcome, screenSummary, stopped } from "./screen.ts";

/** A screen action's wait for its answer, in seconds, as on the hub. */
const SCREEN_WAIT_SEC = 30;

const mask = new Masker();

function runActivitySummary(command: string): string {
  const clean = mask.text(command).replace(/\s+/gu, " ").trim();
  if (clean.length <= 200) return clean.toWellFormed();
  const omitted = clean.length - 200;
  return `${clean.slice(0, 200).toWellFormed()}… (+${omitted} more chars)`;
}

function pathActivitySummary(verb: string, rawPath: string, prefix?: string): string {
  const clean = mask.text(rawPath).replace(/\s+/gu, " ").trim();
  const lead = prefix ? `${verb} ${prefix}` : verb;
  if (clean.length <= 200) return `${lead} ${clean.toWellFormed()}`;
  const head = 80;
  const tail = 100;
  const omitted = clean.length - head - tail;
  return `${lead} ${clean.slice(0, head).toWellFormed()}… (+${omitted} more chars) …${clean.slice(-tail).toWellFormed()}`;
}

const STOPPED_BY_PERSON_OUTPUT = {
  stdout: "",
  stderr: "",
  exitCode: null,
  timedOut: false,
  truncated: false,
  stoppedByPerson: true,
  notice: PC_REFUSE.stoppedByPerson,
};

const STOPPED_BY_LEAD_OUTPUT = {
  stdout: "",
  stderr: "",
  exitCode: null,
  timedOut: false,
  truncated: false,
  stopped: true,
  notice: PC_REFUSE.stoppedByLead,
};

/** Reconciles an offline Stop notice flushed when a computer reconnects after dropping during a background run. */
export async function reconcileLateStoppedRun(
  service: Service,
  team: string,
  computerId: string,
  runId: string,
): Promise<void> {
  await service.db.transaction(team, async (tx) => {
    const [row] = await tx<{
      person_id: string;
      bot_machine: string;
      project_id: string;
      command_summary: string;
      stopped_by_person: boolean;
      computer_name: string;
      revoked_ms: string | null;
    }[]>`
      select r.person_id, r.bot_machine, r.project_id, r.command_summary, r.stopped_by_person, c.name as computer_name, c.revoked_ms
      from personal_computer_runs r
      join personal_computers c on c.team_id = r.team_id and c.computer_id = r.computer_id
      where r.handle = ${runId} and r.computer_id = ${computerId}
      for update of r`;
    if (!row || row.revoked_ms !== null || row.stopped_by_person) return;
    if (!(await isOwnerActive(tx, row.person_id)) || !(await hasSignedInAccount(tx, row.person_id))) return;
    const keepUntil = service.clock.now() + PC_RESULT_KEEP_MS;
    await tx`update personal_computer_runs
      set stopped = true, stopped_by_person = true, result = ${STOPPED_BY_PERSON_OUTPUT}::jsonb,
          expires_ms = greatest(expires_ms, ${keepUntil})
      where handle = ${runId} and computer_id = ${computerId}`;
    await recordActivity(
      tx,
      service.clock,
      { machineId: row.bot_machine, projectId: row.project_id },
      pcActivity(row.computer_name, row.command_summary, "stopped by person"),
    );
  });
}

async function authorizeInTx(tx: Tx, caller: LeadCaller): Promise<{ personId: string; botTitle: string }> {
  const ctx = await personalComputerTurnContext(tx, caller);
  const verdict = resolvePersonalComputerTurnOwner(ctx);
  if (!verdict.ok) throw (await ownTurn(tx, caller)) ?? new ToolError(verdict.code, verdict.message);
  if (!(await hasSignedInAccount(tx, verdict.personId))) {
    throw new ToolError("forbidden", PERSONAL_COMPUTER_NEEDS_ACCOUNT_MESSAGE, PERSONAL_COMPUTER_NEEDS_ACCOUNT_FIX, PERSONAL_COMPUTER_NEEDS_ACCOUNT);
  }
  const [proj] = await tx<{ title: string | null }[]>`
    select data ->> 'title' as title from projects
    where machine_id = ${caller.projectRef.machineId} and project_id = ${caller.projectRef.projectId}`;
  return { personId: verdict.personId, botTitle: proj?.title?.trim() || caller.projectRef.projectId };
}

async function pickComputer(
  tx: Tx,
  personId: string,
  requested: string | undefined,
  all: readonly LivePersonalComputer[],
  options: { requireOnline?: boolean } = {},
): Promise<LivePersonalComputer> {
  const picked = selectPersonalComputer(personId, requested, all, { ...options, switchedOff: await listSwitchedOff(tx, personId) });
  if (!picked.ok) throw new ToolError(picked.code, picked.message);
  return picked.computer;
}

async function beginAuthorizedRun(
  tx: Tx,
  service: Service,
  caller: LeadCaller,
  input: {
    requestedComputer?: string;
    summary: string;
    timeoutSec: number;
    recordActivityStart: boolean;
    checkBackgroundCap?: boolean;
    /** Screen and app actions: refused for a computer that isn't a Mac, before anything is sent or recorded. */
    macOnly?: boolean;
  },
): Promise<{
  personId: string;
  botTitle: string;
  computer: LivePersonalComputer;
  linkId: number;
  runId: string;
}> {
  // Re-judge turn owner, active membership, switch status, and live link inside ONE transaction with recording the run.
  const { personId, botTitle } = await authorizeInTx(tx, caller);
  const all = await listAllEnabled(tx);
  const computer = await pickComputer(tx, personId, input.requestedComputer, all, { requireOnline: true });
  const locked = await getPersonalComputer(tx, computer.computerId, true);
  if (!locked || locked.revokedAt !== undefined) throw new ToolError("forbidden", PC_REFUSE.switchOff);
  if (locked.personId !== personId) throw new ToolError("forbidden", PC_REFUSE.notOwner);
  if (input.macOnly && locked.platform !== "macos") throw new ToolError("invalid", PC_REFUSE.macOnlyScreen);
  const live = await holder(tx, computer.computerId);
  if (!live) throw new ToolError("machine_offline", PC_REFUSE.offline(computer.name));

  const now = service.clock.now();
  const runId = crypto.randomUUID();
  if (input.checkBackgroundCap) {
    // Each person's own commands are counted, one at a time for that person, whichever bots and instances start them.
    await tx`select pg_advisory_xact_lock(hashtextextended('personal_computer_runs ' || current_setting('fleetd.team', true) || ' ' || ${personId}, 0))`;
    const [full] = await forEveryBot(tx, "a person's commands are counted over all the bots", () => tx`select 1 from personal_computer_runs where person_id = ${personId} and expires_ms > ${now} offset 127 limit 1`.execute());
    if (full) {
      throw new ToolError("failed", "Your personal computer command list is full. Try again when older results expire.");
    }
  }
  await tx`insert into personal_computer_runs
    (handle, computer_id, person_id, bot_machine, project_id, link_id, instance_id, command_summary, timeout_sec, stopped, expires_ms)
    values (${runId}, ${computer.computerId}, ${personId}, ${caller.projectRef.machineId}, ${caller.projectRef.projectId},
      ${live.linkId}, ${service.instance.id}::uuid, ${input.summary}, ${input.timeoutSec}, false, ${now + (input.timeoutSec + 30) * 1000})`;
  await keepPruned(tx);
  if (input.recordActivityStart) {
    await recordActivity(tx, service.clock, caller.projectRef, pcActivity(computer.name, input.summary, "started"));
  }
  return { personId, botTitle, computer, linkId: live.linkId, runId };
}

type DeliveryCheck =
  | { kind: "ok" }
  | { kind: "removed" }
  | { kind: "no_account" }
  | { kind: "revoked" }
  | { kind: "stopped_by_person" }
  | { kind: "stopped_by_lead" }
  | { kind: "turn_changed"; code: ConstructorParameters<typeof ToolError>[0]; message: string };

function deliveryRefusalStatus(check: Exclude<DeliveryCheck, { kind: "ok" }>, replyReceived: boolean): string {
  if (check.kind === "stopped_by_person") return "stopped by person";
  if (check.kind === "stopped_by_lead") return "stopped";
  if (check.kind === "revoked") {
    return replyReceived ? "finished, output withheld (switch off)" : "stopped (switch off)";
  }
  if (replyReceived) return "finished, output withheld";
  if (check.kind === "removed") return "owner removed";
  if (check.kind === "no_account") return "account required";
  return "turn changed";
}

function throwDeliveryRefusal(check: Exclude<DeliveryCheck, { kind: "ok" }>): never {
  if (check.kind === "removed") throw new ToolError("forbidden", PC_REFUSE.removedPerson);
  if (check.kind === "no_account") {
    throw new ToolError("forbidden", PERSONAL_COMPUTER_NEEDS_ACCOUNT_MESSAGE, PERSONAL_COMPUTER_NEEDS_ACCOUNT_FIX, PERSONAL_COMPUTER_NEEDS_ACCOUNT);
  }
  if (check.kind === "revoked") throw new ToolError("forbidden", PC_REFUSE.switchOff);
  if (check.kind === "stopped_by_person") throw new ToolError("failed", PC_REFUSE.stoppedByPerson);
  if (check.kind === "stopped_by_lead") throw new ToolError("failed", PC_REFUSE.stoppedByLead);
  throw new ToolError(check.code, check.message);
}

type RunOwner = { bot_machine: string; person_id: string; stopped: boolean; stopped_by_person: boolean; revoked_ms: string | null };

async function checkRunStillAllowed(tx: Tx, handle: string, computerId: string, keepRow: boolean, caller: LeadCaller) {
  const [row] = await tx<RunOwner[]>`
    select r.bot_machine, r.person_id, r.stopped, r.stopped_by_person, c.revoked_ms
    from personal_computer_runs r
    join personal_computers c on c.team_id = r.team_id and c.computer_id = r.computer_id
    where r.handle = ${handle} and r.computer_id = ${computerId}
    for update of r`;
  if (!keepRow) {
    await tx`delete from personal_computer_runs where handle = ${handle}`;
  }
  // The bot may have moved during the call. Record Activity where it is now, but
  // still check the original caller's turn before delivering a foreground result.
  const bot = row ? { ...caller.projectRef, machineId: row.bot_machine } : caller.projectRef;
  return { bot, state: await deliveryCheck(tx, row, keepRow ? undefined : caller) };
}

async function deliveryCheck(tx: Tx, row: RunOwner | undefined, foregroundCaller?: LeadCaller): Promise<DeliveryCheck> {
  if (!row) return { kind: "revoked" };
  if (!(await isOwnerActive(tx, row.person_id))) return { kind: "removed" };
  if (!(await hasSignedInAccount(tx, row.person_id))) return { kind: "no_account" };
  if (row.revoked_ms !== null) return { kind: "revoked" };
  if (row.stopped) return row.stopped_by_person ? { kind: "stopped_by_person" } : { kind: "stopped_by_lead" };
  if (foregroundCaller) {
    const ctx = await personalComputerTurnContext(tx, foregroundCaller);
    const verdict = resolvePersonalComputerTurnOwner(ctx);
    if (!verdict.ok) return { kind: "turn_changed", code: verdict.code, message: verdict.message };
    if (verdict.personId !== row.person_id) {
      return { kind: "turn_changed", code: "forbidden", message: PC_REFUSE.notOwner };
    }
  }
  return { kind: "ok" };
}

async function finishCommandRun(
  service: Service,
  team: string,
  caller: LeadCaller,
  info: { computerId: string; computerName: string; platform: string; linkId: number; runId: string; botTitle: string; summary: string },
  parsed: { command: string; cwd?: string; background: boolean; timeoutSec: number },
): Promise<Record<string, unknown>> {
  const { clock, db } = service;
  const reply = await personalLinks(service)
    .request(
      team,
      info.computerId,
      {
        t: "pc_run",
        id: "",
        runId: info.runId,
        botTitle: info.botTitle,
        command: parsed.command,
        ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
        timeoutSec: parsed.timeoutSec,
      },
      { linkId: info.linkId, waitSec: parsed.timeoutSec + 10 },
    )
    .then((frame) => {
      if (frame.t !== "pc_run_result") return undefined;
      const { stdout, stderr, exitCode, timedOut, truncated, stoppedByPerson, error } = frame;
      if (
        typeof stdout !== "string" ||
        typeof stderr !== "string" ||
        (exitCode !== null && typeof exitCode !== "number") ||
        typeof timedOut !== "boolean" ||
        typeof truncated !== "boolean" ||
        (error !== undefined && typeof error !== "string")
      ) {
        return undefined;
      }
      return {
        stdout: mask.text(stdout),
        stderr: mask.text(stderr),
        exitCode,
        timedOut,
        truncated,
        ...(stoppedByPerson ? { stoppedByPerson: true } : {}),
        ...(error ? { error: mask.text(error) } : {}),
      };
    })
    .catch(() => undefined);

  const outcome = await db.transaction(team, async (tx) => {
    const { state, bot } = await checkRunStillAllowed(tx, info.runId, info.computerId, parsed.background, caller);
    if (state.kind === "removed" || state.kind === "no_account") {
      if (parsed.background) {
        await tx`update personal_computer_runs set stopped = true, result = null, expires_ms = ${clock.now()} where handle = ${info.runId}`;
      }
      await recordActivity(tx, clock, bot, pcActivity(info.computerName, info.summary, deliveryRefusalStatus(state, reply !== undefined)));
      return state;
    }
    if (state.kind === "revoked") {
      if (parsed.background) {
        await tx`update personal_computer_runs set stopped = true, result = null, expires_ms = ${clock.now() + PC_RESULT_KEEP_MS} where handle = ${info.runId}`;
      }
      await recordActivity(tx, clock, bot, pcActivity(info.computerName, info.summary, deliveryRefusalStatus(state, reply !== undefined)));
      return state;
    }
    if (state.kind === "turn_changed") {
      await recordActivity(tx, clock, bot, pcActivity(info.computerName, info.summary, deliveryRefusalStatus(state, reply !== undefined)));
      return state;
    }
    if (state.kind === "stopped_by_person") {
      if (parsed.background) {
        await tx`update personal_computer_runs set stopped = true, stopped_by_person = true, result = ${STOPPED_BY_PERSON_OUTPUT}::jsonb, expires_ms = ${clock.now() + PC_RESULT_KEEP_MS} where handle = ${info.runId}`;
      }
      await recordActivity(tx, clock, bot, pcActivity(info.computerName, info.summary, "stopped by person"));
      return { kind: "stopped_by_person" as const };
    }
    if (state.kind === "stopped_by_lead") {
      if (parsed.background) {
        await tx`update personal_computer_runs set stopped = true, result = ${STOPPED_BY_LEAD_OUTPUT}::jsonb, expires_ms = ${clock.now() + PC_RESULT_KEEP_MS} where handle = ${info.runId}`;
      }
      await recordActivity(tx, clock, bot, pcActivity(info.computerName, info.summary, "stopped"));
      return { kind: "stopped_by_lead" as const };
    }
    if (reply?.stoppedByPerson === true) {
      if (parsed.background) {
        await tx`update personal_computer_runs set stopped = true, stopped_by_person = true, result = ${STOPPED_BY_PERSON_OUTPUT}::jsonb, expires_ms = ${clock.now() + PC_RESULT_KEEP_MS} where handle = ${info.runId}`;
      }
      await recordActivity(tx, clock, bot, pcActivity(info.computerName, info.summary, "stopped by person"));
      return { kind: "stopped_by_person" as const };
    }
    if (!reply) {
      if (parsed.background) {
        await tx`update personal_computer_runs set result = '{"lost":true}'::jsonb, expires_ms = ${clock.now() + PC_RESULT_KEEP_MS} where handle = ${info.runId}`;
      }
      await recordActivity(tx, clock, bot, pcActivity(info.computerName, info.summary, "result lost"));
      return { kind: "lost" as const };
    }
    const output = pcCommandOutput(reply, parsed.timeoutSec);
    const status = mask.text(pcCommandStatus(reply));
    if (parsed.background) {
      await tx`update personal_computer_runs set result = ${output}::jsonb, expires_ms = ${clock.now() + PC_RESULT_KEEP_MS} where handle = ${info.runId}`;
    }
    await recordActivity(tx, clock, bot, pcActivity(info.computerName, info.summary, status));
    return { kind: "ok" as const, output };
  });

  if (outcome.kind === "removed") throw new ToolError("forbidden", PC_REFUSE.removedPerson);
  if (outcome.kind === "no_account") {
    throw new ToolError("forbidden", PERSONAL_COMPUTER_NEEDS_ACCOUNT_MESSAGE, PERSONAL_COMPUTER_NEEDS_ACCOUNT_FIX, PERSONAL_COMPUTER_NEEDS_ACCOUNT);
  }
  if (outcome.kind === "revoked") throw new ToolError("forbidden", PC_REFUSE.switchOff);
  if (outcome.kind === "turn_changed") throw new ToolError(outcome.code, outcome.message);
  if (outcome.kind === "stopped_by_person") {
    return { computerId: info.computerId, computerName: info.computerName, platform: info.platform, ...STOPPED_BY_PERSON_OUTPUT };
  }
  if (outcome.kind === "stopped_by_lead") {
    return { computerId: info.computerId, computerName: info.computerName, platform: info.platform, ...STOPPED_BY_LEAD_OUTPUT };
  }
  if (outcome.kind === "lost") throw new ToolError("machine_offline", PC_REFUSE.lost);
  return { computerId: info.computerId, computerName: info.computerName, platform: info.platform, ...outcome.output };
}

/**
 * A screenshot, tree, app action or pointer and keys on the owner's Mac. Judged like a command: the turn's owner, the
 * switch and the link in the transaction that records it, and all of it with Stop again before the answer is handed
 * over, so a picture that comes late is dropped here. A picture is never stored, and neither it nor a tree is logged.
 */
async function screenCall(service: Service, team: string, caller: LeadCaller, parsed: ScreenCall): Promise<Record<string, unknown>> {
  const { clock, db } = service;
  const summary = screenSummary(parsed);
  const { computer, botTitle, linkId, runId } = await db.transaction(team, (tx) =>
    beginAuthorizedRun(tx, service, caller, {
      requestedComputer: parsed.computer,
      summary,
      timeoutSec: SCREEN_WAIT_SEC,
      recordActivityStart: true,
      macOnly: true,
    }),
  );
  // The row's handle is the frame's run id: the one the person's Stop names (`stopWork`).
  const reply = await personalLinks(service)
    .request(team, computer.computerId, screenFrame(parsed, runId, botTitle), { linkId, waitSec: SCREEN_WAIT_SEC })
    .catch((error: unknown) => {
      if (error instanceof PersonalLinkError) return undefined;
      throw error;
    });
  const checked = await db.transaction(team, async (tx) => {
    const { state, bot } = await checkRunStillAllowed(tx, runId, computer.computerId, false, caller);
    const outcome =
      state.kind === "stopped_by_person" || state.kind === "stopped_by_lead"
        ? stopped(state.kind === "stopped_by_person")
        : state.kind === "ok" && reply
          ? screenOutcome(parsed, reply as ScreenReplyFrame)
          : undefined;
    const status = outcome?.status ?? (state.kind === "ok" ? "result lost" : deliveryRefusalStatus(state, reply !== undefined));
    await recordActivity(tx, clock, bot, pcActivity(computer.name, summary, status));
    return { state, outcome };
  });
  if (!checked.outcome) {
    if (checked.state.kind !== "ok") throwDeliveryRefusal(checked.state);
    throw new ToolError("machine_offline", PC_REFUSE.lost);
  }
  if ("refused" in checked.outcome) throw new ToolError(checked.outcome.refused.code, checked.outcome.refused.message);
  return { computerId: computer.computerId, computerName: computer.name, platform: computer.platform, ...checked.outcome.result };
}

export const personalComputerCall: LeadOp = async (service, team, caller, call) => {
  if (caller.agent.kind !== "lead") {
    throw new ToolError("forbidden", PC_REFUSE.notLead);
  }
  const parsed = parsePersonalComputerCall(call as Record<string, unknown>);
  const { clock, db } = service;
  const bot = caller.projectRef;

  switch (parsed.action) {
    case "list": {
      return db.transaction(team, async (tx) => {
        const { personId } = await authorizeInTx(tx, caller);
        const rows = await listEnabledForPerson(tx, personId);
        const [off] = rows.length === 0 ? await listSwitchedOff(tx, personId) : [];
        return {
          mineToUseNow: true,
          ownerPersonId: personId,
          computers: rows.map((c) => ({
            computerId: c.computerId,
            name: c.name,
            platform: c.platform,
            online: c.online,
            ...(c.active ? { active: c.active } : {}),
          })),
          ...(off !== undefined ? { notice: PC_REFUSE.switchedOff(off) } : {}),
        };
      });
    }

    case "result": {
      return db.transaction(team, async (tx) => {
        const now = clock.now();
        const [row] = await tx<{
          computer_id: string;
          computer_name: string;
          person_id: string;
          stopped: boolean;
          stopped_by_person: boolean;
          result: Record<string, unknown> | null;
          revoked_ms: string | null;
          live: boolean;
        }[]>`
          select r.computer_id, c.name as computer_name, r.person_id, r.stopped, r.stopped_by_person, r.result, c.revoked_ms,
            exists (select 1 from instances i where i.instance_id = r.instance_id and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})) as live
          from personal_computer_runs r
          join personal_computers c on c.team_id = r.team_id and c.computer_id = r.computer_id
          where r.handle = ${parsed.handle}
            and r.bot_machine = ${bot.machineId}
            and r.project_id = ${bot.projectId}
            and r.expires_ms > ${now}`;
        if (!row) {
          throw new ToolError("not_found", PC_REFUSE.handleNotFound);
        }
        const ctx = await personalComputerTurnContext(tx, caller, [row.person_id]);
        const allowed = canReadPersonalComputerResult(ctx, row.person_id);
        if (!allowed.ok) {
          throw new ToolError(allowed.code, allowed.message);
        }
        if (!(await hasSignedInAccount(tx, row.person_id))) {
          throw new ToolError("forbidden", PERSONAL_COMPUTER_NEEDS_ACCOUNT_MESSAGE, PERSONAL_COMPUTER_NEEDS_ACCOUNT_FIX, PERSONAL_COMPUTER_NEEDS_ACCOUNT);
        }
        if (row.revoked_ms !== null) {
          throw new ToolError("forbidden", PC_REFUSE.switchOff);
        }
        if (parsed.computer) {
          const all = await listAllEnabled(tx);
          const chosen = await pickComputer(tx, row.person_id, parsed.computer, all, { requireOnline: false });
          if (chosen.computerId !== row.computer_id) {
            throw new ToolError("not_found", PC_REFUSE.handleNotFound);
          }
        }
        const live = await holder(tx, row.computer_id);
        if (!live) {
          throw new ToolError("machine_offline", PC_REFUSE.offline(row.computer_name));
        }
        const meta = { handle: parsed.handle, computerId: row.computer_id, computerName: row.computer_name };
        if (row.stopped) {
          return { ...meta, running: false, ...(row.stopped_by_person ? STOPPED_BY_PERSON_OUTPUT : STOPPED_BY_LEAD_OUTPUT) };
        }
        if (row.result?.lost || (!row.result && !row.live)) {
          throw new ToolError("machine_offline", PC_REFUSE.lost);
        }
        if (row.result) {
          return { ...meta, running: false, ...row.result };
        }
        return { ...meta, running: true };
      });
    }

    case "stop": {
      const target = await db.transaction(team, async (tx) => {
        const { personId } = await authorizeInTx(tx, caller);
        const all = await listAllEnabled(tx);
        let computer: LivePersonalComputer;
        if (parsed.handle) {
          const [row] = await tx<{ computer_id: string; person_id: string }[]>`
            select computer_id, person_id from personal_computer_runs
            where handle = ${parsed.handle} and bot_machine = ${bot.machineId} and project_id = ${bot.projectId}`;
          if (!row || row.person_id !== personId) {
            throw new ToolError("not_found", PC_REFUSE.handleNotFound);
          }
          const found = all.find((c) => c.computerId === row.computer_id);
          if (!found) throw new ToolError("forbidden", PC_REFUSE.switchOff);
          if (parsed.computer) {
            const chosen = await pickComputer(tx, personId, parsed.computer, all, { requireOnline: false });
            if (chosen.computerId !== found.computerId) {
              throw new ToolError("not_found", PC_REFUSE.handleNotFound);
            }
          }
          computer = found;
        } else {
          computer = await pickComputer(tx, personId, parsed.computer, all, { requireOnline: false });
        }
        await recordActivity(tx, clock, bot, pcActivity(computer.name, pcActionSummary("stop", parsed.handle ? parsed.handle.slice(0, 8) : ""), "requested"));
        return computer;
      });
      const stopped = await personalLinks(service).stopWork(team, target.computerId, parsed.handle, false);
      return { ...(parsed.handle ? { handle: parsed.handle } : {}), computerId: target.computerId, stopped };
    }

    case "run": {
      const summary = runActivitySummary(parsed.command);
      const started = await db.transaction(team, (tx) =>
        beginAuthorizedRun(tx, service, caller, {
          requestedComputer: parsed.computer,
          summary,
          timeoutSec: parsed.timeoutSec,
          recordActivityStart: true,
          checkBackgroundCap: parsed.background,
        }),
      );
      const done = finishCommandRun(
        service,
        team,
        caller,
        {
          computerId: started.computer.computerId,
          computerName: started.computer.name,
          platform: started.computer.platform,
          linkId: started.linkId,
          runId: started.runId,
          botTitle: started.botTitle,
          summary,
        },
        parsed,
      );
      if (!parsed.background) return done;
      void done.catch(() => {
        // Background command failures are recorded on the run row without logging command or output.
      });
      return {
        handle: started.runId,
        running: true,
        computerId: started.computer.computerId,
        computerName: started.computer.name,
        platform: started.computer.platform,
      };
    }

    case "read_file": {
      const summary = pathActivitySummary("read", parsed.path);
      const started = await db.transaction(team, (tx) =>
        beginAuthorizedRun(tx, service, caller, {
          requestedComputer: parsed.computer,
          summary,
          timeoutSec: 30,
          recordActivityStart: true,
        }),
      );
      let reply;
      try {
        reply = await personalLinks(service).request(
          team,
          started.computer.computerId,
          {
            t: "pc_read_file",
            id: "",
            botTitle: started.botTitle,
            path: parsed.path,
            offset: parsed.offset,
            limit: parsed.limit,
          },
          { linkId: started.linkId, waitSec: 30 },
        );
      } catch (error) {
        const s = await db.transaction(team, async (tx) => {
          const { state, bot } = await checkRunStillAllowed(tx, started.runId, started.computer.computerId, false, caller);
          const status = state.kind === "ok" ? "result lost" : deliveryRefusalStatus(state, false);
          await recordActivity(tx, clock, bot, pcActivity(started.computer.name, summary, status));
          return state;
        });
        if (s.kind !== "ok") throwDeliveryRefusal(s);
        if (error instanceof PersonalLinkError) throw new ToolError("machine_offline", PC_REFUSE.lost);
        throw error;
      }
      const state = await db.transaction(team, async (tx) => {
        const { state: s, bot } = await checkRunStillAllowed(tx, started.runId, started.computer.computerId, false, caller);
        const status =
          s.kind !== "ok"
            ? deliveryRefusalStatus(s, true)
            : reply.t === "pc_read_file_result" && reply.binary
              ? "binary file"
              : reply.t === "pc_read_file_result" && reply.error
                ? "failed"
                : "done";
        await recordActivity(tx, clock, bot, pcActivity(started.computer.name, summary, status));
        return s;
      });
      if (state.kind !== "ok") throwDeliveryRefusal(state);
      if (reply.t !== "pc_read_file_result") throw new ToolError("machine_offline", PC_REFUSE.lost);
      if (reply.binary) {
        return {
          computerId: started.computer.computerId,
          computerName: started.computer.name,
          path: parsed.path,
          binary: true,
          totalBytes: reply.totalBytes ?? 0,
          notice: "This file is binary. Use action fetch_file to copy it into your local folder instead.",
        };
      }
      if (reply.error) throw new ToolError("failed", mask.text(reply.error));
      if (typeof reply.content !== "string" || typeof reply.bytesRead !== "number" || typeof reply.totalBytes !== "number" || typeof reply.truncated !== "boolean") {
        throw new ToolError("machine_offline", PC_REFUSE.lost);
      }
      return {
        computerId: started.computer.computerId,
        computerName: started.computer.name,
        path: parsed.path,
        ...pcFileReadOutput({
          content: mask.text(reply.content),
          bytesRead: reply.bytesRead,
          totalBytes: reply.totalBytes,
          truncated: reply.truncated,
          ...(reply.nextOffset !== undefined ? { nextOffset: reply.nextOffset } : {}),
        }),
      };
    }

    case "write_file": {
      const summary = pathActivitySummary(parsed.append ? "append" : "write", parsed.path);
      const started = await db.transaction(team, (tx) =>
        beginAuthorizedRun(tx, service, caller, {
          requestedComputer: parsed.computer,
          summary,
          timeoutSec: 30,
          recordActivityStart: true,
        }),
      );
      let reply;
      try {
        reply = await personalLinks(service).request(
          team,
          started.computer.computerId,
          {
            t: "pc_write_file",
            id: "",
            botTitle: started.botTitle,
            path: parsed.path,
            content: parsed.content,
            append: parsed.append,
          },
          { linkId: started.linkId, waitSec: 30 },
        );
      } catch (error) {
        const s = await db.transaction(team, async (tx) => {
          const { state, bot } = await checkRunStillAllowed(tx, started.runId, started.computer.computerId, false, caller);
          const status = state.kind === "ok" ? "result lost" : deliveryRefusalStatus(state, false);
          await recordActivity(tx, clock, bot, pcActivity(started.computer.name, summary, status));
          return state;
        });
        if (s.kind !== "ok") throwDeliveryRefusal(s);
        if (error instanceof PersonalLinkError) throw new ToolError("machine_offline", PC_REFUSE.lost);
        throw error;
      }
      const state = await db.transaction(team, async (tx) => {
        const { state: s, bot } = await checkRunStillAllowed(tx, started.runId, started.computer.computerId, false, caller);
        const status =
          s.kind !== "ok"
            ? deliveryRefusalStatus(s, true)
            : reply.t === "pc_write_file_result" && reply.error
              ? "failed"
              : "done";
        await recordActivity(tx, clock, bot, pcActivity(started.computer.name, summary, status));
        return s;
      });
      if (state.kind !== "ok") throwDeliveryRefusal(state);
      if (reply.t !== "pc_write_file_result") throw new ToolError("machine_offline", PC_REFUSE.lost);
      if (reply.error) throw new ToolError("failed", mask.text(reply.error));
      return {
        computerId: started.computer.computerId,
        computerName: started.computer.name,
        path: reply.path ?? parsed.path,
        bytesWritten: reply.bytesWritten ?? Buffer.byteLength(parsed.content, "utf8"),
      };
    }

    case "fetch_file": {
      const summary = pathActivitySummary("fetch", parsed.path, `(offset ${parsed.offset}, ${parsed.length} B)`);
      const started = await db.transaction(team, (tx) =>
        beginAuthorizedRun(tx, service, caller, {
          requestedComputer: parsed.computer,
          summary,
          timeoutSec: 30,
          recordActivityStart: true,
        }),
      );
      let reply;
      try {
        reply = await personalLinks(service).request(
          team,
          started.computer.computerId,
          {
            t: "pc_fetch_file",
            id: "",
            botTitle: started.botTitle,
            botKey: JSON.stringify([bot.machineId, bot.projectId]),
            ...(parsed.transferId !== undefined ? { transferId: parsed.transferId } : {}),
            path: parsed.path,
            offset: parsed.offset,
            length: parsed.length,
          },
          { linkId: started.linkId, waitSec: 30 },
        );
      } catch (error) {
        const s = await db.transaction(team, async (tx) => {
          const { state, bot } = await checkRunStillAllowed(tx, started.runId, started.computer.computerId, false, caller);
          const status = state.kind === "ok" ? "result lost" : deliveryRefusalStatus(state, false);
          await recordActivity(tx, clock, bot, pcActivity(started.computer.name, summary, status));
          return state;
        });
        if (s.kind !== "ok") throwDeliveryRefusal(s);
        if (error instanceof PersonalLinkError) throw new ToolError("machine_offline", PC_REFUSE.lost);
        throw error;
      }
      const state = await db.transaction(team, async (tx) => {
        const { state: s, bot } = await checkRunStillAllowed(tx, started.runId, started.computer.computerId, false, caller);
        const status =
          s.kind !== "ok"
            ? deliveryRefusalStatus(s, true)
            : reply.t === "pc_fetch_file_result" && reply.stoppedByPerson
              ? "stopped by person"
              : reply.t === "pc_fetch_file_result" && reply.stoppedByLead
                ? "stopped by lead"
                : reply.t === "pc_fetch_file_result" && reply.error
                  ? "failed"
                  : "done";
        await recordActivity(tx, clock, bot, pcActivity(started.computer.name, summary, status));
        return s;
      });
      if (state.kind !== "ok") throwDeliveryRefusal(state);
      if (reply.t !== "pc_fetch_file_result") throw new ToolError("machine_offline", PC_REFUSE.lost);
      if (reply.stoppedByPerson) throw new ToolError("failed", mask.text(reply.error ?? PC_REFUSE.stoppedByPerson));
      if (reply.stoppedByLead) throw new ToolError("failed", mask.text(reply.error ?? PC_REFUSE.stoppedByLead));
      if (reply.error) throw new ToolError("failed", mask.text(reply.error));
      if (
        typeof reply.name !== "string" ||
        typeof reply.bytes !== "number" ||
        typeof reply.offset !== "number" ||
        typeof reply.dataB64 !== "string"
      ) {
        throw new ToolError("machine_offline", PC_REFUSE.lost);
      }
      return {
        computerId: started.computer.computerId,
        computerName: started.computer.name,
        name: reply.name,
        bytes: reply.bytes,
        offset: reply.offset,
        dataB64: reply.dataB64,
        ...(typeof reply.sha256 === "string" && reply.sha256 ? { sha256: reply.sha256 } : {}),
      };
    }

    case "screenshot":
    case "screen_tree":
    case "screen_act":
    case "screen_input":
      return screenCall(service, team, caller, parsed);
  }
};

export const LEAD_CALLS = { personal_computer: personalComputerCall };
