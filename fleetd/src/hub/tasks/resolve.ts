// What a task runs on: the model and reasoning level a lead named in `spawn_agent`, else its bot's Agents pick.
import type { AiModel, Effort, KnownAiSpeed, TaskKind } from "../../shared/contracts.ts";
import { known, pinned, type RunsOn, runsSpeed, type ServedModels, shortName, speedFlags, unservedReason } from "../../shared/ai_models.ts";
import { ToolError } from "../../shared/errors.ts";

/** Maximum characters of the bot's Models guide quoted in a missing-model refusal. */
const GUIDE_QUOTE_MAX = 800;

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
 * (the review gate's own profile, a panel's second opinion, is the caller's). When the bot is on Auto with a Models
 * guide in Instructions (`guide`) and more than one selectable model, omitting `model` is refused with the guide quoted
 * rather than silently falling back to the default. A model the workspace offers (`offered`, or one a runner names
 * itself, `openai/…`) runs at the level asked, the nearest below it the model takes, else its default; a level alone
 * runs the pick's model at it. A model whose workspace endpoint (`served`) does not serve it is refused up front.
 * A chip-bound manual review runs on its named model too. Throws the refusal's words.
 */
export function resolveRunsOn(
  ask: SpawnAsk,
  agents: RunsOn,
  offered: readonly AiModel[],
  guide?: string,
  served?: ServedModels,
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
    const trimmed = guide?.trim() ?? "";
    if (trimmed !== "" && choices.length > 1) {
      const quoted = trimmed.length > GUIDE_QUOTE_MAX ? `${trimmed.slice(0, GUIDE_QUOTE_MAX).trimEnd()}…` : trimmed;
      throw new ToolError(
        "invalid",
        `Not spawned: name \`model\` in \`spawn_agent\` — this bot has a Models guide:\n${quoted}\nOffered models: ${names.join(", ")}.`,
        "Pick the model that fits this task from the guide and call `spawn_agent` again with `model` (and `reasoning` if needed).",
      );
    }
    const resolved = ask.reasoning === undefined && ask.speed === undefined ? agents :
      pinned({ model: agents.model, ...speedFlags(ask.speed ?? runsSpeed(agents)), reasoning: ask.reasoning ?? agents.effort }, true);
    const whyUnserved = unservedReason(resolved.model, served);
    if (whyUnserved !== undefined) throw new Error(`${whyUnserved}${offersSuffix}`);
    return resolved;
  }
  const name = ask.model;
  const model = offered.find((m) => m.id === name && m.fast !== true);
  const ownCompany = name.startsWith("openai/") ? "openai" : name.startsWith("antigravity/") ? "google" : undefined;
  const ownName =
    ownCompany !== undefined &&
    /^(antigravity|openai)\/\S+$/u.test(name) &&
    (offered.some((m) => m.company === ownCompany) || served?.[ownCompany] !== undefined);
  const whyUnserved = known(name) || ownName ? unservedReason(name, served) : undefined;
  if (whyUnserved !== undefined) throw new Error(`${whyUnserved}${offersSuffix}`);
  if (!model && !ownName) {
    const why = known(name) ? `${shortName(name)} is not among the models this workspace offers` : `${name} is not a model fleetd knows`;
    throw new Error(`${why}${offersSuffix}`);
  }
  if (model?.refused !== undefined) {
    throw new Error(model.company === "claude" ? `Claude refused ${model.name}: ${model.refused}` : `${model.name} is unavailable: ${model.refused}`);
  }
  return pinned({ model: name, reasoning: ask.reasoning ?? model?.defaultEffort ?? "high", ...speedFlags(ask.speed) }, true);
}
