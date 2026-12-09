// Which models review a PR: the council's members (one strongest model per connected company, grouped by model family
// so Claude models run via another harness never duplicate Claude), the single strongest model for low-risk PRs, and a
// cross-company model for the check proof step. Pure, so the workspace, apps and fleetd cloud read the same answer.
//
// Also keeps the legacy `secondOpinion` exports while Settings removes the bot's Review level and Second opinion rows.
import type { AiCompany, AiModel, Effort, ReviewLevel, SecondOpinion, SecondOpinionPick } from "../../shared/contracts.ts";
import { autoModel, CATALOG, COMPANIES, companyOf, defaultEffortOf, pinned, type RunsOn, shortName, tierOf } from "../../shared/ai_models.ts";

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

/** fleetd's ordered list of non-fast coding models, strongest first within each company. */
export const STRONGEST: readonly string[] = CATALOG.filter((e) => e.fast !== true).map((e) => e.id);

/** One council member (or low-risk reviewer / cross-company check model). */
export type CouncilMember = {
  company: CouncilCompany;
  companyName: "Claude" | "Google Antigravity" | "OpenAI";
  model: string;
  modelName: string;
  effort: Effort;
};

/** How a PR's review is staffed: its model members (1 for low-risk, 1 per connected company for council) and whether
 * the breaker joins from the start (risky PR with only 1 connected company). */
export type CouncilPlan = {
  members: CouncilMember[];
  breaker: boolean;
};

const strengthRank = (id: string): [number, number] => {
  const idx = STRONGEST.indexOf(id);
  return [TIER_RANK[tierOf(id)], idx < 0 ? STRONGEST.length : idx];
};

const compareStrength = (a: AiModel, b: AiModel): number => {
  const [ax, ay] = strengthRank(a.id);
  const [bx, by] = strengthRank(b.id);
  return ax !== bx ? ax - bx : ay - by;
};

const compareMemberStrength = (a: CouncilMember, b: CouncilMember): number => {
  const [ax, ay] = strengthRank(a.model);
  const [bx, by] = strengthRank(b.model);
  if (ax !== bx) return ax - bx;
  const ac = COMPANIES.indexOf(a.company);
  const bc = COMPANIES.indexOf(b.company);
  return ac !== bc ? ac - bc : ay - by;
};

const toMember = (m: AiModel, company: CouncilCompany): CouncilMember => ({
  company,
  companyName: COMPANY_DISPLAY[company],
  model: m.id,
  modelName: m.name,
  effort: defaultEffortOf(m.id),
});

const fallbackMember = (): CouncilMember => {
  const on = autoModel([], new Map());
  const company = familyOf(on.model);
  return {
    company,
    companyName: COMPANY_DISPLAY[company],
    model: on.model,
    modelName: shortName(on.model, on.fast),
    effort: on.effort,
  };
};

/** The strongest usable non-fast model of `company` (grouped by `familyOf`), never the fastest tier when a stronger
 * one is offered; undefined when that company has no usable model. */
export function strongestOf(models: readonly AiModel[], company: AiCompany): CouncilMember | undefined {
  const family: CouncilCompany = company === "google" ? "google" : company === "openai" ? "openai" : "claude";
  const usable = models.filter((m) => m.fast !== true && m.refused === undefined && familyOf(m.id) === family).sort(compareStrength);
  const picked = usable.find((m) => tierOf(m.id) !== "fastest") ?? usable[0];
  return picked ? toMember(picked, family) : undefined;
}

/**
 * The council's members: one strongest usable model per connected company (Claude, Google Antigravity, OpenAI),
 * grouped by `familyOf` so one family never appears twice. Never empty: with no usable model listed, falls back to the
 * workspace's default model so review never fails for want of a provider.
 */
export function councilMembers(models: readonly AiModel[]): CouncilMember[] {
  const members: CouncilMember[] = [];
  for (const company of COMPANIES) {
    const member = strongestOf(models, company);
    if (member) members.push(member);
  }
  return members.length > 0 ? members : [fallbackMember()];
}

/** The single reviewer for a low-risk PR: the workspace's strongest connected model. */
export function lowRiskReviewer(models: readonly AiModel[]): CouncilMember {
  return [...councilMembers(models)].sort(compareMemberStrength)[0]!;
}

/**
 * Who reviews a PR: low-risk PRs get one reviewer (the workspace's strongest connected model); risky PRs get the
 * council (one member per connected company — 3 for all three, 2 for two, and 1 plus the breaker when only one
 * company is connected). Never fails for want of a provider.
 */
export function councilPlan(models: readonly AiModel[], risky: boolean): CouncilPlan {
  if (!risky) return { members: [lowRiskReviewer(models)], breaker: false };
  const members = councilMembers(models);
  return { members, breaker: members.length <= 1 };
}

/**
 * The model for the check proof step on a single-company blocker: the strongest connected model of a *different*
 * company than `excludeCompanies`, never the fastest tier when a stronger one exists. Undefined when no other company
 * is connected (the caller then uses a breaker instead).
 */
export function checkModelFor(models: readonly AiModel[], excludeCompanies: readonly AiCompany[]): CouncilMember | undefined {
  const excluded = new Set(excludeCompanies);
  const candidates: CouncilMember[] = [];
  for (const company of COMPANIES) {
    if (excluded.has(company)) continue;
    const member = strongestOf(models, company);
    if (member) candidates.push(member);
  }
  candidates.sort(compareMemberStrength);
  return candidates.find((m) => tierOf(m.model) !== "fastest") ?? candidates[0];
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
