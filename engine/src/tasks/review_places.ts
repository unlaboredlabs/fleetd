import type { Task } from "fleetd/contracts";
import { CAP_CODEX, CAP_DETACHED, CAP_EXACT_REVIEW, CAP_OPENCODE, CAP_XAI_KEY } from "fleetd/shared/node_link";
import { isConnectionModel } from "fleetd/shared/connections";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { together, type Tx } from "../area.ts";
import { worksIn } from "../leads/runs_on.ts";
import { machineLink, machineLinks, type MachineLink } from "../link/rows.ts";
import { advice, lacking, type Requirement } from "../machines/node_requires.ts";
import { type Offer, offerTo, releasedCmp } from "../machines/node_update.ts";
import { fitsThere, spills, stoppedFor } from "../plugs/tasks.ts";
import { connectionRefusal } from "../projects/connections.ts";
import { forTask as claudeAccount } from "../vault/claude_accounts.ts";
import { taskAccountKey } from "../vault/model_accounts.ts";
import { providerOfModel } from "./model_provider.ts";
import { whoseTask } from "./whose.ts";

type Places = { local?: string; hosted?: string };

/** What a model's own runner needs of its node. */
export function runnerNeeds(model: string, node: Pick<MachineLink, "capabilities">): Requirement | undefined {
  const provider = providerOfModel(model);
  return provider === "openai" ? lacking(CAP_CODEX, node) : provider === "xai" ? lacking(CAP_XAI_KEY, node) : isConnectionModel(model) ? lacking(CAP_OPENCODE, node) : undefined;
}

export function reviewNeeds(model: string, node: Pick<MachineLink, "capabilities">): Requirement | undefined {
  return [lacking(CAP_EXACT_REVIEW, node), lacking(CAP_DETACHED, node), runnerNeeds(model, node)].reduce<Requirement | undefined>(
    (newest, r) => (r === undefined || (newest !== undefined && (releasedCmp(`${r.since}+00000000`, `${newest.since}+00000000`) ?? 0) <= 0) ? newest : r),
    undefined,
  );
}

/** Why an assigned review waits on `m`, which lacks `r`: "update" only while an update offered to it brings `r`. Within
 * a queued reason's 200 characters. */
export function reviewHeld(m: string, r: Requirement, offer: Offer | undefined): string {
  const said = offer && advice(r, offer.nodeVersion, offer.target, offer.tried);
  if (said?.update === true) return `Update ${m} to fleetd ${r.since} or later to run ${r.for}. The review starts automatically then.`;
  if (said?.update === false) return said.why.replace("This machine", m);
  return `${m} needs fleetd ${r.since} or later for ${r.for}; whether an update offered to it brings that couldn't be read. The review starts once it has it.`;
}

async function refusal(tx: Tx, task: Task, model: string, home: string, machine: string, link: MachineLink | undefined): Promise<string | undefined> {
  if (!link?.linked) return `Waiting for ${machine} to reconnect for the assigned review.`;
  const needs = reviewNeeds(model, link);
  if (needs) return reviewHeld(machine, needs, await offerTo(tx, machine));
  const added = isConnectionModel(model);
  const gone = added ? await connectionRefusal(tx, model, machine) : undefined;
  if (gone) return `${gone.message} ${gone.fix}`;
  const provider = providerOfModel(model);
  if (provider && (await taskAccountKey(tx, provider, task.workstreamId, machine)) === undefined) {
    return `Waiting for the assigned review's ${provider} account on ${machine}.`;
  }
  const claude = provider || added ? undefined : await claudeAccount(tx, task.projectRef, task.workstreamId, machine);
  if (claude && "message" in claude) return `${claude.message} ${claude.fix}`;
  if (machine === RUNNER_ID && (await spills(tx))) {
    const stopped = await stoppedFor(tx, await whoseTask(tx, task));
    if (stopped) return stopped.line;
    const account = added || provider !== undefined || claude !== undefined;
    if (!account || !(await fitsThere(tx, task, home))) return "The assigned review cannot run on fleetd's computers yet.";
  }
}

export async function reviewPlaces(tx: Tx): Promise<Map<string, Places>> {
  const rows = await tx<{ data: Task; model: string; machine: string; project: string }[]>`
    select task.data, assignment.model, coalesce(repo.checkout_machine_id, task.machine_id) as machine, coalesce(repo.checkout_project_id, task.project_id) as project
    from tasks task join review_tasks assignment on assignment.task_id = 'T' || task.n
    left join repos repo on task.data ->> 'repoId' = 'R' || repo.n and repo.machine_id = task.machine_id and repo.project_id = task.project_id
    where task.state = 'queued' and task.thread_id is null and task.data ->> 'kind' = 'review'
      and assignment.role in ('reviewer', 'panel') and assignment.model is not null`;
  const reviews = new Map<string, Places>();
  if (!rows.length) return reviews;
  const [links, spill] = await together(machineLinks(tx), spills(tx));
  for (const { data, model, machine: home, project } of rows) {
    const machine = (await worksIn(tx, data.projectRef, { machineId: home, projectId: project })).checkout.machineId;
    const wait = (at: string) => refusal(tx, data, model, machine, at, links.get(at));
    const local = await wait(machine);
    const hosted = spill && machine !== RUNNER_ID ? await wait(RUNNER_ID) : local;
    reviews.set(data.taskId, { local, hosted });
  }
  return reviews;
}

export async function reviewWait(tx: Tx, task: Task, home: string, machine: string): Promise<string | undefined> {
  if (task.kind !== "review" || task.threadRef) return;
  const [row] = await tx<{ model: string }[]>`select model from review_tasks where task_id = ${task.taskId} and role in ('reviewer', 'panel') and model is not null`;
  if (row) return refusal(tx, task, row.model, home, machine, await machineLink(tx, machine));
}
