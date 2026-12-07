// How deeply a bot's PRs are reviewed, as Settings › Bot shows it (Review.tsx) under How it merges: its three levels,
// their words, and the second opinion's picker. Pure: the phone app takes it too (app/mobile/src/desktop.ts).
import type { ProjectSettings, ProjectSummary, ReviewLevel } from "../../../shared/contracts";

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
  "The profile the second opinion runs on: any of the workspace's profiles. Automatic picks the one that finds the most real bugs; until fleetd has measured that, the strongest coding profile on a provider other than the reviewer's, else on the reviewer's own.";

/** The second opinion's picker option that follows the hub's pick; no profile can be named it. */
export const SECOND_AUTO = "@auto";

/** What the second opinion runs on now: the hub's own words, and what the picker shows. Absent from an older hub. */
export function secondOpinionOf(settings: Pick<ProjectSettings, "secondOpinion" | "secondOpinionChoices"> | undefined):
  | { picked: string; auto: string | undefined; choices: readonly string[]; line: string; none: boolean }
  | undefined {
  const s = settings?.secondOpinion;
  if (s === undefined) return undefined;
  const picked = s.picked && s.profile !== undefined ? s.profile : SECOND_AUTO;
  // The person's pick shows in the picker even where the hub no longer offers it.
  const offered = settings?.secondOpinionChoices ?? [];
  const choices = picked === SECOND_AUTO || offered.includes(picked) ? offered : [...offered, picked];
  return {
    picked,
    auto: s.picked ? undefined : s.profile,
    choices,
    line: s.line,
    none: s.profile === undefined && choices.length === 0,
  };
}

/** Automatic's label: the profile it runs on now, when the hub has one. */
export const autoLabel = (auto: string | undefined): string => (auto === undefined ? "Automatic" : `Automatic (${auto})`);

/** project_settings_set's fields for a pick in the second opinion's picker. */
export const secondOpinionInput = (value: string): { reviewSecondOpinionAuto: true } | { reviewSecondOpinion: string } =>
  value === SECOND_AUTO ? { reviewSecondOpinionAuto: true } : { reviewSecondOpinion: value };
