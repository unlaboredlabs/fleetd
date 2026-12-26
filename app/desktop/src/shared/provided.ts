// fleetd's computers as a fleetd cloud team's Machines page words them (admin/Provided.tsx, settings/Places.tsx, the
// phone's Machines): What runs where's Linux machine between the team's own machines and fleetd's computers, the Mac
// machine's line, and the fleetd's computers group's words. Apart from providers.ts and billing.ts, which the web app's
// first load carries, so only the Settings that shows them loads them.
import { FLEETD_COMPUTERS, YOURS, type Choice } from "./providers";

/** A fleetd cloud team's provider (SandboxState.provided): fleetd's own computers, never its provider's name. */
export const FLEETD = FLEETD_COMPUTERS;

/**
 * The Linux machine's choices on a fleetd cloud team (sandbox_get's `provided`): with a machine of the team's that runs
 * agents, Your machines, Your machines first then fleetd's computers, or fleetd's computers only, each `value` the
 * cloud's own (`ours_only`, `ours_first`, its provider's id); with none, fleetd's computers alone, which the cloud then
 * answers whatever was picked: not a choice, a plain value.
 */
export const providedChoices = (provider: string, machines: boolean): Choice[] =>
  machines
    ? [
        { value: "ours_only", label: YOURS },
        { value: "ours_first", label: `${YOURS} first, then ${FLEETD}` },
        { value: provider, label: `${FLEETD} only` },
      ]
    : [{ value: provider, label: FLEETD }];

/**
 * The Linux machine on a fleetd cloud team whose cloud doesn't answer the pick yet (sandbox_get not found): each bot
 * runs where New bot made it, so it is where the team's bots can be, as a plain value.
 */
export const providedValue = (machines: boolean): string => (machines ? `${YOURS} and ${FLEETD}` : FLEETD);

/** The Mac machine's line on a fleetd cloud team: Macs are the team's own only. */
export const MAC_OWN_ONLY = `${FLEETD} don't run Macs`;

