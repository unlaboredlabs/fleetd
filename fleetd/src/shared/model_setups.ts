// fleetd's recommended model setups (Settings › AI & models, Recommended setup): which model leads, which the agents
// and the reviews use, and the rules each adds to memory. To change a setup, change its words here: nothing in the code
// reads a rule. A setup turned on keeps the words it was turned on with until a person turns it on again.
import type { AiCompany } from "./contracts.ts";
import { FALLBACK } from "./ai_models.ts";

export type ModelSetup = {
  id: string;
  /** Every provider it needs connected. */
  companies: readonly AiCompany[];
  /** The workspace's Leads pick, at high. */
  lead: string;
  agents: readonly string[];
  reviews: readonly string[];
  /** The reviews in a few words, under their models: a normal change, then a risky one, a line each. */
  reviewed: string;
  /** Its rules, each one line of memory. */
  rules: readonly string[];
};

const OPUS = "claude-opus-5-6";
const ASTRA = "gpt-6.3-astra";
const NEON = "gemini-4-neon";

/** The one recommended first; those with more providers come before those with fewer. */
export const MODEL_SETUPS: readonly ModelSetup[] = [
  {
    id: "claude-openai-google",
    companies: ["claude", "openai", "google"],
    lead: OPUS,
    agents: [OPUS, ASTRA],
    reviews: [NEON, OPUS, ASTRA],
    reviewed: "One, not the writer's model\nNeon and one more for risky changes",
    rules: [
      "Agents run on Opus 5.6 or GPT-6.3 Astra: high for hard work, medium for small, clear changes.",
      "A normal change gets one reviewer, on a different model than the one that wrote it: Gemini 4 Neon, Opus 5.6 or GPT-6.3 Astra, at medium when the change is small and clear.",
      "A risky change (deletes data, sign-ins and secrets, money) gets two reviewers at high: Gemini 4 Neon, and whichever of Opus 5.6 and GPT-6.3 Astra didn't write it.",
    ],
  },
  {
    id: "claude-openai",
    companies: ["claude", "openai"],
    lead: OPUS,
    agents: [OPUS, ASTRA],
    reviews: [OPUS, ASTRA],
    reviewed: "One, not the writer's model\nBoth for risky changes",
    rules: [
      "Agents run on Opus 5.6 or GPT-6.3 Astra: high for hard work, medium for small, clear changes.",
      "A normal change gets one reviewer, on the model that didn't write it: GPT-6.3 Astra reviews Opus 5.6's work and Opus 5.6 reviews GPT-6.3 Astra's, at medium when the change is small and clear.",
      "A risky change (deletes data, sign-ins and secrets, money) gets two reviewers at high: one on Opus 5.6 and one on GPT-6.3 Astra.",
    ],
  },
  {
    id: "claude-google",
    companies: ["claude", "google"],
    lead: OPUS,
    agents: [OPUS],
    reviews: [NEON, OPUS],
    reviewed: "Neon for normal changes\nBoth for risky changes",
    rules: [
      "Agents run on Opus 5.6: high for hard work, medium for small, clear changes.",
      "A normal change gets one reviewer, on Gemini 4 Neon, at medium when the change is small and clear.",
      "A risky change (deletes data, sign-ins and secrets, money) gets two reviewers at high: one on Gemini 4 Neon and one on Opus 5.6.",
    ],
  },
  {
    id: "openai-google",
    companies: ["openai", "google"],
    lead: ASTRA,
    agents: [ASTRA],
    reviews: [NEON, ASTRA],
    reviewed: "Neon for normal changes\nBoth for risky changes",
    rules: [
      "Agents run on GPT-6.3 Astra: high for hard work, medium for small, clear changes.",
      "A normal change gets one reviewer, on Gemini 4 Neon, at medium when the change is small and clear.",
      "A risky change (deletes data, sign-ins and secrets, money) gets two reviewers at high: one on Gemini 4 Neon and one on GPT-6.3 Astra.",
    ],
  },
  {
    id: "claude",
    companies: ["claude"],
    lead: OPUS,
    agents: [OPUS],
    reviews: [OPUS],
    reviewed: "One reviewer\nTwo for risky changes",
    rules: [
      "Agents run on Opus 5.6: high for hard work, medium for small, clear changes.",
      "A normal change gets one reviewer, on Opus 5.6, at medium when the change is small and clear.",
      "A risky change (deletes data, sign-ins and secrets, money) gets two separate reviewers, both on Opus 5.6 at high.",
    ],
  },
  {
    id: "openai",
    companies: ["openai"],
    lead: ASTRA,
    agents: [ASTRA],
    reviews: [ASTRA],
    reviewed: "One reviewer\nTwo for risky changes",
    rules: [
      "Agents run on GPT-6.3 Astra: high for hard work, medium for small, clear changes.",
      "A normal change gets one reviewer, on GPT-6.3 Astra, at medium when the change is small and clear.",
      "A risky change (deletes data, sign-ins and secrets, money) gets two separate reviewers, both on GPT-6.3 Astra at high.",
    ],
  },
];

/** The models a setup names, each once. */
export const setupModels = (s: Pick<ModelSetup, "lead" | "agents" | "reviews">): string[] => [...new Set([s.lead, ...s.agents, ...s.reviews])];

/**
 * The setups that fit: every provider connected and every model listed (`has`), the recommended one first. With Google
 * connected its reviews join each setup, so the same setup without them isn't offered beside it.
 */
export function fittingSetups(connected: readonly AiCompany[], has: (model: string) => boolean, all: readonly ModelSetup[] = MODEL_SETUPS): ModelSetup[] {
  const fit = all.filter((s) => s.companies.every((c) => connected.includes(c)) && setupModels(s).every(has));
  const withGoogle = (s: ModelSetup) => fit.some((o) => o.companies.length === s.companies.length + 1 && o.companies.includes("google") && s.companies.every((c) => o.companies.includes(c)));
  return fit.filter((s) => s.companies.includes("google") || !withGoogle(s));
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** Each model's id and name, and the words of its name that say which one ("Opus", "Astra", "GPT-6.3"). */
const NAMED = new RegExp(
  `(?<![\\w-])(?:${[
    ...new Set(FALLBACK.flatMap((m) => [m.id, m.name, ...m.name.split(" ").filter((w) => /[A-Za-z]{3}/u.test(w)), ...(m.name.startsWith("GPT-") ? ["GPT"] : [])])),
  ]
    .sort((a, b) => b.length - a.length)
    .map(escaped)
    .join("|")})(?![A-Za-z])`,
  "u",
);
/** The families people also write in lowercase, which are no everyday words ("opus", not "sol" or "carbon"). */
const LOWER = /(?<![\w-])(?:opus|sonnet|haiku|fable|mythos|astra|gemini|grok|gpt)(?![A-Za-z])/iu;
/** What a line about who does the work speaks of; a name alone ("the Gemini relay's port") is no rule. */
const WORK = /\b(?:models?|leads?|agents?|writers?|review(?:s|ers?|ed|ing)?|reasoning|effort|default|always|never|only|prefer|pick|use|uses|runs?|work|tasks?)\b/iu;
/** A reasoning level said as one: "high reasoning", "at medium", "reviewers on low". */
const LEVEL = /\b(?:low|medium|high|xhigh|max)\b[\s,]+(?:reasoning|effort|thinking)\b|\b(?:reasoning|effort|thinking)\b[^.]{0,24}\b(?:low|medium|high|xhigh|max)\b|\bat (?:low|medium|high|xhigh|max)\b/iu;

/** Whether a line of memory says which model or reasoning level work runs at, by the names fleetd knows. */
export const speaksOfModels = (line: string): boolean => ((NAMED.test(line) || LOWER.test(line)) && WORK.test(line)) || (LEVEL.test(line) && WORK.test(line));
