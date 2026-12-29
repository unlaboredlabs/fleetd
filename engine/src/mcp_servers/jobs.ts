// The two jobs a workspace's connected tools live on, for rows that came without a save or a sign-in: a loaded export
// or a move. Otherwise a save starts the first (./tools.ts) and a sign-in the second (./sign_in.ts).
import type { Tx } from "../area.ts";
import { ensureJob } from "./sign_in.ts";
import { every, valuesOf } from "./store.ts";
import { ensureVaultSync } from "./vault_sync.ts";

/**
 * Starts what the servers and sign-ins `tx` sees need, each once however often it is called: the vault values' job
 * when a server has one, so they reach the machines, and each sign-in's own, which renews it. A workspace without
 * either gets none. Its caller sees every bot, and commits it with what opens the workspace: no job runs before.
 */
export async function startJobs(tx: Tx): Promise<void> {
  if ((await every(tx)).some((s) => valuesOf(s).some(([, v]) => v.kind === "vault"))) await ensureVaultSync(tx);
  const signIns = await tx<{ machine_id: string; project_id: string; name: string }[]>`select machine_id, project_id, name from mcp_oauth order by machine_id, project_id, name`;
  for (const { machine_id: machineId, project_id: projectId, name } of signIns) {
    await ensureJob(tx, machineId === "" && projectId === "" ? { kind: "global" } : { kind: "project", machineId, projectId }, name);
  }
}
