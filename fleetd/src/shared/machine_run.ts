import { ToolError } from "./errors.ts";
import type { MachineResult, MachineRun } from "./node_link.ts";

export const MACHINE_OUTPUT_BYTES = 16 * 1024;
export const MACHINE_MAX_SEC = 1800;
const FOREGROUND_SEC = 20;

type Request = { machine: string; handle: string } | { machine: string; background: boolean; run: Omit<MachineRun, "id"> };

export function parseMachineRun(call: Record<string, unknown>): Request {
  const { machine, command, cwd, handle, background } = call;
  if (typeof machine !== "string" || !/^[a-z0-9-]{1,32}$/.test(machine)) throw new ToolError("invalid", "Give the machine ID.");
  if (handle !== undefined) {
    if (typeof handle !== "string" || !handle || command !== undefined || cwd !== undefined || background !== undefined || call.timeoutSec !== undefined) {
      throw new ToolError("invalid", "To read a background command, give only machine and handle.");
    }
    return { machine, handle };
  }
  if (typeof command === "string" && command.length > 400) {
    throw new ToolError("invalid", "Commands are limited to 400 characters. Split longer work into steps.");
  }
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
    throw new ToolError("invalid", "Give a command of at most 400 characters, or a background handle.");
  }
  if (cwd !== undefined && (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0"))) {
    throw new ToolError("invalid", "cwd must be an absolute path on the machine.");
  }
  if (background !== undefined && typeof background !== "boolean") throw new ToolError("invalid", "background must be true or false.");
  const max = background ? MACHINE_MAX_SEC : FOREGROUND_SEC;
  const timeoutSec = call.timeoutSec ?? max;
  if (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > max) {
    throw new ToolError("invalid", `timeoutSec must be between 1 and ${max}.${background ? "" : " Use background: true for longer commands."}`);
  }
  return { machine, background: background === true, run: { command, ...(cwd === undefined ? {} : { cwd }), timeoutSec } };
}

type Access = { member: boolean; runner: boolean; allowed: boolean; reason?: string; online: boolean; capable: boolean };

export function checkMachineRun(machine: string, access: Access): void {
  if (!access.member) throw new ToolError("not_found", `${machine} is not a machine in this workspace. For a quick lookup, use your own shell.`);
  if (access.runner) throw new ToolError("forbidden", `${machine} is fleetd's computers, not a machine of the team's. For a quick lookup, use your own shell.`);
  if (!access.allowed) throw new ToolError("forbidden", `This bot may not use ${machine}: ${access.reason ?? "check machine roles and access for this bot's members"}.`);
  if (!access.online) throw new ToolError("machine_offline", `${machine} is offline. Reconnect it before running a command.`);
  if (!access.capable) throw new ToolError("invalid", `Update fleetd on ${machine} to run lead commands.`);
}

export const machineActivity = (machine: string, command: string, status: string) => ({
  kind: "lead" as const, label: `Command on ${machine} · ${status}`, detail: command,
});

export const machineStatus = (reply: MachineResult) =>
  reply.error ? "failed" : reply.timedOut ? "timed out" : reply.exitCode === null ? "stopped" : `exit ${reply.exitCode}`;

export function machineOutput(reply: MachineResult, timeoutSec: number) {
  const { stdout, stderr, exitCode, timedOut, truncated, error } = reply;
  const notice = [error, timedOut && `Timed out after ${timeoutSec} s.`, truncated && "Output truncated to the first 16 KiB per stream."].filter(Boolean).join(" ");
  return {
    stdout: stdout.replaceAll("\0", "�"), stderr: stderr.replaceAll("\0", "�"), exitCode, timedOut, truncated,
    ...(notice ? { notice: notice.replaceAll("\0", "�") } : {}),
  };
}
