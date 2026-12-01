// A lead's `vault_share` (W1059): it shares one of its own bot's variables with other bots of the workspace, or stops
// sharing it, when the work needs it. A workspace is one trust group (D492), so a lead may: it changes who receives the
// variable, never its value, which the lead never sees. Never beyond the workspace: the bots are the workspace's own.
// Each change is one audit row (items.ts `setUsedBy`) and one quiet line in each bot's chat that a person's Undo takes
// back (projects/calls.ts), like a lead's other setup changes (D442).
import type { ProjectRef, ProjectSummary } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { type LeadCall, type LeadCaller, leadWakes } from "../leads/seams.ts";
import { postLines } from "../projects/calls.ts";
import { store } from "../store/hub_store.ts";
import { vault } from "./index.ts";
import { setUsedBy } from "./items.ts";
import { refKey, shareable, type UsedBy, usedByOf } from "./share.ts";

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

/** `vault_share`: { name, bots?, all?, unshare? } → { name, usedBy, next }. */
export function vaultShare(hub: Hub, caller: LeadCaller, call: LeadCall): Record<string, unknown> {
  if (caller.agent.kind !== "lead") {
    throw new ToolError("forbidden", "vault_share is a bot's lead's call.", "Ask your lead with ask_lead to share the variable.");
  }
  const vt = vault(hub);
  vt.requireOpen();
  const r = caller.projectRef;
  const name = String(call.name ?? "");
  const all = call.all === true;
  const names = Array.isArray(call.bots) ? (call.bots as unknown[]).map(String) : [];
  if (all === names.length > 0) throw new ToolError("invalid", "Name the bots, or all: true for every bot of the workspace.");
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
