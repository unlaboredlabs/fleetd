// A lead's `vault_share` (W1059): it shares one of its own bot's variables with other bots of the workspace, or stops
// sharing it, when the work needs it. A workspace is one trust group (D492), so a lead may: it changes who receives the
// variable, never its value, which the lead never sees. Never beyond the workspace: the bots are the workspace's own.
// A lead also narrows who of its bot's agents gets a secret variable, and never widens it: it keeps one of its own for
// the orders that name it (`ordersOnly`), and names one that reaches its bot for one of its open orders (`workstreamId`).
// Each change is one audit row (items.ts `setUsedBy`) and one quiet line in each bot's chat that a person's Undo takes
// back (projects/calls.ts), like a lead's other setup changes (D442).
import type { ProjectRef, ProjectSummary } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { type LeadCall, type LeadCaller, leadWakes } from "../leads/seams.ts";
import { chat } from "../chat/index.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { postLines } from "../projects/calls.ts";
import { store } from "../store/hub_store.ts";
import { reaching } from "./deliver.ts";
import { type ItemRow, vault } from "./index.ts";
import { nameOrder, setReach, setUsedBy } from "./items.ts";
import { namedOnly, narrowable, ordersOf, refKey, shareable, type UsedBy, usedByOf } from "./share.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const refOf = (p: ProjectSummary): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });

/** The bot `name` names, by project id or title, as project_message finds it: never the caller's own. */
function bot(hub: Hub, from: ProjectRef, name: string): ProjectSummary {
  const all = store(hub).projectsShown();
  const byId = all.filter((p) => p.projectId === name);
  const found = byId.length > 0 ? byId : all.filter((p) => p.title.trim().toLowerCase() === name.trim().toLowerCase());
  if (found.length === 0) throw new ToolError("not_found", `No bot ${name} on this workspace.`, "Call factory_status to see the bots, and name one by its title.");
  if (found.length > 1) throw new ToolError("invalid", `${found.length} bots are called ${name}.`, "Name it by its bot id, from factory_status.");
  const p = found[0]!;
  if (same(from, refOf(p))) throw new ToolError("invalid", "That is this lead's own bot: its variables are its own already.");
  return p;
}

const titleOf = (hub: Hub, r: ProjectRef) => store(hub).projectGet(r)?.title ?? r.projectId;
const list = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** What a lead is told when it asks to give a variable kept for named orders to every agent again: a person's choice. */
const WIDEN_FIX = "A person gives it to every agent again in the bot's Vault. Name it for the order that needs it instead: vault_share with name and workstreamId.";

/**
 * `vault_share` with `workstreamId`: one of this bot's open orders names a variable that reaches the bot and is kept for the
 * orders that name it, so that order's agents get it until it closes. → { name, workstreamId, orders, next }.
 */
function nameForOrder(hub: Hub, caller: LeadCaller, name: string, order: string): Record<string, unknown> {
  const vt = vault(hub);
  const r = caller.projectRef;
  const row = reaching(hub, r).get(name);
  if (!row) throw new ToolError("not_found", `No variable ${name} reaches this bot.`, "List its variables with vault_items kind env; ask the person for a new one with request_secret.");
  const w = /^W[1-9][0-9]{0,9}$/.test(order) ? workstreamGet(hub.db.conn, order) : undefined;
  if (!w || !same(w.projectRef, r) || w.state !== "open") throw new ToolError("invalid", `${order} is no open order of this bot.`, "Name one of this bot's open orders.");
  if (!namedOnly(row)) return { name, workstreamId: order, next: `Every agent of this bot gets ${name} already: nothing changed.` };
  if (ordersOf(row.meta).includes(order)) return { name, workstreamId: order, orders: ordersOf(row.meta), next: `${order} names ${name} already: nothing changed.` };
  const saved = nameOrder(hub, row, order, { by: caller.by, via: "vault_share", ...vt.personFor(r, undefined) });
  const line = `Named ${name} for ${w.title}`;
  chat(hub).activity(r, { kind: "setup", label: line, detail: `${line}: that order's agents get it until the order closes, and no other agent does.` });
  return { name, workstreamId: order, orders: ordersOf(saved.meta), next: `${order}'s agents get ${name} at their next turn, until the order closes. Never its value in chat.` };
}

/**
 * A lead's `request_secret` for an order's variable `name` that its bot's Vault holds already, kept for the orders that
 * name it: that order names it and nobody is asked. Undefined: the Vault holds no such variable.
 */
export function namedInstead(hub: Hub, caller: LeadCaller, name: string, order: string): Record<string, unknown> | undefined {
  const vt = vault(hub);
  if (vt.keys.locked || vt.problem !== undefined) return undefined;
  const row = reaching(hub, caller.projectRef).get(name);
  if (!row || !namedOnly(row)) return undefined;
  const out = nameForOrder(hub, caller, name, order);
  return { ...out, next: `${name} is in this bot's Vault already, kept for the orders that name it, so nothing was asked of the person. ${String(out.next)}` };
}

/** `vault_share` with `ordersOnly`: this bot's own secret variable is kept for the orders that name it from now on. */
function keepForOrders(hub: Hub, caller: LeadCaller, name: string, row: ItemRow): Record<string, unknown> {
  const vt = vault(hub);
  const r = caller.projectRef;
  if (namedOnly(row)) return { name, orders: ordersOf(row.meta), next: `${name} is kept for the orders that name it already: nothing changed.` };
  if (!narrowable(row)) throw new ToolError("invalid", `${name} is a plain variable: only a secret one is kept for the orders that name it.`);
  const saved = setReach(hub, row, "orders", { by: caller.by, via: "vault_share", ...vt.personFor(r, undefined) });
  const line = `Kept ${name} for the orders that name it`;
  chat(hub).activity(r, { kind: "setup", label: line, detail: `${line}: no agent gets it until its order names it. A person gives it to every agent again in the bot's Vault.` });
  return {
    name,
    orders: ordersOf(saved.meta),
    next: `${name} leaves every agent's variables at their next turn. Name it for each order that needs it: vault_share with name and workstreamId. An approved command (gated_run) still reads it by name.`,
  };
}

/**
 * `vault_share`: { name, bots?, all?, unshare? } → { name, usedBy, next }; or { name, workstreamId } and { name, ordersOnly }
 * for a variable kept for the orders that name it. A lead narrows who gets a variable, and never widens it.
 */
export function vaultShare(hub: Hub, caller: LeadCaller, call: LeadCall): Record<string, unknown> {
  if (caller.agent.kind !== "lead") {
    throw new ToolError("forbidden", "vault_share is a bot's lead's call.", "Ask your lead with ask_lead to share the variable.");
  }
  const vt = vault(hub);
  vt.requireOpen();
  const r = caller.projectRef;
  const name = String(call.name ?? "");
  if (call.ordersOnly === false) throw new ToolError("forbidden", `A lead can't give ${name} to every agent.`, WIDEN_FIX);
  if (call.workstreamId !== undefined && call.workstreamId !== null) {
    if (call.ordersOnly === true || call.all !== undefined || call.bots !== undefined || call.unshare !== undefined) throw new ToolError("invalid", "With workstreamId, give only name and workstreamId.");
    return nameForOrder(hub, caller, name, String(call.workstreamId));
  }
  const all = call.all === true;
  const names = Array.isArray(call.bots) ? (call.bots as unknown[]).map(String) : [];
  if (call.ordersOnly === true ? all || names.length > 0 || call.unshare !== undefined : all === names.length > 0) {
    throw new ToolError("invalid", call.ordersOnly === true ? "With ordersOnly, give only name." : "Name the bots, or all: true for every bot of the workspace.");
  }
  const row = vt.store
    .select("kind = 'env' AND scope = 'project' AND machine_id = ? AND project_id = ? AND env_name = ?", [r.machineId, r.projectId, name])
    .find(shareable);
  if (!row) {
    throw new ToolError(
      "not_found",
      `This bot has no variable ${name} of its own.`,
      "A lead shares only its own bot's variables. Ask the bot that has it to share it, or request_secret it.",
    );
  }
  if (call.ordersOnly === true) return keepForOrders(hub, caller, name, row);
  const bots = names.map((n) => bot(hub, r, n));
  const was = usedByOf(row.meta);
  const unshare = call.unshare === true;
  let next: UsedBy;
  if (all) next = unshare ? [] : "all";
  else if (unshare) {
    // Out of "all", the named bots leave it: every other bot of the workspace keeps it, by name.
    const from = was === "all" ? store(hub).projectsShown().map(refOf).filter((p) => !same(p, r)) : was;
    next = from.filter((x) => !bots.some((b) => same(refOf(b), x)));
  } else next = was === "all" ? "all" : [...was, ...bots.map(refOf).filter((b) => !was.some((x) => same(x, b)))];
  const { row: saved } = setUsedBy(hub, row, next, { by: caller.by, via: "vault_share", ...vt.personFor(r, undefined) });
  const now = usedByOf(saved.meta);
  const nowKeys = new Set(now === "all" ? ["*"] : now.map(refKey));
  const wasKeys = new Set(was === "all" ? ["*"] : was.map(refKey));
  const changed = [...nowKeys].some((k) => !wasKeys.has(k)) || [...wasKeys].some((k) => !nowKeys.has(k));
  if (!changed) {
    return { name, usedBy: now, next: unshare ? `${name} wasn't shared with ${all ? "other bots" : "those bots"}: nothing changed.` : `${name} was already shared with ${all ? "every bot" : "those bots"}: nothing changed.` };
  }
  const me = titleOf(hub, r);
  const others = all ? [] : bots.map(refOf);
  const who = all ? "all bots" : list(bots.map((b) => b.title));
  const text = unshare ? `Stopped sharing ${name} with ${who}` : `Shared ${name} with ${who}`;
  const theirs = unshare ? `${me} stopped sharing ${name} with this bot` : `${me} shared ${name} with this bot`;
  postLines(
    hub,
    [{ r, text }, ...others.map((o) => ({ r: o, text: theirs }))],
    { kind: "vault_shared", itemId: row.itemId, owner: r, usedBy: was },
    [name],
  );
  for (const o of others) {
    try {
      leadWakes(hub).trigger(o, {
        kind: "line",
        line: "quiet",
        text: unshare ? `${me}'s lead stopped sharing ${name} with this bot.` : `${me}'s lead shared ${name} with this bot: your agents get it at their next turn.`,
      });
    } catch (e) {
      console.warn("vault: a bot's lead was not told of a share:", e);
    }
  }
  return {
    name,
    usedBy: now,
    next: unshare
      ? `${name} is no longer sent to ${who}'s agents${was === "all" && now !== "all" && now.length > 0 ? `; it is shared with ${list(now.map((x) => titleOf(hub, x)))} by name now, not with bots added later` : ""}. Each chat says so in one line the person can undo.`
      : `${who}'s agents get ${name} at their next turn, never its value in chat. Each chat says so in one line the person can undo.`,
  };
}
