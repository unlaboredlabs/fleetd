// Only choices that are enabled, served, and available to this order on its actual start machine.
import type { AiModel, Change } from "fleetd/contracts";
import { accountKey } from "fleetd/hub/claude_accounts/setup";
import { replacementModel } from "fleetd/hub/reviews/plan";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { together, type Tx } from "../area.ts";
import { isConnectionModel } from "fleetd/shared/connections";
import { worksIn } from "../leads/runs_on.ts";
import { cantRunAgents } from "../machines/own_runners.ts";
import { providedOn } from "../plugs.ts";
import { pickOf } from "../plugs/tasks.ts";
import { connectionRefusal, endpointKey } from "../projects/connections.ts";
import { modelsOn } from "../projects/ai_models.ts";
import { type ServedModels, unservedReason } from "../projects/models.ts";
import { offered, runsOn } from "../projects/picks.ts";
import { type OtherProvider, providerOfModel } from "../tasks/model_provider.ts";
import { held } from "../tasks/usage/usage.ts";
import { forTask } from "../vault/claude_accounts.ts";
import { taskAccountKey } from "../vault/model_accounts.ts";
import type { Slot } from "./plan.ts";

/**
 * The computer a review of the bot of `of` starts on, according to the workspace's placement pick (`pickOf`): fleetd's
 * when the bot is there (one whose computer was removed may run where its lead does), or when the workspace's agents run on fleetd's computers only, or its bot's computer can't run
 * agents now under Your machines first; else its bot's own computer, which takes it first (../tasks/slots.ts).
 */
export async function startsOn(tx: Tx, of: Pick<Change, "projectRef">): Promise<string> {
  const machine = of.projectRef.machineId;
  if (machine === RUNNER_ID) return (await worksIn(tx, of.projectRef, of.projectRef)).checkout.machineId;
  if (!(await providedOn(tx))) return machine;
  const pick = await pickOf(tx);
  if (pick === "hosted_only") return RUNNER_ID;
  return pick === "own_first" && (await cantRunAgents(tx)).has(machine) ? RUNNER_ID : machine;
}

export async function reviewModels(tx: Tx, of: Pick<Change, "projectRef" | "workstreamId">, served?: ServedModels, placed?: string): Promise<AiModel[]> {
  const [all, on, machine] = await together(offered(tx, served), modelsOn(tx, served), placed ? Promise.resolve(placed) : startsOn(tx, of));
  const here = new Set<string>();
  for (const company of new Set(all.map((m) => m.company))) {
    if (company.startsWith("@")) continue;
    if (company === "claude" || (await taskAccountKey(tx, company, of.workstreamId, machine)) !== undefined) here.add(company);
  }
  const added = new Set<string>();
  for (const { id } of all) if (isConnectionModel(id) && !(await connectionRefusal(tx, id, machine))) added.add(id);
  return all.filter((m) => added.has(m.id) || (!m.fast && !m.refused && here.has(m.company) && (on.custom.includes(m.id) || !unservedReason(m.id, served))));
}

/** What a model's work waits on together: its provider, an added endpoint's usage key, none for Claude. */
const servedOn = (id: string) => endpointKey(id) ?? providerOfModel(id);

export async function fallback(tx: Tx, clock: Clock, change: Change, slot: Slot, roster: Slot[], unavailable: Set<string>, served?: ServedModels) {
  if (slot.mandate || roster.some((other) => other.mandate === "exact")) return;
  const machine = await startsOn(tx, change);
  const [models, agents, leads] = await together(reviewModels(tx, change, served, machine),
    runsOn(tx, change.projectRef, "agents", served), runsOn(tx, change.projectRef, "leads", served));
  const exhausted = new Set([slot.model, ...unavailable].map(servedOn));
  const usable: AiModel[] = [];
  for (const [provider, choices] of Map.groupBy(models, (model) => servedOn(model.id))) {
    if (exhausted.has(provider)) continue;
    const claude = !provider ? await forTask(tx, change.projectRef, change.workstreamId, machine) : undefined;
    if (claude && "message" in claude) continue;
    const key = provider?.startsWith("@") ? provider : provider ? await taskAccountKey(tx, provider as OtherProvider, change.workstreamId, machine) : claude && accountKey(claude);
    if ((machine === RUNNER_ID && !key) || await held(tx, clock, machine, key)) continue;
    usable.push(...choices);
  }
  return replacementModel(slot, roster, [agents.model, leads.model], usable, unavailable);
}
