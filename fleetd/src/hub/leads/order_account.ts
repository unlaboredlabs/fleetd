// An order's account is bound once, when it is approved: a personal order to its starter's account (bound from the
// starter's own message, the only way a personal order opens: workstreams.ts), a shared order to the workspace's
// shared accounts. Inside that order nothing checks what woke the lead: messaging, answering or resuming its agents,
// spawning its writers, the train's reviewers and their retries all run on the bound account (whoseForTask picks it at
// each launch). Stop/cancel/close still end it. Still refused: opening a new order on another person's personal account.
//
// What is checked is a person's own word where it enters an order: their direct steer, review round or scheduled wake
// (`direct`), and the lead's spawn or message in a turn only people's own words started (`requireTurnAccount`). A
// personal order takes these only from its starter; a shared one on the workspace's key, from whoever may use that key.
import { isConnectionModel } from "../../shared/connections.ts";
import type { Change, ProjectRef, Task, ThreadRef, Workstream } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isHuman } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { ClaudeAccountStore, forTask } from "../claude_accounts/index.ts";
import type { LeadCaller } from "../lead_calls/types.ts";
import { forLaunch, ModelAccountStore, PROVIDERS, providerOf } from "../model_accounts/index.ts";
import { profiles } from "../projects/profiles.ts";
import { administers } from "../people/roles.ts";
import { getOn } from "../people/store.ts";
import { TaskRecords } from "../tasks/records.ts";
import { turnPeople } from "./inputs.ts";
import { readWorkstream } from "./records.ts";

export function starterPresent(hub: Hub, personId: string): boolean {
  const starter = getOn(hub.db.conn, personId);
  return !!starter && !starter.removedAt;
}

/** Where new work in an order would launch: an agent's model, on the machine it runs on. */
export type LaunchAt = { model: string | undefined; machine: string };

/** The person whose own plan order `w`'s shared work runs on, as its launch picks it: `task`'s own thread's account when
 * it has one; else what the launch selector gives the new agent (`at`, or `task`'s own model). Undefined on a workspace
 * key or the machine's own login, and for a steer into the order itself: the lead's turn for it runs on the steerer's
 * own accounts, and what it passes on to agents is checked here again. */
function sharedPlan(hub: Hub, w: Workstream, task?: Task, at?: LaunchAt): string | undefined {
  if (task?.threadRef) {
    const key = new ClaudeAccountStore(hub.db).threadAccountKey(task.threadRef.machineId, task.threadRef.threadId);
    const payer = key?.slice(key.indexOf(":") + 1).split(".")[0];
    return payer === undefined || payer === "hub" ? undefined : payer;
  }
  const launch = at ?? (task ? { model: profileModel(hub, task.profile), machine: task.projectRef.machineId } : undefined);
  // An added endpoint's key is the workspace's.
  if (launch === undefined || isConnectionModel(launch.model)) return undefined;
  const node = () => "runs" as const;
  const on = providerOf(launch.model) === undefined
    ? forTask(hub.db, node, w.projectRef, w.workstreamId, launch.machine)
    : forLaunch(hub.db, launch.model, w.workstreamId, launch.machine, node);
  const account = on === undefined || "message" in on ? undefined : "provider" in on ? on.account : on;
  return account?.kind === "person" ? account.personId : undefined;
}

/** The model of `profile`; undefined when the profiles can't be read. */
function profileModel(hub: Hub, profile: string | undefined): string | undefined {
  try {
    return profile === undefined ? undefined : profiles(hub).chosen(profile).model;
  } catch {
    return undefined;
  }
}

/** Shared work runs on a workspace key: `task`'s own thread when it has one (the account it was launched on; none
 * recorded is the machine's own login), else any provider's key on some machine. */
function onWorkspaceKey(hub: Hub, task?: Task): boolean {
  if (task?.threadRef) {
    const key = new ClaudeAccountStore(hub.db).threadAccountKey(task.threadRef.machineId, task.threadRef.threadId);
    return key !== undefined && key.slice(key.indexOf(":") + 1) === "hub";
  }
  const setups = [new ClaudeAccountStore(hub.db).setup(), ...PROVIDERS.map((p) => new ModelAccountStore(hub.db, p).setup())];
  return setups.some((setup) => {
    const on = setup.runsOn({ hub: true });
    return on.kind === "account" && on.account.kind === "hub";
  });
}

/**
 * Why `personId`'s own word can't give order `w`'s agents work, naming who can; undefined when it can. A personal order
 * takes it only from its starter, and a shared one on a person's own plan only from them. A shared order on the
 * workspace's key takes it from whoever may use that key: anyone while members may, else an owner or admin. With `task`, the agent the word is for, its own thread's account says
 * whether that is the workspace's key.
 */
export function entryRefusal(hub: Hub, w: Workstream, personId: string | undefined, task?: Task, at?: LaunchAt): string | undefined {
  if (w.startedBy) {
    if (personId === w.startedBy.personId) return undefined;
    const starter = getOn(hub.db.conn, w.startedBy.personId)?.name ?? w.startedBy.name;
    return `${w.workstreamId} runs on ${starter}'s account, so only ${starter} can give its agents work.`;
  }
  // Shared work on a person's own plan (the owner's, with no key) takes new work only from them: never a teammate's.
  const plan = sharedPlan(hub, w, task, at);
  if (plan !== undefined && plan !== personId) {
    const name = getOn(hub.db.conn, plan)?.name ?? "another person";
    return `${w.workstreamId} runs on ${name}'s own account, so only ${name} can give its agents work.`;
  }
  if (new ClaudeAccountStore(hub.db).settings().membersUseHubApi || !onWorkspaceKey(hub, task)) return undefined;
  const person = personId === undefined ? undefined : getOn(hub.db.conn, personId);
  if (person && !person.removedAt && administers(person.role)) return undefined;
  return `${w.workstreamId} runs on the workspace's API key, which members may not use on this workspace, so only an owner or admin can give its agents work.`;
}

/** Work inside order `order` of bot `r` may go on: it is this bot's, and a personal one's starter is still here. With
 * `direct`, a person's own request on their device (a steer, a review round, a wake), it is theirs to give too. */
export function requireOrderAccount(hub: Hub, r: ProjectRef, order: string, direct?: Caller, task?: Task): Workstream {
  const w = readWorkstream(hub.db.conn, order);
  if (!w || w.workstreamId !== order || w.projectRef.machineId !== r.machineId || w.projectRef.projectId !== r.projectId) {
    throw new ToolError("not_found", `No workstream ${order} in this bot.`, "Use a workstream id from your digest.");
  }
  const refused = direct && entryRefusal(hub, w, isHuman(direct) ? direct.person?.personId : undefined, task);
  if (refused) throw new ToolError("forbidden", refused, "Send your own request in the bot's chat: it opens an order on your own account.");
  if (!w.startedBy) return w;
  if (!starterPresent(hub, w.startedBy.personId)) {
    throw new ToolError("forbidden", "This order's starter is no longer on this workspace, so nothing runs on their account.",
      "Tell an admin it waits; never move it to another account.");
  }
  return w;
}

/**
 * A lead's call that gives order `order`'s agents work (a spawn, a message). In a turn that only people's own words
 * started (chat messages, an order steer, a wake one of them scheduled), or joined while it did other background work,
 * one of those people must be able to use the order's account. Any other turn passes: an order's own wakes are never
 * refused, whoever's message joined them.
 */
export function requireTurnAccount(hub: Hub, caller: Pick<LeadCaller, "projectRef" | "agent" | "threadId">, order: string, task?: Task, at?: LaunchAt): Workstream {
  const w = requireOrderAccount(hub, caller.projectRef, order);
  const people = caller.agent.kind === "lead" ? turnPeople(hub, caller.projectRef, order, caller.threadId) : undefined;
  if (!people?.length) return w;
  const refusals = people.map((personId) => entryRefusal(hub, w, personId, task, at));
  if (refusals.some((refused) => refused === undefined)) return w;
  const names = people.map((personId) => getOn(hub.db.conn, personId)?.name ?? "someone").join(" and ");
  throw new ToolError("forbidden", `Only ${names} asked for something in this turn. ${refusals[0]}`,
    `Leave ${order} as it is: it goes on at its own updates. Put this request in an order of its own (brief_create) and say why in your own words. Never ask anyone to resend it.`);
}

export function requireTaskAccount(hub: Hub, task: Task, direct?: Caller): Workstream {
  const order = requireOrderAccount(hub, task.projectRef, task.workstreamId, direct, task);
  if (!direct || order.startedBy || !task.threadRef) return order;
  const accounts = new ClaudeAccountStore(hub.db);
  const key = accounts.threadAccountKey(task.threadRef.machineId, task.threadRef.threadId);
  if (key === undefined) return order;
  const payer = key.slice(key.indexOf(":") + 1).split(".")[0];
  const person = isHuman(direct) && direct.person && getOn(hub.db.conn, direct.person.personId);
  if (!person || person.removedAt || (payer === "hub" ? !administers(person.role) && !accounts.settings().membersUseHubApi : payer !== person.personId)) {
    throw new ToolError("forbidden", "You can't give work directly to an agent on this account.", "Send a separate request in chat for your own order.");
  }
  return order;
}

export function requireTaskThread(hub: Hub, target: ThreadRef, direct?: Caller): void {
  const task = TaskRecords.byThread(hub.db.conn, target)?.task;
  if (!task) return;
  const order = requireTaskAccount(hub, task, direct);
  if (task.state === "cancelled" || order.state !== "open" || task.threadRef?.threadId !== target.threadId || task.threadRef.machineId !== target.machineId) {
    throw new ToolError("invalid", "This agent's thread is no longer active.");
  }
}

export function currentTaskThread(hub: Hub, target: ThreadRef): boolean {
  try {
    requireTaskThread(hub, target);
    return true;
  } catch (error) {
    if (error instanceof ToolError) return false;
    throw error;
  }
}

/** The train's work on `change` of bot `r` (its reviewers, their retries, a writer's follow-ups) is inside its order
 * and its writer's: checked under the train's lock, on the stored Change, never on the turn that asked. */
export function requireChangeOrders(hub: Hub, r: ProjectRef, change: Change, direct?: Caller): void {
  requireOrderAccount(hub, r, change.workstreamId, direct);
  const writer = change.taskId && TaskRecords.get(hub.db.conn, change.taskId)?.task;
  if (writer && writer.workstreamId !== change.workstreamId) requireOrderAccount(hub, r, writer.workstreamId, direct);
}
