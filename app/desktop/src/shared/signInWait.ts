// A provider's sign-in while its link is on its way (Google, ChatGPT, Claude), as the desktop's rows and the phone's say
// it: a stage and a bar that move with the time since the press, against how long it takes as measured on the cloud.
// On fleetd's computers each Google or Claude sign-in starts a computer of its own (9.4–15 s), then the provider's
// program prints its link (about 4 s); on a machine of the team's own only the program runs; a cloud workspace's OpenAI
// link comes from the cloud's own server (0.3–1.2 s), with no computer. The bar never fills: the link showing ends it.

/** Where the sign-in's link comes from: a computer started for it (fleetd's computers), a machine of the team's own, or
 * the cloud's own server (OpenAI on a cloud workspace). */
export type SignInPlace = "computer" | "machine" | "server";

/** A computer for the sign-in starting, as measured (Google 9.4 s, Claude 10.5–15.0 s). */
export const COMPUTER_START_MS = 10_000;
/** The provider's program, once it runs, printing its link (Google 13.3 s, Claude 15.3–18.7 s from the press). */
export const LINK_MS = 5_000;
/** The whole wait on a machine of the team's own, where nothing starts first. */
export const OWN_MACHINE_MS = 3_000;
/** The whole wait for a link from the cloud's own server (0.3–1.2 s). */
export const SERVER_MS = 1_500;
/** The bar's share of its width by the typical time; past it, it creeps toward NEVER_FULL and stops there. */
const BY_TYPICAL = 0.9;
const NEVER_FULL = 0.97;
const CREEP_MS = 30_000;

/** Why it takes a moment, above the wait on fleetd's computers. */
export const WHY_COMPUTER = "Signing in starts a private computer just for you, so it takes about 15 seconds.";

const TYPICAL_MS: Record<SignInPlace, number> = { computer: COMPUTER_START_MS + LINK_MS, machine: OWN_MACHINE_MS, server: SERVER_MS };

export type SignInWait = {
  /** What is happening now, in a few words. */
  readonly label: string;
  /** The bar's filled share, from 0 to under 1. */
  readonly fraction: number;
  /** Past the typical time. */
  readonly slow: boolean;
};

/** The wait `elapsedMs` after the press: `who` is the provider as the person reads it ("Google"), `place` where its link
 * comes from. */
export function signInWait(elapsedMs: number, who: string, place: SignInPlace): SignInWait {
  const typical = TYPICAL_MS[place];
  const t = Math.max(0, elapsedMs);
  if (t >= typical) {
    const fraction = BY_TYPICAL + (NEVER_FULL - BY_TYPICAL) * (1 - Math.exp(-(t - typical) / CREEP_MS));
    return { label: "Still working…", fraction, slow: true };
  }
  const label =
    place === "server" ? `Getting ${who}'s sign-in link…` : place === "computer" && t < COMPUTER_START_MS ? "Starting a computer for your sign-in…" : `Opening ${who}'s sign-in…`;
  return { label, fraction: (BY_TYPICAL * t) / typical, slow: false };
}
