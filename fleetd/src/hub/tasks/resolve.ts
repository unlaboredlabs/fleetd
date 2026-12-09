// What a task runs on: the model and reasoning level a lead named in `spawn_agent`, else its bot's Agents pick.
import type { AiModel, Effort, TaskKind } from "../../shared/contracts.ts";
import { known, pinned, type RunsOn, shortName } from "../../shared/ai_models.ts";

/** What a spawn asks to run on; `profile` is from a lead started before Settings › AI. */
export type SpawnAsk = { kind: TaskKind; model?: string; reasoning?: Effort; profile?: string; reviewProfile?: string };

/**
 * What a spawn runs on, `agents` being the bot's Agents pick now. A review runs on the pick, whatever the lead named
 * (the review gate's own profile, a panel's second opinion, is the caller's). A model the workspace offers
 * (`offered`, or one a runner names itself, `openai/…`) runs at the level asked, the nearest below it the model takes,
 * else its default; a level alone runs the pick's model at it. A lead never picks a fast mode: a person pins one.
 * Throws the refusal's words.
 */
export function resolveRunsOn(ask: SpawnAsk, agents: RunsOn, offered: readonly AiModel[]): RunsOn {
  if (ask.kind === "review" || (ask.model === undefined && ask.reasoning === undefined)) return agents;
  if (ask.model === undefined) return pinned({ model: agents.model, fast: agents.fast, reasoning: ask.reasoning! });
  const name = ask.model;
  const model = offered.find((m) => m.id === name && m.fast !== true);
  const ownName = /^(antigravity|openai)\/\S+$/u.test(name) && offered.some((m) => m.company === (name.startsWith("openai/") ? "openai" : "google"));
  if (!model && !ownName) {
    const names = offered.filter((m) => m.refused === undefined && m.fast !== true).map((m) => `\`${m.id}\``);
    const why = known(name) ? `${shortName(name)} is not among the models this workspace offers` : `${name} is not a model fleetd knows`;
    throw new Error(`${why}; it offers ${names.join(", ")}`);
  }
  if (model?.refused !== undefined) throw new Error(`Claude refused ${model.name}: ${model.refused}`);
  return pinned({ model: name, reasoning: ask.reasoning ?? model?.defaultEffort ?? "high" });
}
