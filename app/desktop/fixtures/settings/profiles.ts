// The hub's task profiles as profiles_list answers them (W146), for Settings › Hub › Every project › Agents and each
// project's Agents page: high (the default), medium as a hub migrates it, and a fast one on Opus.
import type { Fixture } from "../kit/fixture.ts";
import { asText, isObject, type JsonObject } from "../kit/json.ts";

const PROFILE_AT = "2026-10-19T10:00:00.000Z";

/** The hub's profiles: high (the default), medium as migrated, and a fast one on Opus. */
export const PROFILES: JsonObject[] = [
  { id: 1, name: "high", model: "claude-opus-5-5", effort: "high", fast: false, default: true, updatedAt: PROFILE_AT },
  { id: 2, name: "medium", model: "claude-opus-5-5", effort: "medium", fast: false, default: false, updatedAt: PROFILE_AT },
  { id: 3, name: "quick", model: "claude-opus-5-5", effort: "low", fast: true, default: false, updatedAt: PROFILE_AT },
];

/** fleetd's own model list, as a hub without an API key answers: Claude's, then Google Antigravity's and OpenAI's. */
const MODELS: JsonObject[] = [
  ["claude-opus-5-5", "Claude Opus 5.5", true],
  ["claude-fable-5-1", "Claude Fable 5.1", false],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5", false],
  ["claude-haiku-5-5", "Claude Haiku 5.5", false],
  ["claude-fable-5", "Claude Fable 5", false],
  ["claude-opus-5", "Claude Opus 5", true],
  ["claude-sonnet-5", "Claude Sonnet 5", false],
  ["claude-opus-4-8", "Claude Opus 4.8", true],
  ["gemini-4-neon", "Gemini 4 Neon (Antigravity)", false],
  ["gemini-4-argon", "Gemini 4 Argon (Antigravity)", false],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen (Antigravity)", false],
  ["gemini-3.8-flash", "Gemini 3.8 Flash (Antigravity)", false],
  ["gpt-6.2-sol", "GPT-6.2 Sol (OpenAI)", false],
  ["gpt-6.3-astra", "GPT-6.3 Astra (OpenAI)", false],
  ["gpt-6-luna", "GPT-6 Luna (OpenAI)", false],
  ["grok-4.7", "Grok 4.7 (Grok Build)", false],
  ["grok-4.6", "Grok 4.6 (Grok Build)", false],
].map(([id, displayName, fast]) => ({ id, displayName, fast }) as JsonObject);

/** The workspace's Which profile for what, as a hub folds the old notes into it. */
export const GUIDE = [
  "high: The default: design, architecture and anything subtle. When in doubt, this one.",
  "medium: Only for mechanical work: dead-code deletions, renames, doc fixes, plain wiring, cleanup.",
  "quick: Small, clear fixes where speed matters.",
].join("\n");

export const profilesList = (allowed?: string[]): JsonObject => ({
  profiles: PROFILES,
  guide: GUIDE,
  models: MODELS,
  modelsFrom: "builtin",
  efforts: ["low", "medium", "high", "xhigh", "max"],
  ...(allowed === undefined ? {} : { allowed }),
});


const ALL: string[] = ["low", "medium", "high", "xhigh", "max"];
const TO_XHIGH: string[] = ["low", "medium", "high", "xhigh"];
const TO_HIGH: string[] = ["low", "medium", "high"];

/** One model of a company's list, as ai_models_get answers it. */
const row = (company: string, id: string, name: string, efforts: string[], hint: string, enabled: boolean, more: JsonObject = {}): JsonObject => ({
  company,
  id,
  name,
  efforts,
  defaultEffort: "high",
  ...(hint === "" ? {} : { hint }),
  enabled,
  ...more,
});
/**
 * Each company's whole list (shared/ai_models.ts): the newest Opus, Fable, Neon and GPT Sol on, Sonnet switched on,
 * a model ID added behind a proxy's routing prefix, and each model's faster speeds, on a workspace with an OpenAI key.
 */
const CATALOG: JsonObject[] = [
  row("claude", "claude-opus-5-5", "Opus 5.5", ALL, "best for UI and taste", true, { speeds: ["fast"] }),
  row("claude", "claude-opus-5", "Opus 5", ALL, "best for UI and taste", false, { speeds: ["fast"] }),
  row("claude", "claude-fable-5-2", "Fable 5.2", ALL, "for critical work, costly", true),
  row("claude", "claude-sonnet-5-5", "Sonnet 5.5", ALL, "quick, everyday work", true),
  row("claude", "claude-haiku-5-5", "Haiku 5.5", ALL, "fastest, cheapest", false),
  row("claude", "cyber/claude-mythos-5-2", "cyber/Mythos 5.2", ALL, "", true, { custom: true }),
  row("google", "gemini-4-neon", "Gemini 4 Neon", TO_XHIGH, "best for hard engineering", true),
  row("google", "gemini-4-argon", "Gemini 4 Argon", TO_HIGH, "strong and quicker", false),
  row("google", "gemini-4-hydrogen", "Gemini 4 Hydrogen", TO_XHIGH, "fast", false),
  row("google", "gemini-3.8-flash", "Gemini 3.8 Flash", TO_HIGH, "fastest, cheapest", false),
  row("openai", "gpt-6.2-sol", "GPT-6.2 Sol", ALL, "deep reasoning", true, { speeds: ["fast", "ultrafast"] }),
  row("openai", "gpt-6.3-astra", "GPT-6.3 Astra", ALL, "strong and quicker", false, { speeds: ["fast"] }),
  row("openai", "gpt-6.1-terra", "GPT-6.1 Terra", ALL, "fast", false, { speeds: ["fast"] }),
  row("openai", "gpt-6-luna", "GPT-6 Luna", ALL, "fastest, cheapest", false, { speeds: ["fast"] }),
  row("xai", "grok-4.7", "Grok 4.7", TO_XHIGH, "", true),
  row("xai", "grok-4.6", "Grok 4.6", TO_XHIGH, "", false),
];

/** The models switched on, as ai_picks_get answers them. */
export const AI_MODELS: JsonObject[] = CATALOG.filter((m) => m["enabled"] === true).map(({ enabled: _on, custom: _added, ...m }) => m);

/** Settings › AI's Models to pick from (ai_models_get): every company connected, Claude's list live. */
export function answerAiModels(f: Fixture, canEdit = true): void {
  f.answer("ai_models_get", {}, {
    canEdit,
    companies: ["claude", "google", "openai", "xai"].map((company) => ({
      company,
      connected: true,
      source: company === "claude" ? "live" : "fallback",
      models: CATALOG.filter((m) => m["company"] === company).map(({ company: _c, ...m }) => (m["id"] === "claude-opus-5-5" ? { ...m, pinned: true } : m)),
    })),
  });
}

/**
 * Settings › AI's Models and each bot's (ai_picks_get): Leads pinned to Opus 5.5 at high, Agents on Auto, the bots
 * following the workspace's.
 */
export function answerAiPicks(f: Fixture): void {
  const view: JsonObject = {
    leads: { model: "claude-opus-5-5", reasoning: "high" },
    agents: { auto: true },
    autoLead: { model: "claude-opus-5-5" },
    models: AI_MODELS,
  };
  f.answer("ai_picks_get", {}, view);
  answerAiModels(f);
  const projects = isObject(f.snapshot) && Array.isArray(f.snapshot["projects"]) ? f.snapshot["projects"].filter(isObject) : [];
  for (const p of projects) f.answer("ai_picks_get", { machineId: asText(p["machineId"]), projectId: asText(p["projectId"]) }, { ...view, bot: {} });
}
