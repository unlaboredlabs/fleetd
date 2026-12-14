import type { ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { ClaudeAccountStore, leadAccountKey, type Whose } from "../claude_accounts/index.ts";
import { threadModel } from "../executor/sessions.ts";
import { localUsageKey, providerOf, taskKey } from "../model_accounts/index.ts";
import { runsOn } from "../projects/picks.ts";

/** The login a lead of `project` would launch on: its first turn's `payer`'s (leads/payer.ts), else the hub's. */
export function leadLogin(hub: Hub, project: ProjectRef, machine: string, model = runsOn(hub, project, "leads").model, payer?: Whose) {
  const claude = providerOf(model) === undefined;
  const account = claude ? leadAccountKey(hub.db, project, machine, payer) : taskKey(hub.db, model, undefined, machine, payer);
  return { account, claude };
}

export function runningLogin(hub: Hub, thread: ThreadRef) {
  const account = new ClaudeAccountStore(hub.db).threadAccountKey(thread.machineId, thread.threadId) ?? localUsageKey(threadModel(hub, thread));
  const claude = !account?.includes(":");
  return { account, claude };
}
