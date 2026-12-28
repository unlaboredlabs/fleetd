// The vault's part of `project_env_set` (the projects area's `vault` seam, src/projects/seams.ts): the hub's
// vault/aliases.ts `envIntoVault`. A plain value, and a secret sealed to the team's box key, become the project's vault
// variables, a new one or the named one's next version, and reach the node through the vault's pass (./deliver.ts),
// queued by the write and sent once it commits. A secret an older app sealed to the node's own key goes to the node as
// before, and so does the removal of a name the vault doesn't hold. A change that fails is named in `missed`; the
// others still go. The cloud's vault is always open, so the hub's locked-vault path is never taken.
//
// The hub's `adoptSoon` (a node handing over what the old path wrote to it) is left out for good: a team here starts on
// the vault, or brings its items in its export, as ./loops.ts says.
import type { EnvVarName, EnvVarSet, ProjectRef } from "fleetd/contracts";
import type { ItemRow } from "fleetd/hub/vault/item";
import type { Caller, Service, Tx } from "../area.ts";
import { viewer } from "./access.ts";
import { deleteItem, type On, saveItem } from "./items.ts";
import { select, vaultOf } from "./store.ts";
import { openBox } from "./team_keys.ts";

/**
 * A value sealed to the team's box key, as text; undefined when it isn't one (sealed to a node's key, or no sealed box
 * at all: `openSealed` answers null for those). The team's key that won't open (a master key rotation under way) or a
 * database that doesn't answer fails the call as itself, so no change goes to the node in the vault's place.
 */
async function openedByTeam(at: { tx: Tx; service: Service }, sealed: string): Promise<string | undefined> {
  const bytes = await openBox(at, new Uint8Array(Buffer.from(sealed, "base64")));
  if (!bytes) return undefined;
  const text = Buffer.from(bytes).toString("utf8");
  bytes.fill(0);
  return text;
}

const projectVar = async (tx: Tx, r: ProjectRef, name: string): Promise<ItemRow | undefined> =>
  (
    await select(tx, "kind = 'env' and scope = 'project' and machine_id = $1 and project_id = $2 and env_name = $3 and meta::jsonb -> 'sink' is null", [
      r.machineId,
      r.projectId,
      name,
    ])
  )[0];

/** Writes a project variable as an item: a new one, or the named one's next version. */
async function upsertVar(on: On, r: ProjectRef, name: string, value: string, secret: boolean): Promise<void> {
  const have = await projectVar(on.tx, r, name);
  if (have) await saveItem(on, { itemId: have.itemId, fields: { value }, secret });
  else await saveItem(on, { kind: "env", scope: "project", ...r, envName: name, secret, fields: { value } });
}

/** One change under a savepoint: one that fails is taken back and named, and the others still go. */
async function each(tx: Tx, missed: string[], name: string, change: () => Promise<void>): Promise<void> {
  await tx`savepoint vault_env`;
  try {
    await change();
    await tx`release savepoint vault_env`;
  } catch (e) {
    await tx`rollback to savepoint vault_env`;
    missed.push(`${name} (${(e as Error).message})`);
  }
}

/** `project_env_set`'s changes into the vault, in a transaction of their own: what still goes to the node, and what failed. */
export async function envIntoVault(service: Service, team: string, caller: Caller, r: ProjectRef, set: EnvVarSet[], remove: EnvVarName[]) {
  return await service.db.transaction(team, async (tx) => {
    const on: On = { ...(await vaultOf({ tx, service })), clock: service.clock, v: await viewer(tx, caller) };
    const forNode = { set: [] as EnvVarSet[], remove: [] as EnvVarName[] };
    const missed: string[] = [];
    for (const change of set) {
      if (change.kind === "plain") {
        await each(tx, missed, change.name, () => upsertVar(on, r, change.name, change.value, false));
        continue;
      }
      const value = await openedByTeam({ tx, service }, change.sealed);
      if (value === undefined) forNode.set.push(change);
      else await each(tx, missed, change.name, () => upsertVar(on, r, change.name, value, true));
    }
    for (const name of remove) {
      const have = await projectVar(tx, r, name);
      if (!have) forNode.remove.push(name);
      else await each(tx, missed, name, async () => void (await deleteItem(on, have.itemId, false)));
    }
    return { forNode, missed };
  });
}
