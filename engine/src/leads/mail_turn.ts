// What work a new mail started may not do, whatever the bot's "Ask me before it acts" says: send, share, delete or
// spend. It saves a draft and tells the person; what they answer is a turn of its own, which may. Which work that is:
// ./requester.ts `fromMail`. fleetd's own Google tools refuse it themselves (../google/call.ts), for agents too, and
// its agents get no other connection (../mcp_servers/store.ts `sessionConfig`); a lead's other ways out are here.
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { MAIL_KEEPS_TO_ITSELF, MAIL_NEVER_SENDS } from "fleetd/hub/automations/mail";
import { customGateway, verdict } from "fleetd/hub/integrations/policy";
import { TOOL as CONFIRM_STEP_TOOL } from "fleetd/hub/project_lead/confirm_rules";
import { ToolError } from "fleetd/shared/errors";
import { PENDING_INPUT_MAX } from "fleetd/shared/sessions";
import type { ProjectRef } from "fleetd/contracts";
import type { Tx } from "../area.ts";
import { numberOf } from "../auth.ts";
import { serversFor } from "../mcp_servers/store.ts";
import { fromMail } from "./requester.ts";

/** The calls that change what the bot remembers, which every later turn reads. */
const REMEMBERS: ReadonlySet<string> = new Set(["remember", "forget"]);
/** The calls that change how it works from then on: its skills, decisions, setup, repos and variables. */
const SETS_UP: ReadonlySet<string> = new Set(["decide", "skill_save", "skill_install", "project_setup", "repo_add", "repo_create", "repo_remove", "vault_store"]);
/** The calls that reach another bot, a secret, money, a site's last step, the person's own computer or later work. */
const NOT_FROM_MAIL: ReadonlySet<string> = new Set([
  ...REMEMBERS, ...SETS_UP, "confirm_step", "project_message", "automation_create", "automation_update", "automation_delete", "automation_run", "purchase_open", "secure_input_open", "vault_fill", "vault_share", "personal_computer",
]);
/** The calls that give an order or its agents something to do: from work a mail started, only such an order's. */
const HANDS_ON: ReadonlySet<string> = new Set(["brief_create", "task_spawn", "task_message", "agent_message"]);
/** As the hub's hub/lead_calls/policy.ts says it. */
const NO_AUTOMATIONS = "A new mail started this work, and automations change or run by hand only when the person asks in chat.";
const NO_MEMORY = "A new mail started this work, so it changes nothing the bot remembers. Tell the person; it can be remembered once they say so in chat.";
const NO_SETUP = "A new mail started this work, so it changes nothing about how the bot works. Tell the person; it can be done once they say so in chat.";

const why = (op: string): string => (HANDS_ON.has(op) ? MAIL_KEEPS_TO_ITSELF : op.startsWith("automation_") ? NO_AUTOMATIONS : REMEMBERS.has(op) ? NO_MEMORY : SETS_UP.has(op) ? NO_SETUP : MAIL_NEVER_SENDS);

/** Whether the call is for an order no mail started, or for an agent of one. The bot's note board is everyone's. One
 * that names nothing opens an order, which is then a mail's too, or is refused for that by its own handler. */
async function handsOn(tx: Tx, call: Record<string, unknown>): Promise<boolean> {
  const agents = [call.taskId, ...(Array.isArray(call.to) ? call.to : [])];
  if (agents.includes("bot")) return true;
  // Read as their handlers read them.
  const ids = (letter: "W" | "T", from: unknown[]) => tx.array(from.flatMap((id) => (typeof id === "string" ? (numberOf(letter, id) ?? []) : [])), "int8");
  const [r] = await tx<{ other: boolean }[]>`select exists (select 1 from workstreams w where not w.from_mail
    and (w.n = any(${ids("W", [call.workstreamId])}) or 'W' || w.n in (select workstream_id from tasks where n = any(${ids("T", agents)})))) as other`;
  return r!.other;
}

/** A lead call's refusal, when work a mail started makes one it may not. */
export async function mailCall(tx: Tx, caller: LeadCaller, call: { op: string } & Record<string, unknown>): Promise<void> {
  if ((await fromMail(tx, caller)) && (!HANDS_ON.has(call.op) || (await handsOn(tx, call)))) throw new ToolError("forbidden", why(call.op));
}
export const mailChecks = (op: string): boolean => NOT_FROM_MAIL.has(op) || HANDS_ON.has(op);

/** The lead that asks in a prompt of the thread. */
export const leadAt = (bot: ProjectRef, at: { machineId: string; threadId: string }): LeadCaller => ({ by: "", projectRef: bot, agent: { kind: "lead" }, threadId: at.threadId, via: at.machineId });

/**
 * Why a lead's tool prompt is refused before its bot's setting is looked at: a connection's call that sends, shares,
 * deletes or spends, or one that can't be told, and the last step on a site, in a turn a mail started. `input`:
 * undefined when it was hidden.
 */
export async function mailPrompt(tx: Tx, lead: LeadCaller, tool: string, input: unknown): Promise<string | undefined> {
  if (!tool.startsWith("mcp__") || !(await fromMail(tx, lead))) return undefined;
  if (tool === CONFIRM_STEP_TOOL) return MAIL_NEVER_SENDS;
  const shown = input !== undefined && (JSON.stringify(input)?.length ?? Infinity) <= PENDING_INPUT_MAX;
  const servers = await serversFor(tx, lead.projectRef);
  const said = verdict(tool, shown ? input : null, servers, true);
  if (said === undefined || ("allow" in said && (shown || !customGateway(tool, servers)))) return undefined;
  return "block" in said ? said.block : MAIL_NEVER_SENDS;
}
