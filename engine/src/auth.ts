// What a caller's key allows, as the hub decides it: its hub/auth/allows.ts, hub/api/grants.ts and
// hub/api/refusals.ts, imported. Which key calls, and the keys themselves, are src/keys's.
import type { AgentKeyInfo, ProjectRef } from "fleetd/contracts";
import type { Tx } from "./db.ts";

export { allows, allowsEverywhere } from "fleetd/hub/auth/allows";
export { isHuman, requireRole } from "fleetd/hub/api/grants";
export { requireHuman, unknownProject } from "fleetd/hub/api/refusals";

export type Caller = AgentKeyInfo;

export async function projectExists(tx: Tx, r: ProjectRef): Promise<boolean> {
  const rows = await tx`select 1 from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return rows.length > 0;
}

/** `W1` → 1, `T3` → 3, `D7` → 7; undefined for anything that isn't such an id. */
export function numberOf(letter: "W" | "T" | "D", id: string): number | undefined {
  if (id[0] !== letter || !/^\d+$/.test(id.slice(1))) return undefined;
  const n = Number(id.slice(1));
  return n > 0 && Number.isSafeInteger(n) ? n : undefined;
}
