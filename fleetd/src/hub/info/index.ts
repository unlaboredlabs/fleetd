// `hub_info`: the hub's own fleetd build, and everything a restart of the hub (or of
// one machine's node) would cut off now. An update restarts at once anyway: what it cuts off carries on by itself.
import type { HubBusyItem, HubEvent, MachineId, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { Requests } from "../approvals/store.ts";
import { shownArgv } from "../approvals/text.ts";
import { leads } from "../leads/index.ts";
import { events } from "../store/events.ts";
import { TaskRecords } from "../tasks/records.ts";
import { changeRecords } from "../train/index.ts";
import { HEAD_STATES } from "../train/records.ts";
import { BUSY_MAX, hubStep, item, text } from "./state.ts";

export { BUSY_MAX, channel, hubStep, item, text } from "./state.ts";

/** Clones a project add started and no `project.added` or `project.add_failed` ended yet (projects `open_clones`). */
export function openClones(hub: Hub): [MachineId | undefined, { repo?: string; path: string }][] {
  const types = ["project.clone_progress", "project.added", "project.add_failed"] as HubEvent["type"][];
  const open = new Map<string, [MachineId | undefined, { repo?: string; path: string }]>();
  let after = 0;
  for (;;) {
    const page = events(hub).page(after, types);
    for (const e of page.events) {
      const id = (e.data as { addId?: unknown } | undefined)?.addId;
      if (typeof id !== "string") continue;
      if (e.type === "project.clone_progress") {
        const d = e.data as { repo?: string; path?: unknown };
        if (typeof d.path === "string") open.set(id, [e.machineId, { ...(d.repo === undefined ? {} : { repo: d.repo }), path: d.path }]);
      } else open.delete(id);
    }
    if (!page.more) break;
    after = page.cursor;
  }
  return [...open.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}

/**
 * Everything in flight, every machine: lead turns, running agents, merges at the head of their repo's queue, approved
 * commands still running, and clones. A read that fails fails the call, so a hub that can't tell never reads as idle.
 */
export function busy(hub: Hub): HubBusyItem[] {
  try {
    const readTitle = hub.db.conn.query<{ title: string | null }, [string, string]>(
      "SELECT json_extract(data, '$.title') AS title FROM projects WHERE machine_id = ? AND project_id = ?",
    );
    const titles = new Map<string, string>();
    const title = (r: ProjectRef) => {
      const key = `${r.machineId}\0${r.projectId}`;
      const cached = titles.get(key);
      if (cached !== undefined) return cached;
      const name = readTitle.get(r.machineId, r.projectId)?.title ?? r.projectId;
      titles.set(key, name);
      return name;
    };
    const out: HubBusyItem[] = [];
    for (const lead of leads(hub).list()) {
      if (lead.state === "working") out.push(item("lead", `the ${title(lead.projectRef)} lead is working`, lead.projectRef));
    }
    for (const task of TaskRecords.list(hub.db.conn, { state: "running", limit: BUSY_MAX * 4 })) {
      out.push(item("agent", `${task.taskId} in ${title(task.projectRef)}: ${task.title}`, task.projectRef, task.startedAt));
    }
    const records = changeRecords(hub);
    for (const train of records.trains()) {
      const head = records.inTrain(train.repo, HEAD_STATES)[0];
      const step = head ? hubStep(head) : undefined;
      if (head && step) out.push(item("train", step, train.projectRef, head.updatedAt));
    }
    for (const request of new Requests(hub.db).list({ states: ["approved"], kind: "approval", limit: BUSY_MAX })) {
      if (!request.gated) continue;
      out.push(
        item("approval", `running \`${shownArgv(request.gated.argv)}\` in ${title(request.projectRef)}, as approved`, request.projectRef, request.answeredAt),
      );
    }
    for (const [machineId, clone] of openClones(hub)) {
      out.push({
        kind: "clone",
        ...(machineId === undefined ? {} : { machineId }),
        text: text(`cloning ${clone.repo ?? clone.path}${machineId === undefined ? "" : ` on ${machineId}`}`),
      });
    }
    return out;
  } catch (error) {
    if (error instanceof ToolError) throw error;
    console.error("hub_info: busy not read:", error);
    throw new ToolError("failed", "The workspace failed to answer that request.", "Retry; if it keeps failing, check the workspace log.");
  }
}
