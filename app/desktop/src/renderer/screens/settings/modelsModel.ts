// Leads' and Agents' picks (Settings › AI's Models, a bot's Models) in words and options: Auto, or a model of a
// connected company pinned at a reasoning level. The hub lists the models (`ai_picks_get`'s `models`: those switched on
// in Settings › AI, a fast mode its own entry, each with the levels it takes, and any a pick still names once switched
// off); the menus offer only those (ModelMenu.tsx).
import type { AiCompany, AiModel, AiPick, AiPickPart, AiPicksGetOutput, Effort } from "../../../shared/contracts";
import { effortsOf, nearestBelow } from "../../../shared/efforts";

/** A reasoning level as the app writes it, everywhere: low, medium, high, xhigh, max. */
export const EFFORT_WORD: Record<Effort, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };

const COMPANY_NAME: Record<string, string> = { claude: "Claude", google: "Google Antigravity", openai: "OpenAI" };
export const companyName = (c: AiCompany): string => COMPANY_NAME[c] ?? c;

/** The picker's value for Auto, and for a bot's "follow the workspace's". */
export const AUTO = "auto";
export const WORKSPACE = "workspace";

/** A model's value in a picker: its id, `+fast` for its fast mode. */
export const modelKey = (m: { model?: string; id?: string; fast?: true | undefined }): string => `${m.model ?? m.id ?? ""}${m.fast === true ? "+fast" : ""}`;

/** A pick's value in a picker. */
export const pickKey = (p: AiPick): string => ("model" in p ? modelKey(p) : AUTO);

/** The listed model a pin names, if the hub lists it now. */
export const modelOf = (models: readonly AiModel[], p: { model: string; fast?: true | undefined }): AiModel | undefined =>
  models.find((m) => m.id === p.model && (m.fast === true) === (p.fast === true));

/** A model's short name: the hub's, else its id (a pin on a company no longer connected). */
export const nameOf = (models: readonly AiModel[], p: { model: string; fast?: true | undefined }): string =>
  modelOf(models, p)?.name ?? `${p.model}${p.fast === true ? " (fast)" : ""}`;

/**
 * Why a pick's model is listed though it isn't offered (`ai_picks_get`'s `off`): its company isn't connected now (none of
 * its models is offered, as a connected company always keeps one on), else it is off in Settings › AI (switched off,
 * or an added ID removed) and keeps running.
 */
export function offWords(models: readonly AiModel[], model: Pick<AiModel, "company">): string {
  const connected = models.some((m) => m.off !== true && m.company === model.company);
  return connected ? "Off in Settings › AI · still runs here" : `${companyName(model.company)} isn't connected`;
}

/** The levels a pinned model takes, lowest first. */
export const effortsFor = (models: readonly AiModel[], p: { model: string; fast?: true | undefined }): Effort[] => modelOf(models, p)?.efforts ?? effortsOf(p.model);

/** What Auto runs on now, in a word or two: the strongest model for leads; the lead's pick for agents. */
export function autoWords(view: Pick<AiPicksGetOutput, "autoLead" | "models">, part: AiPickPart): string {
  if (part === "agents") return "lead picks";
  return view.autoLead === undefined ? "" : nameOf(view.models, view.autoLead);
}

/** A pick in a few words: "Auto · Opus 5.5", "GPT-6.2 Sol · high reasoning". */
export function pickWords(view: Pick<AiPicksGetOutput, "autoLead" | "models">, part: AiPickPart, p: AiPick): string {
  if (!("model" in p)) {
    const more = autoWords(view, part);
    return more === "" ? "Auto" : `Auto · ${more}`;
  }
  return `${nameOf(view.models, p)} · ${EFFORT_WORD[p.reasoning]} reasoning`;
}

/** The pick a picker's value makes: Auto, or the model at the level it had, the nearest it takes, else its default. */
export function pickOf(key: string, models: readonly AiModel[], was: AiPick | undefined): AiPick {
  if (key === AUTO) return { auto: true };
  const m = models.find((x) => modelKey(x) === key);
  const [id, fast] = key.endsWith("+fast") ? [key.slice(0, -"+fast".length), true] : [key, false];
  const efforts = m?.efforts ?? effortsOf(id);
  const reasoning = was !== undefined && "model" in was && efforts.length > 0 ? nearestBelow(efforts, was.reasoning) : (m?.defaultEffort ?? "high");
  return { model: id, ...(fast ? { fast: true as const } : {}), reasoning };
}

/**
 * The company a model ID is of, for a pin on one the hub no longer lists, as the hub tells (shared/ai_models.ts
 * `companyOf`): a runner's prefix, else the ID after the last `/` (`cyber/claude-mythos-5-2` is Claude's).
 */
export function guessCompany(id: string): AiCompany {
  if (id.startsWith("antigravity/")) return "google";
  if (id.startsWith("openai/")) return "openai";
  const bare = id.slice(id.lastIndexOf("/") + 1);
  if (bare.startsWith("gemini-")) return "google";
  if (bare.startsWith("gpt-")) return "openai";
  return "claude";
}
