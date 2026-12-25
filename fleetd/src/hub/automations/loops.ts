import type { PersonRef, ProjectRef } from "../../shared/contracts.ts";
import { isAdminPerson } from "../api/bot_admin.ts";
import type { Hub } from "../api/hub.ts";
import { approvals } from "../approvals/index.ts";
import { checkerSeams } from "../project_lead/checker_turn.ts";
import { mailTurn } from "../leads/inputs.ts";
import { registerLeadCalls } from "./calls.ts";
import { watchers } from "../watchers/index.ts";
import { automations } from "./index.ts";
import { mailWatch } from "./mail_watch.ts";

/**
 * Starts automations (Rust: automations.start): the lead calls, the scheduler and the followers of removed projects,
 * closed orders and leads' turns, until `hub.shutdown`. Fills approvals' automation hooks (D348): the card
 * `automation_confirm` brings shows the automation as the hub has it, and its approval marks it confirmed. Gives the
 * approval checker the automation with a run open for its specific order.
 */
export function start(hub: Hub): void {
  registerLeadCalls(hub);
  Object.assign(approvals(hub).deps.hooks, {
    mailStarted: (project: ProjectRef, threadId: string) => mailTurn(hub, project, threadId),
    ownAutomation: async (project: ProjectRef, id: string) => {
      try {
        return automations(hub).own(project, id);
      } catch {
        return undefined;
      }
    },
    automationConfirm: async (project: ProjectRef, shown: unknown, by: string, person?: PersonRef) => {
      const id = shown !== null && typeof shown === "object" ? (shown as { automationId?: unknown }).automationId : undefined;
      if (typeof id !== "string") return false;
      // A member's approval lets this one run but leaves it unconfirmed: its later runs still ask (W926).
      if (person === undefined || !isAdminPerson(hub, person.personId)) return false;
      try {
        automations(hub).own(project, id);
      } catch {
        return false;
      }
      try {
        return automations(hub).confirm(id, shown, by);
      } catch (error) {
        console.warn("approvals: an automation the person let run was not marked:", (error as Error).message);
        return false;
      }
    },
  });
  checkerSeams(hub).running = (r, order) => automations(hub).running(r, order);
  automations(hub).start();
  watchers(hub).start();
  mailWatch(hub).start();
}
