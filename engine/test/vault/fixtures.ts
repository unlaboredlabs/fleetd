// What the vault's tests share: an item as the release before the team vault kept it.
import { type Meta, metaOf, type Secret } from "fleetd/hub/vault/fields";
import type { ItemDraft, ItemRow } from "fleetd/hub/vault/item";
import type { Instance } from "../../src/instance.ts";
import { insert, vaultOf } from "../../src/vault/store.ts";
import type { TestDb } from "../harness.ts";

/**
 * An item written before the team vault, sealed for real under the scope it names: a person's own, a project's
 * login. A variable's label is its name.
 */
export async function older(
  via: Instance,
  teamId: string,
  item: Omit<ItemDraft, "label" | "meta"> & { label?: string; meta?: Partial<Meta> },
  secret: Secret,
  more: { itemId?: string; by?: string; at?: number } = {},
): Promise<ItemRow> {
  const { label, meta, ...rest } = item;
  return await via.service.db.transaction(teamId, async (tx) =>
    insert(
      await vaultOf({ tx, service: via.service }),
      { ...rest, label: label ?? (item.envName as string), meta: metaOf(item.kind, secret, meta ?? {}) },
      secret,
      more.by ?? item.personId ?? "k-owner",
      more.at ?? 1,
      more.itemId,
    ),
  );
}

/** Reads every row of each named table for `teamId` as jsonb text, for checking no-secret persistence. */
export async function dumpTables(db: TestDb, teamId: string, tables: readonly string[]): Promise<unknown[]> {
  const out = [];
  for (const table of tables) {
    out.push(await db.admin.unsafe(`select to_jsonb(x)::text as row from ${table} x where team_id = $1`, [teamId]));
  }
  return out;
}
