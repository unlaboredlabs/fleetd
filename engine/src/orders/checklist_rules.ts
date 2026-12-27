import type { TodoItem, TodoLink, Workstream } from "fleetd/contracts";
import * as rules from "fleetd/hub/checklist/list";

export const CHECKLIST_HISTORY = "checklist_history";
export const CHECKLIST_RECOVERY = "checklist_recovery";
export const FOLLOW_UP = "order_follow_up";

export type LinkStatus = rules.Liveness & {
  orderRecord(id: string): Workstream | undefined;
  closed(id: string): boolean;
  ended(link: TodoLink): boolean;
  waiting(link: TodoLink): boolean;
  belongs(link: TodoLink, id: string): boolean;
};

type PlanRules = {
  CHECKLIST_OPEN_MAX: number;
  presentChecklist?(list: rules.Checklist, live: rules.Liveness): rules.Checklist;
  edited(list: rules.Checklist, call: ReturnType<typeof rules.checkCall>, at: string, live?: rules.Liveness): rules.Checklist;
  checklistView(list: rules.Checklist): { items: TodoItem[]; truncated?: boolean; next?: string };
  checklistReply(list: rules.Checklist, at: string, next: string): { items: TodoItem[]; doneIds?: number[]; truncated?: boolean; next: string };
  closeReminder(list: rules.Checklist, workstreamId: string, live: LinkStatus): string | undefined;
};

function available(pin: typeof rules & Partial<PlanRules>): pin is typeof rules & PlanRules {
  return pin.CHECKLIST_OPEN_MAX === rules.CHECKLIST_MAX && typeof pin.checklistView === "function" &&
    typeof pin.checklistReply === "function" && typeof pin.closeReminder === "function";
}

export const planRules: PlanRules | undefined = available(rules) ? rules : undefined;
export const present = (list: rules.Checklist, live: rules.Liveness) => planRules?.presentChecklist?.(list, live) ?? list;
