// A node that can't be reached, and a session call's failure, in a tool's words (node_port.ts sends the calls).
import { ToolError } from "../../shared/errors.ts";
import { ExecutorError } from "../executor/error.ts";

/** api/grants.rs `offline`. */
export const offline = (m: string) =>
  new ToolError("machine_offline", `Machine ${m} is offline.`, `Start fleetd on ${m} or check its network, then try again.`);

/** executor/tools.rs `from_executor`: an executor failure as the tool's error. */
export function fromExecutor(e: unknown): ToolError {
  if (e instanceof ToolError) return e;
  const fix = "Try again. If it keeps failing, check that the computer is online and runs the latest fleetd.";
  if (e instanceof ExecutorError) return e.kind === "not_connected" ? offline(e.machineId) : new ToolError("failed", e.message, e.extra.fix ?? fix);
  return new ToolError("failed", e instanceof Error ? e.message : String(e), fix);
}
