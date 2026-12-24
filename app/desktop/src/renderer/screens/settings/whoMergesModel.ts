// Who merges a bot's PRs, as Settings › Bot shows it (WhoMerges.tsx): its two picks, and its risk rules as the text a
// person edits, one rule a line. Pure: the phone app takes it too (app/mobile/src/desktop.ts).
import { hostNames, hostOf, HOSTS } from "../../../shared/gitHost";
import type { RepoDraft } from "../projects/create";
import type { Merger, ProjectSummary } from "../../../shared/contracts";

export const WHO_MERGES: readonly { readonly value: Merger; readonly label: string }[] = [
  { value: "people", label: "You" },
  { value: "fleetd", label: "fleetd" },
];

/** Who merges the bot's PRs: an older hub says nothing, and its train merges them all. */
export const mergesOf = (summary: Pick<ProjectSummary, "merges"> | undefined): Merger => (summary?.merges === "people" ? "people" : "fleetd");

/** What You and fleetd mean, in the words both apps' explanations use. */
export const whoMergesWords = (host: string): Readonly<Record<Merger, string>> => ({
  people: `fleetd reviews its PRs and keeps them up to date, merges only those its rules let merge themselves, and says in the chat when each other one is ready, with a button to merge it. You can merge it on ${host} too.`,
  fleetd: "The merge train (fleetd's own way of testing and merging reviewed pull requests) merges each one once it's reviewed and its tests pass. One with the hold label waits for you either way.",
});

/** The picked choice's one line, shown under the choice (D786); the hover keeps the longer words. */
export const WHO_MERGES_LINE: Readonly<Record<Merger, string>> = {
  people: `You: fleetd reviews each PR and keeps it ready; you merge it from the chat or on ${HOSTS.github.name}.`,
  fleetd: "fleetd: the merge train merges each pull request once it's reviewed and its tests pass.",
};

/**
 * New bot's who-merges switch (AddProjectScreen.tsx, Get started, the phone's New Bot): its name, off for a new bot
 * (You merge), and the line under it saying what it does, the same on or off: under "Let fleetd merge", a line that
 * said the off state ("You merge…") read as what switching it on does. A switch rather than a link in the sentence, so
 * its on or off shows. `NEW_BOT_MERGES`: the state in words, where a person who may not switch it reads it.
 */
export const NEW_BOT_MERGES_SWITCH = "Let fleetd merge";
export function newBotHost(repos: readonly RepoDraft[]): string {
  const hosts = repos.flatMap((r) => r.repo ? [hostOf(r.repo)] : []);
  return hosts.length === repos.length ? hostNames(hosts) : "";
}

export const newBotMergesWhat = (host: string) => `fleetd merges each pull request once it's reviewed and its tests pass. Off, the chat says when each is ready and you merge it${host ? `, there or on ${host}` : ""}.`;
export const NEW_BOT_MERGES_WHAT = newBotMergesWhat(HOSTS.github.name);
export const newBotMerges = (host: string): Readonly<Record<Merger, string>> => ({
  people: `You merge its pull requests${host ? ` on ${host}` : ""} once they're reviewed and their tests pass.`,
  fleetd: "fleetd merges its pull requests once they're reviewed and their tests pass.",
});

/** The rules' explanation: what a rule may be. */
export const RULES_WORDS =
  "One a line: a path such as docs/** or *.sql, or a kind. Merges itself: docs, tests, lockfile-bumps (lockfile-only patch or minor bumps), formatting (blank lines and spaces at a line's end only). Always a person: auth, billing, migrations, infra, ci, secrets.";

/** Said when someone else saved rules while you typed yours: nothing is written until you save again. */
export const RULES_CHANGED = "Not saved yet: these rules changed since you opened them. Those changes are now in the lists with yours. Check them, then save again.";

/** The rules as lines of text. */
export const rulesText = (rules: readonly string[]) => rules.join("\n");

/** A text's rules: one a line, trimmed, the empty lines dropped. */
export const linesOf = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
