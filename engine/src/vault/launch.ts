// What a session's launch asks of the vault (the hub's `found.beforeLaunch` and `found.injected`, which its
// vault/loops.ts sets): the machine's variables brought up to date first, and one audit row naming those the session
// starts with. The tasks area's executor calls both at each launch (src/tasks/executor/sessions.ts `found`): the
// launch itself holds no transaction, the pass opens short ones of its own, none while it waits for the node, and
// the row is written in one of its own. The hub launches a session once; here a launch may be
// asked of the machine again, by this instance or by another after this one died, and the node starts the session
// once: its row is written once too.
import type { ProjectRef } from "fleetd/contracts";
import type { Run } from "../area.ts";
import { reconcileNow, variablesOf } from "./deliver.ts";
import { auditWrite } from "./store.ts";

/** How long a launch gives the node to answer each delivery before it goes ahead anyway. */
export const LAUNCH_DELIVERY_WAIT_SEC = 10;

/**
 * Brings the session's variables up to date before a launch. Never throws: a launch goes ahead with what the node
 * holds on delivery failure. False if another pass still holds the checkout.
 */
export async function beforeLaunch(run: Omit<Run, "tx">, checkout: ProjectRef, order?: string): Promise<boolean | void> {
  try {
    return await reconcileNow(run, checkout, LAUNCH_DELIVERY_WAIT_SEC, order);
  } catch (e) {
    console.warn(`vault: ${checkout.machineId}'s variables not delivered before a launch: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** One `inject` row per session launch: the vault variables it starts with, by name. Never a value. `on`: the machine it
 * runs on, when that isn't its bot's.
 * Only what the asker sees: of a computer's deliveries only those of this bot's own variables are taken.
 */
export async function injected({ tx, clock }: Pick<Run, "tx" | "clock">, r: ProjectRef, order: string | undefined, threadId: string, on = r.machineId): Promise<void> {
  // A launch asked again is the same session: it has its row.
  const [had] = await tx`select 1 from vault_audit where machine_id = ${r.machineId} and project_id = ${r.projectId} and action = 'inject' and thread_id = ${threadId} limit 1`;
  if (had) return;
  // What the node holds at this version, not what the vault would give: a delivery still waiting isn't in the session.
  const rows = await tx<{ item_id: string; target: string; version: string }[]>`
    select item_id, target, version from vault_deliveries where machine_id = ${on} and error is null`;
  const held = new Set(rows.map((x) => `${x.target} ${x.item_id} ${x.version}`));
  const sets = await variablesOf(tx, r, order);
  const names = [
    ...sets.project.filter((row) => held.has(`project:${r.projectId} ${row.itemId} ${row.version}`)),
    ...sets.order.filter((row) => held.has(`order:${r.projectId}/${order} ${row.itemId} ${row.version}`)),
  ].map((row) => row.envName as string);
  if (names.length === 0) return;
  await auditWrite(tx, {
    atMs: clock.now(),
    itemId: "",
    action: "inject",
    outcome: "ok",
    machineId: r.machineId,
    projectId: r.projectId,
    threadId,
    ...(order !== undefined ? { workstreamId: order } : {}),
    data: { names: [...new Set(names)].sort() },
  });
}
