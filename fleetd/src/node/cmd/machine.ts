import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MACHINE_MAX_SEC, MACHINE_OUTPUT_BYTES } from "../../shared/machine_run.ts";
import type { MachineResult, MachineRun } from "../../shared/node_link.ts";
import { homeVars } from "../agent_home.ts";
import { Masker } from "../mask.ts";
import { fence } from "../runner/host/fence.ts";

const environment = (home: string) => ({
  ...homeVars(home), TMPDIR: home, PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8",
});

export function shell([cwd, command]: string[]): number {
  if (!cwd || !command) return 2;
  process.chdir(cwd);
  fence();
  const proc = process as unknown as { execve(path: string, args: string[], env: Record<string, string>): never };
  return proc.execve("/bin/sh", ["/bin/sh", "-c", command], environment(process.env.HOME!));
}

export const machineFailure = (id: string, error: string): MachineResult => ({
  id, stdout: "", stderr: "", exitCode: null, timedOut: false, truncated: false, error,
});

const mask = new Masker();

function capture(stream: NodeJS.ReadableStream) {
  const bytes = Buffer.alloc(MACHINE_OUTPUT_BYTES);
  let length = 0;
  let truncated = false;
  stream.on("data", (chunk: Buffer) => {
    const copied = chunk.copy(bytes, length);
    length += copied;
    if (copied < chunk.length) truncated = true;
  });
  return { text: () => mask.text(bytes.toString("utf8", 0, length)), get truncated() { return truncated; } };
}

export async function machineCommand(run: MachineRun, fleetd: string[], signal: AbortSignal, deadline = AbortSignal.timeout): Promise<MachineResult> {
  const { id, command, timeoutSec } = run;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MACHINE_MAX_SEC) return machineFailure(id, "Invalid command timeout.");
  if (signal.aborted) return machineFailure(id, "Disconnected before starting the command.");
  let home: string | undefined;
  try {
    home = mkdtempSync(join(tmpdir(), "machine-run-"));
    const child = spawn(fleetd[0]!, [...fleetd.slice(1), "machine-shell", run.cwd ?? home, command], {
      cwd: home, env: environment(home), detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    const timeout = deadline(timeoutSec * 1000);
    const stop = AbortSignal.any([signal, timeout]);
    return await new Promise<MachineResult>((resolve, reject) => {
      const kill = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {}
        child.stdout.destroy();
        child.stderr.destroy();
      };
      child.once("error", reject);
      child.once("close", (code) => {
        stop.removeEventListener("abort", kill);
        resolve({ id, stdout: stdout.text(), stderr: stderr.text(), exitCode: stop.aborted ? null : code,
          timedOut: timeout.aborted, truncated: stdout.truncated || stderr.truncated });
      });
      if (stop.aborted) kill();
      else stop.addEventListener("abort", kill, { once: true });
    });
  } catch (error) {
    return machineFailure(id, `Could not run command: ${String(error)}`);
  } finally {
    if (home) void rm(home, { recursive: true, force: true }).catch((error) => console.warn("machine home cleanup:", error));
  }
}
