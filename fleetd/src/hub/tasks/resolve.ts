// What a task runs on: the model and reasoning level a lead named in `spawn_agent`, else its bot's Agents pick.
import type { AiModel, Effort, TaskKind } from "../../shared/contracts.ts";
import { known, pinned, type RunsOn, shortName } from "../../shared/ai_models.ts";
import { ToolError } from "../../shared/errors.ts";

/** Maximum characters of the bot's Models guide quoted in a missing-model refusal. */
const GUIDE_QUOTE_MAX = 800;

/** What a spawn asks to run on; `profile` is from a lead started before Settings › AI. */
export type SpawnAsk = { kind: TaskKind; model?: string; reasoning?: Effort; profile?: string; reviewProfile?: string };

/**
 * What a spawn runs on, `agents` being the bot's Agents pick now. A review runs on the pick, whatever the lead named
 * (the review gate's own profile, a panel's second opinion, is the caller's). When the bot is on Auto with a Models
 * guide in Instructions (`guide`) and more than one selectable model, omitting `model` is refused with the guide quoted
 * rather than silently falling back to the default. A model the workspace offers (`offered`, or one a runner names
 * itself, `openai/…`) runs at the level asked, the nearest below it the model takes, else its default; a level alone
 * runs the pick's model at it. A lead never picks a fast mode: a person pins one. Throws the refusal's words.
 */
export function resolveRunsOn(ask: SpawnAsk, agents: RunsOn, offered: readonly AiModel[], guide?: string): RunsOn {
  if (ask.kind === "review") return agents;
  const choices = offered.filter((m) => m.refused === undefined && m.fast !== true);
  if (ask.model === undefined) {
    const trimmed = guide?.trim() ?? "";
    if (trimmed !== "" && choices.length > 1) {
      const quoted = trimmed.length > GUIDE_QUOTE_MAX ? `${trimmed.slice(0, GUIDE_QUOTE_MAX).trimEnd()}…` : trimmed;
      const names = choices.map((m) => `\`${m.id}\``).join(", ");
      throw new ToolError(
        "invalid",
        `Not spawned: name \`model\` in \`spawn_agent\` — this bot has a Models guide:\n${quoted}\nOffered models: ${names}.`,
        "Pick the model that fits this task from the guide and call `spawn_agent` again with `model` (and `reasoning` if needed).",
      );
    }
    if (ask.reasoning === undefined) return agents;
    return pinned({ model: agents.model, fast: agents.fast, reasoning: ask.reasoning });
  }
  const name = ask.model;
  const model = offered.find((m) => m.id === name && m.fast !== true);
  const ownName = /^(antigravity|openai)\/\S+$/u.test(name) && offered.some((m) => m.company === (name.startsWith("openai/") ? "openai" : "google"));
  if (!model && !ownName) {
    const names = choices.map((m) => `\`${m.id}\``);
    const why = known(name) ? `${shortName(name)} is not among the models this workspace offers` : `${name} is not a model fleetd knows`;
    throw new Error(`${why}; it offers ${names.join(", ")}`);
  }
  if (model?.refused !== undefined) throw new Error(`Claude refused ${model.name}: ${model.refused}`);
  return pinned({ model: name, reasoning: ask.reasoning ?? model?.defaultEffort ?? "high" });
}
