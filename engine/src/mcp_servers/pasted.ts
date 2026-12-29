// A value pasted in the Custom MCP form (`kind: "paste"`), kept in the team vault (the hub's
// hub/mcp_servers/pasted.ts): the app seals `{"value": "<token>"}` to the team's box key (`vault_status.hubBoxKey`), as
// `vault_save`'s `sealed` is sealed. We open and check every pasted value (and team vault room) before any write or
// node call (`checkPasted`), and keep them in the team vault as tokens named after the server and header inside the
// save's write transaction (`keepPasted`), reusing a live team token with that label the caller may edit, else creating
// one. From there on each is a normal vault value (`kind: "vault"`), sealed to the machines by `./vault_sync.ts`. The
// value is never kept in a server row, logged or returned.
import type { McpScope, McpValueSet } from "fleetd/contracts";
import { isTokenItem, pastedLabel, pastedValue } from "fleetd/hub/mcp_servers/vault_values";
import { type ItemRow, ITEMS_MAX } from "fleetd/hub/vault/item";
import { ToolError } from "fleetd/shared/errors";
import type { Caller, Service, Tx } from "../area.ts";
import { canEdit, viewer } from "../vault/access.ts";
import { type On, openToHub, saveItem } from "../vault/items.ts";
import { count, select, vaultOf } from "../vault/store.ts";
import type { McpField } from "./store.ts";

/** Whether `list` holds any pasted value. */
export const hasPasted = (list: McpValueSet[] | undefined): boolean => list !== undefined && list.some((v) => v.kind === "paste");

/** Opens and checks every pasted value in `env` and `headers` (and team vault room) before any write or node call. */
export async function checkPasted(
  tx: Tx,
  service: Service,
  caller: Caller,
  scope: McpScope,
  server: string,
  env: McpValueSet[] | undefined,
  headers: McpValueSet[] | undefined,
): Promise<void> {
  if (!hasPasted(env) && !hasPasted(headers)) return;
  const v = await viewer(tx, caller);
  let needed = 0;
  for (const [field, list] of [
    ["env", env],
    ["header", headers],
  ] as const) {
    for (const item of list ?? []) {
      if (item.kind !== "paste") continue;
      pastedValue(item.name, field, await openToHub({ tx, service }, item.sealed));
      const label = pastedLabel(scope, server, item.name);
      const mine = (await select(tx, "kind = 'login' and scope = 'hub' and label = $1", [label])).find((row) => isTokenItem(row) && canEdit(v, row));
      if (!mine) needed++;
    }
  }
  if (needed > 0 && (await count(tx, "team")) + needed > ITEMS_MAX) {
    throw new ToolError("invalid", `At most ${ITEMS_MAX} items fit here.`, "Delete some first.");
  }
}

/**
 * Keeps each pasted value of `list` in the team vault inside the caller's transaction, returning the resolved value list
 * (each `paste` turned into its `vault` value), the saved item rows by id, and the names that were pasted.
 */
export async function keepPasted(
  tx: Tx,
  service: Service,
  caller: Caller,
  scope: McpScope,
  server: string,
  field: McpField,
  list: McpValueSet[] | undefined,
): Promise<{ list: McpValueSet[]; items: Map<string, ItemRow>; pasted: Set<string> }> {
  const items = new Map<string, ItemRow>();
  const pasted = new Set<string>();
  if (!hasPasted(list)) return { list: list ?? [], items, pasted };
  const on: On = { ...(await vaultOf({ tx, service })), clock: service.clock, v: await viewer(tx, caller) };
  const out: McpValueSet[] = [];
  for (const v of list ?? []) {
    if (v.kind !== "paste") {
      out.push(v);
      continue;
    }
    const value = pastedValue(v.name, field, await openToHub({ tx, service }, v.sealed));
    const label = pastedLabel(scope, server, v.name);
    const mine = (await select(tx, "kind = 'login' and scope = 'hub' and label = $1", [label])).find((row) => isTokenItem(row) && canEdit(on.v, row));
    const row = await saveItem(on, mine ? { itemId: mine.itemId, fields: { password: value } } : { kind: "login", label, sites: [], fields: { password: value } });
    items.set(row.itemId, row);
    pasted.add(v.name);
    out.push({ kind: "vault", name: v.name, itemId: row.itemId, ...(v.prefix !== undefined && v.prefix !== "" ? { prefix: v.prefix } : {}) });
  }
  return { list: out, items, pasted };
}
