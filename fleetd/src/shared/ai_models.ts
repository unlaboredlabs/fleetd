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

/** What models each company's workspace endpoint actually serves, by id (omitted when not checked or unknown). */
export type ServedModels = Partial<Record<AiCompany, ReadonlySet<string>>>;

/** Thinking levels a Gemini proxy may append as suffixes (`gemini-4-neon-high`), matching `gemini_relay`. */
const GEMINI_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

const ENDPOINT_NAME: Record<AiCompany, string> = {
  claude: "Claude",
  google: "Gemini",
  openai: "OpenAI",
};

/** Who serves `model`, as a card names them when it can't be reached: "Claude", "Gemini" or "OpenAI". */
export const endpointNameOf = (model: string): string => ENDPOINT_NAME[companyOf(model)] ?? "Claude";

/**
 * Whether `served` (the model IDs a provider or proxy's `/models` endpoint listed) serves `model`.
 * - Google: exact id, or `<id>-<level>` which `gemini_relay` rewrites to at launch.
 * - Claude: exact id, or a dated snapshot `<id>-YYYYMMDD` of that alias.
 * - OpenAI: exact id, or a dated snapshot `<id>-YYYY-MM-DD` of that alias.
 * Runner-prefixed ids (`antigravity/…`, `openai/…`) are matched by their bare model id.
 */
export function isModelServed(company: AiCompany, model: string, served: ReadonlySet<string>): boolean {
  const bare = model.replace(/^(antigravity|openai)\//u, "");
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
  const company = companyOf(model);
  const set = served?.[company];
  if (set === undefined || isModelServed(company, model, set)) return undefined;
  return `${shortName(model)} is not served by this workspace's ${ENDPOINT_NAME[company]} endpoint`;
}

/** The catalog's entries of `companies` served by their endpoints, each with its levels; `refused` marks refused ones. */
export function listModels(
  companies: readonly AiCompany[],
  refused: ReadonlyMap<string, string> = new Map(),
  served?: ServedModels,
): AiModel[] {
  return CATALOG.filter((e) => {
    if (!companies.includes(e.company)) return false;
    const set = served?.[e.company];
    return set === undefined || isModelServed(e.company, e.id, set);
  }).map((e) => {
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
export function autoModel(
  companies: readonly AiCompany[],
  refused: ReadonlyMap<string, string> = new Map(),
  served?: ServedModels,
): RunsOn {
  for (const company of COMPANIES) {
    if (!companies.includes(company)) continue;
    const set = served?.[company];
    const found = CATALOG.find(
      (e) => e.company === company && e.fast !== true && !refused.has(e.id) && (set === undefined || isModelServed(company, e.id, set)),
    );
    if (found) return { model: found.id, fast: false, effort: defaultEffortOf(found.id) };
  }
  return { model: "claude-opus-5-5", fast: false, effort: "high" };
}

/** What a resolved pick runs on: a pin's model, or Auto's. */
export const runsOnPick = (
  pick: AiPick,
  companies: readonly AiCompany[],
  refused?: ReadonlyMap<string, string>,
  served?: ServedModels,
): RunsOn => ("model" in pick ? pinned(pick) : autoModel(companies, refused, served));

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

/**
 * What a bot's lead is told its agents run on (`lead.models`): under Auto, each model it may name with what it is for,
 * strongest first; under a pin, that model. Pure: `on` is what Auto or the pin runs on now, `offered` the models,
 * `hasGuide` whether the bot's Instructions hold a Models guide (which requires naming `model` in `spawn_agent`).
 */
export function modelsText(pick: AiPick, on: RunsOn, offered: readonly AiModel[], hasGuide = false): string {
  if ("model" in pick) {
    return `A person pinned this bot's agents to ${pickWords(on)}: leave \`model\` and \`reasoning\` out of \`spawn_agent\`, and name another only when the person asks for it.`;
  }
  const guide = autoGuide(offered);
  const choices = offered.filter((m) => m.refused === undefined && m.fast !== true).length;
  const lead =
    hasGuide && choices > 1
      ? ["This bot's agents are on Auto: pass `model` (and `reasoning` if needed) to `spawn_agent` for every write or read agent, following the Models guide in Instructions."]
      : [
          `This bot's agents are on Auto: you pick each one's model with \`spawn_agent\`'s \`model\` and \`reasoning\`. Leave both out for ${pickWords(on)}, the strongest connected.`,
          "Use the strongest for design, architecture and anything subtle; a faster one only for a small, clear change with a plain spec. When in doubt, leave them out.",
        ];
  return [...lead, ...(guide === "" ? [] : [`The models this workspace has connected, strongest first:\n${guide}`])].join("\n");
}

/** Headings in Instructions that hold a person's model choice guide (migrated from Which profile for what). */
const GUIDE_HEADINGS = new Set(["models", "which model for what", "which profile for what"]);

/**
 * The person's "Models" section from custom instructions (global, then bot's own), where Settings › AI moved
 * "Which profile for what" (`## Models`). Returns undefined when none has a non-empty Models section.
 */
export function modelsGuide(instructions: readonly string[]): string | undefined {
  const sections: string[] = [];
  for (const text of instructions) {
    const s = modelsSection(text);
    if (s !== undefined) sections.push(s);
  }
  return sections.length === 0 ? undefined : sections.join("\n\n");
}

function modelsSection(text: string): string | undefined {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  let level = 0;
  let fence: string | undefined;
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const mark = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
    if (mark !== undefined) {
      if (fence === undefined) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length && trimmed === mark) fence = undefined;
    }
    if (fence === undefined) {
      const heading = /^(#{1,6})\s+(.+?)\s*#*$/u.exec(trimmed);
      if (heading) {
        const depth = heading[1]!.length;
        const title = heading[2]!.trim().toLowerCase();
        if (level === 0) {
          if (GUIDE_HEADINGS.has(title)) {
            level = depth;
            continue;
          }
        } else if (depth <= level) {
          break;
        }
      }
    }
    if (level > 0) out.push(line);
  }
  const body = out.join("\n").trim();
  return body === "" ? undefined : body;
}
