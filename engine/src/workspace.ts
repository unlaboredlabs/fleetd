// What a workspace is called, for whatever names it to a person.
import type { Tx } from "./area.ts";

/** What the transaction's team is called, as its people see it (its title, else its address's name). */
export async function workspaceName(tx: Tx): Promise<string> {
  const [row] = await tx<{ name: string }[]>`select coalesce(title, name) as name from teams where team_id = (nullif(current_setting('fleetd.team', true), ''))::uuid`;
  return row?.name ?? "Your workspace";
}
