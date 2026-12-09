// How deeply a bot's PRs are reviewed, as Settings › Bot shows it (Review.tsx) under How it merges: its three levels,
// their words, and the second opinion's model picker. Pure.
import type { AiModel, AiPick, ProjectSettings, ProjectSummary, ReviewLevel, SecondOpinionPick } from "../../../shared/contracts";

export const REVIEW_LEVELS: readonly { readonly value: ReviewLevel; readonly label: string }[] = [
  { value: "standard", label: "Standard" },
  { value: "auto", label: "Auto" },
  { value: "thorough", label: "Thorough" },
];

/** The bot's level: an older hub says nothing, and its train gives every PR one reviewer. */
export const reviewOf = (summary: Pick<ProjectSummary, "review"> | undefined): ReviewLevel =>
  summary?.review === "auto" || summary?.review === "thorough" ? summary.review : "standard";

/** The picked level's one line, shown under the choice, its rough cost included; the hover keeps the longer words. */
export const REVIEW_LINE: Readonly<Record<ReviewLevel, string>> = {
  standard: "Standard: one reviewer reads each PR.",
  auto: "Auto: risky pull requests also get a bug hunter and a second opinion. About 8–14% more model usage per merged pull request.",
  thorough: "Thorough: every pull request gets a bug hunter and a second opinion. About 27–35% more model usage per merged pull request.",
};

/** What each level means, in the words both apps' explanations use. */
export const REVIEW_WORDS: Readonly<Record<ReviewLevel, string>> = {
  standard: "One reviewer reads each pull request, and its findings go back to the agent that wrote it until nothing is left to fix.",
  auto: "fleetd picks the risky pull requests (sign-in, billing or database changes, large changes, or ones the writing agent was unsure of) and adds two reviewers beside the usual one: a bug hunter, whose bugs count only once it proves them with a failing test, and a second opinion from another model. About 8–14% more model usage per merged pull request on a busy repo, less where few are risky.",
  thorough: "The bug hunter and the second opinion on every pull request. About 27–35% more model usage per merged pull request.",
};

/** The extra reviewers only ever add findings: the gate never gets weaker. */
export const REVIEW_GATE = "The extra reviewers can only add findings. A pull request still merges only once it's reviewed and its tests pass.";

/** The second opinion's explanation. */
export const SECOND_OPINION_WORDS =
  "What the second opinion thinks with. Auto picks the strongest model of another company than the reviewer's, else the strongest of the reviewer's own.";

/**
 * The second opinion as Settings › Bot's model picker shows it: Auto (with what fleetd picked now) or the person's
 * model at its level; the models to pick from; and the hub's line, shown under the row only when it says something a
 * person didn't do: no model can give one, or their pick can't be used now. Absent from a hub before model picks.
 */
export function secondModelOf(settings: Pick<ProjectSettings, "secondOpinion" | "secondOpinionModels"> | undefined):
  | { value: AiPick; auto: string; models: readonly AiModel[]; line: string; said: boolean; stale: boolean; none: boolean }
  | undefined {
  const s = settings?.secondOpinion;
  const models = settings?.secondOpinionModels;
  if (s === undefined || models === undefined) return undefined;
  const value: AiPick =
    s.picked && s.model !== undefined ? { model: s.model, ...(s.fast === true ? { fast: true as const } : {}), reasoning: s.reasoning ?? "high" } : { auto: true };
  // fleetd's own pick, when none of the person's stands in its way, says so in the hover only.
  const stale = s.model !== undefined && !s.picked && !s.line.startsWith("Picked automatically");
  return {
    value,
    auto: s.picked ? "" : (s.modelName ?? ""),
    models,
    line: s.line,
    said: s.model === undefined || stale,
    // A person's pick that can't be used now stands until they pick again: Auto, though shown, drops it.
    stale,
    none: s.model === undefined && models.length === 0,
  };
}

/** project_settings_set's fields for the second opinion's model picker. */
export const secondModelInput = (p: AiPick): { reviewSecondOpinionAuto: true } | { reviewSecondOpinionModel: SecondOpinionPick } =>
  "model" in p ? { reviewSecondOpinionModel: { model: p.model, ...(p.fast === true ? { fast: true as const } : {}), reasoning: p.reasoning } } : { reviewSecondOpinionAuto: true };
