// What a running app shows of its connection to the hub: whether the connection screens take its place, and what one on
// its way says. Apart from the connect form (form.ts), which loads with its screen, so the first chat needs only this.
import type { HubState } from "../../../shared/hub";
import { protocolFit } from "../../../shared/pairing";

/** The connection screens a running app has to show instead of its content. */
export const needsOnboarding = (state: HubState): boolean =>
  state.phase === "unpaired" || state.phase === "refused" || (state.phase === "live" && protocolFit(state.protocol) !== "ok");

/**
 * What a connection on its way shows, held steady across retries: E0 goes retrying → connecting → retrying on every
 * attempt, so a retry keeps the last reason instead of flashing back to "Connecting…".
 */
export interface Reaching {
  readonly hub: string;
  /** Null on a first attempt; otherwise why the last one failed. */
  readonly reason: string | null;
  /** What to do about `reason`. */
  readonly fix: string | null;
  /** Epoch ms of the next attempt; null while one is running. */
  readonly retryAt: number | null;
}

export const reaching = (
  state: Extract<HubState, { phase: "connecting" | "retrying" }>,
  last: { readonly hub: string; readonly reason: string; readonly fix: string | null } | null,
): Reaching => {
  if (state.phase === "retrying") return { hub: state.hub, reason: state.reason, fix: state.fix ?? null, retryAt: state.retryAt };
  const held = state.attempt > 0 && last?.hub === state.hub ? last : null;
  return { hub: state.hub, reason: held?.reason ?? null, fix: held?.fix ?? null, retryAt: null };
};

/** What the banner says while fleetd cloud is out of reach. */
export const CLOUD_RECONNECTING = "Reconnecting. Your work carries on.";

/** A reason as a sentence: a final period unless it already ends in one, or in ? or !. */
export const sentence = (text: string): string => (/[.?!…]$/u.test(text.trim()) ? text.trim() : `${text.trim()}.`);
