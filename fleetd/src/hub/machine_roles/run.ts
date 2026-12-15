import { ToolError } from "../../shared/errors.ts";
import { checkMachineRun, machineActivity, machineOutput, machineStatus, parseMachineRun } from "../../shared/machine_run.ts";
import { CAP_MACHINE_RUN, type MachineResult } from "../../shared/node_link.ts";
import { CAP_RUNNER, RUNNER_ID } from "../../shared/sandbox.ts";
import { CAP_MAC_TOOL } from "../../shared/screens_wire.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import type { LeadCall, LeadCaller } from "../lead_calls/types.ts";
import { nodePort } from "../link/node_port.ts";
import { isProject } from "../project_lead/bridge.ts";
import { machineAccess } from "../projects/across.ts";
import { store } from "../store/hub_store.ts";
import { rolesOn, toolOn } from "./places.ts";

const KEEP_MS = 30 * 60_000;
type Job = { owner: string; expires: number; output?: ReturnType<typeof machineOutput>; error?: string };

export async function machineRun(hub: Hub, caller: LeadCaller, call: LeadCall) {
  if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only a bot's lead can run machine commands.");
  const bot = caller.projectRef;
  if (!isProject(hub.db.conn, bot, false)) throw new ToolError("forbidden", "Only an active bot can run machine commands.");
  const request = parseMachineRun(call);
  const { machine } = request;
  const target = store(hub).machineGet(machine);
  const port = nodePort(hub);
  const reading = "handle" in request;
  const enabled = target?.agentsMac ? toolOn(hub.db.conn) : rolesOn(hub.db.conn, machine).agents;
  checkMachineRun(machine, {
    member: !!target,
    runner: machine === RUNNER_ID || port.can(machine, CAP_RUNNER),
    allowed: enabled && machineAccess(hub, bot, machine, "operate"),
    reason: enabled ? "not everyone using this bot has the same access there" : target?.agentsMac ? "the agents' Mac is turned off" : "this machine runs screens only",
    online: reading || port.onLink(machine),
    capable: reading || (port.can(machine, CAP_MACHINE_RUN) && (!target?.agentsMac || port.can(machine, CAP_MAC_TOOL))),
  });
  const jobs = hub.area("machine_commands", () => new Map<string, Job>());
  const owner = JSON.stringify([bot.machineId, bot.projectId, machine]);
  for (const [handle, job] of jobs) if (job.expires <= hub.clock.now()) jobs.delete(handle);
  if (reading) {
    const { handle } = request;
    const job = jobs.get(handle);
    if (job?.owner !== owner) throw new ToolError("not_found", `No such command on ${machine} for this bot. Results expire after 30 minutes or a workspace restart.`);
    if (job.error) throw new ToolError("failed", job.error);
    return job.output ? { handle, running: false, ...job.output } : { handle, running: true };
  }
  if (request.background && jobs.size >= 128) throw new ToolError("failed", "The workspace's background command list is full. Try again when older results expire.");
  const { run } = request;
  const activity = (status: string) => chat(hub).activity(bot, machineActivity(machine, run.command, status));
  const execute = async () => {
    activity("started");
    try {
      const reply = await port.request(machine, { t: "machine_run", ...run }) as MachineResult;
      const output = machineOutput(reply, run.timeoutSec);
      activity(machineStatus(reply));
      return output;
    } catch {
      activity("result lost");
      throw new ToolError("machine_offline", `Lost the command's result from ${machine}. It may have run; check before retrying.`);
    }
  };
  if (!request.background) return execute();
  const handle = crypto.randomUUID();
  const job: Job = { owner, expires: Infinity };
  jobs.set(handle, job);
  void execute().then(
    (output) => { job.output = output; },
    (error) => { job.error = error instanceof ToolError ? error.message : "Could not run the background command."; },
  ).finally(() => { job.expires = hub.clock.now() + KEEP_MS; });
  return { handle, running: true };
}
