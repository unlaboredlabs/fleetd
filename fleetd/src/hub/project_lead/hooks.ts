// The project's word on its lead's prompts, as approvals reaches it (D348; crates/fleetd/src/hub/usage/wire_approvals.rs,
// and the project rules approvals/permissions.rs calls): `projectHooks(hub)` is `hub.area("project_hooks")`, which
// approvals' `hooksFilled` looks up at each call. A hook left out here keeps approvals' default: the automation and
// image hooks are their own areas' to fill.
import type { ProjectApprovals, ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import type { ApprovalHooks, Checked } from "../approvals/ports.ts";
import { ownTurn } from "../leads/own_turn.ts";
import { isoMs } from "../store/time.ts";
import * as checker from "./checker.ts";
import { alwaysAsks, autoApproved, checkerSeams, judge, personMessages, reads, relayed, standing, type Context } from "./checker_turn.ts";
import { askEverything, promptVerdict, visitCarriesData } from "./prompt_rules.ts";
import { clip, floor } from "./review.ts";
import { refused as shellRefused } from "./shell_guard.ts";
import { visit } from "./site_visit.ts";
import * as kept from "./store.ts";

export { automationPreview, promptVerdict, visitCarriesData } from "./prompt_rules.ts";

export type ProjectHooks = Pick<
  ApprovalHooks,
  | "isLead"
  | "siteAllowed"
  | "allowSite"
  | "approvalSettings"
  | "checkAction"
  | "autoApproved"
  | "promptVerdict"
  | "siteVisit"
  | "floor"
  | "visitCarriesData"
  | "shellRefused"
  | "alwaysAsks"
>;

function hooks(hub: Hub): ProjectHooks {
  const c = () => hub.db.conn;
  return {
    isLead: async (project, threadId) => {
      const byRun = c()
        .query<{ thread_id: string }, [string, string]>(
          "SELECT thread_id FROM leads WHERE switch_due < 3 AND coalesce(thread_machine, machine_id) = ? AND thread_id = ? LIMIT 1",
        )
        .get(project.machineId, threadId);
      if (byRun) return true;
      const byBot = c()
        .query<{ thread_id: string }, [string, string]>("SELECT thread_id FROM leads WHERE switch_due < 3 AND machine_id = ? AND project_id = ?")
        .get(project.machineId, project.projectId);
      return byBot?.thread_id === threadId;
    },
    siteAllowed: async (project, site) => {
      if (site === undefined) return false;
      try {
        return kept.siteAllowed(c(), project, site);
      } catch {
        return false;
      }
    },
    allowSite: async (project, site, by) => {
      try {
        kept.allowSite(c(), project, site, by, hub.clock.now());
      } catch (error) {
        console.warn(`approvals: a project's allowed site was not saved: ${(error as Error).message}`);
      }
    },
    approvalSettings: async (project) => {
      try {
        return checker.approvals(c(), project);
      } catch (error) {
        console.warn(`approvals: a project's approval settings were not read: ${(error as Error).message}`);
        return askEverything();
      }
    },
    checkAction: (project, threadId, action, settings) => check(hub, project, threadId, action, settings),
    autoApproved: async (project, action, by, reason) => {
      try {
        autoApproved(hub, project, action, by, reason);
      } catch (error) {
        console.warn(`approvals: an auto-approved action was not logged: ${(error as Error).message}`);
      }
    },
    promptVerdict: (_project, tool, input, _servers, automation) => promptVerdict(tool, input, automation),
    siteVisit: (tool, input) => visit(tool, input),
    floor: (shown) => floor(shown),
    visitCarriesData: (input) => visitCarriesData(input),
    shellRefused: (command) => shellRefused(command),
    alwaysAsks,
  };
}

/** The checker's verdict on one of the lead's actions, with the context the hub has of the project (wire_approvals.rs). */
async function check(hub: Hub, r: ProjectRef, threadId: string, action: Parameters<typeof judge>[5], settings: ProjectApprovals): Promise<Checked> {
  try {
    const c = hub.db.conn;
    let said: string[] = [];
    let question: string | undefined;
    try {
      [said, question] = personMessages(hub, r, threadId);
    } catch {}
    let allowedSites: string[] = [];
    try {
      allowedSites = kept.sites(c, r).map((s) => s.site);
    } catch {}
    let fromRelays: Awaited<ReturnType<typeof reads>> = [];
    try {
      fromRelays = relayed(hub, r, threadId);
    } catch {}
    const runMachine =
      c
        .query<{ m: string }, [string, string]>("SELECT coalesce(thread_machine, machine_id) AS m FROM leads WHERE machine_id = ? AND project_id = ?")
        .get(r.machineId, r.projectId)?.m ?? r.machineId;
    const context: Context = {
      // A project is everyone's on the hub (D491): no one person's name.
      person: { name: null },
      personMessages: said,
      ...(question !== undefined ? { leadLastQuestion: question } : {}),
      standing: standing(hub, r, threadId),
      reads: [...(await reads(hub, { machineId: runMachine, threadId })), ...fromRelays],
      allowedSites,
      today: isoMs(hub.clock.now()).slice(0, 10),
    };
    const verdict = await judge(hub, checkerSeams(hub).turn, r, undefined, settings, action, context);
    // Their own word may allow it, whatever was asked or blocked without it: no card before the turn that has it. Only
    // the fixed floors, which nobody's word opens, block at once.
    const own = "note" in verdict && verdict.note.verdict !== "go" && floor(action) === undefined ? ownTurn(hub, r, threadId) : undefined;
    return own ? { later: `${own.message} ${own.fix}` } : verdict;
  } catch (error) {
    return { note: { verdict: "ask", reason: clip(`the checker couldn't run: ${(error as Error).message}`, 300) } };
  }
}

/** The project's hooks, `hub.area("project_hooks")`: started with the project-lead area, looked up by approvals at each call. */
export const projectHooks = (hub: Hub): ProjectHooks => hub.area("project_hooks", hooks);
