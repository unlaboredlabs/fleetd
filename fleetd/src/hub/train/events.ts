// The lead's lines about PRs (its `Pr*` events): what the train and the
// review gate wake a lead with.
import { prLabel } from "../../shared/git_host.ts";
import { clip } from "./text.ts";

/** `text` on one line, whitespace runs as one space, at most `max` UTF-16 units with "…" when cut. */
export function oneLine(text: string, max: number): string {
  const flat = text.split(/\s+/).filter(Boolean).join(" ");
  return flat.length > max ? `${clip(flat, max - 1)}…` : flat;
}

export { prLabel };

const lines = (head: string, rest: string[] = []) => [head, ...rest].join("\n");

export const prMerged = (change: string, prUrl: string, sha: string, by?: string) =>
  lines(`- ${prLabel(prUrl)} merged${sha}: ${prUrl} (${change}${by !== undefined ? `, by ${by}` : ""})`);

/** The person's line in the bot's chat when a PR no CI runs on merged on its review alone (D642); `gone`: `goneText` of the checks it once had. */
export const noCiMerged = (prUrl: string, repo: string, gone?: string) => `${prLabel(prUrl)} in ${repo} merged on its review alone: no CI runs on it.${gone ? ` The train ${gone}.` : ""}`;

export const prLeft = (change: string, prUrl: string, why: string) => lines(`- ${prLabel(prUrl)} left the train: ${why} (${change}, ${prUrl})`);

export const prGaveUp = (change: string, prUrl: string, why: string, tries: number) =>
  lines(`- ${prLabel(prUrl)} not merged: ${why}; the train gave up after ${tries} tries (${change}, ${prUrl})`);

export const prRefused = (prUrl: string, task: string, message: string, fix?: string) =>
  lines(`- ${prLabel(prUrl)} from ${task} refused by the train: ${message}${fix !== undefined ? ` Fix: ${fix}.` : ""} (${prUrl})`);

export const prNote = (change: string, prUrl: string, text: string) => lines(`- ${prLabel(prUrl)} (${change}): ${oneLine(text, 600)}`);
