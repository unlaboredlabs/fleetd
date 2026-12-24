// Lead-call handler for the `personal_computer` tool.
// Enforces dispatch-bound turn ownership at receipt, re-checks before execution starts, and re-checks before returning
// any result so nothing runs or leaks after Stop, switch-off, owner removal, or turn change.
import { Masker } from "../../node/mask.ts";
import { ToolError } from "../../shared/errors.ts";
import {
  parsePersonalComputerCall,
  PC_REFUSE,
  PC_RESULT_KEEP_MS,
  pcActionSummary,
  pcActivity,
  pcCommandOutput,
  pcCommandStatus,
  pcFileReadOutput,
  selectPersonalComputer,
} from "../../shared/personal_computer.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import type { LeadCall, LeadCaller } from "../lead_calls/types.ts";
import { getOn } from "../people/store.ts";
import { isProject } from "../project_lead/bridge.ts";
import { store } from "../store/hub_store.ts";
import { personalComputerTurnOwner } from "./auth.ts";
import { PcLinkError, personalComputerLinkArea } from "./link.ts";
import { getPersonalComputer, listAllEnabled, listEnabledForPerson, toWireComputer } from "./store.ts";

const mask = new Masker();
const MAX_BG_JOBS = 128;
const FILE_RPC_TIMEOUT_MS = 30_000;
const EXTRA_RPC_GRACE_MS = 15_000;

type BgJob = {
  ownerPersonId: string;
  botKey: string;
  computerId: string;
  computerName: string;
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
  expectedOwnerPersonId: string,
  computerId: string,
): void {
  const owner = getOn(hub.db.conn, expectedOwnerPersonId);
  if (!owner || owner.removedAt !== undefined) {
    throw new ToolError("forbidden", PC_REFUSE.removedPerson);
  }
  const stored = getPersonalComputer(hub.db.conn, computerId);
  if (!stored || stored.revokedAt !== undefined) {
    throw new ToolError("forbidden", PC_REFUSE.switchOff);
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
  // Check #1 (at receipt): only a lead answering its owner's turn.
  const turn = personalComputerTurnOwner(hub, caller);
  if (!turn.ok) throw new ToolError("forbidden", turn.message);
  const ownerPersonId = turn.personId;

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

  if (parsed.action === "list") {
    const owned = listEnabledForPerson(hub.db.conn, ownerPersonId);
    return {
      mineToUseNow: true,
      ownerPersonId,
      computers: owned.map((c) => toWireComputer(c, pcLink.liveState(c.computerId))),
    };
  }

  if (parsed.action === "result") {
    const job = jobs.get(parsed.handle);
    if (!job || job.ownerPersonId !== ownerPersonId || job.botKey !== botKey) {
      throw new ToolError("not_found", PC_REFUSE.handleNotFound);
    }
    if (job.switchOff) {
      jobs.delete(parsed.handle);
      throw new ToolError("forbidden", PC_REFUSE.switchOff);
    }
    // Re-verify the computer is still turned on and owner still in workspace before returning buffered output.
    recheckBeforeDelivery(hub, ownerPersonId, job.computerId);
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
    const selected = selectPersonalComputer(ownerPersonId, parsed.computer, allEnabled);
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
  const selected = selectPersonalComputer(ownerPersonId, parsed.computer, allEnabled);
  if (!selected.ok) {
    throw new ToolError(selected.code, selected.message);
  }
  const target = selected.computer;

  // Check #2 (right before starting execution): switch still on, owner still in workspace, turn still theirs, online.
  recheckBeforeStart(hub, caller, ownerPersonId, target.computerId);

  const summary = mask.text(
    pcActionSummary(parsed.action, parsed.action === "run" ? parsed.command : parsed.path),
  );
  const logActivity = (status: string) => {
    chat(hub).activity(bot, pcActivity(target.name, summary, mask.text(status)));
  };

  if (parsed.action === "run") {
    const runId = crypto.randomUUID();
    const execute = async (job?: BgJob): Promise<Record<string, unknown>> => {
      // Re-check immediately before dispatching the frame.
      recheckBeforeStart(hub, caller, ownerPersonId, target.computerId);
      logActivity("started");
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
        // Check #3: drop late results if switched off or owner removed while running.
        if (job?.switchOff) {
          logActivity("stopped (switch off)");
          throw new ToolError("forbidden", PC_REFUSE.switchOff);
        }
        recheckBeforeDelivery(hub, ownerPersonId, target.computerId);
        if (reply.stoppedByPerson || job?.stoppedByPerson) {
          logActivity("stopped by person");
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
        if (job) job.output = output;
        return {
          computerId: target.computerId,
          computerName: target.name,
          platform: target.platform,
          ...output,
        };
      } catch (error) {
        if (job?.switchOff) {
          logActivity("stopped (switch off)");
          throw new ToolError("forbidden", PC_REFUSE.switchOff);
        }
        if (job?.stoppedByPerson) {
          logActivity("stopped by person");
          return {
            computerId: target.computerId,
            computerName: target.name,
            platform: target.platform,
            stoppedByPerson: true,
            notice: PC_REFUSE.stoppedByPerson,
          };
        }
        const mapped = mapLinkError(error, target.name);
        logActivity(mapped.code === "forbidden" ? "stopped (switch off)" : "result lost");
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
      botKey,
      computerId: target.computerId,
      computerName: target.name,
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
      recheckBeforeDelivery(hub, ownerPersonId, target.computerId);
      if (reply.error) {
        const errText = mask.text(reply.error);
        logActivity(`failed: ${errText}`);
        throw new ToolError("failed", errText);
      }
      if (reply.binary) {
        logActivity("binary file");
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
      return { computerId: target.computerId, computerName: target.name, path: parsed.path, ...formatted };
    } catch (error) {
      const mapped = mapLinkError(error, target.name);
      if (!(error instanceof ToolError)) logActivity("failed");
      throw mapped;
    }
  }

  if (parsed.action === "write_file") {
    logActivity("started");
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
      recheckBeforeDelivery(hub, ownerPersonId, target.computerId);
      if (reply.error) {
        const errText = mask.text(reply.error);
        logActivity(`failed: ${errText}`);
        throw new ToolError("failed", errText);
      }
      logActivity(`wrote ${reply.bytesWritten ?? 0} bytes`);
      return {
        computerId: target.computerId,
        computerName: target.name,
        path: reply.path ?? parsed.path,
        bytesWritten: reply.bytesWritten ?? 0,
      };
    } catch (error) {
      const mapped = mapLinkError(error, target.name);
      if (!(error instanceof ToolError)) logActivity("failed");
      throw mapped;
    }
  }

  // fetch_file (chunked transfer into the lead's local folder via agent-mcp)
  if (parsed.offset === 0) logActivity("started");
  try {
    const reply = await pcLink.request(
      target.computerId,
      {
        t: "pc_fetch_file",
        id: crypto.randomUUID(),
        botTitle,
        path: parsed.path,
        offset: parsed.offset,
        length: parsed.length,
      },
      FILE_RPC_TIMEOUT_MS,
    );
    if (reply.t !== "pc_fetch_file_result") throw new PcLinkError("lost", PC_REFUSE.lost);
    recheckBeforeDelivery(hub, ownerPersonId, target.computerId);
    if (reply.error) {
      const errText = mask.text(reply.error);
      logActivity(`failed: ${errText}`);
      throw new ToolError("failed", errText);
    }
    const bytes = reply.bytes ?? 0;
    const chunkLen = reply.dataB64 ? Buffer.from(reply.dataB64, "base64").length : 0;
    if (parsed.offset + chunkLen >= bytes) {
      logActivity(`fetched ${bytes} bytes`);
    }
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
    if (!(error instanceof ToolError)) logActivity("failed");
    throw mapped;
  }
}
