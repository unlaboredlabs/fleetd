// The doctor's commands on the hub's own machine (`gh auth status`). In a module of its own, so that the tests' preload
// (test/preload.ts), which every test file runs, refuses the real gh without loading the hub.
import type { CmdOutcome } from "./checks.ts";

/** `<cmd> <args>` with a 30 s timeout. */
export async function runCmd(cmd: string, args: string[]): Promise<CmdOutcome> {
  if (Bun.which(cmd) === null) return { ran: false, error: "ENOENT" };
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn([cmd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (error) {
    const code = (error as { code?: string }).code;
    return { ran: false, error: code === "ENOENT" ? "ENOENT" : (error as Error).message };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), 30_000)));
  const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const result = await Promise.race([done, timeout]);
  clearTimeout(timer);
  if (result === "timeout") {
    proc.kill();
    return { ran: false, error: `${cmd} timed out after 30 s` };
  }
  const [stdout, stderr, exitCode] = result;
  return { ran: true, exitCode: exitCode ?? 1, stdout, stderr };
}
