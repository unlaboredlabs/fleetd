// A project's policy file, `.fleetd/policy.yaml` (the hub's hub/policy/index.ts): read from the working tree of the
// project's checkout through its machine's node, so an uncommitted file counts. No file is the default policy. A
// broken file is an error with a fix, never a silent fallback, so a typo can't drop a deny rule. Its shape and its
// parse are the hub's own (hub/policy/file, imported). A task's launch reads its branch prefix and its session's tool
// rules from it, and a spawn refuses a broken one (src/tasks).
//
// What it is on the hub, and what it is here:
// - `Policies`, the hub's memory of each project's file for 60 s after it was read. Here the same per instance, and
//   droppable: what a machine last said, never the record of anything. Each instance reads a file of its own within
//   the minute, so a changed file reaches every instance's launches within a minute, as on the hub. A key carries its
//   team, and an instance remembers a bounded number of them.
// - The node asked from the hub's one process. Here it is asked with no transaction open, through whichever instance
//   holds the machine's socket.
import type { ProjectRef } from "fleetd/contracts";
import type { SessionRules } from "fleetd/hub/executor/launch_call";
import { POLICY_FILE_PATH, POLICY_TTL_MS, type PolicyFile, parsePolicy } from "fleetd/hub/policy/file";
import { ToolError } from "fleetd/shared/errors";
import { perInstance, type Service } from "../area.ts";
import { ExecutorError, executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";

/** The files an instance remembers, at most: past it, the one read longest ago is forgotten. */
const KEPT = 1_000;

/** The largest file that is parsed, as a repo file the train reads (src/train/files.ts); a larger one is broken. */
const MAX_BYTES = 64 * 1024;

/** What each project's file last read as, and when, by `<team>\0<machine>\0<project>`. */
const read = perInstance(() => new Map<string, [number, PolicyFile | ToolError]>());

/**
 * A read the node refused saying what to do (fleetd's computers: a repo fleetd's GitHub App doesn't reach), in the
 * node's own words and fix: what a launch refused for it says as it is, not wrapped in another refusal's words.
 */
export class PolicyUnread extends ToolError {}

/**
 * The project's policy from its file, remembered up to 60 s. Thrown as the hub's: `invalid` for a file that doesn't
 * decode, `machine_offline` when its machine isn't linked, `failed` for a read the node refused (`PolicyUnread` when it said what to do). A failed read is not
 * remembered, except the node's "no such project".
 */
export async function policyOf(service: Service, team: string, r: ProjectRef, launching = false): Promise<PolicyFile> {
  const kept = read(service);
  const key = `${team}\0${r.machineId}\0${r.projectId}`;
  const now = service.clock.now();
  const hit = kept.get(key);
  if (hit && now - hit[0] < POLICY_TTL_MS) {
    if (hit[1] instanceof ToolError) throw hit[1];
    return hit[1];
  }
  let result: PolicyFile | ToolError;
  try {
    // A reply with no `kind` is read as a file, as the hub's `nodePolicySource` reads it.
    const executor = executors(service);
    const call = { op: "read_file", projectId: r.projectId, path: POLICY_FILE_PATH } as const;
    const out = (await (launching ? executor.launchRead(team, r.machineId, call) : executor.call(team, r.machineId, "read", call, READ_TIMEOUT_MS))) as {
      kind?: string;
      contents?: string | null;
    };
    if (out.kind !== undefined && out.kind !== "file") throw ExecutorError.failed(r.machineId, "read", "the node sent no file");
    if (out.contents != null && Buffer.byteLength(out.contents) > MAX_BYTES) {
      throw new ToolError("invalid", `${POLICY_FILE_PATH} is over ${MAX_BYTES / 1024} KiB, the most fleetd reads.`, `Cut ${POLICY_FILE_PATH} down to its tool rules and branch prefix.`);
    }
    result = out.contents == null ? {} : parsePolicy(out.contents);
  } catch (error) {
    if (error instanceof ToolError) result = error;
    else if (error instanceof ExecutorError && error.kind === "not_connected") {
      throw new ToolError("machine_offline", `Machine ${r.machineId} is offline.`, `Start the node on ${r.machineId} or check its network, then retry.`);
    } else if (error instanceof ExecutorError && error.extra.nodeMessage !== undefined && error.extra.fix !== undefined) {
      throw new PolicyUnread("failed", error.extra.nodeMessage, error.extra.fix);
    } else {
      result = new ToolError("failed", error instanceof Error ? error.message : String(error), "Retry; if it keeps failing, check the machine with fleetd_status.");
      if (!(error instanceof ExecutorError) || error.extra.nodeMessage !== `no project ${r.projectId} on this machine`) throw result;
    }
  }
  kept.delete(key);
  const oldest = kept.size >= KEPT ? kept.keys().next().value : undefined;
  if (oldest !== undefined) kept.delete(oldest);
  kept.set(key, [now, result]);
  if (result instanceof ToolError) throw result;
  return result;
}

/** The branch prefix the checkout's file sets for its tasks' branches; undefined for the default. */
export const branchPrefix = async (service: Service, team: string, checkout: ProjectRef, launching = false): Promise<string | undefined> => (await policyOf(service, team, checkout, launching)).branchPrefix;

/**
 * A launch's session rules, the file's `tools.allow` and `tools.deny` (the hub's `toolRules`): a file that doesn't
 * decode refuses the launch rather than drop its denies.
 */
export async function toolRules(service: Service, team: string, r: ProjectRef): Promise<SessionRules> {
  const tools = (await policyOf(service, team, r, true)).tools;
  return { allow: [...(tools?.allow ?? [])], deny: [...(tools?.deny ?? [])] };
}
