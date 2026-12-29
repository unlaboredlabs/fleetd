// `project_setup`'s approvals, merges and mergeMode (the hub's hub/projects/tighten.ts): when a person
// asks in the chat ("ask me before every send"), the lead makes its own bot's approvals or merges stricter, never
// looser. The order and the check are the hub's (fleetd/hub/projects/tighten_rules), imported, so a lead is held to the
// same on both. Like a person's change it is an admin's: the lead acts for the person its turn answers (./admin_only.ts
// `leadMayAdmin`). The change posts one line in the chat with no Undo, since undoing it would loosen it: a person does
// that in the bot's settings.
//
// What differs from the hub: the check reads the settings in one transaction, and the change is made in another, with
// its chat line and the audit log's lines, so a refusal leaves nothing behind.
import type { ProjectRef, ProjectSummary } from "fleetd/contracts";
import { mention } from "fleetd/hub/people/mention";
import { APPROVAL_WORDS, MERGE_MODE_WORDS, MERGES_WORDS, SETTING_WORDS, type Strictness, tighten, type TightenCall } from "fleetd/hub/projects/tighten_rules";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import type { Tx } from "../area.ts";
import type { Actor } from "../audit/record.ts";
import { audit } from "../audit/record.ts";
import { recordActivity } from "../chat/area.ts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { requester } from "../leads/requester.ts";
import { leadMayAdmin } from "./admin_only.ts";
import { approvalsOf, setApprovals } from "./project_lead.ts";
import { mergeModeTo, whoMergesTo } from "./settings.ts";
import { mergeModeOf, mergesOf } from "./store.ts";

/** The bot's approvals and merges as they are now. */
export async function strictness(tx: Tx, r: ProjectRef): Promise<Strictness> {
  return { approvals: (await approvalsOf(tx, r)).mode, merges: await mergesOf(tx, r), mergeMode: await mergeModeOf(tx, r) };
}

/** Whether a setup call names any of them. */
export const tightening = (call: TightenCall) => call.approvals !== undefined || call.merges !== undefined || call.mergeMode !== undefined;

/** A checked change, and who the audit log says made each part. */
export type Checked = { change: TightenCall; approvals?: Actor; merges?: Actor };

/**
 * What a call may change, checked before anything changes: each stricter than now, and the person the lead acts for
 * an owner or admin. A looser value refuses the whole call.
 */
export async function checkTighten(tx: Tx, caller: LeadCaller, call: TightenCall): Promise<Checked> {
  const checked = tighten(await strictness(tx, caller.projectRef), { approvals: call.approvals, merges: call.merges, mergeMode: call.mergeMode });
  if ("refused" in checked) throw new ToolError(checked.code, checked.refused, checked.fix);
  const change = checked.change;
  const out: Checked = { change };
  if (change.approvals !== undefined) out.approvals = await leadMayAdmin(tx, caller, "approvals");
  if (change.merges !== undefined || change.mergeMode !== undefined) out.merges = await leadMayAdmin(tx, caller, "merges");
  return out;
}

/** Makes the checked change and posts its line; undefined when it changed nothing. */
export async function applyTighten(tx: Tx, clock: Clock, project: ProjectSummary, caller: LeadCaller, previously: Checked): Promise<string | undefined> {
  const r = { machineId: project.machineId, projectId: project.projectId };
  const checked = await checkTighten(tx, caller, previously.change);
  const { change } = checked;
  const { person } = await requester(tx, caller);
  const by = person === undefined ? "the lead" : `the lead, at ${person.name}'s ask`;
  const lead: Actor = { kind: "agent", name: person === undefined ? "The bot's lead" : `The bot's lead, for ${person.name}` };
  const said: string[] = [];
  if (change.approvals !== undefined) {
    await setApprovals(tx, clock, project, change.approvals, by);
    await audit(tx, clock, { kind: "bot.settings", actor: checked.approvals ?? lead, bot: r, target: "Approvals", summary: `Made "${SETTING_WORDS.approvals}" stricter: ${APPROVAL_WORDS[change.approvals]}` });
    said.push(`${SETTING_WORDS.approvals}: ${APPROVAL_WORDS[change.approvals]}`);
  }
  if (change.merges !== undefined && (await whoMergesTo(tx, clock, project, change.merges))) {
    await audit(tx, clock, { kind: "bot.settings", actor: checked.merges ?? lead, bot: r, target: "Merging", summary: `Made who merges stricter: ${MERGES_WORDS[change.merges]}` });
    said.push(`Who merges: ${MERGES_WORDS[change.merges]}`);
  }
  if (change.mergeMode !== undefined && (await mergeModeTo(tx, clock, project, change.mergeMode))) {
    await audit(tx, clock, { kind: "bot.settings", actor: checked.merges ?? lead, bot: r, target: "Merging", summary: `Made how PRs merge stricter: ${MERGE_MODE_WORDS[change.mergeMode]}` });
    said.push(`How PRs merge: ${MERGE_MODE_WORDS[change.mergeMode]}`);
  }
  if (said.length === 0) return undefined;
  const asker = person === undefined ? "" : ` ${mention(person)} asked for it.`;
  const line = `Made stricter: ${said.join("; ")}`;
  const text = `${line}.${asker} A person loosens it in the bot's settings.`;
  await recordActivity(tx, clock, r, { kind: "setup", label: line, detail: text, text });
  return line;
}
