// The task lead calls that read or wait (the hub's hub/tasks/calls.ts `leadCall`, past spawn, message and cancel):
// the lead's `agents` (`task_list`), and a task's own `ask_lead`, `brief_read` and `wait_ci`. ../lead_calls.ts
// spreads them into the area's LEAD_CALLS.
import type { LeadCall } from "../lead_calls.ts";
import { waitCi } from "../ci_wait.ts";
import { askLead, briefRead } from "./ask.ts";
import { taskList } from "./list.ts";

export const TASK_READ_CALLS: Readonly<Record<"task_list" | "ask_lead" | "brief_read" | "wait_ci", LeadCall>> = {
  task_list: taskList,
  ask_lead: askLead,
  brief_read: (service, team, caller) => briefRead(service, team, caller),
  wait_ci: waitCi,
};
