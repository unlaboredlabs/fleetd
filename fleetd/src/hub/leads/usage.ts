import type { ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { ClaudeAccountStore, leadAccountKey } from "../claude_accounts/index.ts";
import { threadOffClaude } from "../executor/sessions.ts";
import { providerOf, taskKey } from "../model_accounts/index.ts";
import { runsOn } from "../projects/picks.ts";

export function leadLogin(hub: Hub, project: ProjectRef, machine: string, model = runsOn(hub, project, "leads").model) {
  const claude = providerOf(model) === undefined;
  const account = claude ? leadAccountKey(hub.db, project, machine) : taskKey(hub.db, model, undefined, machine);
  return { account, claude };
}

export function runningLogin(hub: Hub, thread: ThreadRef) {
  const account = new ClaudeAccountStore(hub.db).threadAccountKey(thread.machineId, thread.threadId);
  const claude = account === undefined ? !threadOffClaude(hub, thread) : !account.includes(":");
  return { account, claude };
}
