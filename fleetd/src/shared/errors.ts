import type { ErrorCode, ErrorReason } from "./contracts.ts";

/** Something fleetd doesn't do yet. Its message names the module that would. */
export class NotImplemented extends Error {
  constructor(readonly module: string) {
    super(`fleetd doesn't do this yet: ${module}`);
    this.name = "NotImplemented";
  }
}

/** A tool failure in the contracts' McpToolError shape, `{ code, message, fix?, reason? }`. */
export class ToolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly fix?: string,
    readonly reason?: ErrorReason,
    /** What a person does next where `fix` is worded for an agent; sent as `fix` to a person's device. */
    readonly personFix?: string,
  ) {
    super(message);
    this.name = "ToolError";
  }

  /** The error as a person's device gets it: `personFix` in place of `fix` where there is one. */
  forPerson(): ToolError {
    return this.personFix === undefined ? this : new ToolError(this.code, this.message, this.personFix, this.reason);
  }

  toJSON(): { code: ErrorCode; message: string; fix?: string; reason?: ErrorReason } {
    return {
      code: this.code,
      message: this.message,
      ...(this.fix === undefined ? {} : { fix: this.fix }),
      ...(this.reason === undefined ? {} : { reason: this.reason }),
    };
  }
}

/** Whether SQLite refused a write because the disk is full: the same write goes through once there is room. */
export const diskFull = (error: unknown): boolean => String((error as { code?: unknown } | undefined)?.code ?? "").startsWith("SQLITE_FULL");

/** The same of an error that crossed the node's link, or was worded again on its way: only its words are left. */
export const saysDiskFull = (error: unknown): boolean =>
  diskFull(error) || /database or disk is full|\bENOSPC\b/i.test(String((error as { message?: unknown } | undefined)?.message ?? ""));

/** Whether SQLite refused a write that goes through later: there is no room now, or another process holds the database. */
export const refusedForNow = (error: unknown): boolean =>
  diskFull(error) || String((error as { code?: unknown } | undefined)?.code ?? "").startsWith("SQLITE_BUSY");

/** Store failures and crashes: logged, and answered with this. A full disk or a damaged database (`cause`, as SQLite
 * names it), which no retry gets past, says so. */
export const internalError = (cause?: unknown) => {
  const code = String((cause as { code?: unknown } | undefined)?.code ?? "");
  if (diskFull(cause)) {
    return new ToolError(
      "failed",
      "The workspace's disk is full, so it can't save anything.",
      "Free space on the workspace's machine; it carries on by itself once there is room (fleetd doctor shows how much is free).",
    );
  }
  if (code.startsWith("SQLITE_CORRUPT") || code.startsWith("SQLITE_NOTADB")) {
    return new ToolError("failed", "The workspace's database is damaged.", "Run fleetd doctor on the workspace's machine: it says how to restore its newest copy.");
  }
  return new ToolError("failed", "The workspace failed to answer that request.", "Retry; if it keeps failing, check the workspace log.");
};
