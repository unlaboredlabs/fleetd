// The models a person picks from in Settings › AI (Leads and Agents, a workspace's and a bot's), and how a pick
// resolves: pure, so the hub, the apps and fleetd cloud (`fleetd/shared/ai_models`) read one answer.
//
// The list is fleetd's own, the newest model of each family only, strongest first within a company: Claude, Google
// Antigravity, OpenAI. Fast mode is its own entry (`fast: true`) on the model that has it. A pick is Auto or a model
// with a reasoning level; a bot's own pick wins over the workspace's, and Auto resolves to the strongest model of a
// connected company that Claude hasn't refused.
import type { AiCompany, AiModel, AiModelRef, AiPick, Effort } from "./contracts.ts";
import { effortsOf, nearestBelow } from "./efforts.ts";

/** How strong a model is for the lead's guide: strongest, strong, fast or fastest. */
export type Tier = "strongest" | "strong" | "fast" | "fastest";

type Entry = { id: string; name: string; company: AiCompany; tier: Tier; fast?: boolean };

/** Every model fleetd offers, strongest first within each company. */
export const CATALOG: readonly Entry[] = [
  { id: "claude-opus-5-5", name: "Opus 5.5", company: "claude", tier: "strongest" },
  { id: "claude-opus-5-5", name: "Opus 5.5 Fast", company: "claude", tier: "strongest", fast: true },
  { id: "claude-fable-5-1", name: "Fable 5.1", company: "claude", tier: "strong" },
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5", company: "claude", tier: "fast" },
  { id: "claude-haiku-5-5", name: "Haiku 5.5", company: "claude", tier: "fastest" },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", company: "google", tier: "strongest" },
  { id: "gemini-4-argon", name: "Gemini 4 Argon", company: "google", tier: "strong" },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", company: "google", tier: "fast" },
  { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", company: "google", tier: "fastest" },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", company: "openai", tier: "strongest" },
  { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", company: "openai", tier: "strong" },
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", company: "openai", tier: "fast" },
  { id: "gpt-6-luna", name: "GPT-6 Luna", company: "openai", tier: "fastest" },
];

/** The companies, in the order Settings › AI lists them and Auto prefers them. */
export const COMPANIES: readonly AiCompany[] = ["claude", "google", "openai"];

/** The level a pinned model starts at: high, or the nearest below it the model takes. */
export const defaultEffortOf = (model: string): Effort => nearestBelow(effortsOf(model), "high");

/** How strong a model is; one fleetd doesn't list counts as strong. */
export const tierOf = (model: string): Tier => CATALOG.find((e) => e.id === model)?.tier ?? "strong";

/** Which company runs `model`: Antigravity's Gemini models (or one it names), OpenAI's through fx, else Claude. */
export function companyOf(model: string): AiCompany {
  if (/^(gemini-|antigravity\/)/u.test(model)) return "google";
  if (/^(gpt-|openai\/)/u.test(model)) return "openai";
  return "claude";
}

/** Older names of a family's model, by their short name: an agent row of one started before still reads well. */
const OLDER: Record<string, string> = {
  "claude-opus-5": "Opus 5",
  "claude-opus-4-8": "Opus 4.8",
  "claude-fable-5": "Fable 5",
  "claude-sonnet-5": "Sonnet 5",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-5.6-luna": "GPT-5.6 Luna",
};

/** A model's short name ("Opus 5.5", "Opus 5.5 Fast"): fleetd's own, else the id itself without its runner's prefix. */
export function shortName(model: string, fast = false): string {
  const entry = CATALOG.find((e) => e.id === model && (e.fast ?? false) === fast) ?? CATALOG.find((e) => e.id === model);
  const name = entry?.name.replace(/ Fast$/u, "") ?? OLDER[model] ?? model.replace(/^(antigravity|openai)\//u, "");
  return fast ? `${name} Fast` : name;
}

/** The catalog's entries of `companies`, each with its levels; `refused` (model id to Claude's words) marks them. */
export function listModels(companies: readonly AiCompany[], refused: ReadonlyMap<string, string> = new Map()): AiModel[] {
  return CATALOG.filter((e) => companies.includes(e.company)).map((e) => {
    const why = refused.get(e.id);
    return {
      id: e.id,
      ...(e.fast === true ? { fast: true as const } : {}),
      name: e.name,
      company: e.company,
      efforts: effortsOf(e.id),
      defaultEffort: defaultEffortOf(e.id),
      ...(why !== undefined ? { refused: why } : {}),
    };
  });
}

/** Whether `model` (with `fast`) is one fleetd offers, or one a runner names itself (`antigravity/…`, `openai/…`). */
export function known(model: string, fast = false): boolean {
  if (/^(antigravity|openai)\/\S+$/u.test(model)) return !fast;
  return CATALOG.some((e) => e.id === model && (e.fast ?? false) === fast) || (!fast && OLDER[model] !== undefined);
}

/** What a pick runs on, once resolved: a model, fast or not, at a level it takes. */
export type RunsOn = { model: string; fast: boolean; effort: Effort };

/** A pick's model at a level it takes. */
export const pinned = (p: { model: string; fast?: boolean; reasoning: Effort }): RunsOn => ({
  model: p.model,
  fast: p.fast === true,
  effort: nearestBelow(effortsOf(p.model), p.reasoning),
});

/** The pick in force: the bot's own, else the workspace's, else Auto. */
export const resolvePick = (bot: AiPick | undefined, workspace: AiPick | undefined): AiPick => bot ?? workspace ?? { auto: true };

/**
 * What Auto runs on: the strongest model of the first connected company (Claude, then Google, then OpenAI) that
 * Claude hasn't refused, never a fast mode, at its default level. Nothing connected or everything refused: Opus 5.5,
 * which a machine's own Claude login runs.
 */
export function autoModel(companies: readonly AiCompany[], refused: ReadonlyMap<string, string> = new Map()): RunsOn {
  for (const company of COMPANIES) {
    if (!companies.includes(company)) continue;
    const found = CATALOG.find((e) => e.company === company && e.fast !== true && !refused.has(e.id));
    if (found) return { model: found.id, fast: false, effort: defaultEffortOf(found.id) };
  }
  return { model: "claude-opus-5-5", fast: false, effort: "high" };
}

/** What a resolved pick runs on: a pin's model, or Auto's. */
export const runsOnPick = (pick: AiPick, companies: readonly AiCompany[], refused?: ReadonlyMap<string, string>): RunsOn =>
  "model" in pick ? pinned(pick) : autoModel(companies, refused);

/** As a ref the apps show (`autoLead`). */
export const refOf = (on: RunsOn): AiModelRef => ({ model: on.model, ...(on.fast ? { fast: true as const } : {}) });

const TIER_WORDS: Record<Tier, string> = {
  strongest: "the strongest: design, architecture, reviews and anything subtle (concurrency, auth and secrets, data loss)",
  strong: "strong and quicker: most everyday work",
  fast: "fast: small, clear changes with a plain spec",
  fastest: "the fastest: mechanical edits, renames, doc fixes, lookups",
};

/**
 * fleetd's own guide for a lead whose agents are on Auto: each model it may name, one line each, strongest first,
 * fast modes left out (a person names one when they want it).
 */
export function autoGuide(models: readonly AiModel[]): string {
  return models
    .filter((m) => m.fast !== true && m.refused === undefined)
    .map((m) => {
      return `- \`${m.id}\` (${m.name}): ${TIER_WORDS[tierOf(m.id)]}. Reasoning: ${m.efforts.join(", ")}.`;
    })
    .join("\n");
}

/** A pick as the person reads it: "Auto", or "Opus 5.5, high reasoning". */
export const pickWords = (on: RunsOn): string => `${shortName(on.model, on.fast)}, ${on.effort} reasoning`;
