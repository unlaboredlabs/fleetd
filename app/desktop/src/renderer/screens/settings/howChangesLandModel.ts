// Model for a repo's "How changes land" setting: normalizes unknown values to pull requests, formats the shared-bot
// line, and keeps the contract's exact words in one place.
import type { KnownLanding, Landing, RepoLanding } from "../../../shared/contracts";

export const LANDING_TITLE = "How changes land";

export const LANDING_CHOICES = [
  { value: "pull_requests" as const, label: "Pull requests" },
  { value: "fleetd" as const, label: "In fleetd" },
] as const;

export const FLEETD_LANDING_DESCRIPTION =
  "Agents hand changes in here instead of opening pull requests. Review, checks and holds stay the same.";

/** Open enum: any unknown landing value falls back to "pull_requests". */
export const landingOf = (how: Landing | undefined): KnownLanding => (how === "fleetd" ? "fleetd" : "pull_requests");

/** Format the bots that share this repo's landing setting: "Alpha and Beta", "Alpha, Beta and Gamma". */
export const sharedLandingText = (bots: readonly string[] | undefined): string | undefined => {
  if (bots === undefined || bots.length === 0) return undefined;
  const list =
    bots.length === 1
      ? bots[0] ?? ""
      : `${bots.slice(0, -1).join(", ")} and ${bots.at(-1) ?? ""}`;
  return `Shared with ${list}. Changing this changes it for them too.`;
};

/** Whether the "In fleetd, without pull requests" choice can be picked for this repo now. */
export const canPickFleetd = (entry: RepoLanding, locked: boolean, live: boolean): boolean =>
  live && !locked && entry.canSet && entry.cant === undefined;
