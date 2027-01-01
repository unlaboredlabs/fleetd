// The models a person picks from in Settings › AI (Leads and Agents, a workspace's and a bot's), which of them are on,
// and how a pick resolves: pure, so the hub, the apps and fleetd cloud (`fleetd/shared/ai_models`) read one answer.
//
// Each company's list is fleetd's own: its current models a person should pick (`listed`), those of them its live
// models list serves when fleetd can read one (a workspace key's `/models`); a live list never adds a row. Custom model
// IDs a person added join it. A model is on (`isEnabled`) by a person's switch, else by default: the newest Opus, Fable and Gemini
// Neon, and each company's newest flagship (`defaultEnabled`). The pickers, the lead's Models list and Auto use only
// enabled models. A pick is Auto or a model with a
// reasoning level and a speed (Standard, or Fast or Ultrafast where the model offers it); a bot's own pick wins over the
// workspace's, and Auto resolves to the strongest enabled model of a connected company that Claude hasn't refused, at
// Standard.
import type { AiCompany, AiModel, AiModelRef, AiPick, AiPickPart, Effort } from "./contracts.ts";
import { connectionCompany, connectionModel, isConnectionModel } from "./connections.ts";
import { effortsOf, nearestBelow } from "./efforts.ts";

/** How strong a model is for the lead's guide: strongest, strong, fast or fastest. */
export type Tier = "strongest" | "strong" | "fast" | "fastest";

/**
 * A speed a model may offer beside Standard, each the same model answering sooner for a higher price: Claude Code's
 * fast mode (`fastMode`), OpenAI's Fast and Ultrafast service tiers (`service_tier`).
 */
export type Speed = "fast" | "ultrafast";

/** The speeds in the order a picker offers them, after Standard. */
export const SPEEDS: readonly Speed[] = ["fast", "ultrafast"];

/** A pick's, a ref's, a profile's or a launch's speed, as its flags say: Ultrafast, Fast, else none (Standard). */
export const speedOf = (p: { fast?: boolean | undefined; ultrafast?: boolean | undefined }): Speed | undefined =>
  p.ultrafast === true ? "ultrafast" : p.fast === true ? "fast" : undefined;

/** A speed as the flags a pick, a ref or a launch carries: `fast` or `ultrafast`, never both; none for Standard. */
export const speedFlags = (speed: Speed | undefined): { fast?: true; ultrafast?: true } =>
  speed === "ultrafast" ? { ultrafast: true } : speed === "fast" ? { fast: true } : {};

/** A speed as the `fast` columns keep it (profiles, ai_picks, a second opinion's): 0 Standard, 1 Fast, 2 Ultrafast. */
export const speedColumn = (speed: Speed | undefined): number => (speed === "ultrafast" ? 2 : speed === "fast" ? 1 : 0);
export const columnSpeed = (n: number | string | null | undefined): Speed | undefined =>
  Number(n) === 2 ? "ultrafast" : Number(n) === 1 ? "fast" : undefined;

/** A speed's word after a model's name: "Fast", "Ultrafast". */
export const SPEED_WORD: Record<Speed, string> = { fast: "Fast", ultrafast: "Ultrafast" };

/** `replaces`: the older model this one took the row of in fleetd's list (`CURRENT`); it starts on whatever the older
 * one's switch says (`defaultEnabled`): switching an older model off was no choice about its newer version. */
type Entry = { id: string; name: string; company: AiCompany; tier: Tier; speeds?: readonly Speed[]; replaces?: string };

/**
 * A model of a company's list (`catalogOf`): fleetd's own, one its live list serves, or a custom ID a person added.
 * One row a model: `speeds` are the ones it offers beside Standard. `fast` is never set: a list from before speeds had
 * a fast mode as its own row.
 */
export type AiCatalogModel = { id: string; name: string; company: AiCompany; tier: Tier; speeds?: Speed[]; fast?: true; custom?: true };

const TIER_RANK: Record<Tier, number> = { strongest: 0, strong: 1, fast: 2, fastest: 3 };

/** How strong a family is, by the word in its id. First match wins. */
const FAMILIES: readonly { word: RegExp; tier: Tier }[] = [
  { word: /opus/u, tier: "strongest" },
  { word: /fable|mythos/u, tier: "strong" },
  { word: /sonnet/u, tier: "fast" },
  { word: /haiku/u, tier: "fastest" },
  { word: /neon/u, tier: "strongest" },
  { word: /argon/u, tier: "strong" },
  { word: /helium|hydrogen/u, tier: "fast" },
  { word: /flash|lite/u, tier: "fastest" },
  { word: /gemini-[\d.]+-pro/u, tier: "strongest" },
  { word: /sol/u, tier: "strongest" },
  { word: /astra/u, tier: "strong" },
  { word: /terra/u, tier: "fast" },
  { word: /\b(luna|mini|nano)\b/u, tier: "fastest" },
];

const familyOf = (id: string) => FAMILIES.find((f) => f.word.test(id));

const entry = (id: string, name: string, company: AiCompany, speeds: readonly Speed[] = []): Entry => {
  const family = familyOf(id);
  return { id, name, company, tier: family?.tier ?? "strong", ...(speeds.length > 0 ? { speeds } : {}) };
};

/** A newer version of a model fleetd listed (`replaced`), in its row: on as soon as fleetd lists it, until a person
 * switches it off itself. */
const newVersion = (id: string, name: string, company: AiCompany, replaced: string, speeds: readonly Speed[] = []): Entry => ({ ...entry(id, name, company, speeds), replaces: replaced });

/** Claude Code's fast mode, on the Opus models it offers it on. */
const CLAUDE_FAST: readonly Speed[] = ["fast"];
/**
 * OpenAI's service tiers, by its pricing page (2026-12-11): every current GPT model has Fast (`service_tier: "fast"`, 2×
 * Standard); GPT-6.2 Sol and Astra, GPT-6.1 Sol and GPT-6 Astra also Ultrafast (`"ultrafast"`, 3× to 6×).
 */
const OPENAI_FAST: readonly Speed[] = ["fast"];
const OPENAI_BOTH: readonly Speed[] = ["fast", "ultrafast"];

// Grok 5 Beta requires an explicit listing by the account, even for an ID previously added by hand.
export const GROK_5_BETA = "grok-5-beta";
export const isGrokBeta = (id: string) => id === GROK_5_BETA || id === `xai/${GROK_5_BETA}`;

/**
 * fleetd's own list: each company's current models a person should pick, strongest first, newest first within a tier.
 * Settings › AI lists only these (`listed`), whatever a provider's live list names; any other model a person adds by
 * its ID.
 */
const CURRENT: readonly Entry[] = [
  entry("claude-opus-5-6", "Opus 5.6", "claude"),
  entry("claude-opus-5-5", "Opus 5.5", "claude", CLAUDE_FAST),
  entry("claude-fable-5-2", "Fable 5.2", "claude"),
  entry("claude-mythos-5-2", "Mythos 5.2", "claude"),
  entry("claude-sonnet-5-6", "Sonnet 5.6", "claude"),
  entry("claude-sonnet-5-5", "Sonnet 5.5", "claude"),
  entry("claude-haiku-5-5", "Haiku 5.5", "claude"),
  entry("gemini-4-neon", "Gemini 4 Neon", "google"),
  entry("gemini-4-argon", "Gemini 4 Argon", "google"),
  entry("gemini-helium", "Gemini Helium", "google"),
  entry("gemini-4-hydrogen", "Gemini 4 Hydrogen", "google"),
  entry("gemini-4-carbon", "Gemini 4 Carbon", "google"),
  entry("gpt-6.2-sol", "GPT-6.2 Sol", "openai", OPENAI_BOTH),
  newVersion("gpt-6.3-astra", "GPT-6.3 Astra", "openai", "gpt-6.2-astra", OPENAI_FAST),
  entry("gpt-6.1-terra", "GPT-6.1 Terra", "openai", OPENAI_FAST),
  entry("gpt-6-luna", "GPT-6 Luna", "openai", OPENAI_FAST),
  entry("grok-4.7", "Grok 4.7", "xai"),
  entry("grok-4.6", "Grok 4.6", "xai"),
  entry(GROK_5_BETA, "Grok 5 Beta", "xai"),
];

/**
 * Models fleetd still knows by name and tier but no longer lists: older generations. A pick on one keeps running
 * on it, shown with a quiet note.
 */
const UNLISTED: readonly Entry[] = [
  entry("claude-opus-5", "Opus 5", "claude", CLAUDE_FAST),
  entry("claude-opus-4-8", "Opus 4.8", "claude", CLAUDE_FAST),
  entry("claude-fable-5-1", "Fable 5.1", "claude"),
  entry("claude-fable-5", "Fable 5", "claude"),
  entry("claude-sonnet-5", "Sonnet 5", "claude"),
  entry("gemini-3.8-flash", "Gemini 3.8 Flash", "google"),
  entry("gpt-6.2-astra", "GPT-6.2 Astra", "openai", OPENAI_BOTH),
  entry("gpt-6.1-sol", "GPT-6.1 Sol", "openai", OPENAI_BOTH),
  entry("gpt-6-sol", "GPT-6 Sol", "openai", OPENAI_FAST),
  entry("gpt-6-astra", "GPT-6 Astra", "openai", OPENAI_BOTH),
  entry("gpt-5.6-luna", "GPT-5.6 Luna", "openai", OPENAI_FAST),
];

/** Whether `model` is one fleetd knows but no longer lists: an older generation. `_speed` is kept for older callers. */
export const unlisted = (model: string, _speed?: Speed | boolean): boolean => UNLISTED.some((e) => e.id === model);

/** Every model fleetd knows without asking a provider: the ones it lists first, then the ones it no longer lists. */
export const FALLBACK: readonly Entry[] = [...CURRENT, ...UNLISTED];

/** The fallback list, by its older name. */
export const CATALOG = FALLBACK;

/** The companies, in the order Settings › AI lists them and Auto prefers them. */
export const COMPANIES: readonly AiCompany[] = ["claude", "google", "openai", "xai"];

/** A saved pick on a model (`ai_picks`): the workspace's (no `bot`) or a bot's, its Leads or Agents. */
export type PickUse = { model: string; part: AiPickPart; bot?: { key: string; name: string } };

/**
 * Whose picks name each model (by `modelKey`), in plain words for Settings › AI's "still used by": "the workspace's
 * agents", "Plain's lead", "Duo's lead and agents". The workspace's first, then the bots' by name.
 */
export function usedBy(picks: readonly PickUse[]): Map<string, string[]> {
  const by = new Map<string, Map<string, { name?: string; parts: Set<AiPickPart> }>>();
  for (const p of picks) {
    const key = modelKey(p.model);
    const users = by.get(key) ?? new Map<string, { name?: string; parts: Set<AiPickPart> }>();
    by.set(key, users);
    const who = p.bot?.key ?? "";
    const user = users.get(who) ?? { ...(p.bot ? { name: p.bot.name } : {}), parts: new Set<AiPickPart>() };
    users.set(who, user);
    user.parts.add(p.part);
  }
  const out = new Map<string, string[]>();
  for (const [key, users] of by) {
    const sorted = [...users.values()].sort((x, y) => (x.name === undefined ? -1 : y.name === undefined ? 1 : x.name.localeCompare(y.name)));
    out.set(
      key,
      sorted.map((u) => {
        const parts = u.parts.size === 2 ? (u.name === undefined ? "leads and agents" : "lead and agents") : u.parts.has("leads") ? (u.name === undefined ? "leads" : "lead") : "agents";
        return `${u.name === undefined ? "the workspace" : u.name}'s ${parts}`;
      }),
    );
  }
  return out;
}

/** The level a pinned model starts at: medium for Grok 5 Beta, otherwise high, or the nearest below it the model takes. */
export const defaultEffortOf = (model: string): Effort => isGrokBeta(model) ? "medium" : nearestBelow(effortsOf(model), "high");

/** How strong a model is: fleetd's own word, else its family's; one fleetd can't place counts as strong, as does each
 * on an added endpoint: nothing is guessed from its name. */
export const tierOf = (model: string): Tier => isConnectionModel(model) ? "strong" : FALLBACK.find((e) => e.id === model)?.tier ?? familyOf(bareId(model))?.tier ?? "strong";

/**
 * The speeds `model` offers beside Standard, as fleetd knows them: none for a model fleetd doesn't list by name (an ID
 * a person added, one a runner names itself), as nothing says a provider runs it faster.
 */
export const speedsOf = (model: string): readonly Speed[] => FALLBACK.find((e) => e.id === model)?.speeds ?? [];

/** A speed given as before speeds (`true` for fast mode) or as one: the speed. */
const asSpeed = (speed: Speed | boolean | undefined): Speed | undefined => (speed === true ? "fast" : speed === false ? undefined : speed);

/** A runner's own prefix: Antigravity's or Codex's. */
const RUNNER = /^(antigravity|openai|xai)\//u;

/**
 * The routing prefix a workspace's proxy reads in front of a model ID (`cyber` of `cyber/claude-mythos-5-2`): what
 * sends it to another account behind the same endpoint. None for a bare ID or a runner's own prefix. Such an ID is
 * kept whole wherever it is called.
 */
export function routeOf(model: string): string | undefined {
  if (RUNNER.test(model) || isConnectionModel(model)) return undefined;
  const at = model.lastIndexOf("/");
  return at <= 0 ? undefined : model.slice(0, at);
}

/** A model's id without its runner's prefix (`antigravity/`, `openai/`) or its routing prefix (`cyber/`); on an added
 * endpoint, the endpoint's own. */
const bareId = (model: string): string => connectionModel(model)?.model ?? (RUNNER.test(model) ? model.replace(RUNNER, "") : model.slice(model.lastIndexOf("/") + 1));

/**
 * Which company runs `model`: Antigravity's Gemini models (or one it names), OpenAI's through Codex, else Claude. Behind
 * a routing prefix, by the ID after its last `/`: `cyber/claude-mythos-5-2` is Claude's. A model on an added endpoint
 * is that endpoint's, whatever its ID says (`@k3f9x2ab/openai/gpt-7` is `@k3f9x2ab`'s).
 */
export function companyOf(model: string): AiCompany {
  const on = connectionModel(model);
  if (on !== undefined) return connectionCompany(on.connectionId);
  if (model.startsWith("antigravity/")) return "google";
  if (model.startsWith("xai/")) return "xai";
  if (model.startsWith("openai/")) return "openai";
  const id = bareId(model);
  if (id.startsWith("gemini-")) return "google";
  if (id.startsWith("grok-")) return "xai";
  if (id.startsWith("gpt-")) return "openai";
  return "claude";
}

const DATED = /-(\d{8}|\d{4}-\d{2}-\d{2})$/u;

const cap = (w: string) => (w === "" ? w : `${w[0]!.toUpperCase()}${w.slice(1)}`);

/**
 * A model's name from its id, for one fleetd doesn't list: "claude-opus-4-1-20250805" → "Opus 4.1", "gemini-2.5-pro" →
 * "Gemini 2.5 Pro", "gpt-5-mini" → "GPT-5 Mini"; any other id as it is. A routing prefix stays in sight:
 * "cyber/claude-mythos-5-2" → "cyber/Mythos 5.2".
 */
export function nameOf(model: string): string {
  // An added endpoint's model has a name only where its list gives one (`AiModel.name`): elsewhere its own ID.
  const on = connectionModel(model);
  if (on !== undefined) return on.model;
  // A runner's prefix never shows; a routing prefix after it does: `openai/cyber/gpt-7` is "cyber/GPT-7".
  const id = model.replace(RUNNER, "");
  const route = routeOf(id);
  return route === undefined ? bareName(id) : `${route}/${bareName(id)}`;
}

function bareName(model: string): string {
  const id = bareId(model).replace(DATED, "");
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/u.exec(id);
  if (claude) return `${cap(claude[1]!)} ${claude[2]}${claude[3] === undefined ? "" : `.${claude[3]}`}`;
  const older = /^claude-(\d+)(?:-(\d))?-([a-z]+)$/u.exec(id);
  if (older) return `Claude ${older[1]}${older[2] === undefined ? "" : `.${older[2]}`} ${cap(older[3]!)}`;
  const gemini = /^gemini-(.+)$/u.exec(id);
  if (gemini) return `Gemini ${gemini[1]!.split("-").map(cap).join(" ")}`;
  if (isGrokBeta(id)) return "Grok 5 Beta";
  if (id.startsWith("grok-")) return `Grok ${id.slice(5)}`;
  const gpt = /^gpt-([^-]+)(?:-(.+))?$/u.exec(id);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] === undefined ? "" : ` ${gpt[2].split("-").map(cap).join(" ")}`}`;
  return bareId(model);
}

/**
 * A model's short name ("Opus 5.5"), with its speed when not Standard ("Opus 5.5 Fast", "GPT-6.2 Sol Ultrafast"):
 * fleetd's own, else one made from its id (`nameOf`). `true` is Fast, as callers from before speeds pass it.
 */
export function shortName(model: string, speed?: Speed | boolean): string {
  const name = FALLBACK.find((e) => e.id === model)?.name ?? nameOf(model);
  const s = asSpeed(speed);
  return s === undefined ? name : `${name} ${SPEED_WORD[s]}`;
}

/** Kept separate from the provider IDs, which can be any string. A key may have no live list. */
export const GEMINI_KEY = Symbol("geminiKey");

/** What models each company's workspace endpoint actually serves, by id (omitted when not checked or unknown). */
export type ServedModels = Partial<Record<AiCompany, ReadonlySet<string>>> & { [GEMINI_KEY]?: true };

/** Antigravity 1.6.7 offers Helium only on a Google sign-in. Workspace picks can run on the key even when
 * someone has signed in, and even when the key's Models API lists Helium. */
export function antigravityRefusal(model: string, served?: ServedModels): string | undefined {
  if (model !== "gemini-helium" && model !== "antigravity/gemini-helium") return undefined;
  if (served?.[GEMINI_KEY] || served?.google !== undefined) return "Gemini Helium needs a Google sign-in and cannot run on the workspace's Gemini API key";
  return undefined;
}

/** Thinking levels a Gemini proxy may append as suffixes (`gemini-4-neon-high`), matching `gemini_relay`. */
const GEMINI_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

const ENDPOINT_NAME: Record<AiCompany, string> = {
  claude: "Claude",
  google: "Gemini",
  openai: "OpenAI",
  xai: "Grok Build",
};

/** Who serves `model`, as a card names them when it can't be reached: "Claude", "Gemini" or "OpenAI"; for one on an
 * added endpoint, "the endpoint" where the caller hasn't its name. */
export const endpointNameOf = (model: string): string => ENDPOINT_NAME[companyOf(model)] ?? (isConnectionModel(model) ? "the endpoint" : "Claude");

/**
 * Whether `served` (the model IDs a provider or proxy's `/models` endpoint listed) serves `model`.
 * - Google: exact id, or `<id>-<level>` which `gemini_relay` rewrites to at launch.
 * - Claude: exact id, or a dated snapshot `<id>-YYYYMMDD` of that alias.
 * - OpenAI: exact id, or a dated snapshot `<id>-YYYY-MM-DD` of that alias.
 * Runner-prefixed ids (`antigravity/…`, `openai/…`) are matched by their bare model id.
 */
export function isModelServed(company: AiCompany, model: string, served?: ReadonlySet<string>): boolean {
  if (isGrokBeta(model)) return served?.has(GROK_5_BETA) === true;
  if (served === undefined) return true;
  if (served.has(model)) return true;
  // Behind a routing prefix only that prefix reaches it.
  if (routeOf(model) !== undefined) return false;
  const bare = bareId(model);
  if (served.has(bare)) return true;
  if (company === "google") return GEMINI_LEVELS.some((level) => served.has(`${bare}-${level}`));
  if (company === "claude") {
    for (const id of served) if (id.startsWith(`${bare}-`) && /^\d{8}$/u.test(id.slice(bare.length + 1))) return true;
    return false;
  }
  for (const id of served) if (id.startsWith(`${bare}-`) && /^\d{4}-\d{2}-\d{2}$/u.test(id.slice(bare.length + 1))) return true;
  return false;
}

/** Why `model` is not served by its company's workspace endpoint; undefined when served or unchecked. */
export function unservedReason(model: string, served?: ServedModels): string | undefined {
  const refused = antigravityRefusal(model, served);
  if (refused) return refused;
  const company = companyOf(model);
  const set = served?.[company];
  if (isModelServed(company, model, set)) return undefined;
  return `${shortName(model)} is not served by this workspace's ${ENDPOINT_NAME[company]} endpoint`;
}

/** A model's version, for newest first: "claude-opus-4-8" → [4, 8], "gemini-3.8-flash" → [3, 8], "gpt-6" → [6]. */
function versionOf(model: string): number[] {
  const id = bareId(model).replace(DATED, "");
  const claude = /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-|$)/u.exec(id);
  if (claude) return [Number(claude[1]), Number(claude[2] ?? 0)];
  const other = /^(?:gemini|gpt)-(\d+)(?:\.(\d+))?/u.exec(id);
  if (other) return [Number(other[1]), Number(other[2] ?? 0)];
  return [];
}

const newer = (a: string, b: string): number => {
  const [va, vb] = [versionOf(a), versionOf(b)];
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] ?? -1) - (va[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
};

/**
 * The key a model goes by: its id in the enabled set (a switch is the model's, whatever speed a pick runs it at); in a
 * picker, with its speed after a `+` (`claude-opus-5-5+fast`, `gpt-6.2-sol+ultrafast`). `true` is Fast.
 */
export const modelKey = (id: string, speed?: Speed | boolean): string => {
  const s = asSpeed(speed);
  return s === undefined ? id : `${id}+${s}`;
};

const fromEntry = (e: Entry): AiCatalogModel => ({
  id: e.id,
  name: e.name,
  company: e.company,
  tier: e.tier,
  ...(e.speeds !== undefined && e.speeds.length > 0 ? { speeds: [...e.speeds] } : {}),
});

const added = (id: string, company: AiCompany): AiCatalogModel => ({ id, name: nameOf(id), company, tier: tierOf(id), custom: true });

/**
 * Whether Settings › AI lists `id` for `company`: only one of fleetd's own current models (`CURRENT`), and when the
 * company's live list is known (`served`, a workspace key's `/models`), only one it serves. A live list never adds a
 * model: its proxy aliases, effort copies, routing and internal variants and older generations reach the pickers only
 * as a model ID a person adds. `_speed` is kept for older callers: a model's speeds are on its one row.
 */
export function listed(company: AiCompany, id: string, _speed?: Speed | boolean, served?: ReadonlySet<string>): boolean {
  const own = CURRENT.some((e) => e.company === company && e.id === id);
  return own && isModelServed(company, id, served);
}

/**
 * Every model of `company` a person can switch on: fleetd's own it lists (`listed`, by `live`, a workspace key's
 * `/models`, when known), then the custom IDs a person added (`custom`, of this company only), each once. Strongest
 * first, newest first within a tier.
 */
export function catalogOf(company: AiCompany, live?: readonly string[], custom: readonly string[] = []): AiCatalogModel[] {
  const served = live === undefined ? undefined : new Set(live);
  const out = CURRENT.filter((e) => listed(company, e.id, undefined, served)).map(fromEntry);
  const have = new Set(out.map((m) => m.id));
  for (const id of custom) {
    if (companyOf(id) !== company || have.has(id) || (isGrokBeta(id) && !isModelServed(company, id, served))) continue;
    have.add(id);
    out.push(added(id, company));
  }
  const index = (m: AiCatalogModel) => {
    const i = FALLBACK.findIndex((e) => e.id === m.id);
    return i < 0 ? FALLBACK.length : i;
  };
  return out.sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || newer(a.id, b.id) || index(a) - index(b));
}

/** The older model `id` took the row of in fleetd's list (`newVersion`), if any. */
const replacedBy = (id: string): string | undefined => FALLBACK.find((e) => e.id === id)?.replaces;

/** The families whose newest models start on, and how many of them: Opus's two newest (the one before stays on, so
 * the rosters and picks naming it keep running when a new Opus lands), Fable's and Gemini Neon's newest. */
const ON_BY_DEFAULT: readonly (readonly [RegExp, number])[] = [
  [/^grok-5-beta$/u, 1],
  [/^claude-opus-/u, 2],
  [/^claude-fable-/u, 1],
  [/^(antigravity\/)?gemini-[\d.]+-neon$/u, 1],
];

/**
 * The keys of the models on until a person switches them: the two newest Opus and the newest Fable and Gemini Neon of
 * `models`, and
 * each company's newest flagship (the newest of its strongest models: for OpenAI the newest GPT Sol), so a company
 * connected always has one model on, and the review council keeps a reviewer of each; and a newer version of a model
 * fleetd listed (`newVersion`), so a person can pick it as soon as fleetd lists it. A person who switches one off drops
 * it on purpose.
 */
export function defaultEnabled(models: readonly { id: string; fast?: boolean | undefined; custom?: boolean | undefined }[]): Set<string> {
  const out = new Set<string>();
  const own = models.filter((m) => m.fast !== true && m.custom !== true && routeOf(m.id) === undefined);
  const newest = (ids: string[]) => ids.sort(newer)[0];
  for (const [family, count] of ON_BY_DEFAULT) {
    for (const id of own.filter((m) => family.test(m.id)).map((m) => m.id).sort(newer).slice(0, count)) out.add(modelKey(id));
  }
  for (const company of COMPANIES) {
    const theirs = own.filter((m) => companyOf(m.id) === company);
    const top = Math.min(...theirs.map((m) => TIER_RANK[tierOf(m.id)]));
    const id = newest(theirs.filter((m) => TIER_RANK[tierOf(m.id)] === top).map((m) => m.id));
    if (id !== undefined) out.add(modelKey(id));
  }
  for (const m of own) if (replacedBy(m.id) !== undefined) out.add(modelKey(m.id));
  return out;
}

/** Whether the model of `key` (`modelKey`) is on: a person's switch (`overrides`), else whether it starts on. */
export const isEnabled = (key: string, overrides: ReadonlyMap<string, boolean>, defaults: ReadonlySet<string>): boolean =>
  overrides.get(key) ?? defaults.has(key);

/** The keys of `models` that are on, by a person's switches over the defaults. */
export function enabledOf(models: readonly AiCatalogModel[], overrides: ReadonlyMap<string, boolean>): Set<string> {
  const defaults = defaultEnabled(models);
  return new Set(models.map((m) => modelKey(m.id)).filter((k) => isEnabled(k, overrides, defaults)));
}

/**
 * The speeds a pick may run `model` at here: those it offers (`speedsOf`), Ultrafast only when `ultrafast` (it runs
 * only on the workspace's OpenAI API key: a ChatGPT sign-in runs Fast instead).
 */
export const speedsHere = (model: string, ultrafast: boolean): Speed[] => speedsOf(model).filter((s) => s !== "ultrafast" || ultrafast);

/**
 * The speed `speed` runs `model` at here: itself when the model offers it, Fast for an Ultrafast that can't run here
 * (`speedsHere`) on a model that has Fast, else Standard. A pin never runs at a speed it doesn't say: what it runs on
 * (`RunsOn`, `pickWords`) says this one.
 */
export function speedHere(model: string, speed: Speed | undefined, ultrafast: boolean): Speed | undefined {
  if (speed === undefined) return undefined;
  const here = speedsHere(model, ultrafast);
  if (here.includes(speed)) return speed;
  return speed === "ultrafast" && here.includes("fast") ? "fast" : undefined;
}

/**
 * `served` with the model IDs added in Settings › AI: each was checked when it was added, either on one real call or as
 * a chat model the key's own models list names exactly, so a models list that leaves it out (a proxy's, behind a
 * routing prefix) doesn't stop a task on it.
 */
export function servedWithCustom(served: ServedModels, custom: readonly string[]): ServedModels {
  const out: ServedModels = { ...served };
  for (const id of custom) {
    if (isGrokBeta(id)) continue;
    const company = companyOf(id);
    const set = out[company];
    if (set !== undefined && !set.has(id)) out[company] = new Set([...set, id]);
  }
  return out;
}

/** The companies' (in Settings › AI's order) whole lists, by what each one's endpoint serves and the custom IDs. */
export function catalogs(companies: readonly AiCompany[], served?: ServedModels, custom: readonly string[] = []): AiCatalogModel[] {
  return COMPANIES.filter((c) => companies.includes(c)).flatMap((c) => {
    const set = served?.[c];
    return catalogOf(c, set === undefined ? undefined : [...set], custom).filter((m) => !antigravityRefusal(m.id, served));
  });
}

/** How a person types a custom model ID, and what each company's start with. */
const ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/u;
const ID_START: Record<string, string> = { google: "gemini- or antigravity/", openai: "gpt- or openai/", xai: "grok- or xai/" };
/** The runner's own prefix a Google or OpenAI model ID behind a routing prefix needs, so it runs on Antigravity or Codex. */
const RUNNER_OF: Record<string, string> = { google: "antigravity/", openai: "openai/", xai: "xai/" };

/**
 * Why `id` can't be one of `company`'s custom model IDs, in plain words, before any call: empty, a character a model
 * ID never has, too long, or another company's. Undefined when it may be tried. A Google or OpenAI ID behind a routing
 * prefix takes its runner's prefix in front (`openai/cyber/gpt-7`): only that runs it on Antigravity or Codex, not Claude.
 */
export function validModelId(company: AiCompany, id: string): string | undefined {
  if (id.trim() === "") return "Type a model ID.";
  if (id !== id.trim() || !ID_SHAPE.test(id)) return "A model ID is letters, digits and . _ : / - only, up to 80 of them.";
  if (companyOf(id) !== company) {
    const start = ID_START[company];
    return start === undefined ? `${id} is another company's model ID.` : `This company's model IDs start with ${start}.`;
  }
  if (isGrokBeta(id)) return "Grok 5 Beta appears automatically when the connected account lists it.";
  const runner = RUNNER_OF[company];
  if (runner !== undefined && routeOf(id) !== undefined) return `Behind a routing prefix, type it as ${runner}${id}.`;
  return undefined;
}

const COMPANY_NAME: Record<AiCompany, string> = { claude: "Claude", google: "Google", openai: "OpenAI", xai: "Grok Build" };

/** How far apart two IDs are: the edits (a letter added, dropped, changed, or two swapped) that turn `a` into `b`. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/** An ID's words in any order (`gpt-astra-6.3` and `gpt-6.3-astra` are the same ones). */
const wordsOf = (id: string) => id.toLowerCase().split(/[-_:]/u).filter((w) => w !== "").sort().join(" ");

/**
 * The model of `company` fleetd knows (its own list, then `also`: a live list's or added IDs) that `typed` most likely
 * meant: the same words in another order (`gpt-astra-6.3` → `gpt-6.3-astra`), else one a few letters off with the
 * same numbers. None when nothing is that close, or `typed` is one of them.
 */
export function closestModel(company: AiCompany, typed: string, also: readonly string[] = []): string | undefined {
  const bare = typed.replace(RUNNER, "").toLowerCase();
  const ids = [...new Set([...FALLBACK.filter((e) => e.company === company && !isGrokBeta(e.id)).map((e) => e.id), ...also.map((id) => id.replace(RUNNER, ""))])];
  if (ids.some((id) => id.toLowerCase() === bare)) return undefined;
  const same = ids.find((id) => wordsOf(id) === wordsOf(bare));
  if (same !== undefined) return same;
  // A typo, never another version: one a few letters off with the same numbers (`gpt-6.3-astr`, not `gpt-6.2-astra`).
  const within = Math.max(1, Math.floor(bare.length / 6));
  const digits = (id: string) => id.replace(/\D/gu, "");
  let best: { id: string; d: number } | undefined;
  for (const id of ids) {
    if (digits(id) !== digits(bare)) continue;
    const d = distance(bare, id.toLowerCase());
    if (d <= within && (best === undefined || d < best.d)) best = { id, d };
  }
  return best?.id;
}

/** A refusal for the account's money, not the ID: no credit, a spent quota, a key at its spending limit, billing to fix. */
const BILLING = /credit balance|out of credits?|no credits?|insufficient[_ ]quota|exceeded your current quota|spend_limit|spending limit|billing|payment required|HTTP 402/iu;
/** A refusal of the login the test ran on, not the ID: a key refused, a sign-in ended. */
const LOGIN_REFUSED = /HTTP 401|HTTP 403|invalid_api_key|incorrect api key|token_expired|authentication token|access has ended|sign in with ChatGPT again/iu;
/** A refusal that says the provider serves no model by that ID. */
const NO_SUCH_MODEL = /model_not_found|not_found_error|does not exist|is not found|is not supported when using|not a supported model|unknown model|invalid model|no such model|HTTP 404/iu;
const CHATGPT_ONLY = /when using Codex with a ChatGPT account/iu;

/** Why a test call was refused: for the account's money, the login it ran on, the ID itself, or something else. */
export type TestRefusal = "billing" | "login" | "model" | "other";

/** What a refused test call (`said`, the provider's words) says of the ID. */
export const testRefusalOf = (said: string): TestRefusal =>
  BILLING.test(said) ? "billing" : NO_SUCH_MODEL.test(said) ? "model" : LOGIN_REFUSED.test(said) ? "login" : "other";

/**
 * Add a model ID's answer when its one test call on `model` of `company` was refused (`said`, the provider's own words):
 * a plain line and what to do next. An ID the provider has no model by says so, with fleetd's closest known one when
 * one is close (`also`: a live list's or added IDs); a refusal for credit or billing says it was not for the ID.
 */
export function testRefusal(company: AiCompany, model: string, said: string, also: readonly string[] = []): { message: string; next: string } {
  const name = COMPANY_NAME[company];
  const words = said.trim().replace(/\.$/u, "") || "the call failed and said nothing";
  const kind = testRefusalOf(words);
  if (kind === "billing") {
    return {
      message: `Not added: ${name} turned down the test call for credit or billing, not for the ID (${words}).`,
      next: `Add credit, raise the spending limit or fix billing on the ${name} account the test ran on, then try again.`,
    };
  }
  if (kind === "model") {
    const close = closestModel(company, model, also);
    if (close !== undefined) return { message: `Not added: ${name} has no model called ${model}.`, next: `Did you mean ${close}?` };
    const signin = CHATGPT_ONLY.test(words) ? " that a ChatGPT sign-in can use" : "";
    return { message: `Not added: ${name} has no model called ${model}${signin}.`, next: `Check the ID against ${name}'s model list.` };
  }
  return { message: `Not added: ${words}.`, next: `Check the ID against ${name}'s model list.` };
}

/**
 * The models of `companies` a pick may name, each with its levels and speeds: every one of their lists (`catalogs`),
 * only those on when `enabled` is given; `refused` marks those Claude refused. `ultrafast`: Ultrafast runs here (the
 * workspace's OpenAI is an API key), so a model that offers it lists it.
 */
export function listModels(
  companies: readonly AiCompany[],
  refused: ReadonlyMap<string, string> = new Map(),
  served?: ServedModels,
  enabled?: ReadonlySet<string>,
  custom: readonly string[] = [],
  ultrafast = false,
): AiModel[] {
  return catalogs(companies, served, custom)
    .filter((m) => enabled === undefined || enabled.has(modelKey(m.id)))
    .map((m) => aiModel(m, refused, ultrafast));
}

/** A list's model as the apps read it, with the speeds a pick may run it at here (`speedsHere`). */
export function aiModel(m: AiCatalogModel, refused: ReadonlyMap<string, string> = new Map(), ultrafast = false): AiModel {
  const why = refused.get(m.id);
  const speeds = (m.speeds ?? []).filter((s) => s !== "ultrafast" || ultrafast);
  return {
    id: m.id,
    name: m.name,
    company: m.company,
    efforts: effortsOf(m.id),
    defaultEffort: defaultEffortOf(m.id),
    ...(speeds.length > 0 ? { speeds } : {}),
    ...(why !== undefined ? { refused: why } : {}),
  };
}

/**
 * Whether `model` is one fleetd knows: its own, one a runner names itself (`antigravity/…`, `openai/…`), or one of
 * `also` (`modelKey`s: a live list's, a custom ID); with a `speed`, only when the model offers it (`speedsOf`). `true`
 * is Fast.
 */
export function known(model: string, speed?: Speed | boolean, also?: ReadonlySet<string>): boolean {
  const s = asSpeed(speed);
  if (s !== undefined) return speedsOf(model).includes(s);
  if (/^(antigravity|openai|xai)\/\S+$/u.test(model)) return true;
  return FALLBACK.some((e) => e.id === model) || also?.has(modelKey(model)) === true;
}

/**
 * What a pick runs on, once resolved: a model at a level it takes, at Standard, Fast (`fast`) or Ultrafast (`ultrafast`,
 * `fast` then false).
 */
export type RunsOn = { model: string; fast: boolean; ultrafast?: boolean; effort: Effort };

export function capacityAlternatives(current: Pick<RunsOn, "model" | "effort">, other: RunsOn, models: readonly AiModel[]): RunsOn[] {
  const company = companyOf(current.model);
  // An added endpoint at its limit waits for it, and none is moved to for another's: only a person's pick runs on one.
  if (company === "xai" || isConnectionModel(current.model)) return [];
  const available = models.filter(model => model.connection === undefined && model.company !== "xai" && model.id !== current.model && !model.fast && !model.off && model.refused === undefined && model.efforts.includes(current.effort));
  const alternatives = available
    .filter(model => model.id !== other.model && model.company !== company)
    .sort((left, right) => TIER_RANK[tierOf(left.id)] - TIER_RANK[tierOf(right.id)])
    .map((model): RunsOn => ({ model: model.id, effort: current.effort, fast: false }));
  if (available.some(model => model.id === other.model)) alternatives.unshift({ ...other, effort: current.effort });
  return alternatives;
}

/** A RunsOn's speed. */
export const runsSpeed = (on: RunsOn): Speed | undefined => speedOf(on);

/**
 * A pick's model at a level it takes, at the speed it runs at here (`speedHere`): `ultrafast`, whether Ultrafast runs
 * here (an OpenAI API key); without it an Ultrafast pin runs in Fast.
 */
export const pinned = (p: { model: string; fast?: boolean; ultrafast?: boolean; reasoning: Effort }, ultrafast = false): RunsOn => {
  const speed = speedHere(p.model, speedOf(p), ultrafast);
  return {
    model: p.model,
    fast: speed === "fast",
    ...(speed === "ultrafast" ? { ultrafast: true } : {}),
    effort: nearestBelow(effortsOf(p.model), p.reasoning),
  };
};

/** The pick in force: the bot's own, else the workspace's, else Auto. */
export const resolvePick = (bot: AiPick | undefined, workspace: AiPick | undefined): AiPick => bot ?? workspace ?? { auto: true };

/**
 * What Auto runs on: the newest top model (of the two strongest tiers) on (`enabled`, every one when not given) of the
 * first connected company (Claude, then Google, then OpenAI) that Claude hasn't refused, never a fast mode, at its
 * default level: Opus 5.6 on Claude, GPT-6.3 Astra on OpenAI, never the older GPT-6.2 Sol. A company with no top model
 * on: its first model on. None on of a connected company: the newest top model of any, as before there were switches.
 * Nothing connected or everything refused: Opus 5.6, which a machine's own Claude login runs. `endpoints`, the models
 * of added endpoints a person switched on, come after every connected company's: the first of them runs where nothing
 * else is on.
 */
export function autoModel(
  companies: readonly AiCompany[],
  refused: ReadonlyMap<string, string> = new Map(),
  served?: ServedModels,
  enabled?: ReadonlySet<string>,
  custom: readonly string[] = [],
  endpoints: readonly AiModel[] = [],
): RunsOn {
  // The beta is available for explicit picks only. Keep existing Auto choices.
  const all = catalogs(companies, served, custom).filter((m) => !isGrokBeta(m.id) && !refused.has(m.id));
  const on = all.filter((m) => enabled === undefined || enabled.has(modelKey(m.id)));
  const own = on.length > 0 ? undefined : endpoints.find((m) => m.refused === undefined);
  if (own !== undefined) return { model: own.id, fast: false, effort: own.defaultEffort };
  const pool = on.length > 0 ? on : all;
  const first = pool[0];
  if (first === undefined) return { model: "claude-opus-5-6", fast: false, effort: "high" };
  const top = pool.filter((m) => m.company === first.company && (m.tier === "strongest" || m.tier === "strong") && !custom.includes(m.id));
  const found = [...top].sort((a, b) => newer(a.id, b.id))[0] ?? first;
  return { model: found.id, fast: false, effort: defaultEffortOf(found.id) };
}

/** As a ref the apps show (`autoLead`). */
export const refOf = (on: RunsOn): AiModelRef => ({ model: on.model, ...speedFlags(speedOf(on)) });

const TIER_WORDS: Record<Tier, string> = {
  strongest: "the strongest: design, architecture, reviews and anything subtle (concurrency, auth and secrets, data loss)",
  strong: "strong and quicker: most everyday work",
  fast: "fast: small, clear changes with a plain spec",
  fastest: "the fastest: mechanical edits, renames, doc fixes, lookups",
};

/**
 * fleetd's own guide for a lead whose agents are on Auto: each model it may name, one line each, strongest first,
 * at Standard (a person names a speed when they want one). A fast mode's own entry from an older hub is left out.
 */
export function autoGuide(models: readonly AiModel[]): string {
  return models
    .filter((m) => m.fast !== true && m.refused === undefined)
    .map((m) => {
      // Nothing is known of how strong an added endpoint's model is, so its line says only what runs it.
      const about = m.connection === undefined ? TIER_WORDS[tierOf(m.id)] : `on the endpoint ${m.connection.name}, which a person added`;
      return `- \`${m.id}\` (${m.name}): ${about}. ${m.efforts.length > 0 ? `Reasoning: ${m.efforts.join(", ")}.` : "It takes no reasoning level: leave `reasoning` out."}`;
    })
    .join("\n");
}

/** A pick as the person reads it: "Auto", or "Opus 5.5, high reasoning". */
export const pickWords = (on: RunsOn): string => `${shortName(on.model, speedOf(on))}, ${on.effort} reasoning`;

/** What every lead is told of a pin, whichever start prompt it has: `on` is the pinned model. */
export const pinText = (on: RunsOn): string =>
  `A person pinned this bot's agents to ${pickWords(on)}: leave \`model\` and \`reasoning\` out of \`spawn_agent\`, and name another only when the person asks for it.`;

/**
 * What a bot's lead is told its agents run on (`lead.models`): under Auto, each model it may name with what it is for,
 * strongest first; under a pin, that model. Pure: `on` is what Auto or the pin runs on now, `offered` the models.
 */
export function modelsText(pick: AiPick, on: RunsOn, offered: readonly AiModel[]): string {
  if ("model" in pick) {
    return `${pinText(on)} Available review choices:\n${autoGuide(offered)}`;
  }
  const guide = autoGuide(offered);
  const lead = [
    `This bot's agents are on Auto: you pick each one's model with \`spawn_agent\`'s \`model\` and \`reasoning\`. Leave both out for ${pickWords(on)}, the strongest connected.`,
    "Use the strongest for design, architecture and anything subtle; a faster one only for a small, clear change with a plain spec. When in doubt, leave them out.",
  ];
  return [...lead, ...(guide === "" ? [] : [`The models this workspace has connected, strongest first:\n${guide}`])].join("\n");
}
