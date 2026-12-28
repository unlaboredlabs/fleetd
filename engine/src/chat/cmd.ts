// A command on a machine's node and its result (the hub's hub/link/commands.ts `run`: `cmd_check`, answered by
// `cmd_result`), for the areas that check a machine's checkouts (the train's checks, a task's work). As on the hub,
// the asker waits in memory for the answer, on whichever instance holds the machine's link; a result whose asker is
// gone (its instance stopped) is no one's, and is dropped as the hub drops it.
import { DEFAULT_TIMEOUT_SEC, MAX_TIMEOUT_SEC, NodeCommandError } from "fleetd/hub/link/commands";
import type { CmdResult } from "fleetd/shared/node_link";
import type { NodeHandler, Service } from "../area.ts";
import { ports } from "./ports.ts";

/** `token`: for the git host its `git` talks to, sealed to the machine already (src/hosts/index.ts `gitToken`). */
export type CmdInput = { cwd: string; argv: string[]; timeoutSec?: number; token?: string };

/**
 * Runs argv (never through a shell) in `cwd` on the machine's node: its exit code, output tail and whether it timed
 * out. It waits up to the command's timeout, so it is never called inside a transaction (a job's handler included).
 */
export async function cmdCheck(service: Service, team: string, machineId: string, input: CmdInput): Promise<CmdResult> {
  const timeoutSec = input.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const invalid = (message: string) => new NodeCommandError(machineId, "invalid", message);
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_TIMEOUT_SEC) throw invalid(`timeout must be 1-${MAX_TIMEOUT_SEC} s, got ${timeoutSec}`);
  if (!input.cwd.startsWith("/")) throw invalid(`cwd must be absolute, got ${input.cwd}`);
  if (input.argv.length === 0 || input.argv.length > 64) throw invalid("argv must have 1-64 entries");
  return (await ports(service).link.request(service, team, machineId, { t: "cmd_check", id: "", cwd: input.cwd, argv: input.argv, timeoutSec, ...(input.token === undefined ? {} : { token: input.token }) } as never)) as unknown as CmdResult;
}

/** A `cmd_result` no request waits for here any more. */
export const unclaimedResult: NodeHandler = () => {};
