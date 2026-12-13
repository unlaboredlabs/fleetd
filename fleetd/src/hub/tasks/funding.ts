import type { ClaudeAccount, Task, ThreadRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { accountKey, ClaudeAccountStore, type Setup } from "../claude_accounts/index.ts";
import type { Funding } from "../executor/launch_call.ts";
import { ModelAccountStore, providerFor, providerOf, type Provider } from "../model_accounts/index.ts";
import { profiles } from "../projects/profiles.ts";
import { administers } from "../people/roles.ts";
import { numberOf, TaskRecords } from "./records.ts";

export type { Funding };

export class SharedFundingRefusal extends ToolError {}

function refused(): never {
  throw new SharedFundingRefusal("forbidden", "This request can't use the account that runs this shared work.",
    "Keep the shared work as it is. New work can run in the requester's own order.");
}

function setup(hub: Hub, provider?: Provider): Setup {
  return provider ? new ModelAccountStore(hub.db, provider).setup() : new ClaudeAccountStore(hub.db).setup();
}

function check(accounts: Setup, funding: Funding, key: string | undefined) {
  for (const person of funding) {
    if (person !== null && !accounts.roles.has(person)) refused();
    if (key === undefined) {
      if (accounts.configured() && (!person || !administers(accounts.roles.get(person)!))) refused();
    } else if (key === "hub") {
      if (!person || !accounts.mayUseHubApi(person)) refused();
    } else if (key !== person || !accounts.subscriptions.has(person)) refused();
  }
}

export function requireSharedProfile(hub: Hub, funding: Funding, profile: string, machine: string) {
  requireSharedModel(hub, funding, profiles(hub).chosen(profile).model, machine);
}

export function requireSharedModel(hub: Hub, funding: Funding, model: string | undefined, machine: string) {
  const accounts = setup(hub, providerOf(model));
  const on = accounts.runsOn({ hub: true }, machine);
  if (on.kind === "refused") refused();
  check(accounts, funding, on.kind === "account" ? accountKey(on.account) : undefined);
}

export function requireSharedThread(hub: Hub, funding: Funding, task: Task) {
  const thread = task.threadRef;
  if (!thread) return;
  const key = new ClaudeAccountStore(hub.db).threadAccountKey(thread.machineId, thread.threadId);
  if (key === undefined) {
    check(setup(hub, providerOf(profiles(hub).chosen(task.profile ?? "high").model)), funding, undefined);
    return;
  }
  const split = key.indexOf(":");
  const provider = split === -1 ? undefined : providerFor(key.slice(0, split));
  if (split !== -1 && !provider) refused();
  check(setup(hub, provider), funding, key.slice(split + 1));
}

export function requireSharedLaunch(hub: Hub, funding: Funding, model: string | undefined, account: ClaudeAccount | undefined) {
  check(setup(hub, providerOf(model)), funding, account && accountKey(account));
}

export function requireDeferredFunding(hub: Hub, target: ThreadRef, wakeId?: string, steerId?: string) {
  if (!wakeId && !steerId) return;
  const row = wakeId
    ? hub.db.all<{ funding_requesters: string | null }>("SELECT funding_requesters FROM wakes WHERE wake_id = ?", [wakeId])[0]
    : hub.db.all<{ funding_requesters: string | null }>("SELECT funding_requesters FROM steers WHERE n = ?", [Number(steerId!.slice(1))])[0];
  if (row?.funding_requesters == null) return;
  const task = TaskRecords.byThread(hub.db.conn, target)?.task;
  if (!task) refused();
  requireSharedThread(hub, JSON.parse(row.funding_requesters), { ...task, threadRef: target });
}

export function pendingFunding(hub: Hub, taskId: string, runId?: string): Funding | undefined {
  const row = hub.db.conn.query<{ funding_requesters: string | null }, [number]>("SELECT funding_requesters FROM tasks WHERE n = ?").get(numberOf(taskId));
  const funding: Funding = row?.funding_requesters == null ? [] : JSON.parse(row.funding_requesters);
  if (runId) {
    const steers = hub.db.all<{ funding_requesters: string }>(`SELECT funding_requesters FROM steers
      WHERE task_id = ? AND stage = 'queued' AND (held = 1 OR run_id = ?) AND funding_requesters IS NOT NULL`, [taskId, runId]);
    for (const steer of steers) funding.push(...JSON.parse(steer.funding_requesters));
  }
  return funding.length ? [...new Set(funding)] : undefined;
}

export function bindFunding(hub: Hub, taskId: string, funding: Funding) {
  const people = new Set([...(pendingFunding(hub, taskId) ?? []), ...funding]);
  hub.db.conn.query("UPDATE tasks SET funding_requesters = ? WHERE n = ?").run(JSON.stringify([...people]), numberOf(taskId));
}
