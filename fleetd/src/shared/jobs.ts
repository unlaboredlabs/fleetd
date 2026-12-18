import { createHash } from "node:crypto";
import bench from "../node/jobs/bench.py" with { type: "text" };
import connected from "../node/jobs/bench_connected.py" with { type: "text" };
import journal from "../node/jobs/bench_journal.py" with { type: "text" };
import grader from "../node/jobs/grader.py" with { type: "text" };
import runner from "../node/jobs/run.py" with { type: "text" };
import type { JobAck, JobRecord, JobRunInput } from "./contracts.ts";
import { ToolError } from "./errors.ts";
import { SEAL_OVERHEAD } from "./sealed_box_core.ts";

export type { JobAck, JobRecord, JobReceipts } from "./contracts.ts";
export type JobInput = Omit<JobRunInput, "projectRef">;
export type JobResult = Pick<JobRecord, "exitCode" | "outputTail" | "ack"> & { state: "succeeded" | "failed" | "timed_out" };
export const JOB_RUNNER = runner;
export const OFFLINE_GRADER_VERSION = 8;
export const CONNECTED_BENCH_VERSION = 1;
export const BENCH_JOB_RUNNER = `${journal}\n${grader}\n${connected}\n${bench}\n${runner}`;
export const MAX_INPUT_BYTES = 16 << 20;
export const MAX_SECRET_BYTES = 1 << 20;
export const MAX_TIMEOUT_SEC = 86400;

function invalid(message: string): never {
  throw new ToolError("invalid", message);
}

export function validateAttemptRef(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) invalid("Give an attemptRef of 1–128 ASCII letters, digits, _ or -.");
  return value;
}

export function decodeJobAck(value: unknown): JobAck | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const ack: JobAck = {};
  for (const [key, field] of Object.entries(value)) {
    switch (key) {
      case "setupSha256":
        if (typeof field !== "string" || !/^[0-9a-f]{64}$/.test(field)) return;
        break;
      case "setupOutcome":
        if (!["succeeded", "failed", "timed_out"].includes(field)) return;
        break;
      case "stopCause":
        if (!["exit", "timeout", "cancel", "lost"].includes(field)) return;
        break;
      case "commandExitCode":
        if (!Number.isInteger(field) || field < -127 || field > 255) return;
        break;
      case "processesGone":
        if (typeof field !== "boolean") return;
        break;
      case "commandStartedAt": case "commandExitedAt": case "finalAt": case "lastContactAt":
        if (typeof field !== "string" || !Number.isFinite(Date.parse(field)) || new Date(field).toISOString() !== field) return;
        break;
      default: continue;
    }
    Object.assign(ack, { [key]: field });
  }
  if ((ack.commandExitedAt === undefined) !== (ack.commandExitCode === undefined) || (ack.commandExitedAt && !ack.commandStartedAt)) return;
  return Object.keys(ack).length ? ack : undefined;
}

function data(encoded: unknown, limit: number): Buffer {
  if (typeof encoded !== "string" || encoded.length > 4 * Math.ceil(limit / 3)) invalid("Invalid or oversized job file (16 MiB total inputs, 1 MiB secret).");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > limit || bytes.toString("base64") !== encoded) invalid("Job files must be standard base64 within the size limit.");
  return bytes;
}

export function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function validateJob(input: unknown): JobInput & { timeoutSec: number } {
  if (!input || typeof input !== "object") invalid("Give a job to run.");
  if ("bench" in input || "connected" in input) invalid("Bench jobs require hosted admission.");
  if ("deadlineMs" in input) invalid("Only the job service can set deadlineMs. Give timeoutSec instead.");
  const { attemptRef, size, setup, setupSha256, command, timeoutSec = 7200, files, secretName, sealedSecret, setupSecretName, sealedSetupSecret, runtime } = input as JobInput;
  if (attemptRef !== undefined) validateAttemptRef(attemptRef);
  if (runtime !== undefined && runtime !== "podman") invalid("The only supported job runtime is podman.");
  if (typeof size !== "string" || !/^[1-9]\d{0,3}\/[1-9]\d{0,3}$/.test(size)) invalid("Give the computer size as CPUs/GB, for example 8/16.");
  if (typeof setup !== "string" || setup.includes("\0") || Buffer.byteLength(setup) > 1 << 20) invalid("Give a setup script of at most 1 MiB.");
  if (typeof setupSha256 !== "string" || sha256(setup) !== setupSha256.toLowerCase()) invalid("Setup SHA-256 mismatch; nothing ran.");
  if (typeof command !== "string" || !command.trim() || command.includes("\0") || Buffer.byteLength(command) > 65536) invalid("Give a command of at most 64 KiB.");
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_TIMEOUT_SEC) invalid("timeoutSec must be 1 to 86400 seconds.");
  for (const [name, sealed] of [[secretName, sealedSecret], [setupSecretName, sealedSetupSecret]]) {
    if (name !== undefined && (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(name))) invalid("Give a bot variable name.");
    if (sealed !== undefined && name !== undefined) invalid("Choose either a sealed file or a bot variable, not both.");
    if (sealed !== undefined && data(sealed, MAX_SECRET_BYTES + SEAL_OVERHEAD).length <= SEAL_OVERHEAD) invalid("Give a nonempty secret sealed to the workspace.");
  }
  let remaining = MAX_INPUT_BYTES;
  const names = new Set<string>();
  if (files !== undefined && (!Array.isArray(files) || files.length > 100)) invalid("Give up to 100 input files.");
  const checked = files?.map((file) => {
    if (typeof file?.name !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/.test(file.name) || names.has(file.name)) invalid("Give each input a different, simple filename.");
    names.add(file.name);
    const bytes = data(file.data, remaining);
    remaining -= bytes.length;
    const digest = sha256(bytes);
    if (typeof file.sha256 !== "string" || file.sha256.toLowerCase() !== digest) invalid("Input SHA-256 mismatch; nothing ran.");
    return { name: file.name, data: file.data, sha256: digest };
  });
  return { size, setup, setupSha256: setupSha256.toLowerCase(), command, timeoutSec, files: checked, secretName, sealedSecret, setupSecretName, sealedSetupSecret, ...(runtime && { runtime }), ...(attemptRef && { attemptRef }) };
}
