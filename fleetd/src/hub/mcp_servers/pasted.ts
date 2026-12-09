// A value pasted in the Custom MCP form (`kind: "paste"`), kept in the team vault before the server is saved: the app
// seals it to the hub's own key, as a vault item's fields; the hub opens it here and keeps it as a token named after
// the server and the header (vault_values.ts `pastedLabel`), the one it made before when the person may change it, else
// a new one. The server then holds it as that vault item's value, so it reaches the machines as any vault value does
// (./vault_sync.ts). The value is never kept in the server's row, logged or returned.
import type { AgentKeyInfo, McpScope, McpValueSet } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { vault } from "../vault/index.ts";
import { openToHub, saveItem } from "../vault/items.ts";
import type { McpField } from "./model.ts";
import { isTokenItem, pastedLabel, pastedValue } from "./vault_values.ts";

/** Each pasted value of `list` kept in the team vault, as the vault value the server saves; the rest as they are. */
export async function keepPasted(hub: Hub, caller: AgentKeyInfo, scope: McpScope, server: string, field: McpField, list: McpValueSet[] | undefined): Promise<McpValueSet[] | undefined> {
  if (list === undefined || !list.some((v) => v.kind === "paste")) return list;
  const vt = vault(hub);
  await vt.load();
  vt.requireOpen();
  const viewer = vt.viewer(caller);
  return list.map((v) => {
    if (v.kind !== "paste") return v;
    const value = pastedValue(v.name, field, openToHub(hub, v.sealed));
    const label = pastedLabel(scope, server, v.name);
    const mine = vt.store.select("kind = 'login' AND scope = 'hub' AND label = ?", [label]).find((row) => isTokenItem(row) && vt.canEdit(viewer, row));
    const row = saveItem(hub, viewer, mine ? { itemId: mine.itemId, fields: { password: value } } : { kind: "login", label, sites: [], fields: { password: value } });
    return { kind: "vault", name: v.name, itemId: row.itemId, ...(v.prefix !== undefined && v.prefix !== "" ? { prefix: v.prefix } : {}) };
  });
}
