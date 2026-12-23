// How a bot's PRs merge, as Settings › Bot shows it (MergeMode.tsx) next to Who merges: its two picks and their words.
// Pure: the phone app takes it too (app/mobile/src/desktop.ts).
import { hostOf, type HostFacts } from "../../../shared/gitHost";
import type { MergeMode, MergeShared, ProjectSummary } from "../../../shared/contracts";

export const MERGE_MODES: readonly { readonly value: MergeMode; readonly label: string }[] = [
  { value: "test_first", label: "Test, then merge" },
  { value: "verify_after", label: "Merge, then verify" },
];

/** How the bot's PRs merge: an older hub says nothing, and its train batches them. */
export const mergeModeOf = (summary: Pick<ProjectSummary, "mergeMode"> | undefined): MergeMode => (summary?.mergeMode === "verify_after" ? "verify_after" : "test_first");

/** "Web", "Web and Docs", "Web, Docs and Shop". */
const names = (bots: readonly string[]): string => (bots.length <= 1 ? (bots[0] ?? "") : `${bots.slice(0, -1).join(", ")} and ${bots[bots.length - 1]}`);

/** The line under How it merges while other bots share its repo: one merge train, one mode for all of them. */
export const sharedText = (shared: MergeShared): string =>
  `Shared with ${names(shared.bots)} (same repo): a change here changes it there too.`;

/** A mixed bot keeps the mode picker for its batch-capable repos. */
export function mergeLimits(hosts: readonly HostFacts[]) {
  const serial = hosts.filter((host) => !host.can.batches);
  return {
    serialOnly: hosts.length > 0 && serial.length === hosts.length,
    line: serial.map((host) => `${host.name} has no way to test PRs together, so they merge one by one.`).join(" "),
  };
}
export const ASK_ADMIN = "Ask a workspace admin to turn it off.";

/** The line under How it merges for an up-to-date rule: what it means, then the fix unless an admin has Turn off. */
export const upToDateText = (rule: { repo?: string; line: string; canTurnOff: boolean }, admin: boolean): string =>
  !rule.canTurnOff ? (rule.line.includes("organization") ? rule.line : `${rule.line} An admin of the repo turns off "Require branches to be up to date" on ${hostOf(rule.repo ?? "").name}.`) : admin ? rule.line : `${rule.line} ${ASK_ADMIN}`;

/** What each pick means, in the words both apps' explanations use. */
export const MERGE_MODE_WORDS: Readonly<Record<MergeMode, string>> = {
  test_first: "Ready pull requests merge in groups, only after their combined code passes the tests, so main never breaks. If one fails, the others in its group are tried one at a time.",
  verify_after:
    "Each reviewed pull request merges as soon as its own tests pass on the latest main, up to 4 at once unless the repo sets another number, so a slow or failing one holds up no other. If main then breaks, fleetd finds the pull request that broke it, undoes it and sends it back to the agent that wrote it. A test that passes when run again never causes an undo.",
};
