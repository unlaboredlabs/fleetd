// Which reasoning levels each model really takes, as its runner names them, and the level a profile's effort runs at
// on it. The hub lists them per model (`profiles_list`, `ProfileModel.efforts`; an older hub's list the app reads
// here), so the Reasoning picker offers only these; each runner passes on `effortOn`, so a profile saved before (or
// set from the CLI) at a level its model lacks runs the nearest below rather than one the runner ignores. Checked against each provider's docs and its CLI's own
// ACP `thought_level` options (agy 1.5.27, fx 0.0.18):
// - Claude, through Claude Code's `--effort`: every model fleetd lists takes all five
//   (https://platform.claude.com/docs/en/build-with-claude/effort).
// - Gemini, through `agy acp`'s `thought_level`: Gemini 4 Neon and Hydrogen take low to xhigh, Argon, Carbon and
//   3.8 Flash low to high; none has a `max` (https://aistudio.google.com/docs/thinking). A Claude model through
//   agy takes low to high.
// - OpenAI, through `fx acp`'s `effort`: every model fleetd lists takes low to max (fx's own `ultra` on some isn't a
//   level fleetd has).
import type { Effort } from "./contracts/contracts";

/** Every level, lowest first: what Claude Code's `--effort` takes. */
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

const UP_TO_HIGH: Effort[] = ["low", "medium", "high"];
const UP_TO_XHIGH: Effort[] = ["low", "medium", "high", "xhigh"];

/** Antigravity's Gemini models that think past `high`; any other it runs stops at `high`. */
const GEMINI_XHIGH = ["gemini-4-neon", "gemini-4-hydrogen"];

/** The levels `model` (a profile's model: `claude-…`, `gemini-…`, `antigravity/…`, `gpt-…`, `openai/…`) takes, lowest
 * first. */
export function effortsOf(model: string): Effort[] {
  const agy = model.startsWith("antigravity/") ? model.slice("antigravity/".length) : model.startsWith("gemini-") ? model : undefined;
  if (agy !== undefined) return GEMINI_XHIGH.includes(agy) ? UP_TO_XHIGH : UP_TO_HIGH;
  return EFFORTS;
}

/** The level `effort` runs at on `model`: itself when the model takes it, else the nearest below it takes. */
export function effortOn(model: string, effort: Effort): Effort {
  const offered = effortsOf(model);
  return nearestBelow(offered, effort);
}

/** The highest of `offered` at or below `effort`, else the lowest offered. */
export function nearestBelow(offered: readonly Effort[], effort: Effort): Effort {
  if (offered.includes(effort)) return effort;
  const rank = EFFORTS.indexOf(effort);
  const below = offered.filter((e) => EFFORTS.indexOf(e) <= rank);
  return below.at(-1) ?? offered[0] ?? effort;
}
