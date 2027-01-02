// Who uses a bot's variable (the hub's vault/share.ts and its `vault_share` lead call): "Used by" on a project
// variable, `meta.usedBy`: absent (this bot), "all" bots of the team, or the bots it names. Its rules (who it reaches,
// which of two shared under one name wins, the hint a lead gets) are the hub's, imported from fleetd/hub/vault/share.
//
// - A change is the item's metadata alone: no value is opened or sealed again, and its version stays, so every bot
//   holding it keeps its copy; the pass (./deliver.ts) sends it to a bot it newly reaches and takes it back from one
//   it no longer does. Each machine of the bots before and after is asked for a pass (every machine for all bots).
// - Every share and unshare is a `share` or `unshare` audit row naming the bots (`to`, `<machine>/<project>` or `*`).
// - A person sets it with `vault_save`'s `usedBy` on their own device; a lead with its `vault_share` call, only on
//   its own bot's variable, only to bots of its own team (a title or id is looked up among them alone). A lead's change
//   posts one line in its own chat and one in each bot it names, kept for Undo (`project_setup_changes`, kind
//   `vault_shared`): a person's Undo on any of them puts back who used it before and marks every line of it undone.
// - A lead also narrows who of its bot's agents gets a secret variable, and never widens it (the hub's share_call.ts):
//   `ordersOnly` keeps one of its own for the orders that name it, `workstreamId` names one that reaches its bot for one
//   of its open orders. Each is one audit row and one line in the bot's chat. Only a person gives one back to every
//   agent, with `vault_save`'s `reach`.
// - No value is read, logged or answered: only names.
import type { ChatMessageId, ProjectRef } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { ItemRow } from "fleetd/hub/vault/item";
import { cleanUsedBy, holders as holdersOf, holdersHint, namedOnly, narrowable, ordersOf, refKey, sharedLayer, shareable, type UsedBy, usedByOf } from "fleetd/hub/vault/share";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { allows, allowsEverywhere, type Caller, projectExists, type Service, type Tx, unknownProject } from "../area.ts";
import { byId, recordActivity, setSetupChanged } from "../chat/area.ts";
import { forEveryBot } from "../hidden.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { kept, projectTitle, shownTitles } from "../projects/store.ts";
import { canEdit, changed, used, type Viewer, viewer } from "./access.ts";
import { reachingOf, redeliver } from "./deliver.ts";
import { nameOrder, type On, setReach } from "./items.ts";
import { get, select, updateMeta } from "./store.ts";

export type { UsedBy };

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const ownerOf = (row: ItemRow): ProjectRef => ({ machineId: row.machineId as string, projectId: row.projectId as string });
const targetsOf = (u: UsedBy) => (u === "all" ? ["*"] : u.map(refKey));
const notShareable = (row: ItemRow) => new ToolError("invalid", `${row.label} isn't a bot's own variable: only those are shared with other bots.`);

/** Who changes it: a person's device (`viewer`), or a lead's call (`by`, on behalf of `personId`). */
export type ShareBy = { viewer?: Viewer; by?: string; personId?: string; via?: string };

/**
 * Sets which bots use a bot's own variable (the hub's items.ts `setUsedBy`): `next` "all", the bots it names, or []
 * for its own bot only. Every named bot is one of the team's; the metadata alone is written (the value stays sealed
 * as it was, the version too); one `share` row for the bots it gained and one `unshare` row for those it lost; and a
 * pass for every machine concerned. Locks the row first. Answers the row as saved and what it was before.
 */
export async function setUsedBy(on: Pick<On, "tx" | "clock">, row: ItemRow, next: UsedBy, who: ShareBy): Promise<{ row: ItemRow; was: UsedBy }> {
  const { tx } = on;
  await tx`select 1 from vault_items where item_id = ${row.itemId} for update`;
  const fresh = (await get(tx, row.itemId)) ?? row;
  if (!shareable(fresh)) throw notShareable(fresh);
  const owner = ownerOf(fresh);
  if (next !== "all") for (const r of next) if (!(await projectExists(tx, r))) throw unknownProject(r);
  const was = usedByOf(fresh.meta);
  const usedBy = cleanUsedBy(next, owner);
  // A person gives it only to bots they operate: each bot it didn't reach before on a machine they operate, every bot
  // with Operate on every machine. A bot that has it keeps it and taking one away asks nothing more; a lead's call
  // (`by`) is its bot's own, no person's device.
  if (who.viewer && usedBy !== undefined && was !== "all") {
    const { caller } = who.viewer;
    if (usedBy === "all" && !allowsEverywhere(caller, "operate")) {
      throw new ToolError("forbidden", `You can't share ${fresh.label} with all bots: that needs Operate on every machine.`, "Name the bots you operate, or ask an owner or admin of the workspace.");
    }
    const closed = usedBy === "all" ? undefined : usedBy.find((r) => !was.some((x) => same(x, r)) && !allows(caller, "operate", r.machineId));
    if (closed) throw new ToolError("forbidden", `You can't share ${fresh.label} with ${await titled(tx, closed)}: that needs Operate on its machine.`, "Ask someone who operates that bot.");
  }
  const before = new Set(targetsOf(was));
  const after = new Set(targetsOf(usedBy ?? []));
  const gained = [...after].filter((t) => !before.has(t));
  const gone = [...before].filter((t) => !after.has(t));
  if (gained.length === 0 && gone.length === 0) return { row: fresh, was };
  const { usedBy: _, ...rest } = fresh.meta;
  const meta = { ...rest, ...(usedBy !== undefined ? { usedBy } : {}) };
  const by = who.viewer ? (who.viewer.person ?? `key:${who.viewer.caller.keyId}`) : (who.by ?? "system");
  const saved = await updateMeta(tx, fresh, meta, by, on.clock.now());
  const personId = who.viewer?.person ?? who.personId;
  for (const [action, to] of [
    ["share", gained],
    ["unshare", gone],
  ] as const) {
    if (to.length === 0) continue;
    await used(on, {
      atMs: on.clock.now(),
      itemId: fresh.itemId,
      action,
      outcome: "ok",
      ...(personId !== undefined ? { personId } : {}),
      ...(who.viewer?.human ? { deviceId: who.viewer.caller.keyId } : {}),
      machineId: owner.machineId,
      projectId: owner.projectId,
      data: { label: fresh.label, kind: fresh.kind, names: [fresh.envName as string], to, ...(who.via !== undefined ? { via: who.via } : {}) },
    });
  }
  await changed(on, saved);
  await redeliver(tx, fresh, saved);
  return { row: saved, was };
}

/** `vault_save`'s `usedBy`, by a person on their own device: who may change the variable sets it. */
export async function saveUsedBy(on: On, row: ItemRow, usedBy: UsedBy): Promise<ItemRow> {
  if (!canEdit(on.v, row)) throw new ToolError("forbidden", `You can't change who uses ${row.label}.`, "Ask someone who operates its bot.");
  return (await setUsedBy(on, row, usedBy, { viewer: on.v })).row;
}

/** `usedBy` as an app sends it: "all", or a list of bots. */
export function usedByInput(u: unknown): UsedBy {
  if (u === "all") return "all";
  if (Array.isArray(u) && u.every((r) => typeof r?.machineId === "string" && typeof r?.projectId === "string")) {
    return u.map((r: ProjectRef) => ({ machineId: r.machineId, projectId: r.projectId }));
  }
  throw new ToolError("invalid", 'usedBy is "all" or a list of bots ({ machineId, projectId }).');
}

// ---- The lead's call.

type Shown = { machineId: string; projectId: string; title: string };
const refOf = (p: Shown): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });

/** The bot `name` names, by project id or title, as project_message finds it: the team's own, never the caller's. */
function bot(all: Shown[], from: ProjectRef, name: string): Shown {
  const byId = all.filter((p) => p.projectId === name);
  const found = byId.length > 0 ? byId : all.filter((p) => p.title.trim().toLowerCase() === name.trim().toLowerCase());
  if (found.length === 0) throw new ToolError("not_found", `No bot ${name} on this workspace.`, "Call factory_status to see the bots, and name one by its title.");
  if (found.length > 1) throw new ToolError("invalid", `${found.length} bots are called ${name}.`, "Name it by its bot id, from factory_status.");
  const p = found[0] as Shown;
  if (same(from, refOf(p))) throw new ToolError("invalid", "That is this lead's own bot: its variables are its own already.");
  return p;
}

/** What one Undo of a lead's change puts back, kept under each of its lines (the hub's `Before`, so an export carries it as is). */
export type SharedBefore = { kind: "vault_shared"; itemId: string; owner: ProjectRef; usedBy: UsedBy; lines?: ChatMessageId[] };

const titled = async (tx: Tx, r: ProjectRef) => (await projectTitle(tx, r)) ?? r.projectId;
const list = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** One activity record in each bot, each kept for Undo with the ids of them all (the hub's projects/calls.ts `postLines`). */
async function postLines(tx: Tx, clock: Clock, lines: { r: ProjectRef; text: string }[], before: SharedBefore, names: string[]): Promise<void> {
  const ids: ChatMessageId[] = [];
  for (const { r, text } of lines) {
    const { message } = await recordActivity(tx, clock, r, {
      kind: "setup",
      label: "Vault shared",
      detail: text,
      text,
      setupChanged: { kind: before.kind, names },
    });
    ids.push(message.messageId);
  }
  const keptBefore = JSON.stringify({ ...before, lines: ids });
  for (const [i, { r }] of lines.entries()) {
    await tx`insert into project_setup_changes (message_id, machine_id, project_id, before, picture, at_ms)
      values (${ids[i] as string}, ${r.machineId}, ${r.projectId}, ${keptBefore}, ${null}, ${clock.now()})
      on conflict (team_id, message_id) do update set before = excluded.before, picture = null, at_ms = excluded.at_ms`;
  }
}

/** What a lead is told when it asks to give a variable kept for named orders to every agent again: a person's choice (the hub's words). */
const WIDEN_FIX = "A person gives it to every agent again in the bot's Vault. Name it for the order that needs it instead: vault_share with name and workstreamId.";

/** One line in the bot's own chat for a change of which agents get a variable. */
const reachLine = async (tx: Tx, clock: Clock, r: ProjectRef, label: string, detail: string) => void (await recordActivity(tx, clock, r, { kind: "setup", label, detail: `${label}: ${detail}` }));

/** The orders that name the variable, without those of a limited bot the asker doesn't see. */
async function shownOrders(tx: Tx, row: ItemRow): Promise<string[]> {
  const shown: string[] = [];
  for (const o of ordersOf(row.meta)) if (await workstreamGet(tx, o)) shown.push(o);
  return shown;
}

/**
 * `vault_share` with `workstreamId` (the hub's `nameForOrder`): one of this bot's open orders names a variable that
 * reaches the bot and is kept for the orders that name it, so that order's agents get it until it closes.
 * → { name, workstreamId, orders, next }.
 */
async function nameForOrder(tx: Tx, clock: Clock, caller: LeadCaller, name: string, order: string): Promise<Record<string, unknown>> {
  const r = caller.projectRef;
  const row = (await reachingOf(tx, r)).get(name);
  if (!row) throw new ToolError("not_found", `No variable ${name} reaches this bot.`, "List its variables with vault_items kind env; ask the person for a new one with request_secret.");
  const w = /^W[1-9][0-9]{0,9}$/.test(order) ? await workstreamGet(tx, order) : undefined;
  if (!w || !same(w.projectRef, r) || w.state !== "open") throw new ToolError("invalid", `${order} is no open order of this bot.`, "Name one of this bot's open orders.");
  if (!namedOnly(row)) return { name, workstreamId: order, next: `Every agent of this bot gets ${name} already: nothing changed.` };
  if (ordersOf(row.meta).includes(order)) return { name, workstreamId: order, orders: await shownOrders(tx, row), next: `${order} names ${name} already: nothing changed.` };
  // It may be a limited bot's, shared with this one.
  const saved = await forEveryBot(tx, "a bot names a variable shared with it for its own order, whoever's it is", () => nameOrder({ tx, clock }, row, order, { by: caller.by, via: "vault_share" }));
  await reachLine(tx, clock, r, `Named ${name} for ${w.title}`, "that order's agents get it until the order closes, and no other agent does.");
  return { name, workstreamId: order, orders: await shownOrders(tx, saved), next: `${order}'s agents get ${name} at their next turn, until the order closes. Never its value in chat.` };
}

/**
 * A lead's `request_secret` for an order's variable `name` that its bot's Vault holds already, kept for the orders that
 * name it (the hub's `namedInstead`): that order names it and nobody is asked. Undefined: the Vault holds no such
 * variable.
 */
export async function namedInstead(tx: Tx, clock: Clock, caller: LeadCaller, name: string, order: string): Promise<Record<string, unknown> | undefined> {
  const row = (await reachingOf(tx, caller.projectRef)).get(name);
  if (!row || !namedOnly(row)) return undefined;
  const out = await nameForOrder(tx, clock, caller, name, order);
  return { ...out, next: `${name} is in this bot's Vault already, kept for the orders that name it, so nothing was asked of the person. ${String(out.next)}` };
}

/** `vault_share` with `ordersOnly` (the hub's `keepForOrders`): this bot's own secret variable is kept for the orders that name it from now on. */
async function keepForOrders(tx: Tx, clock: Clock, caller: LeadCaller, name: string, row: ItemRow): Promise<Record<string, unknown>> {
  if (namedOnly(row)) return { name, orders: ordersOf(row.meta), next: `${name} is kept for the orders that name it already: nothing changed.` };
  if (!narrowable(row)) throw new ToolError("invalid", `${name} is a plain variable: only a secret one is kept for the orders that name it.`);
  const saved = await setReach({ tx, clock }, row, "orders", { by: caller.by, via: "vault_share" });
  await reachLine(tx, clock, caller.projectRef, `Kept ${name} for the orders that name it`, "no agent gets it until its order names it. A person gives it to every agent again in the bot's Vault.");
  return {
    name,
    orders: ordersOf(saved.meta),
    next: `${name} leaves every agent's variables at their next turn. Name it for each order that needs it: vault_share with name and workstreamId. An approved command (gated_run) still reads it by name.`,
  };
}

/**
 * `vault_share`: { name, bots?, all?, unshare? } → { name, usedBy, next }; or { name, workstreamId } and { name, ordersOnly }
 * for a variable kept for the orders that name it (the hub's vault/share_call.ts). A lead narrows who gets a variable,
 * and never widens it.
 */
export async function vaultShare(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (caller.agent.kind !== "lead") {
    throw new ToolError("forbidden", "vault_share is a bot's lead's call.", "Ask your lead with ask_lead to share the variable.");
  }
  const r = caller.projectRef;
  const name = String(call.name ?? "");
  if (call.ordersOnly === false) throw new ToolError("forbidden", `A lead can't give ${name} to every agent.`, WIDEN_FIX);
  if (call.workstreamId !== undefined && call.workstreamId !== null) {
    if (call.ordersOnly === true || call.all !== undefined || call.bots !== undefined || call.unshare !== undefined) throw new ToolError("invalid", "With workstreamId, give only name and workstreamId.");
    return await service.db.transaction(team, (tx) => nameForOrder(tx, service.clock, caller, name, String(call.workstreamId)));
  }
  const all = call.all === true;
  const names = Array.isArray(call.bots) ? (call.bots as unknown[]).map(String) : [];
  if (call.ordersOnly === true ? all || names.length > 0 || call.unshare !== undefined : all === names.length > 0) {
    throw new ToolError("invalid", call.ordersOnly === true ? "With ordersOnly, give only name." : "Name the bots, or all: true for every bot of the workspace.");
  }
  return await service.db.transaction(team, async (tx) => {
    const row = (await select(tx, "kind = 'env' and scope = 'project' and machine_id = $1 and project_id = $2 and env_name = $3", [r.machineId, r.projectId, name])).find(shareable);
    if (!row) {
      throw new ToolError(
        "not_found",
        `This bot has no variable ${name} of its own.`,
        "A lead shares only its own bot's variables. Ask the bot that has it to share it, or request_secret it.",
      );
    }
    if (call.ordersOnly === true) return await keepForOrders(tx, service.clock, caller, name, row);
    const shown = await shownTitles(tx);
    const bots = names.map((n) => bot(shown, r, n));
    const was = usedByOf(row.meta);
    const unshare = call.unshare === true;
    let next: UsedBy;
    if (all) next = unshare ? [] : "all";
    else if (unshare) {
      // Out of "all", the named bots leave it: every other bot of the team keeps it, by name.
      const from = was === "all" ? shown.map(refOf).filter((p) => !same(p, r)) : was;
      next = from.filter((x) => !bots.some((b) => same(refOf(b), x)));
    } else next = was === "all" ? "all" : [...was, ...bots.map(refOf).filter((b) => !was.some((x) => same(x, b)))];
    // A lead's work is no person's (the hub's `whoseForLead`): the audit row names the lead.
    const { row: saved } = await setUsedBy({ tx, clock: service.clock }, row, next, { by: caller.by, via: "vault_share" });
    const now = usedByOf(saved.meta);
    const nowKeys = new Set(targetsOf(now));
    const wasKeys = new Set(targetsOf(was));
    const moved = [...nowKeys].some((k) => !wasKeys.has(k)) || [...wasKeys].some((k) => !nowKeys.has(k));
    if (!moved) {
      const said = unshare ? `${name} wasn't shared with ${all ? "other bots" : "those bots"}` : `${name} was already shared with ${all ? "every bot" : "those bots"}`;
      return { name, usedBy: now, next: `${said}: nothing changed.` };
    }
    const me = await titled(tx, r);
    // Out of all bots into a list: the lead hears it is shared by name now, so bots added later don't get it.
    const byName = (u: UsedBy) =>
      was === "all" && u !== "all" && u.length > 0 ? `; it is shared with ${list(u.map((x) => shown.find((p) => same(refOf(p), x))?.title ?? x.projectId))} by name now, not with bots added later` : "";
    const others = all ? [] : bots.map(refOf);
    const who = all ? "all bots" : list(bots.map((b) => b.title));
    const text = unshare ? `Stopped sharing ${name} with ${who}` : `Shared ${name} with ${who}`;
    const theirs = unshare ? `${me} stopped sharing ${name} with this bot` : `${me} shared ${name} with this bot`;
    await postLines(tx, service.clock, [{ r, text }, ...others.map((o) => ({ r: o, text: theirs }))], { kind: "vault_shared", itemId: row.itemId, owner: r, usedBy: was }, [name]);
    for (const o of others) {
      await wakeLead(tx, service.clock, o, {
        kind: "line",
        line: "quiet",
        text: unshare ? `${me}'s lead stopped sharing ${name} with this bot.` : `${me}'s lead shared ${name} with this bot: your agents get it at their next turn.`,
      });
    }
    return {
      name,
      usedBy: now,
      next: unshare
        ? `${name} is no longer sent to ${who}'s agents${byName(now)}. Each chat says so in one line the person can undo.`
        : `${who}'s agents get ${name} at their next turn, never its value in chat. Each chat says so in one line the person can undo.`,
    };
  });
}

/**
 * A person's Undo of a lead's change, on any of its lines (the projects area's `project_setup_undo`): who used the
 * variable before, back, by someone who may change it. Answers why not when the variable is gone.
 */
export async function undoShare(service: Service, team: string, caller: Caller, before: SharedBefore): Promise<string | undefined> {
  return await service.db.transaction(team, async (tx) => {
    const row = await get(tx, before.itemId);
    if (!row || row.deletedMs !== undefined) return "The variable is gone from the vault.";
    const v = await viewer(tx, caller);
    if (!canEdit(v, row)) throw new ToolError("forbidden", `You can't change who uses ${row.label}.`, "Ask someone who operates its bot.");
    await setUsedBy({ tx, clock: service.clock }, row, before.usedBy, { viewer: v, via: "undo" });
    return undefined;
  });
}

/** The change's other lines, marked undone with the one tapped, and what they kept for it gone. */
export async function undoneLines(tx: Tx, clock: Clock, before: SharedBefore, tapped: string): Promise<void> {
  for (const id of before.lines ?? []) {
    if (id === tapped) continue;
    const other = await byId(tx, id);
    if (other?.setupChanged && other.setupChanged.undone !== true) await setSetupChanged(tx, clock, other, { ...other.setupChanged, undone: true });
    await tx`delete from project_setup_changes where message_id = ${id}`;
  }
}

// ---- The hint for a variable another bot has (the hub's approvals/lead_calls.ts `elsewhereFor`).

/**
 * The team's other live bots whose own variable `name` doesn't reach `r`, the oldest first: whom its lead asks to
 * share it before the person is asked to paste it again. None when `r` has one of its own or gets one already.
 * Only what the asker sees: a bot is named only to those who see it.
 */
export async function holders(tx: Tx, r: ProjectRef, name: string): Promise<{ machineId: string; projectId: string; title: string }[]> {
  const rows = await select(tx, "kind = 'env' and scope = 'project' and env_name = $1", [name]);
  const out: { machineId: string; projectId: string; title: string }[] = [];
  for (const h of holdersOf(rows, name, r)) {
    const title = await projectTitle(tx, h);
    if (title !== undefined && (await kept(tx, h))?.archivedAt === undefined) out.push({ ...h, title });
  }
  return out;
}

/** The hint's sentence (the hub's, imported). */
export const hint = (name: string, bots: { title: string }[]) => holdersHint(name, bots.map((b) => b.title));

// ---- What a bot's Vault tab lists (the hub's vault/tools.ts `vault_list`).

/**
 * The other bots' variables shared with `r`, the winner of each name first.
 * Only what the asker sees: a hidden bot's isn't listed; what an agent gets is ./deliver.ts's.
 */
export async function sharedInto(tx: Tx, r: ProjectRef): Promise<ItemRow[]> {
  const rows = await select(tx, `kind = 'env' and ${SHARED_TO_PROJECT}`, [r.machineId, r.projectId]);
  return sharedLayer(rows, r);
}

/** A bot's variable whose "Used by" reaches bot `$1`/`$2`: all bots, or a list naming it. */
const SHARED_TO_PROJECT = `scope = 'project' and (meta::jsonb -> 'usedBy' = '"all"'::jsonb or meta::jsonb -> 'usedBy' @> jsonb_build_array(jsonb_build_object('machineId', $1::text, 'projectId', $2::text)))`;
