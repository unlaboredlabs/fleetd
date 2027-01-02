// A team's people (the hub's people/store.ts): who is behind each human key, with a role. The hub makes its first
// owner from the machine's user at its first start; here the team's first person is made by whoever makes the team,
// with `addPerson`.
//
// Removing a person is one transaction: they are marked removed, their keys revoked, their open codes and invites
// closed, the open invites they made too, their picture forgotten, the event appended, and every area's own
// forgetting run (./forget.ts). Their projects stay as they are, everyone's on the team. The event's NOTIFY
// makes every instance close that person's sockets; where the hub tells its own connections from memory, here no
// instance has to be the one that removed them.
import type { HubRole, Person, PersonId, PersonRef } from "fleetd/contracts";
import { cleanName, OWNER_FALLBACK, roleOf } from "fleetd/hub/people/roles";
import { isoMs } from "fleetd/hub/store/time";
import { eventsFirst, type Tx } from "../area.ts";
import { wakeRefresh } from "../artifacts/refresh_tick.ts";
import { forgetName } from "../audit/record.ts";
import { forgetStops } from "../chat/messages.ts";
import { newId } from "../keys/index.ts";
import { hasAccount } from "../plugs.ts";
import { personErased } from "../plugs/frame.ts";
import { announce, change } from "./events.ts";
import { FORGETS } from "./forget.ts";

type PersonRow = { person_id: string; name: string; role: string; created_ms: string; removed_ms: string | null; avatar: string | null };

const read = (row: PersonRow): Person => ({
  ...(row.avatar === null ? {} : { avatar: row.avatar }),
  createdAt: isoMs(Number(row.created_ms)),
  name: cleanName(row.name) ?? OWNER_FALLBACK,
  personId: row.person_id,
  ...(row.removed_ms === null ? {} : { removedAt: isoMs(Number(row.removed_ms)) }),
  role: roleOf(row.role),
});

const select = (tx: Tx) => tx`
  select p.person_id, p.name, p.role, p.created_ms, p.removed_ms, a.avatar
  from people p left join person_avatars a on a.team_id = p.team_id and a.person_id = p.person_id`;

export const refOf = (p: Person): PersonRef => ({ name: p.name, personId: p.personId });

export async function getPerson(tx: Tx, personId: PersonId): Promise<Person | undefined> {
  const [row] = await tx<PersonRow[]>`${select(tx)} where p.person_id = ${personId}`;
  return row && read(row);
}

/** Oldest first; removed people only with `includeRemoved`. */
export async function listPeople(tx: Tx, includeRemoved: boolean): Promise<Person[]> {
  const rows = await tx<PersonRow[]>`${select(tx)} where ${includeRemoved} or p.removed_ms is null order by p.created_ms, p.person_id`;
  return rows.map(read);
}

/**
 * One change to who the team's owners are at a time: taken first by whatever changes a role or removes someone, and
 * held until its transaction ends. What it reads after is what the change before it left, so two that would each
 * leave the other's owner as the last one never both go through.
 */
export async function oneAtATime(tx: Tx): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended('fleetd.people:' || current_setting('fleetd.team'), 0))`;
}

/**
 * The team's owners besides `personId` who can get in: a device of theirs, or a sign-in. One invited who hasn't joined
 * isn't one yet. True until the transaction ends only under `oneAtATime`.
 */
export async function otherOwners(tx: Tx, personId: PersonId): Promise<number> {
  const [row] = await tx<{ n: string }[]>`select count(*) as n from people p
    where p.role = 'owner' and p.removed_ms is null and p.person_id <> ${personId}
      and (exists (select 1 from agent_keys k where k.person_id = p.person_id and k.revoked_ms is null)
        or ${hasAccount(tx, tx`p.person_id`)})`;
  return Number(row?.n ?? 0);
}

/**
 * An owner who is about to go for good (their account's delete) stops being one, while another is there: false, and
 * nothing changed, when they are the team's only owner. One change of its owners at a time, as the others.
 */
export async function stepDown(tx: Tx, personId: PersonId, now: number): Promise<boolean> {
  await oneAtATime(tx);
  const person = await getPerson(tx, personId);
  if (!person || person.removedAt !== undefined || person.role !== "owner") return true;
  if ((await otherOwners(tx, personId)) === 0) return false;
  await setPerson(tx, personId, undefined, "member");
  await announce(tx, now, change("role_changed", refOf(person), refOf(person)), `${person.name} stopped being an owner: they're deleting their account`);
  return true;
}

/** A new person: the team's first owner, someone invited. No event, as the hub's `create`. */
export async function addPerson(tx: Tx, spec: { name: string; role: HubRole; now: number }): Promise<Person> {
  const personId = newId("p");
  const name = cleanName(spec.name) ?? OWNER_FALLBACK;
  await tx`insert into people (person_id, name, role, created_ms) values (${personId}, ${name}, ${spec.role}, ${spec.now})`;
  await wakeRefresh(tx);
  return { createdAt: isoMs(spec.now), name, personId, role: spec.role };
}

/** Renames a person or changes their role; undefined when there is no such person. */
export async function setPerson(tx: Tx, personId: PersonId, name: string | undefined, role: HubRole | undefined): Promise<Person | undefined> {
  await tx`update people set name = coalesce(${name ?? null}, name), role = coalesce(${role ?? null}, role) where person_id = ${personId}`;
  return await getPerson(tx, personId);
}

/** What another area forgets of a removed person, inside the removal's transaction. One that throws undoes it. */
export type Forget = (tx: Tx, personId: PersonId, now: number) => Promise<void>;

/**
 * Removes a person, and appends `people.changed` (removed) by `by`; `quiet` leaves the event to the caller (an
 * invite revoked before anyone joined says that instead). The person and how many devices it revoked; undefined
 * when there is no such person. Who may remove whom is the caller's to check.
 */
export async function removePerson(tx: Tx, personId: PersonId, by: PersonRef | undefined, now: number, quiet = false): Promise<{ person: Person; revoked: number } | undefined> {
  const marked = await tx`update people set removed_ms = coalesce(removed_ms, ${now}) where person_id = ${personId} returning 1`;
  if (marked.length === 0) return undefined;
  const revoked = await tx`update agent_keys set revoked_ms = ${now} where person_id = ${personId} and revoked_ms is null returning 1`;
  await tx`update pair_codes set revoked_ms = ${now} where person_id = ${personId} and used_ms is null and revoked_ms is null`;
  // The invites they made end with them (their email invites are forgotten by the caller as well).
  const made = await tx<{ invite_id: string; person_id: string | null }[]>`update pair_codes set revoked_ms = ${now}
    where created_by = ${personId} and invite_id is not null and used_ms is null and revoked_ms is null and expires_ms > ${now}
    returning invite_id, person_id`;
  await tx`delete from person_avatars where person_id = ${personId}`;
  await eventsFirst(tx);
  for (const forget of FORGETS) await forget(tx, personId, now);
  const person = (await getPerson(tx, personId)) as Person;
  const summary =
    by === undefined
      ? `${person.name} was removed from the workspace`
      : by.personId === person.personId
        ? `${person.name} left the workspace`
        : `${by.name} removed ${person.name} from the workspace`;
  if (!quiet) await announce(tx, now, change("removed", refOf(person), by), summary);
  for (const invite of made) {
    const invited = invite.person_id === null ? undefined : await getPerson(tx, invite.person_id);
    if (!invited) continue;
    // Someone invited by it who never joined goes with it, as when it is revoked by hand: unless another code of
    // theirs is still open.
    const [stays] = await tx`select 1 from agent_keys where person_id = ${invited.personId}
      union all select 1 from pair_codes where person_id = ${invited.personId} and used_ms is null and revoked_ms is null and expires_ms > ${now} limit 1`;
    if (!stays && invited.removedAt === undefined && invited.role !== "owner") await removePerson(tx, invited.personId, by, now, true);
    await announce(tx, now, { ...change("invite_revoked", refOf(invited), by), inviteId: invite.invite_id }, `The invite for ${invited.name} ended: ${summary}`);
  }
  return { person, revoked: revoked.length };
}

/** What a person who deleted their account is called in a workspace others keep (`anonymise`). */
export const DELETED_NAME = "Deleted user";

/**
 * A person who deleted their account, in a workspace others keep (called after their removal):
 * their name and email go from what they did there. Their row is called DELETED_NAME; so is every PersonRef of
 * theirs in a row's `data` (chat messages, events, decisions and the rest, by `fleetd_anonymised`) and an event's
 * summary that names them; a project they made, and a skill or report version a person of that name wrote while
 * nobody else on the team is called so; the chat's lines that say they pressed Stop; the invite they joined by names no email.
 */
export async function anonymise(tx: Tx, personId: PersonId): Promise<void> {
  const [row] = await tx<{ name: string }[]>`select name from people where person_id = ${personId}`;
  if (!row || row.name === DELETED_NAME) return;
  const old = row.name;
  await tx`update people set name = ${DELETED_NAME} where person_id = ${personId}`;
  const tables = await tx<{ table_name: string }[]>`
    select c.table_name from information_schema.columns c
    where c.table_schema = 'public' and c.column_name = 'data' and c.data_type = 'jsonb'
      and exists (select 1 from information_schema.columns t where t.table_schema = 'public' and t.table_name = c.table_name and t.column_name = 'team_id')
    order by c.table_name`;
  const mentions = `%"${personId.replace(/[\\%_]/g, (c) => `\\${c}`)}"%`;
  for (const { table_name } of tables) {
    await tx.unsafe(`update "${table_name.replaceAll('"', '""')}" set data = fleetd_anonymised(data, $1, $2) where data::text like $3`, [personId, DELETED_NAME, mentions]);
  }
  // Their name as a whole word only: never the same letters inside another word or someone else's name (Al in Alice).
  const word = `(?<![[:alnum:]_])${old.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&")}(?![[:alnum:]_])`;
  await tx`update events set data = jsonb_set(data, '{summary}', to_jsonb(regexp_replace(data ->> 'summary', ${word}, ${DELETED_NAME}, 'g')))
    where data::text like ${mentions} and jsonb_typeof(data -> 'summary') = 'string'`;
  await tx`update project_settings set created_by_name = ${DELETED_NAME}
    where created_by_key in (select key_id from agent_keys where person_id = ${personId})`;
  const [shared] = await tx`select 1 from people where name = ${old} and person_id <> ${personId} limit 1`;
  if (!shared) {
    await tx`update skill_versions set by_name = ${DELETED_NAME} where author = 'person' and by_name = ${old}`;
    await tx`update artifact_versions set by_name = ${DELETED_NAME} where by_name = ${old}`;
  }
  await forgetStops(tx, personId, old, DELETED_NAME, shared !== undefined);
  await personErased(tx, personId, DELETED_NAME);
  await forgetName(tx, personId, old);
}
