// Which profile gives a bot's review panel its second opinion (D839): a model of another family than the reviewer's,
// which runs on the workspace's default profile. A person may pick one per bot (`project_settings_set`
// reviewSecondOpinion); else fleetd picks one. Pure, so the train and the apps' settings read the same answer.
//
// fleetd's pick, until its own numbers (escaped bugs and each reviewer's fix rate) say which model finds the most real
// bugs: the other family's strongest coding model as fleetd lists them (each family's flagship first), never a fast,
// small tier (flash, haiku): cross-model review helps only with a top-tier second model, and a weaker one adds nothing
// (Song 2026, ReviewBench). Among profiles on one model, the higher effort.
import type { Effort, ReviewLevel, SecondOpinion } from "../../shared/contracts.ts";

/** What the pick reads of each profile. */
export type ProfileLike = { name: string; model: string; effort?: Effort; default: boolean; refused?: string };

export type Family = "anthropic" | "google" | "openai";

/** The model family: Gemini (Antigravity's own, or one it names), OpenAI's (fx's), else Claude (one Antigravity runs
 * is still Claude). */
export function familyOf(model: string): Family {
  const m = model.toLowerCase();
  if (m.includes("claude")) return "anthropic";
  if (/^(gpt-|openai\/)/u.test(m)) return "openai";
  return /^(gemini-|antigravity\/)/u.test(m) || m.includes("gemini") ? "google" : "anthropic";
}

/** fleetd's order of each family's coding models, strongest first: profiles.ts' lists, flagship first. */
export const STRONGEST: readonly string[] = [
  "claude-opus-5-5",
  "claude-fable-5-1",
  "claude-opus-5",
  "claude-fable-5",
  "claude-sonnet-5-5",
  "claude-opus-4-8",
  "claude-sonnet-5",
  "gemini-4-neon",
  "gemini-4-argon",
  "gemini-4-hydrogen",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-astra",
];

/** A fast, small tier: never fleetd's own pick. */
const SMALL = /(^|[-/.])(flash|haiku|lite|mini|nano)([-.]|$)/u;

const EFFORT_RANK: Record<string, number> = { max: 0, xhigh: 1, high: 2, medium: 3, low: 4 };

const bare = (model: string) => model.replace(/^(antigravity|openai)\//u, "");

/** Lower is stronger: listed models in fleetd's order, then unlisted ones, small tiers last. */
function rank(p: ProfileLike): [number, number, number] {
  const m = bare(p.model);
  const listed = STRONGEST.indexOf(m);
  return [SMALL.test(m) ? 2 : listed >= 0 ? 0 : 1, listed >= 0 ? listed : 0, EFFORT_RANK[p.effort ?? "high"] ?? 2];
}

function stronger(a: ProfileLike, b: ProfileLike): number {
  const [x, y] = [rank(a), rank(b)];
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return a.name.localeCompare(b.name);
}

/** The profiles a second opinion may run on: usable ones of another family than the reviewer's, strongest first. */
export function choices(profiles: ProfileLike[]): ProfileLike[] {
  const reviewer = profiles.find((p) => p.default);
  if (reviewer === undefined) return [];
  const family = familyOf(reviewer.model);
  return profiles.filter((p) => p.refused === undefined && familyOf(p.model) !== family).sort(stronger);
}

/** fleetd's own pick: the strongest of `choices` that isn't a small tier. */
export function autoPick(profiles: ProfileLike[]): ProfileLike | undefined {
  return choices(profiles).find((p) => !SMALL.test(bare(p.model)));
}

const FAMILY_NAME: Record<Family, string> = { anthropic: "Anthropic", google: "Google", openai: "OpenAI" };

/** The line when no profile can give a second opinion. */
export const NO_SECOND = "No profile on another provider, so risky PRs get no second opinion.";

/** The second opinion a bot's panel gets, with its line, from the workspace's profiles and the person's pick. */
export function secondOpinion(profiles: ProfileLike[], picked: string | undefined): SecondOpinion {
  const options = choices(profiles);
  const mine = picked === undefined ? undefined : options.find((p) => p.name === picked);
  if (mine) return { profile: mine.name, picked: true, line: "Your pick." };
  const auto = autoPick(profiles);
  if (auto === undefined) return { picked: false, line: NO_SECOND };
  const gone = picked === undefined ? "" : `Your pick ${picked} can't be used now, so `;
  const family = FAMILY_NAME[familyOf(auto.model)];
  return {
    profile: auto.name,
    picked: false,
    line: gone ? `${gone}fleetd picked the strongest coding profile on ${family}.` : `Picked automatically: the strongest coding profile on ${family}.`,
  };
}

/** Deeper levels last: a lead may only move a bot's level later in this order. */
export const LEVEL_ORDER: readonly ReviewLevel[] = ["standard", "auto", "thorough"];

export const LEVEL_WORDS: Record<ReviewLevel, string> = { standard: "Standard", auto: "Auto", thorough: "Thorough" };
