// Words shown to people that differ between the cloud and a self-hosted fleetd: declared here with self-hosted
// defaults and filled by the host service. Imports only `plug`, nothing private.
import { plug } from "../plugs.ts";

/** How this service refers to itself in user-facing lines ("fleetd" self-hosted; "fleetd cloud" on the cloud). */
export const serviceLabel = plug((): string => "fleetd");

/** Possessive form used where the cloud says "fleetd's cloud" ("fleetd" self-hosted). */
export const servicePossessive = plug((): string => "fleetd");

/** Label after "on the workspace's " in the lead's computer-placement line; undefined omits the suffix. */
export const computerTierLabel = plug((_tier: string): string | undefined => undefined);

/** Fix line when a workspace's object storage is full. */
export const storageFullFix = plug((_paid: boolean): string => "Delete files it no longer needs.");

/** Refusal when requested browser-recording retention exceeds the allowed cap. */
export const recordingCapRefusal = plug((days: number): { message: string; fix: string } => ({
  message: `Recordings are kept up to ${days} days.`,
  fix: `Pick ${days} days or fewer.`,
}));

/** Refusal when Claude sign-in on fleetd's computers can't run now. */
export const noCreditsSignIn = plug(
  (): string => "fleetd's computers aren't available in this workspace, so sign in with Claude Code instead.",
);

/** Refusal when someone tries to change machine roles on fleetd's computers. */
export const hostedRolesRefusal = plug((): { message: string; fix: string } => ({
  message: "fleetd's computers aren't a computer of the workspace's: they only run agents.",
  fix: "Set roles on one of the workspace's own machines.",
}));

/** Refusal when someone tries to set a per-machine agent max on fleetd's computers. */
export const hostedCapRefusal = plug((): { message: string; fix: string } => ({
  message: "fleetd's computers have no max of their own.",
  fix: "Set agent limits on one of the workspace's own machines.",
}));

/** Refusal when someone passes a custom `previewUrl` where the service manages preview addresses. */
export const previewUrlRefusal = plug(
  (): string => "previewUrl: share links use this service's configured preview address.",
);
