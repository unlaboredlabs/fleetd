// A node that can't be reached, and a session call's failure, in a tool's words (node_port.ts sends the calls).
import { ToolError } from "../../shared/errors.ts";
import { RUNNER_ID } from "../../shared/sandbox.ts";
import { ExecutorError } from "../executor/error.ts";
import { NodeCommandError } from "./commands.ts";

const OWN_FIX = "Try again. If it keeps failing, check that the computer is online and runs the latest fleetd.";
const HOSTED_FIX = "Try again.";

const hostedWords = (text: string): string =>
  text.replace(new RegExp(`(?<![\\w-])${RUNNER_ID}(?![\\w-])`, "g"), "fleetd's computers");

/** api/grants.rs `offline`. */
export const offline = (m: string) =>
  m === RUNNER_ID
    ? new ToolError("machine_offline", "fleetd's computers aren't reachable right now.", HOSTED_FIX)
    : new ToolError("machine_offline", `Machine ${m} is offline.`, `Start fleetd on ${m} or check its network, then try again.`);

/** An executor failure on fleetd's computers, in plain words with no internal id and no computer to check. */
export function hostedFailure(e: ExecutorError): ToolError {
  if (e.kind === "not_connected") return offline(RUNNER_ID);
  const fix = e.extra.fix ? hostedWords(e.extra.fix) : HOSTED_FIX;
  const cause = e.cause instanceof NodeCommandError ? e.cause : undefined;
  const note = e.extra.nodeMessage ?? "";
  if (cause?.reason === "offline") return offline(RUNNER_ID);
  if (cause?.reason === "lost" || /dropped while the command ran|link dropped/i.test(note)) {
    return new ToolError("failed", "The connection to fleetd's computers dropped before it finished.", fix);
  }
  if (cause?.reason === "no_reply" || /did not answer within|no answer within/i.test(note)) {
    return new ToolError("failed", "fleetd's computers didn't answer in time.", fix);
  }
  const clean = hostedWords(note).trim();
  return new ToolError("failed", clean ? `fleetd's computers couldn't finish the request: ${clean}` : "fleetd's computers couldn't finish the request.", fix);
}

/** executor/tools.rs `from_executor`: an executor failure as the tool's error. */
export function fromExecutor(e: unknown): ToolError {
  if (e instanceof ToolError) return e;
  if (e instanceof ExecutorError) {
    if (e.machineId === RUNNER_ID) return hostedFailure(e);
    return e.kind === "not_connected" ? offline(e.machineId) : new ToolError("failed", e.message, e.extra.fix ?? OWN_FIX);
  }
  if (e instanceof NodeCommandError && e.machineId === RUNNER_ID) {
    if (e.reason === "offline") return offline(RUNNER_ID);
    if (e.reason === "lost") return new ToolError("failed", "The connection to fleetd's computers dropped before it finished.", HOSTED_FIX);
    if (e.reason === "no_reply") return new ToolError("failed", "fleetd's computers didn't answer in time.", HOSTED_FIX);
    return new ToolError("failed", "fleetd's computers couldn't finish the request.", HOSTED_FIX);
  }
  return new ToolError("failed", e instanceof Error ? e.message : String(e), OWN_FIX);
}
