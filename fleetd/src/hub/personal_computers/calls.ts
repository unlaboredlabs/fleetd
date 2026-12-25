// Lead-call handler for the `personal_computer` tool.
// Enforces dispatch-bound turn ownership at receipt, re-checks before execution starts, and re-checks before returning
// any result so nothing runs or leaks after Stop, switch-off, owner removal, or turn change.
import { Masker } from "../../node/mask.ts";
import type { ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import {
  canReadPersonalComputerResult,
  parsePersonalComputerCall,
  PC_REFUSE,
  PC_RESULT_KEEP_MS,
  pcActionSummary,
  pcActivity,
  pcCharCountLabel,
  pcCommandOutput,
  pcCommandStatus,
  pcFileReadOutput,
  pcSafeKeyForLog,
  pcScreenWriteSensitiveValue,
  pcScrubSensitiveError,
  resolvePersonalComputerTurnOwner,
  selectPersonalComputer,
} from "../../shared/personal_computer.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import type { LeadCall, LeadCaller } from "../lead_calls/types.ts";
import { ownTurn } from "../leads/own_turn.ts";
import { getOn } from "../people/store.ts";
import { isProject } from "../project_lead/bridge.ts";
import { store } from "../store/hub_store.ts";
import { buildPersonalComputerTurnContext, personalComputerTurnOwner } from "./auth.ts";
import { PcLinkError, personalComputerLinkArea } from "./link.ts";
import { getPersonalComputer, listAllEnabled, listEnabledForPerson, listSwitchedOff, toWireComputer } from "./store.ts";

const mask = new Masker();
const MAX_BG_JOBS = 128;
const FILE_RPC_TIMEOUT_MS = 30_000;
const SCREEN_RPC_TIMEOUT_MS = 30_000;
const EXTRA_RPC_GRACE_MS = 15_000;

function maskJsonValue(value: unknown): unknown {
  if (typeof value === "string") return mask.text(value);
  if (Array.isArray(value)) return value.map(maskJsonValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskJsonValue(v);
    }
    return out;
  }
  return value;
}

function callSummaryDetail(parsed: ReturnType<typeof parsePersonalComputerCall>): string {
  switch (parsed.action) {
    case "run":
      return parsed.command;
    case "read_file":
    case "write_file":
    case "fetch_file":
      return parsed.path;
    case "screenshot":
      return [parsed.app, parsed.windowTitle].filter(Boolean).join(" · ");
    case "screen_tree":
      return [parsed.app, parsed.windowTitle, parsed.root].filter(Boolean).join(" · ");
    case "screen_act": {
      if (parsed.act === "type") {
        return `type ${parsed.ref}: ${pcCharCountLabel(Array.from(parsed.text ?? "").length)}`;
      }
      if (parsed.act === "choose") {
        return parsed.option !== undefined
          ? `choose ${parsed.ref}: ${pcCharCountLabel(Array.from(parsed.option).length)}`
          : `choose ${parsed.ref}`;
      }
      return `${parsed.act} ${parsed.ref}`;
    }
    case "screen_input": {
      const target = parsed.app ?? parsed.windowTitle;
      const inTarget = target ? ` in ${target}` : "";
      if (parsed.inputKind === "type") {
        return `type${inTarget}: ${pcCharCountLabel(Array.from(parsed.text ?? "").length)}`;
      }
      if (parsed.key !== undefined) {
        const checked = pcSafeKeyForLog(parsed.key);
        return checked.safe
          ? `${parsed.inputKind} ${checked.display}${inTarget}`
          : `${parsed.inputKind}${inTarget}: ${pcCharCountLabel(checked.chars)}`;
      }
      return parsed.x !== undefined && parsed.y !== undefined
        ? `${parsed.inputKind}${inTarget} (${Math.round(parsed.x)}, ${Math.round(parsed.y)})`
        : `${parsed.inputKind}${inTarget}`;
    }
    default:
      return "";
  }
}

type BgJob = {
  ownerPersonId: string;
  bot: ProjectRef;
  botKey: string;
  computerId: string;
  computerName: string;
  summary: string;
  expires: number;
  running: boolean;
  output?: ReturnType<typeof pcCommandOutput>;
  stoppedByPerson?: boolean;
  switchOff?: boolean;
  error?: string;
};

export const personalComputerJobs = (hub: Hub): Map<string, BgJob> =>
  hub.area("personal_computer_jobs", () => new Map<string, BgJob>());

/** Marks background jobs invalidated when the person turns off the switch or presses Stop. */
export function invalidatePersonalComputerJobs(
  hub: Hub,
  computerId: string,
  reason: "switch_off" | "stopped_by_person",
  runId?: string,
): void {
  const jobs = personalComputerJobs(hub);
  for (const [handle, job] of jobs) {
    if (job.computerId !== computerId) continue;
    if (runId !== undefined && handle !== runId) continue;
    if (reason === "switch_off") {
      job.switchOff = true;
      job.output = undefined;
      job.running = false;
      job.expires = Math.min(job.expires, hub.clock.now() + PC_RESULT_KEEP_MS);
    } else if (job.running) {
      job.stoppedByPerson = true;
      job.output = undefined;
      job.error = undefined;
    }
  }
}

/** Reconciles an offline Stop notice reported when a computer reconnects after dropping during a background run. */
export function applyLatePersonalComputerRunResult(
  hub: Hub,
  computerId: string,
  frame: { runId: string; stoppedByPerson?: boolean },
): void {
  if (frame.stoppedByPerson !== true) return;
  const jobs = personalComputerJobs(hub);
  const job = jobs.get(frame.runId);
  if (!job || job.computerId !== computerId || job.switchOff) return;
  const alreadyStopped = job.stoppedByPerson === true;
  job.stoppedByPerson = true;
  job.running = false;
  job.output = undefined;
  job.error = undefined;
  job.expires = Math.max(job.expires === Infinity ? 0 : job.expires, hub.clock.now() + PC_RESULT_KEEP_MS);
  if (!alreadyStopped) {
    chat(hub).activity(job.bot, pcActivity(job.computerName, job.summary, "stopped by person"));
  }
}

function pruneJobs(hub: Hub, jobs: Map<string, BgJob>): void {
  const now = hub.clock.now();
  for (const [handle, job] of jobs) {
    if (job.expires <= now) jobs.delete(handle);
  }
}

function recheckBeforeStart(
  hub: Hub,
  caller: LeadCaller,
  expectedOwnerPersonId: string,
  computerId: string,
): void {
  // 1. Owner still active in workspace.
  const owner = getOn(hub.db.conn, expectedOwnerPersonId);
  if (!owner || owner.removedAt !== undefined) {
    throw new ToolError("forbidden", PC_REFUSE.removedPerson);
  }
  // 2. Switch still on and owned by the same person.
  const stored = getPersonalComputer(hub.db.conn, computerId);
  if (!stored || stored.revokedAt !== undefined) {
    throw new ToolError("forbidden", PC_REFUSE.switchOff);
  }
  if (stored.personId !== expectedOwnerPersonId) {
    throw new ToolError("forbidden", PC_REFUSE.notOwner);
  }
  // 3. Turn still belongs to the same person.
  const turn = personalComputerTurnOwner(hub, caller);
  if (!turn.ok) {
    throw new ToolError("forbidden", turn.message);
  }
  if (turn.personId !== expectedOwnerPersonId) {
    throw new ToolError("forbidden", PC_REFUSE.notOwner);
  }
  // 4. Computer still online.
  if (!personalComputerLinkArea(hub).isOnline(computerId)) {
    throw new ToolError("machine_offline", PC_REFUSE.offline(stored.name));
  }
}

function recheckBeforeDelivery(
  hub: Hub,
  caller: LeadCaller,
  expectedOwnerPersonId: string,
  computerId: string,
  checkTurn = true,
): void {
  const owner = getOn(hub.db.conn, expectedOwnerPersonId);
  if (!owner || owner.removedAt !== undefined) {
    throw new ToolError("forbidden", PC_REFUSE.removedPerson);
  }
  const stored = getPersonalComputer(hub.db.conn, computerId);
  if (!stored || stored.revokedAt !== undefined) {
    throw new ToolError("forbidden", PC_REFUSE.switchOff);
  }
  if (checkTurn) {
    // Recheck the turn before handing back a result: a teammate may have steered or joined while the call was in flight.
    const turn = personalComputerTurnOwner(hub, caller);
    if (!turn.ok) {
      throw new ToolError("forbidden", turn.message);
    }
    if (turn.personId !== expectedOwnerPersonId) {
      throw new ToolError("forbidden", PC_REFUSE.notOwner);
    }
  }
}

function mapLinkError(error: unknown, fallbackName: string): ToolError {
  if (error instanceof ToolError) return error;
  if (error instanceof PcLinkError) {
    if (error.kind === "switch_off") return new ToolError("forbidden", PC_REFUSE.switchOff);
    if (error.kind === "offline") return new ToolError("machine_offline", error.message);
    return new ToolError("machine_offline", error.message || PC_REFUSE.lost);
  }
  return new ToolError("machine_offline", `${fallbackName}: ${PC_REFUSE.lost}`);
}

export async function personalComputerCall(
  hub: Hub,
  caller: LeadCaller,
  call: LeadCall,
): Promise<Record<string, unknown>> {
  // Never allow non-lead callers (worker tasks, memory refresh, direct person calls) for any action.
  if (caller.agent.kind !== "lead") {
    throw new ToolError("forbidden", PC_REFUSE.notLead);
  }
  const bot = caller.projectRef;
  if (!isProject(hub.db.conn, bot, false)) {
    throw new ToolError("forbidden", "Only an active bot can use a personal computer.");
  }

  const parsed = parsePersonalComputerCall(call as Record<string, unknown>);
  const pcLink = personalComputerLinkArea(hub);
  const jobs = personalComputerJobs(hub);
  pruneJobs(hub, jobs);
  const botKey = JSON.stringify([bot.machineId, bot.projectId]);
  const botTitle = store(hub).projectGet(bot)?.title ?? bot.projectId;

  const turnCtx = buildPersonalComputerTurnContext(hub, caller);

  // Reading the outcome of a long command that was validly started in the owner's turn is allowed in a later
  // turn of this same lead (e.g. an order/background follow-up), unless another person, another bot, or a relay
  // is in the turn, the switch was turned off, or the owner left the workspace. Starting anything new or touching
  // other files always requires the owner's own direct turn below.
  if (parsed.action === "result") {
    const job = jobs.get(parsed.handle);
    if (!job || job.botKey !== botKey) {
      throw new ToolError("not_found", PC_REFUSE.handleNotFound);
    }
    const allowed = canReadPersonalComputerResult(turnCtx, job.ownerPersonId);
    if (!allowed.ok) {
      throw new ToolError("forbidden", allowed.message);
    }
    if (job.switchOff) {
      jobs.delete(parsed.handle);
      throw new ToolError("forbidden", PC_REFUSE.switchOff);
    }
    // Re-verify the computer is still turned on, connected (app hasn't quit), and owner still in workspace before returning buffered output.
    recheckBeforeDelivery(hub, caller, job.ownerPersonId, job.computerId, false);
    if (!pcLink.isOnline(job.computerId)) {
      throw new ToolError("machine_offline", PC_REFUSE.offline(job.computerName));
    }
    if (job.stoppedByPerson) {
      return {
        handle: parsed.handle,
        computerId: job.computerId,
        computerName: job.computerName,
        running: false,
        stoppedByPerson: true,
        notice: PC_REFUSE.stoppedByPerson,
      };
    }
    if (job.error) {
      throw new ToolError("failed", job.error);
    }
    if (job.running || !job.output) {
      return { handle: parsed.handle, computerId: job.computerId, computerName: job.computerName, running: true };
    }
    return { handle: parsed.handle, computerId: job.computerId, computerName: job.computerName, running: false, ...job.output };
  }

  // Check #1 (at receipt): every other action requires a lead turn directly answering the owner.
  const turn = resolvePersonalComputerTurnOwner(turnCtx);
  if (!turn.ok) throw ownTurn(hub, caller.projectRef, caller.threadId) ?? new ToolError("forbidden", turn.message);
  const ownerPersonId = turn.personId;

  if (parsed.action === "list") {
    const owned = listEnabledForPerson(hub.db.conn, ownerPersonId);
    const [off] = listSwitchedOff(hub.db.conn, ownerPersonId);
    return {
      mineToUseNow: true,
      ownerPersonId,
      computers: owned.map((c) => toWireComputer(c, pcLink.liveState(c.computerId))),
      ...(owned.length === 0 && off !== undefined ? { notice: PC_REFUSE.switchedOff(off) } : {}),
    };
  }

  if (parsed.action === "stop") {
    if (parsed.handle !== undefined) {
      const job = jobs.get(parsed.handle);
      if (!job || job.ownerPersonId !== ownerPersonId || job.botKey !== botKey) {
        throw new ToolError("not_found", PC_REFUSE.handleNotFound);
      }
      recheckBeforeStart(hub, caller, ownerPersonId, job.computerId);
      const stopped = await pcLink.stopWork(job.computerId, parsed.handle, false);
      chat(hub).activity(bot, pcActivity(job.computerName, pcActionSummary("stop", parsed.handle.slice(0, 8)), stopped ? "stopped" : "already ended"));
      return { handle: parsed.handle, computerId: job.computerId, stopped };
    }
    const allEnabled = listAllEnabled(hub.db.conn).map((c) => ({
      computerId: c.computerId,
      personId: c.personId,
      name: c.name,
      platform: c.platform,
      online: pcLink.isOnline(c.computerId),
    }));
    const selected = selectPersonalComputer(ownerPersonId, parsed.computer, allEnabled, { switchedOff: listSwitchedOff(hub.db.conn, ownerPersonId) });
    if (!selected.ok) {
      throw new ToolError(selected.code, selected.message);
    }
    const target = selected.computer;
    recheckBeforeStart(hub, caller, ownerPersonId, target.computerId);
    const stopped = await pcLink.stopWork(target.computerId, undefined, false);
    chat(hub).activity(bot, pcActivity(target.name, pcActionSummary("stop", ""), stopped ? "stopped" : "idle"));
    return { computerId: target.computerId, stopped };
  }

  // Select target computer from all enabled workspace computers (enforcing owner-only + distinguishing teammate's computer).
  const allEnabled = listAllEnabled(hub.db.conn).map((c) => ({
    computerId: c.computerId,
    personId: c.personId,
    name: c.name,
    platform: c.platform,
    online: pcLink.isOnline(c.computerId),
  }));
  const selected = selectPersonalComputer(ownerPersonId, parsed.computer, allEnabled, { switchedOff: listSwitchedOff(hub.db.conn, ownerPersonId) });
  if (!selected.ok) {
    throw new ToolError(selected.code, selected.message);
  }
  const target = selected.computer;

  // Check #2 (right before starting execution): switch still on, owner still in workspace, turn still theirs, online.
  recheckBeforeStart(hub, caller, ownerPersonId, target.computerId);

  const summary = mask.text(pcActionSummary(parsed.action, callSummaryDetail(parsed)));
  const logActivity = (status: string) => {
    chat(hub).activity(bot, pcActivity(target.name, summary, mask.text(status)));
  };

  if (
    parsed.action === "screenshot" ||
    parsed.action === "screen_tree" ||
    parsed.action === "screen_act" ||
    parsed.action === "screen_input"
  ) {
    if (target.platform !== "macos") {
      throw new ToolError("invalid", PC_REFUSE.macOnlyScreen);
    }
    const runId = crypto.randomUUID();
    const id = crypto.randomUUID();
    recheckBeforeStart(hub, caller, ownerPersonId, target.computerId);
    logActivity("started");
    let replyReceived = false;
    let loggedEnd = false;
    try {
      let frame:
        | Extract<Parameters<typeof pcLink.request>[1], { t: "pc_screenshot" }>
        | Extract<Parameters<typeof pcLink.request>[1], { t: "pc_screen_tree" }>
        | Extract<Parameters<typeof pcLink.request>[1], { t: "pc_screen_act" }>
        | Extract<Parameters<typeof pcLink.request>[1], { t: "pc_screen_input" }>;
      switch (parsed.action) {
        case "screenshot":
          frame = {
            t: "pc_screenshot",
            id,
            runId,
            botTitle,
            ...(parsed.app !== undefined ? { app: parsed.app } : {}),
            ...(parsed.windowTitle !== undefined ? { windowTitle: parsed.windowTitle } : {}),
            ...(parsed.maxWidth !== undefined ? { maxWidth: parsed.maxWidth } : {}),
          };
          break;
        case "screen_tree":
          frame = {
            t: "pc_screen_tree",
            id,
            runId,
            botTitle,
            ...(parsed.app !== undefined ? { app: parsed.app } : {}),
            ...(parsed.windowTitle !== undefined ? { windowTitle: parsed.windowTitle } : {}),
            ...(parsed.root !== undefined ? { root: parsed.root } : {}),
            ...(parsed.interactiveOnly !== undefined ? { interactiveOnly: parsed.interactiveOnly } : {}),
            ...(parsed.maxDepth !== undefined ? { maxDepth: parsed.maxDepth } : {}),
            ...(parsed.maxNodes !== undefined ? { maxNodes: parsed.maxNodes } : {}),
          };
          break;
        case "screen_act":
          frame = {
            t: "pc_screen_act",
            id,
            runId,
            botTitle,
            ref: parsed.ref,
            act: parsed.act,
            ...(parsed.text !== undefined ? { text: parsed.text } : {}),
            ...(parsed.replace !== undefined ? { replace: parsed.replace } : {}),
            ...(parsed.option !== undefined ? { option: parsed.option } : {}),
            ...(parsed.direction !== undefined ? { direction: parsed.direction } : {}),
            ...(parsed.amount !== undefined ? { amount: parsed.amount } : {}),
          };
          break;
        case "screen_input":
          frame = {
            t: "pc_screen_input",
            id,
            runId,
            botTitle,
            inputKind: parsed.inputKind,
            ...(parsed.app !== undefined ? { app: parsed.app } : {}),
            ...(parsed.windowTitle !== undefined ? { windowTitle: parsed.windowTitle } : {}),
            ...(parsed.x !== undefined ? { x: parsed.x } : {}),
            ...(parsed.y !== undefined ? { y: parsed.y } : {}),
            ...(parsed.toX !== undefined ? { toX: parsed.toX } : {}),
            ...(parsed.toY !== undefined ? { toY: parsed.toY } : {}),
            ...(parsed.button !== undefined ? { button: parsed.button } : {}),
            ...(parsed.deltaX !== undefined ? { deltaX: parsed.deltaX } : {}),
            ...(parsed.deltaY !== undefined ? { deltaY: parsed.deltaY } : {}),
            ...(parsed.key !== undefined ? { key: parsed.key } : {}),
            ...(parsed.text !== undefined ? { text: parsed.text } : {}),
          };
          break;
      }

      const reply = await pcLink.request(target.computerId, frame, SCREEN_RPC_TIMEOUT_MS);
      const expectedTag =
        parsed.action === "screenshot"
          ? "pc_screenshot_result"
          : parsed.action === "screen_tree"
            ? "pc_screen_tree_result"
            : parsed.action === "screen_act"
              ? "pc_screen_act_result"
              : "pc_screen_input_result";
      if (reply.t !== expectedTag) throw new PcLinkError("lost", PC_REFUSE.lost);
      replyReceived = true;

      // Check #3: never deliver a late screenshot/tree/action result after switch-off, owner removal, or turn change.
      recheckBeforeDelivery(hub, caller, ownerPersonId, target.computerId, true);

      if (reply.stoppedByPerson) {
        logActivity("stopped by person");
        loggedEnd = true;
        return {
          computerId: target.computerId,
          computerName: target.name,
          platform: target.platform,
          stoppedByPerson: true,
          notice: PC_REFUSE.stoppedByPerson,
        };
      }
      if (reply.stoppedByLead) {
        logActivity("stopped by lead");
        loggedEnd = true;
        return {
          computerId: target.computerId,
          computerName: target.name,
          platform: target.platform,
          stoppedByLead: true,
          notice: PC_REFUSE.stoppedByLead,
        };
      }
      if (reply.error) {
        if (reply.missingPermissions && reply.missingPermissions.length > 0) {
          logActivity("permission needed");
          loggedEnd = true;
          throw new ToolError("failed", reply.error);
        }
        if (reply.error === PC_REFUSE.screenLocked || reply.error === PC_REFUSE.secureField) {
          logActivity(reply.error === PC_REFUSE.screenLocked ? "screen locked" : "secure field left alone");
          loggedEnd = true;
          throw new ToolError("forbidden", reply.error);
        }
        const sensitiveWrite = pcScreenWriteSensitiveValue(parsed);
        if (sensitiveWrite !== undefined) {
          const scrubbed = mask.text(pcScrubSensitiveError(reply.error, sensitiveWrite));
          logActivity("failed");
          loggedEnd = true;
          throw new ToolError("failed", scrubbed);
        }
        const errText = mask.text(reply.error);
        logActivity(`failed: ${errText}`);
        loggedEnd = true;
        throw new ToolError("failed", errText);
      }

      if (reply.t === "pc_screenshot_result") {
        logActivity(
          reply.width !== undefined && reply.height !== undefined ? `${reply.width}x${reply.height}` : "captured",
        );
        loggedEnd = true;
        return {
          computerId: target.computerId,
          computerName: target.name,
          platform: target.platform,
          ...(reply.jpegB64 !== undefined ? { jpegB64: reply.jpegB64 } : {}),
          ...(reply.width !== undefined ? { width: reply.width } : {}),
          ...(reply.height !== undefined ? { height: reply.height } : {}),
          ...(reply.imageWidth !== undefined ? { imageWidth: reply.imageWidth } : {}),
          ...(reply.imageHeight !== undefined ? { imageHeight: reply.imageHeight } : {}),
          ...(reply.app !== undefined ? { app: reply.app } : {}),
          ...(reply.bundleId !== undefined ? { bundleId: reply.bundleId } : {}),
          ...(reply.windowTitle !== undefined ? { windowTitle: mask.text(reply.windowTitle) } : {}),
          ...(reply.windowBounds !== undefined ? { windowBounds: reply.windowBounds } : {}),
          coordinateSpace: reply.coordinateSpace ?? "logical_points",
        };
      }

      if (reply.t === "pc_screen_tree_result") {
        logActivity(
          reply.snapshotId
            ? `${reply.app ?? "app"} (${reply.nodeCount ?? 0} nodes)`
            : `${reply.apps?.length ?? 0} apps`,
        );
        loggedEnd = true;
        return {
          computerId: target.computerId,
          computerName: target.name,
          platform: target.platform,
          ...(reply.snapshotId !== undefined ? { snapshotId: reply.snapshotId } : {}),
          ...(reply.app !== undefined ? { app: reply.app } : {}),
          ...(reply.bundleId !== undefined ? { bundleId: reply.bundleId } : {}),
          ...(reply.pid !== undefined ? { pid: reply.pid } : {}),
          ...(reply.windowTitle !== undefined ? { windowTitle: mask.text(reply.windowTitle) } : {}),
          ...(reply.nodeCount !== undefined ? { nodeCount: reply.nodeCount } : {}),
          ...(reply.truncated !== undefined ? { truncated: reply.truncated } : {}),
          ...(reply.tree !== undefined ? { tree: maskJsonValue(reply.tree) } : {}),
          ...(reply.apps !== undefined ? { apps: maskJsonValue(reply.apps) } : {}),
        };
      }

      if (parsed.action === "screen_act" && reply.t === "pc_screen_act_result") {
        logActivity(reply.background === true ? `${parsed.act} (background)` : parsed.act);
        loggedEnd = true;
        return {
          computerId: target.computerId,
          computerName: target.name,
          platform: target.platform,
          ok: true,
          ref: reply.ref ?? parsed.ref,
          act: reply.act ?? parsed.act,
          ...(reply.action !== undefined ? { action: reply.action } : {}),
          ...(reply.role !== undefined ? { role: reply.role } : {}),
          ...(reply.label !== undefined ? { label: mask.text(reply.label) } : {}),
          ...(reply.app !== undefined ? { app: reply.app } : {}),
          ...(reply.background !== undefined ? { background: reply.background } : {}),
          ...(reply.option !== undefined ? { option: mask.text(reply.option) } : {}),
        };
      }

      if (parsed.action === "screen_input" && reply.t === "pc_screen_input_result") {
        logActivity(reply.held === true ? `${parsed.inputKind} (held)` : parsed.inputKind);
        loggedEnd = true;
        return {
          computerId: target.computerId,
          computerName: target.name,
          platform: target.platform,
          ok: true,
          inputKind: reply.inputKind ?? parsed.inputKind,
          ...(reply.held === true ? { held: true } : {}),
        };
      }

      throw new ToolError("failed", `Unexpected response from ${target.name}.`);
    } catch (error) {
      const mapped = mapLinkError(error, target.name);
      if (!loggedEnd) {
        if (mapped.code === "forbidden" && mapped.message === PC_REFUSE.switchOff) {
          logActivity(replyReceived ? "finished, output withheld (switch off)" : "stopped (switch off)");
        } else if (mapped.code === "forbidden") {
          logActivity(replyReceived ? "finished, output withheld" : "refused");
        } else {
          logActivity("result lost");
        }
      }
      throw mapped;
    }
  }

  if (parsed.action === "run") {
    const runId = crypto.randomUUID();
    const execute = async (job?: BgJob): Promise<Record<string, unknown>> => {
      // Re-check immediately before dispatching the frame.
      recheckBeforeStart(hub, caller, ownerPersonId, target.computerId);
      logActivity("started");
      let replyReceived = false;
      let loggedEnd = false;
      try {
        const reply = await pcLink.request(
          target.computerId,
          {
            t: "pc_run",
            id: crypto.randomUUID(),
            runId,
            botTitle,
            command: parsed.command,
            ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
            timeoutSec: parsed.timeoutSec,
          },
          parsed.timeoutSec * 1000 + EXTRA_RPC_GRACE_MS,
        );
        if (reply.t !== "pc_run_result") {
          throw new PcLinkError("lost", PC_REFUSE.lost);
        }
        replyReceived = true;
        // Check #3: drop late results if switched off, owner removed, or (for foreground calls) another person joined the turn.
        if (job?.switchOff) {
          logActivity("stopped (switch off)");
          loggedEnd = true;
          throw new ToolError("forbidden", PC_REFUSE.switchOff);
        }
        recheckBeforeDelivery(hub, caller, ownerPersonId, target.computerId, !job);
        if (reply.stoppedByPerson || job?.stoppedByPerson) {
          logActivity("stopped by person");
          loggedEnd = true;
          if (job) {
            job.stoppedByPerson = true;
            job.output = undefined;
          }
          return {
            computerId: target.computerId,
            computerName: target.name,
            platform: target.platform,
            stoppedByPerson: true,
            notice: PC_REFUSE.stoppedByPerson,
          };
        }
        const masked = {
          stdout: mask.text(reply.stdout),
          stderr: mask.text(reply.stderr),
          exitCode: reply.exitCode,
          timedOut: reply.timedOut,
          truncated: reply.truncated,
          ...(reply.error !== undefined ? { error: mask.text(reply.error) } : {}),
        };
        const output = pcCommandOutput(masked, parsed.timeoutSec);
        logActivity(pcCommandStatus(masked));
        loggedEnd = true;
        if (job) job.output = output;
        return {
          computerId: target.computerId,
          computerName: target.name,
          platform: target.platform,
          ...output,
        };
      } catch (error) {
        if (job?.switchOff) {
          if (!loggedEnd) logActivity("stopped (switch off)");
          throw new ToolError("forbidden", PC_REFUSE.switchOff);
        }
        if (job?.stoppedByPerson) {
          if (!loggedEnd) logActivity("stopped by person");
          return {
            computerId: target.computerId,
            computerName: target.name,
            platform: target.platform,
            stoppedByPerson: true,
            notice: PC_REFUSE.stoppedByPerson,
          };
        }
        const mapped = mapLinkError(error, target.name);
        if (!loggedEnd) {
          if (mapped.code === "forbidden" && mapped.message === PC_REFUSE.switchOff) {
            logActivity(replyReceived ? "finished, output withheld (switch off)" : "stopped (switch off)");
          } else if (mapped.code === "forbidden") {
            logActivity(replyReceived ? "finished, output withheld" : "refused");
          } else {
            logActivity("result lost");
          }
        }
        throw mapped;
      }
    };

    if (!parsed.background) {
      return execute();
    }
    if (jobs.size >= MAX_BG_JOBS) {
      throw new ToolError("failed", "The workspace's background command list is full. Try again when older results expire.");
    }
    const job: BgJob = {
      ownerPersonId,
      bot,
      botKey,
      computerId: target.computerId,
      computerName: target.name,
      summary,
      expires: Infinity,
      running: true,
    };
    jobs.set(runId, job);
    void execute(job)
      .catch((error) => {
        if (!job.switchOff && !job.stoppedByPerson) {
          job.error = error instanceof ToolError ? error.message : "Could not run the background command.";
        }
      })
      .finally(() => {
        job.running = false;
        job.expires = hub.clock.now() + PC_RESULT_KEEP_MS;
      });
    return { handle: runId, running: true, computerId: target.computerId, computerName: target.name, platform: target.platform };
  }

  if (parsed.action === "read_file") {
    logActivity("started");
    let replyReceived = false;
    let loggedEnd = false;
    try {
      const reply = await pcLink.request(
        target.computerId,
        {
          t: "pc_read_file",
          id: crypto.randomUUID(),
          botTitle,
          path: parsed.path,
          ...(parsed.offset !== undefined ? { offset: parsed.offset } : {}),
          ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        },
        FILE_RPC_TIMEOUT_MS,
      );
      if (reply.t !== "pc_read_file_result") throw new PcLinkError("lost", PC_REFUSE.lost);
      replyReceived = true;
      recheckBeforeDelivery(hub, caller, ownerPersonId, target.computerId, true);
      if (reply.error) {
        const errText = mask.text(reply.error);
        logActivity(`failed: ${errText}`);
        loggedEnd = true;
        throw new ToolError("failed", errText);
      }
      if (reply.binary) {
        logActivity("binary file");
        loggedEnd = true;
        return {
          computerId: target.computerId,
          computerName: target.name,
          path: parsed.path,
          binary: true,
          totalBytes: reply.totalBytes ?? 0,
          notice: "This file is binary. Use action fetch_file to copy it into your local folder instead.",
        };
      }
      const formatted = pcFileReadOutput({
        content: mask.text(reply.content ?? ""),
        bytesRead: reply.bytesRead ?? 0,
        totalBytes: reply.totalBytes ?? 0,
        truncated: reply.truncated === true,
        ...(reply.nextOffset !== undefined ? { nextOffset: reply.nextOffset } : {}),
      });
      logActivity(reply.truncated ? `read ${reply.bytesRead ?? 0} of ${reply.totalBytes ?? 0} bytes` : `read ${reply.bytesRead ?? 0} bytes`);
      loggedEnd = true;
      return { computerId: target.computerId, computerName: target.name, path: parsed.path, ...formatted };
    } catch (error) {
      const mapped = mapLinkError(error, target.name);
      if (!loggedEnd) {
        if (mapped.code === "forbidden" && mapped.message === PC_REFUSE.switchOff) {
          logActivity(replyReceived ? "finished, output withheld (switch off)" : "stopped (switch off)");
        } else if (mapped.code === "forbidden") {
          logActivity(replyReceived ? "finished, output withheld" : "refused");
        } else {
          logActivity("failed");
        }
      }
      throw mapped;
    }
  }

  if (parsed.action === "write_file") {
    logActivity("started");
    let replyReceived = false;
    let loggedEnd = false;
    try {
      const reply = await pcLink.request(
        target.computerId,
        {
          t: "pc_write_file",
          id: crypto.randomUUID(),
          botTitle,
          path: parsed.path,
          content: parsed.content,
          ...(parsed.append ? { append: true } : {}),
        },
        FILE_RPC_TIMEOUT_MS,
      );
      if (reply.t !== "pc_write_file_result") throw new PcLinkError("lost", PC_REFUSE.lost);
      replyReceived = true;
      recheckBeforeDelivery(hub, caller, ownerPersonId, target.computerId, true);
      if (reply.error) {
        const errText = mask.text(reply.error);
        logActivity(`failed: ${errText}`);
        loggedEnd = true;
        throw new ToolError("failed", errText);
      }
      logActivity(`wrote ${reply.bytesWritten ?? 0} bytes`);
      loggedEnd = true;
      return {
        computerId: target.computerId,
        computerName: target.name,
        path: reply.path ?? parsed.path,
        bytesWritten: reply.bytesWritten ?? 0,
      };
    } catch (error) {
      const mapped = mapLinkError(error, target.name);
      if (!loggedEnd) {
        if (mapped.code === "forbidden" && mapped.message === PC_REFUSE.switchOff) {
          logActivity(replyReceived ? "finished, output withheld (switch off)" : "stopped (switch off)");
        } else if (mapped.code === "forbidden") {
          logActivity(replyReceived ? "finished, output withheld" : "refused");
        } else {
          logActivity("failed");
        }
      }
      throw mapped;
    }
  }

  // fetch_file (chunked transfer into the lead's local folder via agent-mcp).
  // Record every fetch call with its offset (appended after path clipping so long paths never hide the offset).
  const fetchSummary = mask.text(
    `${pcActionSummary("fetch_file", parsed.path)} (offset ${parsed.offset})`,
  );
  const logFetchActivity = (status: string) => {
    chat(hub).activity(bot, pcActivity(target.name, fetchSummary, mask.text(status)));
  };
  logFetchActivity("started");
  let fetchReplyReceived = false;
  let loggedFetchEnd = false;
  try {
    const reply = await pcLink.request(
      target.computerId,
      {
        t: "pc_fetch_file",
        id: crypto.randomUUID(),
        botTitle,
        botKey,
        ...(parsed.transferId !== undefined ? { transferId: parsed.transferId } : {}),
        path: parsed.path,
        offset: parsed.offset,
        length: parsed.length,
      },
      FILE_RPC_TIMEOUT_MS,
    );
    if (reply.t !== "pc_fetch_file_result") throw new PcLinkError("lost", PC_REFUSE.lost);
    fetchReplyReceived = true;
    recheckBeforeDelivery(hub, caller, ownerPersonId, target.computerId, true);
    if (reply.stoppedByPerson) {
      const errText = mask.text(reply.error ?? PC_REFUSE.stoppedByPerson);
      logFetchActivity("stopped by person");
      loggedFetchEnd = true;
      throw new ToolError("failed", errText);
    }
    if (reply.stoppedByLead) {
      const errText = mask.text(reply.error ?? PC_REFUSE.stoppedByLead);
      logFetchActivity("stopped by lead");
      loggedFetchEnd = true;
      throw new ToolError("failed", errText);
    }
    if (reply.error) {
      const errText = mask.text(reply.error);
      logFetchActivity(`failed: ${errText}`);
      loggedFetchEnd = true;
      throw new ToolError("failed", errText);
    }
    const bytes = reply.bytes ?? 0;
    const chunkLen = reply.dataB64 ? Buffer.from(reply.dataB64, "base64").length : 0;
    logFetchActivity(`fetched ${chunkLen} bytes at offset ${parsed.offset} (of ${bytes})`);
    loggedFetchEnd = true;
    return {
      computerId: target.computerId,
      computerName: target.name,
      name: reply.name ?? parsed.path.split("/").pop() ?? "file",
      bytes,
      offset: reply.offset ?? parsed.offset,
      dataB64: reply.dataB64 ?? "",
      ...(reply.sha256 ? { sha256: reply.sha256 } : {}),
    };
  } catch (error) {
    const mapped = mapLinkError(error, target.name);
    if (!loggedFetchEnd) {
      if (mapped.code === "forbidden" && mapped.message === PC_REFUSE.switchOff) {
        logFetchActivity(fetchReplyReceived ? "finished, output withheld (switch off)" : "stopped (switch off)");
      } else if (mapped.code === "forbidden") {
        logFetchActivity(fetchReplyReceived ? "finished, output withheld" : "refused");
      } else {
        logFetchActivity("failed");
      }
    }
    throw mapped;
  }
}
