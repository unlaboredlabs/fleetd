// Providers fleetd removed that this team had connected (the hub's hub/sandbox/removed.ts; table `providers_removed`,
// filled by the migration that removed each one, which deletes its stored key too): one plain line apiece, which
// Settings shows with the machines for SHOWN_MS after the update, then never again. Nothing else asks about
// them: agents place by what remains.
import { REMOVED } from "fleetd/shared/sandbox";
import type { Tx } from "../area.ts";

/** How long a removed provider's line stays. */
export const SHOWN_MS = 30 * 24 * 3600 * 1000;

/** What each removed provider's line says: that it went, and what runs instead. */
const LINES: Readonly<Record<string, string>> = {
  revyl: "Revyl was removed from fleetd, with the key you connected: iOS simulators run on a Mac machine, Android on a Linux machine.",
  ...Object.fromEntries(
    Object.entries(REMOVED).map(([id, r]) => [id, `${r.name} was removed from fleetd, with the key you connected: ${r.why}. Agents run on your machines or fleetd's computers.`]),
  ),
};

/** The lines to show at `now`, oldest removal first; empty once each is older than SHOWN_MS. */
export async function removedLines(tx: Tx, now: number): Promise<string[]> {
  const rows = await tx<{ provider: string }[]>`select provider from providers_removed where at_ms > ${now - SHOWN_MS} order by at_ms, provider`;
  return rows.flatMap((r) => (LINES[r.provider] ? [LINES[r.provider]!] : []));
}
