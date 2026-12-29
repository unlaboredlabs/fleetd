// What a session's tool prompt reaches outside chat, as the hub's approvals reach it (approvals/ports.ts: the hooks
// other areas fill for its nodes and its hub; the hub fills them in approvals/wire.ts, project_lead/hooks.ts,
// automations/loops.ts and projects/propose.ts). Each is the owning area's function, called with no transaction held:
// one that reads or writes opens a short one of its own, one that asks a machine opens none.
//
// - A lead's rules (its confirm step and bridge, automation confirm, site visits, the floors, the shell guard) are
//   the package's pure code, as the hub's project_lead hooks call them.
// - A lead is the project's `leads` row (the leads area's); a site, the approval mode and the auto-approved log are the
//   projects area's (./project_lead.ts there); a proposal's card is the projects area's `proposal`; an automation is the
//   automations area's; the MCP servers are that area's store.
// - The checker's verdict is the projects area's `checkAction` (../projects/checker.ts, the hub's `project_lead` loop): the
//   floors refused, a plain public read let through, and anything else judged by a session on the project's machine,
//   or asking the person, saying why, when it can't be.
// - A confirm step's screenshot goes on its card only when it is the project's own file, which then becomes the
//   project's: the artifacts area's `claimOwn`, as the hub's intake area sets `ownImage`.
// - What a card says of a thing its call names by an id alone is the google area's `aboutCall` (../google/call.ts).
// - What the hub itself leaves at its default stays at it: order variables and vault sealing (requests that aren't
//   tool prompts).
//
// The leads, projects, automations and artifacts areas import chat, so theirs are loaded when called, never at chat's
// load.
import type { AttachmentId, ProjectRef } from "fleetd/contracts";
import { type ApprovalHooks, defaultHooks, NodeCommandError, type PromptApprovals } from "fleetd/hub/approvals/ports";
import { wakeLine } from "fleetd/hub/approvals/outcome";
import { projectOf } from "fleetd/hub/approvals/names";
import { alwaysAsks, autoApprovedEntry, autoApprovedText } from "fleetd/hub/project_lead/checker_rules";
import { askEverything, promptVerdict, visitCarriesData } from "fleetd/hub/project_lead/prompt_rules";
import { floor } from "fleetd/hub/project_lead/review";
import { refused as shellRefused } from "fleetd/hub/project_lead/shell_guard";
import { visit } from "fleetd/hub/project_lead/site_visit";
import type { Clock } from "fleetd/shared/clock";
import type { Run, Tx } from "../area.ts";
import { failure } from "../log.ts";
import { serversFor } from "../mcp_servers/store.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { tracked } from "../tasks/executor/store.ts";
import { recordActivity } from "./activity.ts";
import { ports } from "./ports.ts";

/** A job's or a tool's team and service, with no transaction held. */
export type Outside = Omit<Run, "tx">;

const inTx = <T>(run: Outside, work: (tx: Tx) => Promise<T>) => run.service.db.transaction(run.team, work);

/** The hooks as the hub's areas fill them, over this service's areas; `at`: the lead whose prompt is decided. */
export function hooks(run: Outside, at?: LeadAt): ApprovalHooks {
  const { service, clock } = run;
  return {
    ...defaultHooks(),
    // Only a lead runs with prompts (project_lead/hooks.ts): the project's lead thread.
    isLead: async (project, threadId) => inTx(run, async (tx) => (await tx`select 1 from leads
      where machine_id = ${project.machineId} and project_id = ${project.projectId} and thread_id = ${threadId} and switch_id is null and not model_rejected`).length > 0),
    ownImage: async (project, id) => {
      try {
        const { claimOwn } = await import("../artifacts/attachments.ts");
        return await inTx(run, (tx) => claimOwn(tx, project, id as AttachmentId));
      } catch (error) {
        console.warn(`approvals: a confirm step's screenshot not checked: ${failure(error)}`);
        return false;
      }
    },
    siteAllowed: async (project, site) => {
      if (site === undefined) return false;
      try {
        const { siteAllowed } = await import("../projects/project_lead.ts");
        return await inTx(run, (tx) => siteAllowed(tx, project, site));
      } catch {
        return false;
      }
    },
    allowSite: async (project, site, by) => {
      try {
        const { allowSite } = await import("../projects/project_lead.ts");
        await inTx(run, (tx) => allowSite(tx, clock, project, site, by));
      } catch (error) {
        console.warn(`approvals: a project's allowed site was not saved: ${failure(error)}`);
      }
    },
    // It never throws: what it can't decide asks the person, saying why.
    checkAction: async (project, threadId, action, settings) => {
      const { checkAction } = await import("../projects/checker.ts");
      return await checkAction(run, project, threadId, action, settings);
    },
    approvalSettings: async (project) => {
      try {
        const { approvalsOf } = await import("../projects/project_lead.ts");
        return await inTx(run, (tx) => approvalsOf(tx, project));
      } catch (error) {
        console.warn(`approvals: a project's approval settings were not read: ${failure(error)}`);
        return askEverything();
      }
    },
    about: async (project, toolName, input) => {
      if (!at) return undefined;
      const { aboutCall } = await import("../google/call.ts");
      const pending = (await inTx(run, (tx) => tracked(tx, { machineId: at.runMachine, threadId: at.threadId })))?.pending;
      return pending?.toolName === toolName ? await aboutCall(service, run.team, project, at.threadId, { requestId: pending.requestId, toolName, input }) : undefined;
    },
    autoApproved: async (project, action, by, reason) => {
      try {
        const { autoApprovedAdd } = await import("../projects/project_lead.ts");
        await inTx(run, async (tx) => {
          const text = autoApprovedText(action, by, reason);
          const at = clock.now();
          let messageId: string | undefined;
          if (text !== undefined) {
            messageId = (await recordActivity(tx, clock, project, { kind: "approval", label: text, text })).message.messageId;
          }
          await autoApprovedAdd(tx, project, at, autoApprovedEntry(action, by, reason, at, messageId));
        });
      } catch (error) {
        console.warn(`approvals: an auto-approved action was not logged: ${failure(error)}`);
      }
    },
    ownAutomation: async (project, id) => {
      try {
        return await inTx(run, async (tx) => (await automations(tx, clock)).own(project, id));
      } catch {
        return undefined;
      }
    },
    projectProposal: async (project, input) => {
      const [{ proposal }, { STAND_INS }] = await Promise.all([import("../projects/calls.ts"), import("../projects/seams.ts")]);
      return await proposal(service, run.team, STAND_INS, project, input);
    },
    promptVerdict: (_project, tool, input, _servers, automation) => promptVerdict(tool, input, automation),
    siteVisit: (tool, input) => visit(tool, input),
    floor: (shown) => floor(shown),
    visitCarriesData: (input) => visitCarriesData(input),
    shellRefused: (command) => shellRefused(command),
    alwaysAsks,
  };
}

/** The automations area's calls on one automation, in the caller's transaction. */
async function automations(tx: Tx, clock: Clock) {
  const [{ confirm, own }, { seams }] = await Promise.all([import("../automations/automations.ts"), import("../automations/seams.ts")]);
  const c = { tx, clock, seams };
  return { own: (project: ProjectRef, id: string) => own(c, project, id), confirm: (id: string, shown: unknown, by: string) => confirm(c, id, shown, by) };
}

/**
 * A person approved `automation_confirm`'s card showing `shown` (automations/loops.ts `automationConfirm`): the
 * automation is marked confirmed, in the answer's transaction, when it is still the project's and still as shown.
 */
export async function confirmAutomation(tx: Tx, clock: Clock, project: ProjectRef, input: string, by: string): Promise<boolean> {
  let shown: unknown;
  try {
    shown = JSON.parse(input);
  } catch {
    return false;
  }
  const id = shown !== null && typeof shown === "object" ? (shown as { automationId?: unknown }).automationId : undefined;
  if (typeof id !== "string") return false;
  const a = await automations(tx, clock);
  await tx`savepoint automation_confirm`;
  try {
    await a.own(project, id);
    const marked = await a.confirm(id, shown, by);
    await tx`release savepoint automation_confirm`;
    return marked;
  } catch (error) {
    await tx`rollback to savepoint automation_confirm`;
    console.warn(`approvals: an automation the person let run was not marked: ${failure(error)}`);
    return false;
  }
}

/** The machine side (approvals/wire.ts `linkNodes`): a prompt's answer, and what the thread waits on now, from its row. */
export function nodes(run: Outside): PromptApprovals["deps"]["nodes"] {
  return {
    async answerPermission(machineId, threadId, requestId, decision, by) {
      if (decision.behavior === "allow") {
        // An allowed Google send runs only on the grant left here (src/google/call.ts).
        const { promptAllowed } = await import("../google/call.ts");
        await inTx(run, async (tx) => {
          const pending = (await tracked(tx, { machineId, threadId }))?.pending;
          if (pending?.requestId === requestId) await promptAllowed(tx, run.service, { machineId, sessionId: threadId }, { requestId, toolName: pending.toolName, input: decision.updatedInput ?? pending.input });
        });
      }
      try {
        await executors(run.service).call(run.team, machineId, "answer", { op: "answer", sessionId: threadId, requestId, decision, ...(by ? { by } : {}) }, READ_TIMEOUT_MS);
      } catch (error) {
        // The executor's error: offline, not found, or the node's own failure.
        const kind = (error as { kind?: string }).kind;
        throw new NodeCommandError(kind === "not_connected" ? "offline" : kind === "thread_not_found" ? "not_found" : "failed", error instanceof Error ? error.message : String(error));
      }
    },
    pendingPermission: async (machineId, threadId) => (await inTx(run, (tx) => tracked(tx, { machineId, threadId })))?.pending,
  };
}

/** One thread's lead, read before the hub's code runs: the bot it is the lead of, and the machine it runs on now. */
export type LeadAt = { bot: ProjectRef; runMachine: string; threadId: string };

/**
 * The rest of the hub approvals reach (approvals/wire.ts `storeHub`): the project's MCP servers, the lead's wake, and
 * (synchronous there, so read beforehand here) the bot a moved lead's thread is of and the machine it runs on now.
 */
export function hub(run: Outside, at?: LeadAt): PromptApprovals["deps"]["hub"] {
  return {
    resolveBot: (runMachine, projectId, threadId) =>
      at && at.runMachine === runMachine && at.threadId === threadId ? at.bot : { machineId: runMachine, projectId },
    threadMachine: (project, threadId) =>
      at && at.threadId === threadId && at.bot.machineId === project.machineId && at.bot.projectId === project.projectId ? at.runMachine : project.machineId,
    async mcpServers(project) {
      try {
        return await inTx(run, (tx) => serversFor(tx, project));
      } catch (error) {
        console.warn(`approvals: the project's MCP servers were not read: ${failure(error)}`);
        return [];
      }
    },
    wakeRequest: (request) => inTx(run, (tx) => ports(run.service).leads.wake(tx, projectOf(request), wakeLine(request))),
  };
}
