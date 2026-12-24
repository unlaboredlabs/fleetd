// Which bots a variable is used by (W1059): its own bot only (the default), every bot of the workspace, or the bots
// it names. Pure code over rows, with no hub or database, so fleetd-cloud imports it as it is.
//
// A bot's sessions get variables by name in this order, the first for a name winning:
//   1. its order's variables, 2. its own, 3. those of the bots it is a repo checkout of (W79), 4. those shared to it.
// Two shared variables of one name: the one made first wins (then the lower item id), so a later share never takes a
// name over. The vault lists every one that lost, with the item that won (`shadowedBy`).
//
// A secret variable that reaches a bot (2 to 4) goes to every agent of it, or only to the agents of the orders that
// name it (`meta.orders`): then it is in no bot's file, and travels in the file of each open order that names it, after
// that order's own variables.
import type { ProjectRef } from "../../shared/contracts.ts";
import type { Meta } from "./fields.ts";
import type { ItemRow } from "./item.ts";

/** A variable's `meta.usedBy`: "all" bots of the workspace, or the bots it names; absent: its own bot only. */
export type UsedBy = "all" | ProjectRef[];

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
export const refKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** `meta.usedBy`, cleaned: "all", or the named bots once each, in order; [] for its own bot only. */
export function usedByOf(meta: Pick<Meta, "usedBy">): UsedBy {
  const u = meta.usedBy;
  if (u === "all") return "all";
  if (!Array.isArray(u)) return [];
  const seen = new Set<string>();
  return u.filter((r) => {
    if (typeof r?.machineId !== "string" || typeof r?.projectId !== "string" || seen.has(refKey(r))) return false;
    seen.add(refKey(r));
    return true;
  });
}

/** What goes in `meta.usedBy`: absent for its own bot only, never naming the owner itself. */
export function cleanUsedBy(u: UsedBy, owner: ProjectRef): UsedBy | undefined {
  if (u === "all") return "all";
  const named = (usedByOf({ usedBy: u }) as ProjectRef[]).filter((r) => !same(r, owner));
  return named.length > 0 ? named : undefined;
}

/** Whether `row` is a bot's own variable that may be shared: a live project variable, no sink. */
export const shareable = (row: Pick<ItemRow, "kind" | "scope" | "meta" | "deletedMs">) =>
  row.kind === "env" && row.scope === "project" && row.meta.sink === undefined && row.deletedMs === undefined;

/** Whether `row` is shared to `r` (another bot than its own). */
export function reaches(row: Pick<ItemRow, "kind" | "scope" | "meta" | "deletedMs" | "machineId" | "projectId">, r: ProjectRef): boolean {
  if (!shareable(row) || (row.machineId === r.machineId && row.projectId === r.projectId)) return false;
  const u = usedByOf(row.meta);
  return u === "all" || u.some((x) => same(x, r));
}

/** Who gets a bot's secret variable: every agent of the bots it reaches, or only the agents of orders that name it. */
export type Reach = "all" | "orders";

/**
 * Whether `row` is kept for the orders that name it (`meta.orders`, even empty) rather than for every agent. Such a
 * variable keeps its name where it reaches: a bot whose own variable is kept so gets no other bot's of that name.
 */
export const namedOnly = (row: Pick<ItemRow, "meta">): boolean => Array.isArray(row.meta.orders);

/** Whether `row` may be kept for the orders that name it: a bot's own secret variable. A plain one shows in lists. */
export const narrowable = (row: Pick<ItemRow, "kind" | "scope" | "meta" | "deletedMs">): boolean => shareable(row) && row.meta.secret === true;

/** `meta.orders`, cleaned: the orders that name the variable, each once; [] for one every agent gets. */
export function ordersOf(meta: Pick<Meta, "orders">): string[] {
  return Array.isArray(meta.orders) ? [...new Set(meta.orders.filter((o): o is string => typeof o === "string" && /^W[1-9][0-9]{0,9}$/.test(o)))] : [];
}

/** Of the variables that reach a bot by name (`winners`), those every agent of it gets: what its file holds. */
export function forEveryAgent(winners: Map<string, ItemRow>): Map<string, ItemRow> {
  return new Map([...winners].filter(([, row]) => !namedOnly(row)));
}

/** Of the variables that reach a bot by name, those kept for named orders that `order` names: they go in its file. */
export function namedFor(winners: Map<string, ItemRow>, order: string): ItemRow[] {
  return [...winners.values()].filter((row) => namedOnly(row) && ordersOf(row.meta).includes(order));
}

/** The order shared variables win in: made first, then the lower item id. */
export const sharedOrder = (a: Pick<ItemRow, "createdMs" | "itemId">, b: Pick<ItemRow, "createdMs" | "itemId">) =>
  a.createdMs - b.createdMs || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0);

/** The variables shared to `r` among `rows`, the winner of each name first (for a first-wins layering). */
export function sharedLayer(rows: ItemRow[], r: ProjectRef): ItemRow[] {
  return rows.filter((row) => reaches(row, r)).sort(sharedOrder);
}

/** Variables by name, the first given for a name winning. */
export function layered(...layers: ItemRow[][]): Map<string, ItemRow> {
  const out = new Map<string, ItemRow>();
  for (const layer of layers) for (const row of layer) if (row.envName && !out.has(row.envName)) out.set(row.envName, row);
  return out;
}

/** For each of `listed` that `r` doesn't get because another item wins its name there: that item's id. */
export function shadowed(listed: ItemRow[], winners: Map<string, ItemRow>): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of listed) {
    if (row.kind !== "env" || row.envName === undefined || row.meta.sink !== undefined || row.scope !== "project") continue;
    const won = winners.get(row.envName);
    if (won !== undefined && won.itemId !== row.itemId) out.set(row.itemId, won.itemId);
  }
  return out;
}

/** The bots, other than `r`, whose own variable `name` doesn't reach `r`: those a lead asks to share it. */
export function holders(rows: ItemRow[], name: string, r: ProjectRef): ProjectRef[] {
  const out: ProjectRef[] = [];
  for (const row of [...rows].sort(sharedOrder)) {
    if (!shareable(row) || row.envName !== name || row.machineId === undefined || row.projectId === undefined) continue;
    const owner = { machineId: row.machineId, projectId: row.projectId };
    if (same(owner, r) || reaches(row, r) || out.some((x) => same(x, owner))) continue;
    out.push(owner);
  }
  return out;
}

/** The answer a lead gets when it asks the person for a variable other bots already have. */
export function holdersHint(name: string, titles: string[]): string {
  const who = titles.length === 1 ? titles[0] : `${titles.slice(0, -1).join(", ")} and ${titles[titles.length - 1]}`;
  const has = titles.length === 1 ? "has" : "have";
  return (
    `${who} ${has} ${name} in the vault already, so nothing was asked of the person. Ask ${titles.length === 1 ? "its" : "one's"} ` +
    `lead with project_message to share it with this bot (vault_share); your agents get it at their next turn. ` +
    `Call request_secret again with anyway: true only if it can't be shared.`
  );
}
