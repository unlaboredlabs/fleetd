// What a task runs on: the model and reasoning level a lead named in `spawn_agent`, else its bot's Agents pick.
import type { AiCompany, AiModel, Effort, KnownAiSpeed, TaskKind } from "../../shared/contracts.ts";
import { isConnectionModel } from "../../shared/connections.ts";
import { nearestBelow } from "../../shared/efforts.ts";
import { companyOf, endpointNameOf, known, modelKey, pinned, type RunsOn, runsSpeed, type ServedModels, shortName, speedFlags, unservedReason } from "../../shared/ai_models.ts";

/** What a spawn asks to run on; `profile` is from a lead started before Settings › AI. */
export type SpawnAsk = {
  kind: TaskKind;
  model?: string;
  reasoning?: Effort;
  speed?: KnownAiSpeed;
  chipBound?: boolean;
  profile?: string;
  reviewProfile?: string;
  /** A routine job (tasks/ladder.ts): on Sonnet while its bot's cheap-helpers switch is on. */
  routine?: boolean;
};

/**
 * What a spawn runs on, `agents` being the bot's Agents pick now. A review runs on the pick, whatever the lead named
 * (the review gate's own profile, a panel's second opinion, is the caller's).
 * A model the workspace offers (`offered`, or one a runner names
 * itself, `openai/…`) runs at the level asked, the nearest below it the model takes, else its default; a level alone
 * runs the pick's model at it. A model whose workspace endpoint (`served`) does not serve it is refused up front.
 * A chip-bound manual review runs on its named model too. `workspace` only explains refusals.
 */
export function resolveRunsOn(
  ask: SpawnAsk,
  agents: RunsOn,
  offered: readonly AiModel[],
  served?: ServedModels,
  workspace?: {
    companies: readonly AiCompany[];
    on: { keys: ReadonlySet<string>; enabled: ReadonlySet<string> };
    refused: ReadonlyMap<string, string>;
  },
): RunsOn {
  const choices = offered.filter((m) => m.refused === undefined && m.fast !== true);
  const names = choices.map((m) => `\`${m.id}\``);
  const offersSuffix = names.length > 0 ? `; it offers ${names.join(", ")}` : "";
  if (ask.kind === "review" && !ask.chipBound) {
    const whyUnserved = unservedReason(agents.model, served);
    if (whyUnserved !== undefined) throw new Error(`${whyUnserved}${offersSuffix}`);
    return ask.speed ? pinned({ model: agents.model, reasoning: agents.effort, ...speedFlags(ask.speed) }, true) : agents;
  }
  if (ask.model === undefined) {
    const resolved = ask.reasoning === undefined && ask.speed === undefined ? agents :
      pinned({ model: agents.model, ...speedFlags(ask.speed ?? runsSpeed(agents)), reasoning: ask.reasoning ?? agents.effort }, true);
    const whyUnserved = unservedReason(resolved.model, served);
    if (whyUnserved !== undefined) throw new Error(`${whyUnserved}${offersSuffix}`);
    return resolved;
  }
  const name = ask.model;
  if (isConnectionModel(name)) {
    const on = offered.find((m) => m.id === name);
    if (on === undefined) throw new Error(`${shortName(name)} isn't switched on in this workspace, was removed, or no machine online can run it yet${offersSuffix}`);
    if (on.refused !== undefined) throw modelRefusal(on.company, on.name, on.refused);
    return pinned({ model: name, reasoning: nearestBelow(on.efforts, ask.reasoning ?? on.defaultEffort) });
  }
  const model = offered.find((m) => m.id === name && m.fast !== true);
  const ownCompany = name.startsWith("xai/") ? "xai" : name.startsWith("openai/") ? "openai" : name.startsWith("antigravity/") ? "google" : undefined;
  const ownName =
    ownCompany !== undefined &&
    /^(antigravity|openai|xai)\/\S+$/u.test(name) &&
    (offered.some((m) => m.company === ownCompany) || served?.[ownCompany] !== undefined);
  const whyUnserved = known(name) || ownName ? unservedReason(name, served) : undefined;
  if (whyUnserved !== undefined) throw new Error(`${whyUnserved}${offersSuffix}`);
  if (!model && !ownName) {
    if (!known(name, undefined, workspace?.on.keys)) throw new Error(`${name} is not a model fleetd knows${offersSuffix}`);
    if (workspace) {
      const company = companyOf(name);
      const provider = company === "google" ? "Google Antigravity" : endpointNameOf(name);
      const alternatives = names.length > 0 ? `. This workspace offers ${names.join(", ")}` : "";
      if (!workspace.companies.includes(company)) {
        throw new Error(`${shortName(name)} is unavailable because ${provider} isn't connected${alternatives}`);
      }
      // Older models fleetd still knows may have no switch in Settings.
      const key = modelKey(name);
      if (workspace.on.keys.has(key) && !workspace.on.enabled.has(key)) {
        const refused = workspace.refused.get(name);
        if (refused !== undefined) throw modelRefusal(company, shortName(name), refused);
        throw new Error(`${shortName(name)} is switched off. Ask an admin to turn it on in Settings › AI & models › Available models › ${provider}${alternatives}`);
      }
    }
    throw new Error(`${shortName(name)} is not among the models this workspace offers${offersSuffix}`);
  }
  if (model?.refused !== undefined) throw modelRefusal(model.company, model.name, model.refused);
  return pinned({ model: name, reasoning: ask.reasoning ?? model?.defaultEffort ?? "high", ...speedFlags(ask.speed) }, true);
}

function modelRefusal(company: AiCompany, name: string, reason: string): Error {
  return new Error(company === "claude" ? `Claude refused ${name}: ${reason}` : `${name} is unavailable: ${reason}`);
}
