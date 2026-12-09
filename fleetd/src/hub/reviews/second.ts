// Which model gives a bot's review panel its second opinion (D839). A person may pick any model the workspace offers
// per bot, whatever its company (`project_settings_set` reviewSecondOpinionModel); else fleetd picks one. Pure, so the
// train and the apps' settings read the same answer.
//
// fleetd's pick, until its own numbers (escaped bugs and each reviewer's fix rate) say which model finds the most real
// bugs: the strongest model of another company than the reviewer's, which runs on the bot's Agents pick, never the
// fastest tier (Haiku, Flash): cross-model review helps only with a top-tier second model, and a weaker one adds
// nothing (Song 2026, ReviewBench). With no other company connected, the strongest of the reviewer's own.
import type { AiModel, ReviewLevel, SecondOpinion, SecondOpinionPick } from "../../shared/contracts.ts";
import { COMPANIES, companyOf, defaultEffortOf, pinned, type RunsOn, shortName, tierOf } from "../../shared/ai_models.ts";

const TIER_RANK = { strongest: 0, strong: 1, fast: 2, fastest: 3 } as const;

const COMPANY_NAME = { claude: "Claude", google: "Google", openai: "OpenAI" } as const;

const companyName = (model: string) => COMPANY_NAME[companyOf(model) as keyof typeof COMPANY_NAME] ?? companyOf(model);

/** The models a second opinion may run on: each offered one Claude hasn't refused, fast modes left out. Another
 * company's than the reviewer's first, then the reviewer's own; each strongest first. */
export function choices(models: readonly AiModel[], reviewer: RunsOn): AiModel[] {
  const own = companyOf(reviewer.model);
  const order = (m: AiModel) => [m.company === own ? 1 : 0, TIER_RANK[tierOf(m.id)], COMPANIES.indexOf(m.company)];
  return models
    .filter((m) => m.fast !== true && m.refused === undefined)
    .sort((a, b) => {
      const [x, y] = [order(a), order(b)];
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
      return 0;
    });
}

/** fleetd's own pick: the strongest of another company than the reviewer's, never the fastest tier; with none, the
 * strongest of the reviewer's own. */
export function autoPick(models: readonly AiModel[], reviewer: RunsOn): AiModel | undefined {
  const options = choices(models, reviewer);
  return options.find((m) => tierOf(m.id) !== "fastest") ?? options[0];
}

/** The line when no model can give a second opinion. */
export const NO_SECOND = "No model can give one, so risky PRs get no second opinion.";

/** What fleetd picked, in a few words: its model and why that one. */
function pickedWords(auto: AiModel, models: readonly AiModel[], reviewer: RunsOn): string {
  if (auto.company !== companyOf(reviewer.model)) return `${auto.name}, the strongest on ${companyName(auto.id)}, as the reviewer runs on ${companyName(reviewer.model)}`;
  const others = models.some((m) => m.company !== auto.company);
  return `${auto.name}, the strongest on ${companyName(auto.id)}, as no other company has ${others ? "a usable one" : "one connected"}`;
}

const of = (m: AiModel, on: RunsOn) => ({ model: on.model, ...(on.fast ? { fast: true as const } : {}), reasoning: on.effort, modelName: m.name });

/**
 * The second opinion a bot's panel gets, with its line: the person's pick while the workspace offers its model, else
 * fleetd's. `models` are the models the workspace offers, `reviewer` the bot's Agents pick now.
 */
export function secondOpinion(models: readonly AiModel[], reviewer: RunsOn, picked: SecondOpinionPick | undefined): SecondOpinion {
  const mine = picked === undefined ? undefined : choices(models, reviewer).find((m) => m.id === picked.model);
  if (mine && picked) return { ...of(mine, pinned(picked)), picked: true, line: "Your pick." };
  const auto = autoPick(models, reviewer);
  if (auto === undefined) return { picked: false, line: NO_SECOND };
  const what = pickedWords(auto, models, reviewer);
  return {
    ...of(auto, { model: auto.id, fast: false, effort: defaultEffortOf(auto.id) }),
    picked: false,
    line: picked === undefined ? `Picked automatically: ${what}.` : `Your pick ${shortName(picked.model, picked.fast === true)} can't be used now, so fleetd picked ${what}.`,
  };
}

/** Deeper levels last: a lead may only move a bot's level later in this order. */
export const LEVEL_ORDER: readonly ReviewLevel[] = ["standard", "auto", "thorough"];

export const LEVEL_WORDS: Record<ReviewLevel, string> = { standard: "Standard", auto: "Auto", thorough: "Thorough" };
