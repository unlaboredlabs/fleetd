import { capacityAlternatives, shortName, type RunsOn } from "../../shared/ai_models.ts";
import type { Profile, ProjectRef, Task } from "../../shared/contracts.ts";
import { CAP_CLAUDE_ACCOUNTS, CAP_MODEL_ACCOUNTS } from "../../shared/node_link.ts";
import type { Hub } from "../api/hub.ts";
import { accountKey, forLead, forTask, isRefusal } from "../claude_accounts/index.ts";
import { executors } from "../executor/index.ts";
import { missingRuntime, runnerRefusal } from "../executor/sessions.ts";
import { link } from "../link/server.ts";
import { forLaunch, localUsageKey, providerOf, threadKey } from "../model_accounts/index.ts";
import { offered, profileFor, runsOn } from "../projects/picks.ts";
import { profiles } from "../projects/profiles.ts";
import { isoMs } from "../store/time.ts";
import { pendingFunding, requireSharedModel, SharedFundingRefusal } from "../tasks/funding.ts";
import { usage } from "./wire.ts";

export function usable(hub: Hub, project: ProjectRef, machine: string, model: string, task?: Task, knownResetOnly = false): boolean {
  if (missingRuntime(hub, machine, model)) return false;
  const node = (cap: string) => link(hub).lacks(machine, cap) ? "too_old" : "runs";
  let account: string | undefined;
  if (providerOf(model)) {
    const on = forLaunch(hub.db, model, task?.workstreamId, machine, () => node(CAP_MODEL_ACCOUNTS));
    if (on && "message" in on) return false;
    account = on ? threadKey(on) : localUsageKey(model);
  } else {
    const claude = () => node(CAP_CLAUDE_ACCOUNTS);
    const on = task ? forTask(hub.db, claude, project, task.workstreamId, machine) : forLead(hub.db, claude, project, machine);
    if (isRefusal(on)) return false;
    const runner = executors(hub).cachedRunner(machine);
    if (runnerRefusal(hub, machine, "launch") && !(on && runner?.login === "logged_out" && runner.conformanceOk)) return false;
    account = on && accountKey(on);
  }
  if (usage(hub).gateFor(machine, account) || usage(hub).outOfCapacity(machine, account, model, knownResetOnly)) return false;
  const funding = task && pendingFunding(hub, task.taskId);
  if (funding) {
    try {
      requireSharedModel(hub, funding, model, machine);
    } catch (error) {
      if (error instanceof SharedFundingRefusal) return false;
      throw error;
    }
  }
  return true;
}

export function alternative(hub: Hub, project: ProjectRef, machine: string, current: Profile, task?: Task): Profile | undefined {
  const other = runsOn(hub, project, task ? "leads" : "agents");
  const next = capacityAlternatives(current, other, offered(hub)).find(choice => usable(hub, project, machine, choice.model, task));
  return next && profiles(hub).byName(profileFor(hub.db.conn, next, isoMs(hub.clock.now())));
}

export function switchLine(from: string, to: RunsOn, title = "The lead"): string {
  return `${shortName(from)} ran out of capacity. ${title} switched to ${shortName(to.model)} at ${to.effort} effort.`;
}
