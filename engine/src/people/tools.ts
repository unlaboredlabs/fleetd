// The people tools (the hub's people/tools.ts, avatar.ts and name.ts): people_list for everyone; invite_create,
// invite_revoke, person_set and person_remove for an owner's or admin's device; person_leave for a person's own device;
// device_revoke for a person's own devices, or anyone's for an owner or admin; person_name_set and person_avatar_set
// for a person's own name and picture; person_avatar_get for anyone.
//
// Each runs in the call's transaction as the team, so a change and its `people.changed` event commit together; the
// picture's, which takes its upload with attachment_put's, in two (personAvatarSet).
import { createHash } from "node:crypto";
import type {
  AgentKeyInfo,
  DeviceRevokeInput,
  HubRole,
  InviteCreateInput,
  InviteRevokeInput,
  PeopleListInput,
  Person,
  PersonRef,
  PersonAvatarGetInput,
  PersonAvatarSetInput,
  PersonLeaveInput,
  PersonNameSetInput,
  PersonRemoveInput,
  PersonSetInput,
} from "fleetd/contracts";
import { administers, cleanName } from "fleetd/hub/people/roles";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { allowsEverywhere, type Call, type Caller, isHuman, together, type Tx } from "../area.ts";
import { take } from "../artifacts/attachments.ts";
import { getKey, listActiveHumanDevicesWithApps, revokeKey } from "../keys/index.ts";
import { createInvite, invites, personHasJoined, revokeInvite } from "../pair/codes.ts";
import { deepLink } from "../pair/tools.ts";
import { announce, change } from "./events.ts";
import { picture, renders } from "./picture.ts";
import { addPerson, getPerson, listPeople, oneAtATime, otherOwners, refOf, removePerson, setPerson } from "./store.ts";

/** Where the call came in: the team's own address, `https://<team>.<base>`. */
export type At = { hubUrl: string };


/**
 * The caller's person, when it is an owner's or admin's device that may administer the team: a human key of theirs
 * with admin on every machine.
 */
export async function administrator(tx: Tx, caller: Caller): Promise<Person | undefined> {
  if (!isHuman(caller) || caller.person === undefined) return undefined;
  const person = await getPerson(tx, caller.person.personId);
  return person && person.removedAt === undefined && administers(person.role) && allowsEverywhere(caller, "admin") ? person : undefined;
}

async function requireAdministrator(tx: Tx, caller: Caller): Promise<Person> {
  const admin = await administrator(tx, caller);
  if (admin) return admin;
  throw new ToolError(
    "forbidden",
    "Only the workspace's owners and admins invite people, change roles and remove people.",
    "Ask an owner or admin of the workspace, on the Workspace pages of the app's Settings.",
  );
}

const unknownPerson = (id: string) => new ToolError("not_found", `No person ${id} in this workspace.`, "Call people_list to see the workspace's people.");

/** What an admin may hand out: an owner gives any role; an admin, admin or member. */
function mayGrant(by: Person, role: HubRole): void {
  if (role === "owner" && by.role !== "owner") throw new ToolError("forbidden", "Only an owner makes someone an owner.", "Pick admin or member, or ask an owner.");
}

/** The caller's own person, still on the team; anyone else is refused as `refusal` says. */
export async function me(tx: Tx, caller: Caller, refusal: { message: string; fix: string }): Promise<Person> {
  const person = isHuman(caller) && caller.person !== undefined ? await getPerson(tx, caller.person.personId) : undefined;
  if (person && person.removedAt === undefined) return person;
  throw new ToolError("forbidden", refusal.message, refusal.fix);
}

export async function peopleList(tx: Tx, caller: Caller, input: PeopleListInput, clock: Clock) {
  const mine = isHuman(caller) ? caller.person?.personId : undefined;
  // All independent reads sent together in one round trip (active human devices + app builds joined in SQL).
  const [people, allDevices, openInvites] = await together(
    listPeople(tx, input.includeRemoved === true),
    listActiveHumanDevicesWithApps(tx),
    invites(tx, false, clock.now()),
  );
  const mePerson = mine === undefined ? undefined : people.find((p) => p.personId === mine);
  const admin = mePerson !== undefined && mePerson.removedAt === undefined && administers(mePerson.role) && allowsEverywhere(caller, "admin");
  const devices = allDevices.filter((key) => admin || (mine !== undefined && key.person?.personId === mine));
  return {
    devices,
    invites: admin ? openInvites : [],
    ...(mine === undefined ? {} : { me: mine }),
    people,
    ...(isHuman(caller) ? { thisDevice: caller.keyId } : {}),
  };
}

export async function inviteCreate(tx: Tx, caller: Caller, input: InviteCreateInput, clock: Clock, at: At) {
  const by = await requireAdministrator(tx, caller);
  const now = clock.now();
  let person: Person;
  let fresh: boolean;
  if (input.personId !== undefined) {
    // Lock the person row first so concurrent invite redemption serializes with this check (lock order: people -> pair_codes).
    await tx`select 1 from people where person_id = ${input.personId} for update`;
    const found = await getPerson(tx, input.personId);
    if (!found || found.removedAt !== undefined) throw unknownPerson(input.personId);
    if (found.role === "owner" && by.role !== "owner") throw new ToolError("forbidden", "Only an owner pairs a device for an owner.", "Ask an owner to invite their device.");
    // Someone who has joined signs in with their own account or pairs from a device they have: nobody else makes a
    // sign-in code for them.
    if (by.personId !== found.personId && (await personHasJoined(tx, found.personId))) {
      throw new ToolError(
        "forbidden",
        `${found.name} has already joined this workspace, so nobody else can make a sign-in code for them.`,
        `Have ${found.name} sign in with their own account, pair from a device they already use, or be invited by email.`,
      );
    }
    person = found;
    fresh = false;
  } else {
    const role = input.role ?? "member";
    mayGrant(by, role);
    const name = input.name === undefined ? undefined : cleanName(input.name);
    if (name === undefined) throw new ToolError("invalid", "A new person needs a name.", "Give the person's name.");
    person = await addPerson(tx, { name, role, now });
    fresh = true;
  }
  const { minted, invite } = await createInvite(tx, now, person, by.personId);
  const summary = fresh ? `${by.name} invited ${person.name} as ${person.role}` : `${by.name} invited another device of ${person.name}`;
  await announce(tx, now, { ...change("invited", refOf(person), refOf(by)), inviteId: invite.inviteId }, summary);
  return {
    code: minted.code,
    hubUrl: at.hubUrl,
    invite,
    link: deepLink(at.hubUrl, minted.code),
    next: `Send the link or the code to ${person.name}: it works once, until ${minted.expiresAt}.`,
  };
}

/** Both the app and the local command line take back an invite in the same transaction as its person. */
export async function takeBackInvite(tx: Tx, inviteId: string, now: number, by?: PersonRef) {
  await oneAtATime(tx);
  // As in redemption, lock the person before the code.
  await tx`select 1 from people where person_id = (select person_id from pair_codes where invite_id = ${inviteId}) for update`;
  const found = await revokeInvite(tx, inviteId, now);
  if (!found?.revoked) return found;
  const { person } = found.invite;
  const { personId } = person;
  if (!(await personHasJoined(tx, personId)) && !(await invites(tx, false, now)).some((i) => i.person.personId === personId)) {
    // A creation note lasts across later device invites. An import brings its people independently
    // of their old audit log. For invites predating the note, keep the app's rule for non-owners.
    const [row] = await tx`
      select role, exists (select 1 from audit_log where kind = 'invite.created' and data->>'createdPersonId' = ${personId}) as created,
        exists (select 1 from audit_log where kind = 'invite.created' and data->>'inviteId' = ${inviteId} and data ? 'createdPersonId') as noted,
        exists (select 1 from transfer_runs where kind = 'import' and state = 'done' and summary->'people' @> ${[{ personId }]}::jsonb) as imported
      from people where person_id = ${personId} and removed_ms is null`;
    if (row && !row.imported && (row.created || (!row.noted && row.role !== "owner"))) await removePerson(tx, personId, by, now, true);
  }
  const summary = by ? `${by.name} revoked the invite for ${person.name}` : `The invite for ${person.name} was revoked`;
  await announce(tx, now, { ...change("invite_revoked", person, by), inviteId }, summary);
  return found;
}

export async function inviteRevoke(tx: Tx, caller: Caller, input: InviteRevokeInput, clock: Clock) {
  const by = await requireAdministrator(tx, caller);
  const revoked = await takeBackInvite(tx, input.inviteId, clock.now(), refOf(by));
  if (!revoked) throw new ToolError("not_found", `No invite ${input.inviteId}.`, "Call people_list to see the open invites.");
  return { invite: revoked.invite };
}

export async function personSet(tx: Tx, caller: Caller, input: PersonSetInput, clock: Clock) {
  // A role's change waits for the one before it: who asks, whom, and how many owners there are, all read after.
  if (input.role !== undefined) await oneAtATime(tx);
  const by = await requireAdministrator(tx, caller);
  const id = input.personId;
  const person = await getPerson(tx, id);
  if (!person || person.removedAt !== undefined) throw unknownPerson(id);
  let name: string | undefined;
  if (input.name !== undefined) {
    name = cleanName(input.name);
    if (name === undefined) throw new ToolError("invalid", "The name is empty.", "Give the person's name.");
  }
  const role = input.role !== undefined && input.role !== person.role ? input.role : undefined;
  if (role !== undefined) {
    if (person.role === "owner" && by.role !== "owner") throw new ToolError("forbidden", "Only an owner changes an owner's role.", "Ask an owner.");
    mayGrant(by, role);
    if (person.role === "owner" && (await otherOwners(tx, id)) === 0) throw new ToolError("invalid", `${person.name} is the workspace's only owner.`, "Make someone else an owner first.");
  }
  const after = await setPerson(tx, id, name, role);
  if (!after) throw unknownPerson(id);
  const now = clock.now();
  if (role !== undefined) await announce(tx, now, change("role_changed", refOf(after), refOf(by)), `${by.name} made ${after.name} ${role}`);
  if (after.name !== person.name) await announce(tx, now, change("renamed", refOf(after), refOf(by)), `${by.name} renamed ${person.name} to ${after.name}`);
  return { person: after };
}

export async function personRemove(tx: Tx, caller: Caller, input: PersonRemoveInput, clock: Clock) {
  await oneAtATime(tx);
  const by = await requireAdministrator(tx, caller);
  const id = input.personId;
  const found = await getPerson(tx, id);
  if (!found || found.removedAt !== undefined) throw unknownPerson(id);
  if (found.role === "owner") {
    if (by.role !== "owner") throw new ToolError("forbidden", "Only an owner removes an owner.", "Ask an owner.");
    if ((await otherOwners(tx, id)) === 0) throw new ToolError("invalid", `${found.name} is the workspace's only owner.`, "Make someone else an owner first.");
  }
  // Their keys, codes, picture, every area's forgetting, and the event that closes their sockets on every instance:
  // one transaction.
  const removed = await removePerson(tx, id, refOf(by), clock.now());
  if (!removed) throw unknownPerson(id);
  return removed;
}

/**
 * Leaving by yourself (the hub's person_leave): the same removal as person_remove's, by the person who goes, so their
 * devices, sockets, membership and what every area forgets go with it. The last owner stays.
 */
export async function personLeave(tx: Tx, caller: Caller, _input: PersonLeaveInput, clock: Clock) {
  if (!isHuman(caller) || caller.person === undefined) {
    throw new ToolError("forbidden", "Only a person leaves a workspace, from one of their own devices.", "Sign in to the app as yourself.");
  }
  const id = caller.person.personId;
  await oneAtATime(tx);
  const person = await getPerson(tx, id);
  if (!person || person.removedAt !== undefined) throw unknownPerson(id);
  if (person.role === "owner" && (await otherOwners(tx, id)) === 0) {
    throw new ToolError("invalid", "You're the workspace's only owner.", "Make someone else an owner first, or delete the workspace.");
  }
  const removed = await removePerson(tx, id, refOf(person), clock.now());
  if (!removed) throw unknownPerson(id);
  return removed;
}

export async function deviceRevoke(tx: Tx, caller: Caller, input: DeviceRevokeInput, clock: Clock) {
  const notFound = () => new ToolError("not_found", `No device ${input.keyId}.`, "Call people_list to see the devices you may sign out.");
  const device = await getKey(tx, input.keyId);
  if (!device || device.kind !== "human") throw notFound();
  const own = isHuman(caller) && caller.person !== undefined && device.person?.personId === caller.person.personId;
  const admin = await administrator(tx, caller);
  if (!own && !admin) throw notFound();
  // As with changing or removing an owner: only an owner signs out an owner's device.
  if (!own && admin && admin.role !== "owner" && device.person !== undefined && (await getPerson(tx, device.person.personId))?.role === "owner") {
    throw new ToolError("forbidden", "Only an owner signs out an owner's device.", "Ask an owner.");
  }
  const now = clock.now();
  await revokeKey(tx, device.keyId, now);
  if (device.person !== undefined) {
    const by = admin ? refOf(admin) : caller.person;
    await announce(tx, now, { ...change("device_revoked", device.person, by), keyId: device.keyId }, `${device.name} of ${device.person.name} was signed out`);
  }
  return { device: (await getKey(tx, input.keyId)) as AgentKeyInfo };
}

/**
 * A person's own picture (the hub's people/avatar.ts): the crop, upright, at most 512 px a side, re-encoded as a JPEG
 * with none of the original's metadata, and the upload forgotten. Named by its sha256's first 16 hex, so an app
 * fetches each picture once. Outside a transaction: the upload is taken in one, the picture made (./picture.ts: one at
 * a time, and bounded where the hub's render runs on a worker of a self-hoster's own machine), and kept in another.
 */
export async function personAvatarSet({ service, team, caller, clock }: Omit<Call, "tx">, input: PersonAvatarSetInput) {
  const notYours = {
    message: "Only a person sets their own picture, from one of their own devices.",
    fix: "Tap your picture in the phone app's Settings.",
  };
  const db = service.db;
  const taken = await db.transaction(team, async (tx) => {
    const person = await me(tx, caller, notYours);
    return { person, bytes: input.attachmentId === undefined ? undefined : (await take(tx, service, team, caller, input.attachmentId)).bytes };
  });
  const bytes = taken.bytes;
  const jpeg = bytes === undefined ? undefined : await renders(service).run(() => picture(bytes, input.crop));
  return await db.transaction(team, async (tx) => {
    // Removed meanwhile: nothing is kept.
    const person = await me(tx, caller, notYours);
    const id = person.personId;
    if (jpeg === undefined) await tx`delete from person_avatars where person_id = ${id}`;
    else {
      const avatar = createHash("sha256").update(jpeg).digest("hex").slice(0, 16);
      await tx`insert into person_avatars (person_id, avatar, jpeg, set_ms) values (${id}, ${avatar}, ${jpeg}, ${clock.now()})
        on conflict (team_id, person_id) do update set avatar = excluded.avatar, jpeg = excluded.jpeg, set_ms = excluded.set_ms`;
    }
    const after = (await getPerson(tx, id)) ?? person;
    const summary = after.avatar !== undefined ? `${after.name} has a new picture` : `${after.name} removed their picture`;
    await announce(tx, clock.now(), change("picture_changed", refOf(after), refOf(after)), summary);
    return { person: after };
  });
}

export async function personNameSet(tx: Tx, caller: Caller, input: PersonNameSetInput, clock: Clock) {
  const person = await me(tx, caller, {
    message: "Only a person changes their own name, from one of their own devices.",
    fix: "Change it in the app's Settings; an owner or admin renames someone else with person_set.",
  });
  const name = cleanName(input.name);
  if (name === undefined) throw new ToolError("invalid", "The name is empty.", "Type the name you go by.");
  const after = (await setPerson(tx, person.personId, name, undefined)) ?? person;
  // The same name again changes nothing and says nothing.
  if (after.name !== person.name) await announce(tx, clock.now(), change("renamed", refOf(after), refOf(after)), `${person.name} changed their name to ${after.name}`);
  return { person: after };
}

export async function personAvatarGet(tx: Tx, _caller: Caller, input: PersonAvatarGetInput) {
  const [kept] = await tx<{ avatar: string; jpeg: Uint8Array }[]>`select avatar, jpeg from person_avatars where person_id = ${input.personId}`;
  if (!kept) throw new ToolError("not_found", `${input.personId} has no picture.`, "Their initials show; they set one with person_avatar_set.");
  return { avatar: kept.avatar, mime: "image/jpeg", dataB64: Buffer.from(kept.jpeg).toString("base64") };
}
