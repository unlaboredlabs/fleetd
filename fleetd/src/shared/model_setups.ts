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
const anyOf = (names: readonly string[]) => `(?:${[...new Set(names)].sort((a, b) => b.length - a.length).map(escaped).join("|")})(?![A-Za-z])`;
/** The words of the models' names: "Opus", "Neon", "GPT-6.3". */
const WORDS = FALLBACK.flatMap((m) => [...m.name.split(" ").filter((w) => /[A-Za-z]{3}/u.test(w)), ...(m.name.startsWith("GPT-") ? ["GPT"] : [])]);
/**
 * A model by its id, its full name, a family and a version ("opus 5.6", "gpt 6.3"), or a name that is only ever a
 * model's, however it is written: a line with one is about models as it stands ("No Opus 5.6.", "opus is banned").
 */
const SURE = new RegExp(`(?<![\\w-])(?:${anyOf([...FALLBACK.flatMap((m) => [m.id, m.name]), "Opus", "Sonnet", "Mythos", "Astra", "Grok"])}|(?:haiku|fable|gemini|gpt)[ -]?\\d)`, "iu");
/** Two that are everyday words in lowercase ("a haiku in the notes"), and a model's name capitalised ("Risky PRs: Fable."). */
const CAPITAL = /(?<![\w-])(?:Haiku|Fable)(?![A-Za-z])/u;
/** Any word of a model's name, which may name other things too ("neon", "sol", "Gemini"). */
const NAMED = new RegExp(`(?<![\\w-])${anyOf(WORDS)}`, "iu");
/** What a line about who does the work speaks of; such a name alone ("the Gemini relay's port") is no rule. */
const WORK = /\b(?:models?|leads?|agents?|writers?|review(?:s|ers?|ed|ing)?|reasoning|effort|default|always|never|only|prefer|pick|use|uses|runs?|work|tasks?|no|not|for|all|every\w*|avoid|assign|ban(?:s|ned)?|stop|skip|forbidden|allowed|off|instead|don['’]t|changes?|PRs?|code|coding|fix(?:es)?|handles?|does|writes?)\b/iu;
const LEVELS = "(?:low|medium|high|xhigh|max)";
/** A level that ends what is said or goes on to say for what: "on low.", "high for reviews"; not "high priority". */
const ENDS = `${LEVELS}\\b(?=\\s*(?:$|[.,;:!?)]|(?:for|when|and|or|by|unless|if)\\b))`;
/** A reasoning level said as one: "high reasoning", "at medium", "tasks on low". */
const LEVEL = new RegExp(`\\b${LEVELS}\\b[\\s,]+(?:reasoning|effort|thinking)\\b|\\b(?:reasoning|effort|thinking)\\b[^.]{0,24}\\b${LEVELS}\\b|\\bat ${LEVELS}\\b|\\bon ${ENDS}`, "iu");
/** A level beside who works at it, with neither "at" nor "effort": "Agents: medium for small, high for hard work". */
const WHO = /\b(?:agents?|writers?|leads?|review(?:s|ers?))\b/iu;
const PLAIN = new RegExp(`(?<![\\w-])${ENDS}`, "iu");

/** Whether a line of memory says which model or reasoning level work runs at, by the names fleetd knows. */
export const speaksOfModels = (line: string): boolean => SURE.test(line) || CAPITAL.test(line) || ((NAMED.test(line) || LEVEL.test(line)) && WORK.test(line)) || (PLAIN.test(line) && WHO.test(line));
