// A provider's sign-in while its link is on its way (Google, ChatGPT, Claude), as the desktop's rows and the phone's say
// it: a stage and a bar that move with the time since the press, against how long it takes as measured on the cloud.
// On fleetd's computers each sign-in starts a computer of its own (10–13 s), then the provider's program prints its link
// (1–3 s); on a machine of the team's own only the program runs. The bar never fills: the link showing is what ends it.

/** A computer for the sign-in starting, as measured (10.9–13.0 s). */
export const COMPUTER_START_MS = 11_000;
/** The provider's program, once it runs, printing its link. */
export const LINK_MS = 2_000;
/** The whole wait on a machine of the team's own, where nothing starts first. */
export const OWN_MACHINE_MS = 3_000;
/** The bar's share of its width by the typical time; past it, it creeps toward NEVER_FULL and stops there. */
const BY_TYPICAL = 0.9;
const NEVER_FULL = 0.97;
const CREEP_MS = 30_000;

/** Why it takes a moment, above the wait on fleetd's computers. */
export const WHY_COMPUTER = "Signing in starts a private computer just for you, so it takes about 15 seconds.";

export type SignInWait = {
  /** What is happening now, in a few words. */
  readonly label: string;
  /** The bar's filled share, from 0 to under 1. */
  readonly fraction: number;
  /** Past the typical time. */
  readonly slow: boolean;
};

/** The wait `elapsedMs` after the press: `who` is the provider as the person reads it ("Google"), `computer` whether a
 * computer starts for it (fleetd's computers). */
export function signInWait(elapsedMs: number, who: string, computer: boolean): SignInWait {
  const typical = computer ? COMPUTER_START_MS + LINK_MS : OWN_MACHINE_MS;
  const t = Math.max(0, elapsedMs);
  if (t >= typical) {
    const fraction = BY_TYPICAL + (NEVER_FULL - BY_TYPICAL) * (1 - Math.exp(-(t - typical) / CREEP_MS));
    return { label: "Still working…", fraction, slow: true };
  }
  const label = computer && t < COMPUTER_START_MS ? "Starting a computer for your sign-in…" : `Opening ${who}'s sign-in…`;
  return { label, fraction: (BY_TYPICAL * t) / typical, slow: false };
}
