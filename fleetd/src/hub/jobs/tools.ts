import { ToolError } from "../../shared/errors.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Registry } from "../api/registry.ts";
import { boxPublic } from "../auth/box_key.ts";
import { leadCalls } from "../lead_calls/index.ts";
import { vault } from "../vault/index.ts";
import { jobs } from "./index.ts";

export function register(tools: Registry): void {
  tools.add("job_run", async (hub, caller, input) => {
    requireRole(caller, "operate", input.projectRef.machineId);
    if (input.bench !== undefined) throw new ToolError("invalid", "Bench jobs require a hosted workspace.");
    return { job: await jobs(hub).run(input.projectRef, input) };
  });
  tools.add("job_show", (hub, caller, input) => {
    requireRole(caller, "read", input.projectRef.machineId);
    if (input.benchAfter !== undefined) throw new ToolError("invalid", "Bench journals require a hosted workspace.");
    return { job: jobs(hub).show(input.projectRef, "jobId" in input ? input.jobId : undefined, "attemptRef" in input ? input.attemptRef : undefined) };
  });
  tools.add("job_list", (hub, caller, { projectRef }) => {
    requireRole(caller, "read", projectRef.machineId);
    return { jobs: jobs(hub).list(projectRef) };
  });
  tools.add("job_cancel", async (hub, caller, { projectRef, jobId }) => {
    requireRole(caller, "operate", projectRef.machineId);
    return { job: await jobs(hub).cancel(projectRef, jobId) };
  });
}

export function registerLeadCalls(hub: Hub): void {
  const calls = leadCalls(hub);
  calls.register("job_key", () => ({ sealTo: boxPublic(hub) }));
  calls.register("job_run", async ({ projectRef, agent }, call) => ({
    job: await jobs(hub).run(projectRef, call, agent.kind === "task" ? vault(hub).orderOfTask(agent.taskId) : undefined),
  }));
  calls.register("job_show", ({ projectRef }, call) => ({ job: jobs(hub).show(projectRef, call.jobId, call.attemptRef) }));
  calls.register("job_list", ({ projectRef }) => ({ jobs: jobs(hub).list(projectRef) }));
  calls.register("job_cancel", async ({ projectRef }, call) => ({ job: await jobs(hub).cancel(projectRef, String(call.jobId)) }));
}
