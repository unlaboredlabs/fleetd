import type { HubEvent, Task, ThreadRef, ThreadSummary } from "fleetd/contracts";
import { modelAccountKey } from "fleetd/hub/claude_accounts/setup";
import { launchIds } from "fleetd/hub/executor/launch_call";
import { requestId } from "fleetd/hub/tasks/launch";
import { switched } from "fleetd/hub/tasks/recovery";
import { loginKey } from "fleetd/hub/usage/state";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { CAP_CODEX, CAP_XAI_KEY } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { numberOf, type Service, type Tx } from "../area.ts";
import { requireOrderAccount } from "../leads/requester.ts";
import { machineLink } from "../link/rows.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { heldAt } from "../plugs.ts";
import { heldSaid, profileUnfit, stoppedFor } from "../plugs/tasks.ts";
import { type CapacitySwitch, replacement } from "../projects/capacity.ts";
import { cachedServed } from "../projects/models.ts";
import { outageFailures } from "../projects/outage.ts";
import { profiles } from "../projects/profiles.ts";
import { stoppedOn } from "../vault/account_stop.ts";
import { forTask, isRefusal } from "../vault/claude_accounts.ts";
import { forTask as modelForTask } from "../vault/model_accounts.ts";
import { providerOfModel } from "./model_provider.ts";
import { change } from "./slots.ts";
import { queue, retryDue } from "./tasks.ts";
import { read } from "./usage/state.ts";
import { whoseTask } from "./whose.ts";

export async function recoverCapacity(
  tx: Tx, clock: Clock, task: Task, thread: ThreadRef, event: HubEvent, summary?: ThreadSummary, service?: Service,
): Promise<boolean> {
  const on = thread.machineId;
  if (on === RUNNER_ID && (await heldSaid(tx) || await heldAt(tx, clock.now()) || await stoppedFor(tx, await whoseTask(tx, task)))) return false;
  const number = numberOf("T", task.taskId)!;
  const [row] = await tx<{ team_id: string; capacity_switch: (CapacitySwitch & { instructions?: string }) | null }[]>`select team_id, capacity_switch from tasks where n = ${number} and model_chip is null`;
  if (!row) return false;
  const chosen = await profiles.chosen(tx, clock, task.profile ?? "high");
  const current = { model: summary?.model ?? chosen.model, effort: summary?.effort ?? chosen.effort };
  const served = service && cachedServed(service, row.team_id);
  const order = await workstreamGet(tx, task.workstreamId);
  try {
    if (order) await requireOrderAccount(tx, order);
  } catch (error) {
    if (error instanceof ToolError && error.code === "forbidden") return false;
    throw error;
  }
  const link = await machineLink(tx, on);
  const usage = await read(tx);
  const next = await replacement(tx, clock, event, task.projectRef, "agents", current, chosen.profile, row.capacity_switch, served, async (profile) => {
    const provider = providerOfModel(profile.model);
    if (provider === "openai" && !link?.capabilities.includes(CAP_CODEX)) return false;
    if (provider === "xai" && !link?.capabilities.includes(CAP_XAI_KEY)) return false;
    const account = provider ? await modelForTask(tx, provider, task.workstreamId, on) : await forTask(tx, task.projectRef, task.workstreamId, on);
    if (isRefusal(account) || (!account && !link?.ready)) return false;
    if (on === RUNNER_ID && (!account || await profileUnfit(tx, { ...task, profile: profile.name }))) return false;
    const key = account && modelAccountKey(provider ?? "claude", account);
    if (await stoppedOn(tx, key)) return false;
    const login = loginKey(on, key);
    return !usage.gate(login, clock.now()) && !usage.outOfCapacity(login, profile.model, clock.now());
  });
  if (!next) return false;
  // The last run may just say "continue". Carry the interrupted turn and any messages
  // its retries took off the queue, in order. A fresh launch already includes the brief.
  const failed = [event];
  for await (const row of outageFailures(tx, { ...event, seq: event.seq - 1 })) failed.push(row.data);
  const firstAttempt = task.attempt - failed.length + 1;
  const launch = launchIds(on, requestId(task, [String(firstAttempt)])).runId;
  const runs = new Set<string>();
  for (const failure of failed.reverse()) {
    const data = failure.data as { runId?: string; turnRunIds?: string[] } | undefined;
    for (const id of data?.turnRunIds ?? []) runs.add(id);
    if (data?.runId) runs.add(data.runId);
  }
  const failedLaunch = runs.delete(launch);
  const instructions = failedLaunch || !runs.size ? row.capacity_switch?.instructions : undefined;
  const [input, ...moreInputs] = runs;
  await tx`update tasks set capacity_switch = ${{ ...next, input, instructions, ...(moreInputs.length ? { moreInputs } : {}) }}::jsonb where n = ${number}`;
  await change(tx, clock, (board) => [board.release(task.taskId), false]);
  const { parked: _parked, ...rest } = task;
  await queue(tx, clock, {
    ...rest, profile: next.profile.name, attempt: task.attempt + 1,
    recovery: switched(task.recovery, clock.now(), next.line),
  }, "recover", next.line);
  await retryDue(tx);
  return true;
}
