// The command line's sign-ins (`fleetd login`), as rows of `cli_logins`:
// started by the command line, allowed or not by a signed-in person on the approve page (./approve.ts), and taken by
// the command line's poll, which gets a device key of that person in that workspace, once. The key gets what the key
// that allowed it has on every machine and no more, as on a self-hosted hub.
//
// Two secrets per sign-in, each 256 random bits and kept only as its SHA-256: the one the command line polls with,
// which never leaves it, and the approve link's token, which it opens in the browser. Neither can be guessed, so no
// count of wrong tries guards them; what is limited is how many sign-ins one address starts. A sign-in lives 10
// minutes from its start. The key is made in the same statement-and-transaction that marks the sign-in taken, so two
// polls racing on one secret can't both get one, and a sign-in is never spent without its key.
import { randomBytes } from "node:crypto";
import { isoMs } from "fleetd/hub/store/time";
import { allowsEverywhere, append, type Caller, type Db } from "../area.ts";
import { eventLine } from "../audit/events.ts";
import { createKey, sha256 } from "../keys/index.ts";
import { bucket } from "../pair/limiter.ts";
import { newCode } from "../pair/codes.ts";

/** How long a sign-in waits for the person and the command line, from its start. */
export const LOGIN_TTL_MS = 10 * 60_000;
/** The seconds the command line waits between polls. */
export const POLL_SECONDS = 2;
/** A poll sooner than this after the last one is told to slow down. */
export const POLL_FLOOR_MS = 1_000;
/** Sign-ins one address (an IPv6 /48) may start in STARTS_WINDOW_MS. */
export const STARTS_PER_ADDRESS = 10;
export const STARTS_WINDOW_MS = 10 * 60_000;
/**
 * Sign-ins open at once across the service. At it, a start ends the oldest sign-in nobody allowed yet of the address
 * with the most of them open, and takes its place: whoever holds the most gives way first, and a start from any other
 * address is still served. Only when every open one is allowed and waits for its poll does a start wait.
 */
export const OPEN_MAX = 5_000;
/** How long a sign-in's row stays after it runs out. */
export const KEPT_MS = 60 * 60_000;
const MAX_DEVICE_NAME = 64;

const SECRET = /^[A-Za-z0-9_-]{43}$/;
/** Whether `text` could be one of the two secrets: anything else is answered as unknown, unread. */
export const isSecret = (text: unknown): text is string => typeof text === "string" && SECRET.test(text);
const newSecret = () => randomBytes(32).toString("base64url");

/** The computer's name as the command line sent it: control characters dropped, 64 characters at most. */
export function computerName(sent: unknown): string {
  const name = typeof sent === "string" ? [...sent.replace(/\p{Cc}/gu, "").trim()].slice(0, MAX_DEVICE_NAME).join("").trim() : "";
  return name === "" ? "this computer" : name;
}

export type Role = "admin" | "operate" | "read";
/** The most the caller's key may do on every machine (the hub's hub/login `roleEverywhere`): the command line's key gets no more. None for a key of some machines only. */
export const roleEverywhere = (caller: Caller): Role | undefined => (["admin", "operate", "read"] as const).find((role) => allowsEverywhere(caller, role));

/** What the person's Devices list calls the key: the command line, and the computer it is on. */
export const keyName = (computer: string) => `Command line on ${computer}`;

export type Started = { deviceCode: string; token: string; userCode: string; expiresMs: number };

/**
 * A new sign-in, for `team` (started on its address) or any of the person's (started on the web app's host); undefined
 * when its address has started too many lately, or OPEN_MAX are open and none of them can give way. One that gives
 * way runs out now and keeps its row, so it still counts as a start of its address. The row is locked as it is chosen
 * and one another start or an allow holds is passed over, so starts at the same moment each end a different sign-in
 * (never one allowed meanwhile) and the open ones do not grow past OPEN_MAX.
 */
export async function start(db: Db, at: { team: string | undefined; computer: string; address: string | undefined; now: number }): Promise<Started | undefined> {
  const deviceCode = newSecret();
  const token = newSecret();
  const userCode = newCode();
  const expiresMs = at.now + LOGIN_TTL_MS;
  const from = bucket(at.address);
  const made = await db.sql`
    with may as (
      select (select count(*) from cli_logins where bucket = ${from} and created_ms > ${at.now - STARTS_WINDOW_MS}) < ${STARTS_PER_ADDRESS} as starts,
        (select count(*) from cli_logins where expires_ms > ${at.now}) >= ${OPEN_MAX} as at_max),
    gave_way as (
      update cli_logins set expires_ms = ${at.now}
      where expires_ms > ${at.now} and allowed_ms is null and device_hash = (
        select c.device_hash from cli_logins c join (
          select bucket, count(*) as held, min(created_ms) as first from cli_logins
          where expires_ms > ${at.now} and allowed_ms is null group by bucket) b on b.bucket = c.bucket
        where c.expires_ms > ${at.now} and c.allowed_ms is null and (select starts and at_max from may)
        order by b.held desc, b.first, c.bucket, c.created_ms, c.device_hash limit 1
        for update of c skip locked)
      returning 1)
    insert into cli_logins (device_hash, approve_hash, user_code, device_name, bucket, team_id, created_ms, expires_ms)
    select ${sha256(deviceCode)}, ${sha256(token)}, ${userCode}, ${at.computer}, ${from}, ${at.team ?? null}::uuid, ${at.now}, ${expiresMs}
    from may where may.starts and (not may.at_max or exists (select 1 from gave_way))
    returning 1`;
  return made.length === 1 ? { deviceCode, token, userCode, expiresMs } : undefined;
}

/** A sign-in waiting for the person, as the approve page shows it. */
export type Waiting = { userCode: string; computer: string; team: string | null; expiresMs: number };

/** The sign-in the approve link's token names, while it waits for the person; undefined once decided, taken or run out. */
export async function waiting(db: Db, token: string, now: number): Promise<Waiting | undefined> {
  if (!isSecret(token)) return undefined;
  const [row] = await db.plain((tx) => tx<{ user_code: string; device_name: string; team_id: string | null; expires_ms: string }[]>`
    select user_code, device_name, team_id, expires_ms from cli_logins
    where approve_hash = ${sha256(token)} and allowed_ms is null and denied_ms is null and taken_ms is null and expires_ms > ${now}`);
  return row && { userCode: row.user_code, computer: row.device_name, team: row.team_id, expiresMs: Number(row.expires_ms) };
}

/**
 * The person allows the sign-in in `team`: its key will be theirs there, with `role` on every machine, the most the
 * key that allows it has (`roleEverywhere`). Only a sign-in still waiting, and one started on a team's address only
 * in that team. The computer's name, or undefined when it was no such sign-in.
 */
export async function allow(db: Db, token: string, team: string, person: string, role: Role, now: number): Promise<string | undefined> {
  if (!isSecret(token)) return undefined;
  const [row] = await db.sql<{ device_name: string }[]>`
    update cli_logins set allowed_team = ${team}::uuid, allowed_person = ${person}, allowed_role = ${role}, allowed_ms = ${now}
    where approve_hash = ${sha256(token)} and allowed_ms is null and denied_ms is null and taken_ms is null and expires_ms > ${now}
      and (team_id is null or team_id = ${team}::uuid)
    returning device_name`;
  return row?.device_name;
}

/** The person said no: the command line is told so at its next poll. Whether it was a sign-in still waiting. */
export async function deny(db: Db, token: string, now: number): Promise<boolean> {
  if (!isSecret(token)) return false;
  const changed = await db.sql`update cli_logins set denied_ms = ${now}
    where approve_hash = ${sha256(token)} and allowed_ms is null and denied_ms is null and taken_ms is null and expires_ms > ${now} returning 1`;
  return changed.length === 1;
}

export type Polled =
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "approved"; team: string; key: string; keyId: string };

/**
 * The command line's poll. `hostTeam`: the team whose address it polls on, which must be the team the sign-in was
 * allowed in; none on the web app's host. A sign-in allowed is taken here once: its key made for the person who
 * allowed it, in the team they allowed it in, and the sign-in spent in the same transaction.
 */
export async function poll(db: Db, deviceCode: string, hostTeam: string | undefined, now: number): Promise<Polled> {
  if (!isSecret(deviceCode)) return { status: "expired" };
  const hash = sha256(deviceCode);
  // The poll's time moves only when the last one was long enough ago: the one statement both reads and limits.
  const [row] = await db.sql<{ team_id: string | null; allowed_team: string | null; denied: boolean; taken: boolean; expires_ms: string; soon: boolean }[]>`
    with moved as (
      update cli_logins set polled_ms = ${now} where device_hash = ${hash}
        and (polled_ms is null or ${now}::bigint - polled_ms >= ${POLL_FLOOR_MS})
      returning 1)
    select c.team_id, c.allowed_team, c.denied_ms is not null as denied, c.taken_ms is not null as taken, c.expires_ms,
      not exists (select 1 from moved) as soon
    from cli_logins c where c.device_hash = ${hash}`;
  if (!row || row.taken || Number(row.expires_ms) <= now) return { status: "expired" };
  if (hostTeam !== undefined && (row.team_id ?? row.allowed_team ?? hostTeam) !== hostTeam) return { status: "expired" };
  if (row.soon) return { status: "slow_down" };
  if (row.denied) return { status: "denied" };
  const team = row.allowed_team;
  if (team === null) return { status: "pending" };
  return await db.transaction(team, async (tx) => {
    const [taken] = await tx<{ allowed_person: string; device_name: string; allowed_role: Role | null }[]>`
      update cli_logins set taken_ms = ${now}
      where device_hash = ${hash} and allowed_team = ${team}::uuid and taken_ms is null and expires_ms > ${now}
      returning allowed_person, device_name, allowed_role`;
    // A sign-in kept without its role gets no key, as one run out: the person signs in again.
    if (!taken || taken.allowed_role === null) return { status: "expired" } as const;
    // The person must still be in the team: one removed since they allowed it gets nothing.
    const [person] = await tx<{ person_id: string }[]>`select person_id from people where person_id = ${taken.allowed_person} and removed_ms is null`;
    if (!person) return { status: "expired" } as const;
    const name = keyName(taken.device_name);
    // What the key that allowed it had on every machine, which the person's role caps each time the key is checked.
    const { key, info } = await createKey(tx, now, { name, grants: [{ role: taken.allowed_role, machines: "*" }], kind: "human", person: person.person_id });
    const paired = {
      at: isoMs(now),
      type: "key.paired",
      summary: `${name} paired with the workspace`,
      data: { keyId: info.keyId, deviceName: name, personId: person.person_id, inviteId: null },
    };
    await append(tx, { now: () => now }, paired);
    await eventLine(tx, { now: () => now }, paired);
    return { status: "approved", team, key, keyId: info.keyId } as const;
  });
}

/** Drops sign-ins that ran out more than KEPT_MS ago. How many went. */
export async function prune(db: Db, now: number): Promise<number> {
  const gone = await db.sql`delete from cli_logins where expires_ms < ${now - KEPT_MS} returning 1`;
  return gone.length;
}
