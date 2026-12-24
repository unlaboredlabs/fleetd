// Leads' and Agents' picks (Settings › AI's Models, a bot's Models) in words and options: Auto, or a model of a
// connected company pinned at a reasoning level and a speed. The hub lists the models (`ai_picks_get`'s `models`: those
// switched on in Settings › AI, each with the levels it takes and the faster speeds it offers here, and any a pick still
// names once switched off; an older hub lists a fast mode as its own entry); the menus offer only those (ModelMenu.tsx).
import type { AiCompany, AiModel, AiPick, AiPickPart, AiPicksGetOutput, Effort } from "../../../shared/contracts";
import { companyConnection, connectionCompany, connectionModel, isConnectionModel } from "../../../shared/connections";
import { effortsOf, nearestBelow } from "../../../shared/efforts";
import { modelName, ranName } from "../../../shared/modelLabel";

/** A reasoning level as the app writes it, everywhere: low, medium, high, xhigh, max. */
export const EFFORT_WORD: Record<Effort, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };

const COMPANY_NAME: Record<string, string> = { claude: "Claude", google: "Google Antigravity", openai: "OpenAI", xai: "Grok Build" };
export const companyName = (c: AiCompany): string => COMPANY_NAME[c] ?? c;

/** Whose a listed model is, for a picker's headings: its endpoint's, else its company's. Two endpoints stay apart
 * though they serve the same model or have the same name. */
export const groupOf = (m: Pick<AiModel, "company" | "connection">): string => (m.connection === undefined ? m.company : connectionCompany(m.connection.id));
/** Empty for a pin on an endpoint the hub no longer names. */
export const groupName = (m: Pick<AiModel, "company" | "connection">): string => m.connection?.name ?? (companyConnection(m.company) === undefined ? companyName(m.company) : "");

/** The picker's value for Auto, and for a bot's "follow the workspace's". */
export const AUTO = "auto";
export const WORKSPACE = "workspace";

/** A speed a pick runs at besides Standard: Fast (Claude's fast mode, OpenAI's Fast) or Ultrafast (OpenAI's). */
export type Speed = "fast" | "ultrafast";
export const SPEED_WORD: Record<Speed, string> = { fast: "Fast", ultrafast: "Ultrafast" };
/** The note a model with speeds says: plainly, that a faster speed costs more. */
export const speedCost = (speeds: readonly Speed[]): string => (speeds.includes("ultrafast") ? "Faster costs more" : "Fast costs more");

/** What an Ultrafast pick says where the workspace's OpenAI isn't an API key (the hub runs it in Fast there). */
export const ULTRAFAST_AS_FAST = "Ultrafast runs only on the workspace's OpenAI API key; this runs in Fast.";

type Sped = { fast?: true | undefined; ultrafast?: true | undefined };

/** A pick's speed: Ultrafast, Fast, else none (Standard). */
export const speedOf = (p: Sped): Speed | undefined => (p.ultrafast === true ? "ultrafast" : p.fast === true ? "fast" : undefined);
/** A speed as a pick's flags: `fast` or `ultrafast`, none for Standard. */
export const speedFlags = (speed: Speed | undefined): { fast?: true; ultrafast?: true } => (speed === "ultrafast" ? { ultrafast: true } : speed === "fast" ? { fast: true } : {});

/** The faster speeds a listed model offers here, Fast first; an older hub's fast-mode entry offers none of its own. */
export const speedsOf = (m: Pick<AiModel, "speeds">): Speed[] => (m.speeds ?? []).filter((s): s is Speed => s === "fast" || s === "ultrafast");

/** A model's value in a picker: its id (`+fast` for an older hub's fast-mode entry); a pick's, with its speed. */
export const modelKey = (m: { model?: string; id?: string } & Sped): string => {
  const speed = speedOf(m);
  return `${m.model ?? m.id ?? ""}${speed === undefined ? "" : `+${speed}`}`;
};

/** A pick's value in a picker. */
export const pickKey = (p: AiPick): string => ("model" in p ? modelKey(p) : AUTO);

/** An older hub's own entry for a pin's fast mode. */
const fastEntry = (models: readonly AiModel[], p: { model: string } & Sped): AiModel | undefined =>
  p.fast === true ? models.find((m) => m.id === p.model && m.fast === true) : undefined;

/** The listed model a pin names, if the hub lists it now: its one row (an older hub's fast-mode entry for a Fast pin). */
export const modelOf = (models: readonly AiModel[], p: { model: string } & Sped): AiModel | undefined =>
  fastEntry(models, p) ?? models.find((m) => m.id === p.model && m.fast !== true);

/** A model's short name: the hub's, else its own id (a pin on a company no longer connected). Where an endpoint and another
 * provider both have one of that name, whose it is too: "Kimi K3 from Acme". */
export const nameOf = (models: readonly AiModel[], p: { model: string } & Sped): string => {
  const listed = modelOf(models, p);
  if (listed === undefined) return ranName(undefined, p.model);
  const name = modelName(listed, models);
  const twin = models.some((x) => (x.connection ?? listed.connection) !== undefined && groupOf(x) !== groupOf(listed) && modelName(x, models) === name);
  return twin && groupName(listed) !== "" ? `${name} from ${groupName(listed)}` : name;
};

/** A pin's model and speed in words: "Opus 5.5 · Fast", "GPT-6.2 Sol". */
export const pinWords = (models: readonly AiModel[], p: { model: string } & Sped): string => {
  const speed = speedOf(p);
  return speed === undefined || fastEntry(models, p) !== undefined ? nameOf(models, p) : `${nameOf(models, p)} · ${SPEED_WORD[speed]}`;
};

/**
 * Why a pick's model is listed though it isn't offered (`ai_picks_get`'s `off`): its company isn't connected now
 * (`unconnected`, from `ai_models_get`'s `connected`; a connected company may have every model switched off), else it
 * is off in Settings › AI (switched off, or an added ID removed) and keeps running. An endpoint's model that is on there
 * (`unconnected` has its ID) waits for a machine.
 */
export function offWords(model: Pick<AiModel, "company" | "id">, unconnected: ReadonlySet<string>): string {
  if (unconnected.has(model.id)) return "No machine online can run it";
  return unconnected.has(model.company) ? `${companyName(model.company)} isn't connected` : "Off in Settings › AI & models · still runs here";
}

/** The levels a pinned model takes, lowest first. */
export const effortsFor = (models: readonly AiModel[], p: { model: string } & Sped): Effort[] => modelOf(models, p)?.efforts ?? effortsOf(p.model);

/** The level a pin runs at, none for a model that takes none. An endpoint's model may take others since it was picked: then
 * the nearest it takes, as the hub starts it. */
export const levelFor = (models: readonly AiModel[], p: { model: string; reasoning: Effort } & Sped): Effort | undefined => {
  const efforts = effortsFor(models, p);
  if (efforts.length === 0) return undefined;
  return isConnectionModel(p.model) ? nearestBelow(efforts, p.reasoning) : p.reasoning;
};

/** What Auto runs on now, in a word or two: the strongest model for leads (nothing while no provider lists it); the lead's pick for agents. */
export function autoWords(view: Pick<AiPicksGetOutput, "autoLead" | "models">, part: AiPickPart): string {
  if (part === "agents") return "lead picks";
  return view.autoLead === undefined || modelOf(view.models, view.autoLead) === undefined ? "" : pinWords(view.models, view.autoLead);
}

/** A pick in a few words: "Auto · Opus 5.5", "GPT-6.2 Sol · high reasoning", "Opus 5.5 · Fast · high reasoning". */
export function pickWords(view: Pick<AiPicksGetOutput, "autoLead" | "models">, part: AiPickPart, p: AiPick): string {
  if (!("model" in p)) {
    const more = autoWords(view, part);
    return more === "" ? "Auto" : `Auto · ${more}`;
  }
  const level = levelFor(view.models, p);
  return `${pinWords(view.models, p)}${level === undefined ? "" : ` · ${EFFORT_WORD[level]} reasoning`}`;
}

/**
 * The pick a picker's value makes: Auto, or the model at the level it had (the nearest it takes, else its default) and
 * at `speed` (an older hub's fast-mode entry, Fast).
 */
export function pickOf(key: string, models: readonly AiModel[], was: AiPick | undefined, speed?: Speed): AiPick {
  if (key === AUTO) return { auto: true };
  const m = models.find((x) => modelKey(x) === key);
  // An endpoint's own ID may end in anything, and none of its models has a speed.
  const [id, keyed] = isConnectionModel(key) ? [key, undefined] : key.endsWith("+fast") ? [key.slice(0, -"+fast".length), "fast" as const] : key.endsWith("+ultrafast") ? [key.slice(0, -"+ultrafast".length), "ultrafast" as const] : [key, undefined];
  const efforts = m?.efforts ?? effortsOf(id);
  const reasoning = was !== undefined && "model" in was && efforts.length > 0 ? nearestBelow(efforts, was.reasoning) : (m?.defaultEffort ?? "high");
  return { model: id, ...speedFlags(speed ?? keyed), reasoning };
}

/**
 * The company a model ID is of, for a pin on one the hub no longer lists, as the hub tells (shared/ai_models.ts
 * `companyOf`): a runner's prefix, else the ID after the last `/` (`cyber/claude-mythos-5-2` is Claude's). A model on
 * an endpoint is that endpoint's, whatever its ID says.
 */
export function companyOfPin(id: string): AiCompany {
  const on = connectionModel(id);
  if (on !== undefined) return connectionCompany(on.connectionId);
  if (id.startsWith("antigravity/")) return "google";
  if (id.startsWith("xai/")) return "xai";
  if (id.startsWith("openai/")) return "openai";
  const bare = id.slice(id.lastIndexOf("/") + 1);
  if (bare.startsWith("gemini-")) return "google";
  if (bare.startsWith("grok-")) return "xai";
  if (bare.startsWith("gpt-")) return "openai";
  return "claude";
}
