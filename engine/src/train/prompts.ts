// The prompt texts the train and the review gate send (the hub's train/prompts.ts `PromptsLike`, which train/index.ts
// fills with the hub's prompts area): the team's own, as the prompts area keeps them (src/leads/prompts.ts, the rows
// `prompt_set` writes), in the hub's order. A reviewer starts with the project's current texts: the project's edit,
// else the team-wide one, else the shipped one. A message to a task's session uses what that session pinned at its
// start, the current texts for the rest. Read in the caller's transaction, as the team: another team's edits are
// never seen. A text is bounded as `prompt_set` bounds it, and rendered by the package's own `render`.
import type { Change, ProjectRef } from "fleetd/contracts";
import type { PromptSetLike } from "fleetd/hub/train/prompts";
import type { Tx } from "../area.ts";
import { prompts } from "../leads/prompts.ts";

/** The project's current texts (the team-wide ones, without a project). */
export async function current(tx: Tx, project?: ProjectRef): Promise<PromptSetLike> {
  return await prompts(tx).current(project);
}

/** The texts for a message to the task's session (the hub's `Prompts.forTask`): its pinned ones, else the project's. */
export async function forTask(tx: Tx, project: ProjectRef, taskId: string): Promise<PromptSetLike> {
  const n = Number.parseInt(taskId.slice(1), 10) || 0;
  const [row] = await tx<{ thread_id: string | null }[]>`select thread_id from tasks where n = ${n}`;
  return row?.thread_id ? await prompts(tx).forThread(project.machineId, row.thread_id) : await prompts(tx).current(project);
}

/** The texts for a message about the Change (the hub's train `promptSet`): its author's pinned ones, else the project's. */
export async function forChange(tx: Tx, change: Change): Promise<PromptSetLike> {
  return change.taskId !== undefined ? await forTask(tx, change.projectRef, change.taskId) : await current(tx, change.projectRef);
}
