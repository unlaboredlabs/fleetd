// Only the workspace's owners and admins change a bot's safety settings or delete it (the hub's hub/api/bot_admin.ts):
// approval mode, who merges and how, how changes land, its max agents, the card it pays with, its automations, and removing it.
// Members keep everything else. One rule, no role per bot:
// - A person's own key: their role in People is owner or admin (the role, not the device's grant,
//   which the role caps).
// - Any other key (a script's, an agent's, a device of no person): an admin grant on the bot's machine.
// - A lead's call: only a verified current owner or admin behind the turn, never a reply recipient or a wake.
//
// The app tools are held by one `guard` (the projects area's), before their handlers run, and a bot's max agents by
// cap_set after its own refusals. The audit log's lines of those calls, refused or not, are the audit area's
// (src/audit/calls.ts); a lead's call, which isn't a tool call, writes its own (`leadLine`).
import type { ProjectRef } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import type { ToolName } from "fleetd/tools";
import { allows, type Call, type Caller, isHuman, type Tx } from "../area.ts";
import { type Actor, audit } from "../audit/record.ts";
import { ownTurn } from "../leads/own_turn.ts";
import { requester } from "../leads/requester.ts";
import { settingsPath } from "../settings_path.ts";

export type Guarded = "approvals" | "merges" | "max_agents" | "placement" | "card" | "automations" | "models" | "remove";

const WHAT: Record<Exclude<Guarded, "remove">, string> = {
  approvals: "a bot's approvals",
  merges: "who merges a bot's PRs",
  max_agents: "a bot's max agents",
  placement: "where a bot's agents can run",
  card: "the card a bot pays with",
  automations: "a bot's automations",
  models: "which models a bot's lead and agents run on",
};

/** Read when a refusal is made: the group is as the app names it (src/settings_path.ts). */
export const botAdminFix = () => `Ask one of them to do it, or to make you an admin in ${settingsPath("People")}.`;

export function botAdminRefusal(setting: Guarded): ToolError {
  const message = setting === "remove" ? "Only the workspace's owners and admins can delete a bot." : `Only the workspace's owners and admins can change ${WHAT[setting]}.`;
  return new ToolError("forbidden", message, botAdminFix());
}

const administers = async (tx: Tx, personId: string): Promise<boolean> => {
  const [row] = await tx<{ role: string }[]>`select role from people where person_id = ${personId} and removed_ms is null`;
  return row?.role === "owner" || row?.role === "admin";
};

/** Whether `caller` may change the safety settings of a bot on `machineId`. */
export async function mayAdminBot(tx: Tx, caller: Caller, machineId: string): Promise<boolean> {
  if (isHuman(caller) && caller.person !== undefined) return await administers(tx, caller.person.personId);
  // A device of no person (none is paired so here; a test's) goes by its grant, as any other key.
  return allows(caller, "admin", machineId);
}

/** Tools only a person's key may call at all. */
const PEOPLE_ONLY: ReadonlySet<string> = new Set(["project_approvals_set", "project_card_set"]);

/** The bot and the guarded setting an app tool's input changes; undefined for anything a member may do. */
async function guarded(tx: Tx, tool: ToolName, input: unknown): Promise<{ setting: Guarded; bot: ProjectRef } | undefined> {
  const i = input as Record<string, unknown>;
  const at = (): ProjectRef => ({ machineId: i.machineId as string, projectId: i.projectId as string });
  const set = (...keys: string[]) => keys.some((k) => i[k] !== undefined);
  switch (tool) {
    case "project_approvals_set":
      return { setting: "approvals", bot: at() };
    case "project_settings_set":
      if (set("ownMachinesOnly")) return { setting: "placement", bot: at() };
      return set("merges", "mergeRules", "mergeMode", "upToDateOff", "landing") ? { setting: "merges", bot: at() } : undefined;
    case "project_set":
      return set("merges", "mergeMode") ? { setting: "merges", bot: at() } : set("cheapHelpers") ? { setting: "models", bot: at() } : undefined;
    case "project_card_set":
      return { setting: "card", bot: at() };
    case "project_remove":
      return { setting: "remove", bot: at() };
    case "automation_create":
      return { setting: "automations", bot: i.projectRef as ProjectRef };
    case "automation_update":
    case "automation_pause":
    case "automation_rotate":
    case "automation_delete": {
      const [row] = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from automations where automation_id = ${i.automationId as string}`;
      // One that doesn't exist is the handler's to refuse, in its own words.
      return row ? { setting: "automations", bot: { machineId: row.machine_id, projectId: row.project_id } } : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * The projects area's guard: a member's change to a guarded setting is refused, and the refusal logged. A bot's max
 * agents is checked by cap_set itself, after its own refusals (`requireBotAdmin`).
 */
export async function adminOnly(call: Call, tool: ToolName, input: unknown): Promise<void> {
  const hit = await guarded(call.tx, tool, input);
  // A person's alone whatever the key's grant: the handler refuses any other key in its own words.
  if (!hit || (PEOPLE_ONLY.has(tool) && !isHuman(call.caller))) return;
  if (await mayAdminBot(call.tx, call.caller, hit.bot.machineId)) return;
  throw botAdminRefusal(hit.setting);
}

/** A member's change to `bot`'s `setting` refused, from inside a tool's handler. */
export async function requireBotAdmin(call: Call, bot: ProjectRef, setting: Guarded): Promise<void> {
  if (await mayAdminBot(call.tx, call.caller, bot.machineId)) return;
  throw botAdminRefusal(setting);
}

/** No standing automation instruction delegates workspace administration. Recheck the role at the write. */
export async function leadMayAdmin(tx: Tx, caller: LeadCaller, setting: Guarded) {
  const { person } = await requester(tx, caller);
  if (!person || !(await administers(tx, person.personId))) throw await ownTurn(tx, caller, (joined) => administers(tx, joined.personId)) ?? botAdminRefusal(setting);
  return { kind: "agent" as const, name: `The bot's lead, for ${person.name}`, personId: person.personId };
}

/** The line of a lead's change to its bot's automations, in the call's own transaction. */
export async function leadLine(tx: Tx, clock: Clock, actor: Actor, bot: ProjectRef, summary: string): Promise<void> {
  await audit(tx, clock, { kind: "bot.settings", actor, bot, target: "Automations", summary });
}
