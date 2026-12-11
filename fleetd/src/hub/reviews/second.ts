// Which models review a PR: one reviewer per company from the models the person picked in Settings › AI (the bot's
// Agents pick, then its Leads pick, each as it runs now), never a model nobody picked. Grouped by model family so a
// Claude model run via another harness never duplicates Claude. Pure, so the workspace, apps and fleetd cloud read the
// same answer.
//
// Also keeps the legacy `secondOpinion` exports while Settings removes the bot's Review level and Second opinion rows.
import type { AiCompany, AiModel, Effort, ReviewLevel, SecondOpinion, SecondOpinionPick } from "../../shared/contracts.ts";
import { COMPANIES, companyOf, defaultEffortOf, pinned, type RunsOn, runsSpeed, shortName, speedFlags, speedOf, tierOf } from "../../shared/ai_models.ts";

const TIER_RANK = { strongest: 0, strong: 1, fast: 2, fastest: 3 } as const;

const COMPANY_NAME = { claude: "Claude", google: "Google", openai: "OpenAI" } as const;

/** Known AI companies fleetd runs council lanes on. */
export type CouncilCompany = "claude" | "google" | "openai";

/** Plain company display names shown on the PR page, chips and Usage ("Claude", "Google Antigravity", "OpenAI"). */
export const COMPANY_DISPLAY: Readonly<Record<CouncilCompany, "Claude" | "Google Antigravity" | "OpenAI">> = {
  claude: "Claude",
  google: "Google Antigravity",
  openai: "OpenAI",
};

/**
 * The model family (company) a model belongs to: Claude models (including one run via Antigravity, e.g.
 * `antigravity/claude-opus-5-5`) group under `"claude"`, OpenAI's (`gpt-*`, `openai/*`) under `"openai"`, and Google's
 * (`gemini-*`, `antigravity/*`) under `"google"`.
 */
export function familyOf(model: string): CouncilCompany {
  const m = model.toLowerCase();
  if (m.includes("claude")) return "claude";
  if (/^(gpt-|openai\/)/u.test(m)) return "openai";
  if (/^(gemini-|antigravity\/)/u.test(m) || m.includes("gemini")) return "google";
  return "claude";
}

/** One council member (or low-risk reviewer / cross-company check model). */
export type CouncilMember = {
  company: CouncilCompany;
  companyName: "Claude" | "Google Antigravity" | "OpenAI";
  model: string;
  modelName: string;
  effort: Effort;
};

/** How a PR's review is staffed: its members (1 for low-risk, 1 per picked company for council) and whether the
 * breaker joins from the start (risky PR with only 1 picked company). */
export type CouncilPlan = {
  members: CouncilMember[];
  breaker: boolean;
};

/**
 * The reviewers the person picked, in order: one per company (grouped by `familyOf`), the first pick of a company
 * winning, at the pick's own reasoning level and never in a fast mode. A company no pick names gets none.
 */
export function chosenMembers(chosen: readonly RunsOn[]): CouncilMember[] {
  const members: CouncilMember[] = [];
  for (const on of chosen) {
    const company = familyOf(on.model);
    if (members.some((m) => m.company === company)) continue;
    members.push({ company, companyName: COMPANY_DISPLAY[company], model: on.model, modelName: shortName(on.model), effort: on.effort });
  }
  return members;
}

/**
 * Who reviews a PR, from the picked `members`: a low-risk PR gets the first alone; a risky PR gets each (one per
 * company), and the breaker too when only one company is picked. With none picked, nobody: the PR waits for a pick.
 */
export function councilPlan(members: readonly CouncilMember[], risky: boolean): CouncilPlan {
  if (members.length === 0) return { members: [], breaker: false };
  if (!risky) return { members: [members[0]!], breaker: false };
  return { members: [...members], breaker: members.length === 1 };
}

/**
 * The model for the check proof step on a single-company blocker: the first picked member of a *different* company
 * than `excludeCompanies`. Undefined when no other company is picked (the caller then uses a breaker instead).
 */
export function checkModelFor(members: readonly CouncilMember[], excludeCompanies: readonly AiCompany[]): CouncilMember | undefined {
  return members.find((m) => !excludeCompanies.includes(m.company));
}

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

const of = (m: AiModel, on: RunsOn) => ({ model: on.model, ...speedFlags(runsSpeed(on)), reasoning: on.effort, modelName: m.name });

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
    line: picked === undefined ? `Picked automatically: ${what}.` : `Your pick ${shortName(picked.model, speedOf(picked))} can't be used now, so fleetd picked ${what}.`,
  };
}

/** Deeper levels last: a lead may only move a bot's level later in this order. */
export const LEVEL_ORDER: readonly ReviewLevel[] = ["standard", "auto", "thorough"];

export const LEVEL_WORDS: Record<ReviewLevel, string> = { standard: "Standard", auto: "Auto", thorough: "Thorough" };
