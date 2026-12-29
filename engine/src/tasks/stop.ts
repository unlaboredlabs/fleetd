// `task_stop` (the hub's hub/tasks/tools.ts): a person stops one agent from its panel. It is the lead's stop_agent
// (./cancel.ts) for a person's key: its run is stopped, it ends cancelled and its slot frees. Its lead hears it in a
// quiet line at its next wake, never woken for it.
import type { Task } from "fleetd/contracts";
import { oneLine } from "fleetd/hub/leads/text";
import { ToolError } from "fleetd/shared/errors";
import { allows, numberOf, outside, requireHuman, requireRole } from "../area.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { stop } from "./cancel.ts";

export const taskStop = outside<"task_stop">(async ({ caller, team, service }, input) => {
  requireHuman(caller, "task_stop");
  const n = numberOf("T", input.taskId);
  const stored = await service.db.transaction(team, async (tx) => {
    const [row] = n === undefined ? [] : await tx<{ data: Task }[]>`select data from tasks where n = ${n}`;
    return row?.data;
  });
  if (!stored || !allows(caller, "read", stored.projectRef.machineId)) throw new ToolError("not_found", `No task ${input.taskId}.`, "Call tasks_list to see tasks.");
  const r = stored.projectRef;
  requireRole(caller, "operate", r.machineId);
  if (stored.state === "cancelled") return { task: stored };
  const { task, next: ended } = await stop(service, team, { projectRef: r, by: "the human" }, stored.taskId, "Stopped by the human.");
  const text =
    ended !== undefined
      ? `- ${task.taskId} stopped by the human: ${oneLine(task.title, 80)}: ${ended}`
      : `- ${task.taskId} stopped by the human: ${oneLine(task.title, 80)}; its slot is free. Start it again only if they ask.`;
  await service.db.transaction(team, (tx) => wakeLead(tx, service.clock, r, { kind: "line", line: "quiet", text }));
  return { task, next: ended ?? `${task.taskId} is stopped and its slot is free. Its lead hears it at its next wake.` };
});
