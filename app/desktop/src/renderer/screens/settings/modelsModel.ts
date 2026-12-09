// Leads' and Agents' picks (Settings › AI's Models, a bot's Models) in words and options: Auto, or a model of a
// connected company pinned at a reasoning level. The hub lists the models (`ai_picks_get`'s `models`: the newest of
// each family, a fast mode its own entry, each with the levels it takes); the pickers offer only those.
import type { AiCompany, AiModel, AiPick, AiPickPart, AiPicksGetOutput, Effort } from "../../../shared/contracts";
import { effortsOf, nearestBelow } from "../../../shared/efforts";

export const EFFORT_WORD: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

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

/** The levels a pinned model takes, lowest first. */
export const effortsFor = (models: readonly AiModel[], p: { model: string; fast?: true | undefined }): Effort[] => modelOf(models, p)?.efforts ?? effortsOf(p.model);

/** What Auto runs on now, in a word or two: the strongest model for leads; the lead's pick for agents. */
export function autoWords(view: Pick<AiPicksGetOutput, "autoLead" | "models">, part: AiPickPart): string {
  if (part === "agents") return "lead picks";
  return view.autoLead === undefined ? "" : nameOf(view.models, view.autoLead);
}

/** A pick in a few words: "Auto · Opus 5.5", "GPT-6.2 Sol · High reasoning". */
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
 * The models a picker lists, by company in the hub's order. One Claude refused for the account says Refused, and why
 * in its hover; picking it again tries it again (Auto skips it meanwhile).
 */
export function modelOptions(models: readonly AiModel[], current: AiPick | undefined): { value: string; label: string; textValue: string; group: string; title?: string }[] {
  const listed = models.map((m) => ({
    value: modelKey(m),
    label: m.refused === undefined ? m.name : `${m.name} · Refused`,
    textValue: m.name,
    group: companyName(m.company),
    ...(m.refused === undefined ? {} : { title: m.refused }),
  }));
  // A pin on a model the hub no longer lists (its company signed out) still shows as what it is.
  if (current !== undefined && "model" in current && modelOf(models, current) === undefined) {
    const name = nameOf(models, current);
    listed.push({ value: modelKey(current), label: name, textValue: name, group: "Not connected" });
  }
  return listed;
}
