// Removing a person from the workspace, the one way the app's person_remove and `fleetd people remove` both take: their
// devices and open invites go at once, the open invites they made for others end with them, their Claude subscription,
// 1Password token and GitHub connection are forgotten everywhere, what waited on them in the chats waits on the owner, and each area's own forget (`onPersonRemoved`) runs
// after.
import type { Person, PersonRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { forgetPerson as forgetClaude } from "../claude_accounts/tools.ts";
import { chat } from "../chat/index.ts";
import { state } from "../chat/flow.ts";
import { forgetPerson as forgetGitHub } from "../github_app/sessions.ts";
import { PROVIDERS } from "../model_accounts/providers.ts";
import { pairCodes } from "../pair/codes.ts";
import { forgetPerson as forgetModels } from "../model_accounts/tools.ts";
import { forgetPerson as forgetOnePassword } from "../onepassword/index.ts";
import { forgetPersonPersonalComputers } from "../personal_computers/index.ts";
import { announce, change, forgetPerson } from "./events.ts";
import { ownerOn, people, refOf } from "./store.ts";

/** Hands what waited on `person` to the workspace's owner, and says each chat's new state. */
function handOn(hub: Hub, person: PersonRef): void {
  const owner = ownerOn(hub.db.conn);
  if (!owner || owner.personId === person.personId) return;
  for (const r of chat(hub).handOn(person, refOf(owner))) state(hub, r);
}

/** No such person, or one already removed. */
export const unknownPerson = (id: string) =>
  new ToolError("not_found", `No person ${id} on this workspace.`, "Call people_list to see the workspace's people.");

/**
 * Whether owner `id` is the only owner the workspace would keep. An owner who never paired a device and whose open
 * invites all come from `id` isn't one yet: those invites end when `id` goes.
 */
export function onlyOwner(hub: Hub, id: string): boolean {
  const all = people(hub);
  const open = pairCodes(hub).invites(false);
  const joined = new Set(hub.auth.keys.list().flatMap((key) => key.person?.personId ?? []));
  const waiting = new Set(open.filter((invite) => invite.createdBy?.personId === id).map((invite) => invite.person.personId));
  let notYet = 0;
  for (const invited of waiting) {
    const person = all.get(invited);
    if (invited === id || !person || person.removedAt !== undefined || person.role !== "owner" || joined.has(invited)) continue;
    if (!open.some((invite) => invite.person.personId === invited && invite.createdBy?.personId !== id)) notYet += 1;
  }
  return all.owners() - notYet <= 1;
}

/**
 * Removes `id` from the workspace, `by` the owner or admin who asked (absent: from the workspace's machine, by
 * `fleetd people remove`). An owner goes only by an owner's hand, and never the last one. The person, and how many
 * devices were signed out.
 */
export async function removeFromWorkspace(hub: Hub, id: string, by?: Person): Promise<{ person: Person; revoked: number }> {
  const all = people(hub);
  const found = all.get(id);
  if (!found || found.removedAt !== undefined) throw unknownPerson(id);
  if (found.role === "owner") {
    if (by !== undefined && by.role !== "owner") throw new ToolError("forbidden", "Only an owner removes an owner.", "Ask an owner.");
    if (onlyOwner(hub, id)) throw new ToolError("invalid", `${found.name} is the workspace's only owner.`, "Make someone else an owner first.");
  }
  const removed = all.remove(id);
  if (!removed) throw unknownPerson(id);
  const { person, revoked } = removed;
  // The invites they made ended with them, and so goes someone only such an invite brought in.
  const ended = removed.ended.flatMap((inviteId) => pairCodes(hub).invite(inviteId) ?? []);
  for (const invite of ended) dropNeverJoined(hub, invite.person.personId);
  // Their devices' open app connections close now, not at their next call.
  hub.auth.revokedSome();
  await leave(hub, refOf(person));
  const summary =
    by === undefined
      ? `${person.name} was removed from the workspace`
      : by.personId === person.personId
        ? `${person.name} left the workspace`
        : `${by.name} removed ${person.name} from the workspace`;
  const byRef = by === undefined ? undefined : refOf(by);
  announce(hub, change("removed", refOf(person), byRef), summary);
  for (const invite of ended) {
    announce(hub, { ...change("invite_revoked", invite.person, byRef), inviteId: invite.inviteId }, `The invite for ${invite.person.name} ended: ${summary}`);
  }
  return { person, revoked };
}

/** Someone invited who never paired a device, and has no open invite left, goes with the invite. An owner stays. */
function dropNeverJoined(hub: Hub, id: string): void {
  const all = people(hub);
  const invited = all.get(id);
  if (!invited || invited.removedAt !== undefined || invited.role === "owner") return;
  if (hub.auth.keys.list().some((key) => key.person?.personId === id)) return;
  if (pairCodes(hub).invites(false).some((invite) => invite.person.personId === id)) return;
  all.remove(id);
}

/** What goes with a removed person, after their row and devices. */
export async function leave(hub: Hub, person: PersonRef): Promise<void> {
  const steps: [string, () => Promise<void> | void][] = [
    ["Claude subscription", () => forgetClaude(hub, person.personId)],
    ["Google sign-in", () => forgetModels(hub, person.personId, PROVIDERS)],
    ["1Password token", () => forgetOnePassword(hub, person.personId)],
    ["GitHub connection", () => forgetGitHub(hub, person.personId)],
    ["personal computers", () => forgetPersonPersonalComputers(hub, person.personId)],
    ["waiting cards and questions", () => handOn(hub, person)],
  ];
  for (const [what, step] of steps) {
    try {
      await step();
    } catch (error) {
      console.warn(`people: a removed person's ${what} not handled:`, error);
    }
  }
  await forgetPerson(hub, person.personId);
}
