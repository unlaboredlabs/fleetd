// A team's pairing codes (the hub's pair/codes.ts): one-time `XXXX-XXXX` codes a device trades at POST /pair for a
// human key, and invites (a code bound to a person, valid 7 days). A code read off a screen lives 15 minutes and stays
// `XXXX-XXXX` (40 bits); an invite travels by link or email, so it is long, `XXXX-XXXX-XXXX-XXXX` (80 bits), which no
// count of tries needs to guard. The agents' Mac's six-digit codes share the
// table (rows with machine_id set) and are the machine link's (src/link): nothing here reads or writes those rows.
//
// The hub burns a code in one statement so two devices racing on one code can't both win; so does this, which
// holds across instances as well: the row is the lock.
import type { HubRole, Invite, InviteState, Person, PersonId, Role } from "fleetd/contracts";
import { cleanName, roleOf } from "fleetd/hub/people/roles";
import { isoMs } from "fleetd/hub/store/time";
import type { Tx } from "../area.ts";
import { newId, sha256 } from "../keys/index.ts";
import { hasAccount } from "../plugs.ts";
import { armPrune } from "./prune.ts";

export const CODE_TTL_MS = 15 * 60_000;
/** An invite travels by chat or email, so it lives longer than a code read off a screen. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60_000;
/** How long a spent code is kept before the sweep drops it. */
export const SPENT_CODE_KEPT_MS = 24 * 60 * 60_000;
/** Crockford base32: no I, L, O or U, so a code read aloud or off a screen can't be misread. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LEN = 8;
/** An invite's characters: 80 bits. */
export const INVITE_CODE_LEN = 16;

/** A fresh code of `length` characters (a multiple of 8), in groups of four: `XXXX-XXXX` is 40 random bits. */
export function newCode(length = CODE_LEN): string {
  const bytes = crypto.getRandomValues(new Uint8Array((length * 5) / 8));
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let chars = "";
  for (let i = length - 1; i >= 0; i--) chars += ALPHABET[Number((bits >> BigInt(i * 5)) & 31n)];
  return (chars.match(/.{4}/g) as string[]).join("-");
}

/** Crockford's look-alikes as it decodes them, any case: I and L as 1, O as 0. Undefined past the alphabet. */
function canonical(body: string): string | undefined {
  let canon = "";
  for (const c of body) {
    const up = /^[a-z]$/.test(c) ? c.toUpperCase() : c;
    canon += up === "I" || up === "L" ? "1" : up === "O" ? "0" : up;
  }
  return [...canon].every((c) => ALPHABET.includes(c)) ? canon : undefined;
}

/**
 * The code's canonical characters: 8 for a code, any case, the hyphen and surrounding spaces optional (as the hub
 * reads one); 16 for an invite, with hyphens or spaces anywhere between. The look-alikes Crockford decodes (I and L
 * as 1, O as 0) are accepted. Undefined when it can't be a code.
 */
export function normalize(input: string): string | undefined {
  const trimmed = input.trim();
  const long = canonical(trimmed.replace(/[\s-]/g, ""));
  if (long?.length === INVITE_CODE_LEN) return long;
  const dash = trimmed.indexOf("-");
  let body: string;
  if (dash >= 0) {
    if (Buffer.byteLength(trimmed.slice(0, dash)) !== 4) return undefined;
    body = trimmed.slice(0, dash) + trimmed.slice(dash + 1);
  } else body = trimmed;
  const canon = canonical(body);
  return canon?.length === CODE_LEN ? canon : undefined;
}

/** Whether `input` is an invite's long code: a credential checked before any count of tries. */
export const isLong = (input: string) => normalize(input)?.length === INVITE_CODE_LEN;

const hash = (code: string) => sha256(normalize(code) as string);

export type MintedCode = { code: string; expiresAt: string };

/** What a burned code was minted with. */
export type Redeemed = { name?: string; role: Role; personId?: PersonId; inviteId?: string; createdBy?: PersonId };

export class RedeemError extends Error {
  constructor(readonly kind: "invalid" | "expired" | "already_joined") {
    super(
      kind === "expired"
        ? "pairing code expired"
        : kind === "already_joined"
          ? "this person has already joined this workspace, so an invite made by someone else can no longer be used"
          : "unknown or already used pairing code",
    );
  }
}

/**
 * Whether `personId` has ever joined this workspace: linked to an account of their own (`hasAccount`), ever issued a
 * device key (`agent_keys`, revoked or not — signing out every device never un-joins someone), or ever redeemed a
 * pairing code or invite (`pair_codes` with `used_ms` set).
 */
export async function personHasJoined(tx: Tx, personId: PersonId): Promise<boolean> {
  const [row] = await tx`
    select 1 where ${hasAccount(tx, personId)}
    union all
    select 1 from agent_keys where person_id = ${personId}
    union all
    select 1 from pair_codes where person_id = ${personId} and used_ms is not null
    limit 1`;
  return Boolean(row);
}

export const parseRole = (text: string): Role | undefined => (text === "read" || text === "operate" || text === "admin" ? text : undefined);

async function insert(tx: Tx, now: number, name: string | undefined, role: Role, person: PersonId | undefined): Promise<MintedCode> {
  const expires = now + CODE_TTL_MS;
  const code = newCode();
  await tx`insert into pair_codes (hash, name, expires_ms, role, created_ms, person_id)
    values (${hash(code)}, ${name ?? null}, ${expires}, ${role}, ${now}, ${person ?? null})`;
  await armPrune(tx);
  return { code, expiresAt: isoMs(expires) };
}

/** One more device of `person` (Pair a phone): the key it mints is theirs, with `role` on every machine. */
export const createFor = (tx: Tx, now: number, person: PersonId, role: Role) => insert(tx, now, undefined, role, person);

/** A code for `person`'s device at sign-in: admin on every machine, which their role caps. */
export const codeForPerson = (tx: Tx, person: PersonId, now: number) => createFor(tx, now, person, "admin");

type InviteRow = {
  invite_id: string;
  person_id: string | null;
  person_name: string | null;
  created_ms: string | null;
  expires_ms: string;
  used_ms: string | null;
  revoked_ms: string | null;
  created_by: string | null;
  by_name: string | null;
};

function inviteOf(row: InviteRow, now: number): Invite {
  const name = (n: string | null) => (n === null ? undefined : cleanName(n)) ?? "someone";
  const expires = Number(row.expires_ms);
  const state: InviteState = row.used_ms !== null ? "used" : row.revoked_ms !== null ? "revoked" : expires <= now ? "expired" : "open";
  return {
    createdAt: isoMs(row.created_ms === null ? expires - INVITE_TTL_MS : Number(row.created_ms)),
    ...(row.created_by === null ? {} : { createdBy: { name: name(row.by_name), personId: row.created_by } }),
    expiresAt: isoMs(expires),
    inviteId: row.invite_id,
    person: { name: name(row.person_name), personId: row.person_id ?? "" },
    ...(row.revoked_ms === null ? {} : { revokedAt: isoMs(Number(row.revoked_ms)) }),
    state,
    ...(row.used_ms === null ? {} : { usedAt: isoMs(Number(row.used_ms)) }),
  };
}

const selectInvites = (tx: Tx) => tx`
  select c.invite_id, c.person_id, p.name as person_name, c.created_ms, c.expires_ms, c.used_ms, c.revoked_ms,
    c.created_by, b.name as by_name
  from pair_codes c
  left join people p on p.team_id = c.team_id and p.person_id = c.person_id
  left join people b on b.team_id = c.team_id and b.person_id = c.created_by`;

export async function invite(tx: Tx, inviteId: string, now: number): Promise<Invite | undefined> {
  const [row] = await tx<InviteRow[]>`${selectInvites(tx)} where c.invite_id = ${inviteId}`;
  return row && inviteOf(row, now);
}

/** Invites, newest first: only open ones unless `all`. */
export async function invites(tx: Tx, all: boolean, now: number): Promise<Invite[]> {
  const rows = await tx<InviteRow[]>`${selectInvites(tx)} where c.invite_id is not null
    and (${all} or (c.used_ms is null and c.revoked_ms is null and c.expires_ms > ${now}))
    order by c.created_ms desc, c.invite_id`;
  return rows.map((r) => inviteOf(r, now));
}

/**
 * An invite for `person`, valid for 7 days: the device that redeems it gets a key of theirs with admin on every
 * machine, which their role caps each time the key is checked.
 */
export async function createInvite(tx: Tx, now: number, person: Person, createdBy: PersonId | undefined): Promise<{ minted: MintedCode; invite: Invite }> {
  const expires = now + INVITE_TTL_MS;
  const code = newCode(INVITE_CODE_LEN);
  const inviteId = newId("inv");
  await tx`insert into pair_codes (hash, name, expires_ms, role, created_ms, person_id, invite_id, created_by)
    values (${hash(code)}, null, ${expires}, 'admin', ${now}, ${person.personId}, ${inviteId}, ${createdBy ?? null})`;
  await armPrune(tx);
  return { minted: { code, expiresAt: isoMs(expires) }, invite: (await invite(tx, inviteId, now)) as Invite };
}

/** Takes an open invite back; a used or revoked one stays. The invite and whether this call revoked it. */
export async function revokeInvite(tx: Tx, inviteId: string, now: number): Promise<{ invite: Invite; revoked: boolean } | undefined> {
  const changed = await tx`update pair_codes set revoked_ms = ${now}
    where invite_id = ${inviteId} and used_ms is null and revoked_ms is null returning 1`;
  const found = await invite(tx, inviteId, now);
  return found && { invite: found, revoked: changed.length > 0 };
}

/** What an invite says before anyone joins by it (POST /pair/look). `own`: one more device for the person who made it. */
export type InviteLook = { state: InviteState; person: string; role: HubRole; own: boolean; invitedBy?: string };

/** The invite `code` is, spent or not, "code" for a plain pairing code; undefined when this workspace has none. It
 * burns nothing. An open invite of a person since removed reads revoked, and one `redeem` refuses as they have joined
 * since reads used. */
export async function look(tx: Tx, code: string, now: number): Promise<InviteLook | "code" | undefined> {
  const canon = normalize(code);
  if (canon === undefined) return undefined;
  const [row] = await tx<{ invite_id: string | null; role: string | null; removed: boolean }[]>`
    select c.invite_id, p.role, p.removed_ms is not null as removed
    from pair_codes c left join people p on p.team_id = c.team_id and p.person_id = c.person_id
    where c.hash = ${sha256(canon)} and c.machine_id is null`;
  if (!row) return undefined;
  if (row.invite_id === null) return "code";
  const { state, person, createdBy } = (await invite(tx, row.invite_id, now)) as Invite;
  const own = createdBy !== undefined && createdBy.personId === person.personId;
  const works = state !== "open" ? state : row.removed ? "revoked" : !own && (await personHasJoined(tx, person.personId)) ? "used" : state;
  return { state: works, person: person.name, role: roleOf(row.role ?? ""), own, ...(createdBy === undefined ? {} : { invitedBy: createdBy.name }) };
}

/** Burns the code; what it was minted with. Throws a RedeemError. */
export async function redeem(tx: Tx, code: string, now: number): Promise<Redeemed> {
  const canon = normalize(code);
  if (canon === undefined) throw new RedeemError("invalid");
  const h = sha256(canon);
  // Look up who the code is for without locking `pair_codes`, then lock `people` first so concurrent redemptions
  // (and person removal) acquire locks in one order: people -> pair_codes.
  const [peek] = await tx<{ person_id: string | null }[]>`select person_id from pair_codes where hash = ${h} and machine_id is null`;
  if (peek?.person_id !== null && peek?.person_id !== undefined) {
    await tx`select 1 from people where person_id = ${peek.person_id} for update`;
  }
  const [row] = await tx<{
    name: string | null;
    role: string;
    person_id: string | null;
    invite_id: string | null;
    created_by: string | null;
    expires_ms: string;
    used_ms: string | null;
    revoked_ms: string | null;
  }[]>`
    select name, role, person_id, invite_id, created_by, expires_ms, used_ms, revoked_ms
    from pair_codes where hash = ${h} and machine_id is null for update`;
  if (!row || row.used_ms !== null || row.revoked_ms !== null) throw new RedeemError("invalid");
  if (Number(row.expires_ms) <= now) throw new RedeemError("expired");
  // An invite created by someone else cannot pair a device for a person who has already joined (account, any key
  // ever made — revoked or not — or any redeemed code). Close the stale invite and refuse.
  const thirdPartyInvite = row.invite_id !== null && row.person_id !== null && row.created_by !== row.person_id;
  if (thirdPartyInvite && (await personHasJoined(tx, row.person_id as string))) {
    await tx`update pair_codes set revoked_ms = ${now} where hash = ${h} and machine_id is null and used_ms is null and revoked_ms is null`;
    throw new RedeemError("already_joined");
  }
  await tx`update pair_codes set used_ms = ${now} where hash = ${h} and machine_id is null and used_ms is null and revoked_ms is null`;
  // Once a person pairs a device, close any other open third-party invites for them so a second pre-minted invite
  // cannot be redeemed later.
  if (row.person_id !== null) {
    await tx`
      update pair_codes set revoked_ms = ${now}
      where person_id = ${row.person_id} and invite_id is not null and hash <> ${h}
        and created_by is distinct from person_id and used_ms is null and revoked_ms is null`;
  }
  return {
    ...(row.name === null ? {} : { name: row.name }),
    // An unreadable role grants the least, never more.
    role: parseRole(row.role) ?? "read",
    ...(row.person_id === null ? {} : { personId: row.person_id }),
    ...(row.invite_id === null ? {} : { inviteId: row.invite_id }),
    ...(row.created_by === null ? {} : { createdBy: row.created_by }),
  };
}

/** Drops codes and invites used, revoked or expired more than SPENT_CODE_KEPT_MS ago. How many went. */
export async function prune(tx: Tx, now: number): Promise<number> {
  const gone = await tx`delete from pair_codes where machine_id is null and coalesce(used_ms, revoked_ms, expires_ms) < ${now - SPENT_CODE_KEPT_MS} returning 1`;
  return gone.length;
}
