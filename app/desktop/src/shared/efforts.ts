// Which reasoning levels each model really takes, as its runner names them, and the level a profile's effort runs at
// on it. The hub lists them per model (`profiles_list`, `ProfileModel.efforts`; an older hub's list the app reads
// here), so the Reasoning picker offers only these; each runner passes on `effortOn`, so a profile saved before (or
// set from the CLI) at a level its model lacks runs the nearest below rather than one the runner ignores. Checked against each provider's docs and its CLI's own
// options (Antigravity ACP and Codex app-server):
// - Claude, through Claude Code's `--effort` (https://code.claude.com/docs/en/model-config, "Adjust effort level"):
//   Fable, and Opus, Sonnet and Haiku from 5 on and Opus 4.7 and 4.8, take all five; Opus 4.6 and Sonnet 4.6 all but
//   xhigh; any older Claude model (Haiku 4.5, Sonnet 4.5 and the like, which a workspace's API key lists) none.
// - Gemini, through `agy acp`'s `thought_level`: Neon, Helium and Hydrogen take low to xhigh, Argon, Carbon and
//   3.8 Flash low to high; none has a `max` (https://aistudio.google.com/docs/thinking). A Claude model through
//   agy takes low to high.
// - OpenAI, through the Codex app-server turn’s `effort` field: low to max.
import { isConnectionModel } from "./connections";
import type { Effort } from "./contracts/contracts";

/** Every level, lowest first: what Claude Code's `--effort` takes. */
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

const UP_TO_HIGH: Effort[] = ["low", "medium", "high"];
const UP_TO_XHIGH: Effort[] = ["low", "medium", "high", "xhigh"];

/** Antigravity's Gemini models that think past `high`; any other it runs stops at `high`. */
const GEMINI_XHIGH = ["gemini-4-neon", "gemini-helium", "gemini-4-hydrogen"];

/** Grok 5 Beta, Opus 4.6 and Sonnet 4.6: no xhigh (it runs as high there). */
const NO_XHIGH: Effort[] = ["low", "medium", "high", "max"];

/** The levels `model` (a profile's model: `claude-…`, `gemini-…`, `antigravity/…`, `gpt-…`, `openai/…`, any of them
 * behind a routing prefix) takes, lowest first; none for a model without effort. A model on an added endpoint takes
 * what its list or a person said, which the hub keeps (`AiModel.efforts`) and starts it at: here, every level. */
export function effortsOf(model: string): Effort[] {
  if (isConnectionModel(model)) return EFFORTS;
  if (model.startsWith("grok-") || model.startsWith("xai/")) {
    const id = model.replace(/^xai\//u, "");
    if (id === "grok-5-beta") return NO_XHIGH;
    if (id === "grok-4.7" || id === "grok-4.6") return UP_TO_XHIGH;
    if (id === "grok-4.5") return UP_TO_HIGH;
    if (id === "grok-4.3") return ["low", "medium"];
    return [];
  }
  // Behind a proxy's routing prefix (`cyber/claude-…`), the model after it.
  const routed = model.lastIndexOf("/");
  if (routed > 0 && !/^(antigravity|openai)\//u.test(model)) return effortsOf(model.slice(routed + 1));
  const agy = model.startsWith("antigravity/") ? model.slice("antigravity/".length) : model.startsWith("gemini-") ? model : undefined;
  if (agy !== undefined) return GEMINI_XHIGH.includes(agy) ? UP_TO_XHIGH : UP_TO_HIGH;
  if (model.startsWith("claude-")) return claudeEfforts(model);
  return EFFORTS;
}

/** A Claude model's levels by its family and version, as the Models API names it (`claude-opus-4-6`, a dated
 * `claude-haiku-4-5-20251001`, `claude-3-5-sonnet-…`): a model newer than Claude Code's table takes all five. */
function claudeEfforts(model: string): Effort[] {
  const id = model.replace(/\[[^\]]*\]$/u, "").replace(/-\d{8}$/u, "");
  const named = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/u.exec(id);
  if (named === null) return /^claude-\d/u.test(id) ? [] : EFFORTS;
  const [, family, major, minor] = named;
  if (family === "fable") return EFFORTS;
  const version = Number(major) * 100 + Number(minor ?? 0);
  if (version >= 500 || (family === "opus" && version >= 407)) return EFFORTS;
  if (version === 406 && family !== "haiku") return NO_XHIGH;
  return [];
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
