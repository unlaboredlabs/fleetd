// A team's keys (the hub's hub/auth/index.ts and keys.ts): `fld_` and 52 base32 characters,
// stored as their SHA-256, of three kinds. An agent key belongs to no one; a human key is a person's device, never
// holding more than their role allows; a machine's key is the machine link's (src/link), in its own table.
//
// What the hub keeps in memory, and what it is here:
// - The listeners an open app connection registers to check its key again when one is revoked. Here a revocation
//   is a row and an event in one transaction: the event's NOTIFY wakes every instance, which checks the keys of
//   its own sockets of that team and closes the ones refused.
// - A key's last-used time, written at most once a minute: as a row, either in its own short verify transaction
//   (`verifyIn`) or as a separate short write (`touchKey`) outside a call's transaction.
//
// Their rules and words are the hub's (fleetd/hub/auth/key_rules, node_rules and allows), imported; the files that
// hold its SQLite aren't.
import { randomBytes } from "node:crypto";
import type { AgentKeyInfo, AppBuild, Grant, PersonId } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { allows, sha256, stripBearer } from "fleetd/hub/auth/allows";
import { info as keyInfo, KEY_PREFIX, keyRefusal, LAST_USED_EVERY_MS, shownPrefix } from "fleetd/hub/auth/key_rules";
import { base32 } from "fleetd/hub/auth/node_rules";
import { ToolError } from "fleetd/shared/errors";
import type { Db, Tx } from "../area.ts";

export { base32, KEY_PREFIX, LAST_USED_EVERY_MS, sha256, stripBearer };

/** `fld_` and 52 characters: 32 random bytes. */
export const newKey = () => `${KEY_PREFIX}${base32(randomBytes(32))}`;
/** `<prefix>_` and 8 characters, as the hub names keys, people and invites. */
export const newId = (prefix: string) => `${prefix}_${base32(randomBytes(5))}`;

type KeyRow = {
  key_id: string;
  name: string;
  kind: string;
  prefix: string;
  grants: string;
  created_ms: string;
  last_used_ms: string | null;
  revoked_ms: string | null;
  person_id: string | null;
  person_name: string | null;
  person_role: string | null;
  person_removed: boolean | null;
};

const ms = (text: string | null) => (text === null ? null : Number(text));

/** The key as the hub applies it (`info`), from its row here: the times are numbers there. */
const info = (row: KeyRow): AgentKeyInfo =>
  keyInfo({ ...row, created_ms: Number(row.created_ms), last_used_ms: ms(row.last_used_ms), revoked_ms: ms(row.revoked_ms), person_removed: row.person_removed ? 1 : 0 });

const select = (tx: Tx) => tx`
  select k.key_id, k.name, k.kind, k.prefix, k.grants, k.created_ms, k.last_used_ms, k.revoked_ms,
    p.person_id, p.name as person_name, p.role as person_role, p.removed_ms is not null as person_removed
  from agent_keys k left join people p on p.team_id = k.team_id and p.person_id = k.person_id`;

/**
 * The key with this hash in the transaction's team, as one statement: its row, and its last-used time moved when it
 * is a minute old and the key isn't refused. With `Db.one`, BEGIN and COMMIT included, one round trip.
 */
const keyRow = (tx: Tx, hash: string, now: number) => tx<(KeyRow & { touched: boolean })[]>`
  with found as (${select(tx)} where k.hash = ${hash}),
  touched as (
    update agent_keys set last_used_ms = ${now}
    where key_id = (select key_id from found where revoked_ms is null and not coalesce(person_removed, false)
      and (last_used_ms is null or ${now}::bigint - last_used_ms >= ${LAST_USED_EVERY_MS}))
    returning key_id)
  select found.key_id, found.name, found.kind, found.prefix, found.grants, found.created_ms, found.last_used_ms, found.revoked_ms,
    found.person_id, found.person_name, found.person_role, found.person_removed, exists (select 1 from touched) as touched from found`;

/** Pure read-only key lookup (no last_used_ms UPDATE CTE): used when last_used_ms was already touched within LAST_USED_EVERY_MS. */
const keyRowReadOnly = (tx: Tx, hash: string) => tx<(KeyRow & { touched?: boolean })[]>`
  ${select(tx)} where k.hash = ${hash}`;

/** The key the row is, or the hub's refusal: unknown (another team's key doesn't exist here), revoked, or its person removed. */
function keyOf([row]: (KeyRow & { touched?: boolean })[], now: number): AgentKeyInfo {
  const refusal = keyRefusal(row);
  if (refusal || !row) throw refusal;
  if (row.touched) row.last_used_ms = String(now);
  return info(row);
}

/** The key with this hash in the transaction's team, or the hub's refusal (`keyOf`). Its last-used time moves when it is a minute old and `touch` is true. */
export async function verify(tx: Tx, hash: string, now: number, touch = true): Promise<AgentKeyInfo> {
  const q = touch ? keyRow(tx, hash, now) : keyRowReadOnly(tx, hash);
  // Start sending on the wire immediately so callers pipelining verify ahead of a savepoint preserve FIFO wire order.
  if (typeof (q as { execute?: () => unknown }).execute === "function") q.execute();
  return keyOf(await q, now);
}

/** `verify` in a transaction of its own, one round trip. */
export async function verifyIn(db: Db, team: string, hash: string, now: number, touch = true): Promise<AgentKeyInfo> {
  return keyOf(await db.one(team, (tx) => (touch ? keyRow(tx, hash, now) : keyRowReadOnly(tx, hash))), now);
}

/** Moves a key's last-used time in its own short transaction, only when it is at least `LAST_USED_EVERY_MS` old. */
export async function touchKey(db: Db, team: string, keyId: string, now: number): Promise<void> {
  await db.one(
    team,
    (tx) => tx`update agent_keys set last_used_ms = ${now}
      where key_id = ${keyId} and revoked_ms is null
        and (last_used_ms is null or ${now}::bigint - last_used_ms >= ${LAST_USED_EVERY_MS})`,
  );
}

const unlessRefused = (error: unknown) => {
  if (error instanceof ToolError) return undefined;
  throw error;
};

/** The key behind a bearer secret, as `verify` checks it; undefined for any key it refuses. */
export async function callerOf(tx: Tx, secret: string, now: number): Promise<AgentKeyInfo | undefined> {
  return await verify(tx, sha256(stripBearer(secret)), now).catch(unlessRefused);
}

/** `callerOf` in a transaction of its own, one round trip. */
export async function callerIn(db: Db, team: string, secret: string, now: number): Promise<AgentKeyInfo | undefined> {
  return await verifyIn(db, team, sha256(stripBearer(secret)), now).catch(unlessRefused);
}

/** `key` is shown once and never stored. */
export type CreatedKey = { key: string; info: AgentKeyInfo };

/**
 * A new key: a human key is `person`'s device, an agent key belongs to no one. `key` is its secret when the caller
 * made it (a web app's key, derived from its session's secret); else a fresh one.
 */
export async function createKey(tx: Tx, now: number, spec: { name: string; grants: Grant[]; kind: "agent" | "human"; person?: PersonId; key?: string }): Promise<CreatedKey> {
  const key = spec.key ?? newKey();
  const keyId = newId("key");
  const prefix = shownPrefix(key);
  const person = spec.kind === "human" ? (spec.person ?? null) : null;
  await tx`insert into agent_keys (key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${keyId}, ${sha256(key)}, ${prefix}, ${spec.name}, ${JSON.stringify(spec.grants)}, ${now}, ${spec.kind}, ${person})`;
  return { key, info: (await getKey(tx, keyId)) as AgentKeyInfo };
}

/** Every key, oldest first. */
export async function listKeys(tx: Tx): Promise<AgentKeyInfo[]> {
  return (await tx<KeyRow[]>`${select(tx)} order by k.created_ms, k.key_id`).map(info);
}

/** Active human devices with their latest reported app build in one query, oldest first. */
export async function listActiveHumanDevicesWithApps(tx: Tx): Promise<AgentKeyInfo[]> {
  const rows = await tx<(KeyRow & { app: string | null; app_reported_ms: string | null })[]>`
    select k.key_id, k.name, k.kind, k.prefix, k.grants, k.created_ms, k.last_used_ms, k.revoked_ms,
      p.person_id, p.name as person_name, p.role as person_role, p.removed_ms is not null as person_removed,
      b.app, b.reported_ms as app_reported_ms
    from agent_keys k
    left join people p on p.team_id = k.team_id and p.person_id = k.person_id
    left join app_builds b on b.team_id = k.team_id and b.key_id = k.key_id
    where k.kind = 'human' and k.revoked_ms is null
    order by k.created_ms, k.key_id`;
  return rows.map((row) => {
    const d = info(row);
    if (row.app !== null && row.app_reported_ms !== null) {
      try {
        return { ...d, app: { ...(JSON.parse(row.app) as AppBuild), reportedAt: isoMs(Number(row.app_reported_ms)) } };
      } catch {
        // A row this service can't read is no app to show.
      }
    }
    return d;
  });
}

/** One key by its id, revoked or not. */
export async function getKey(tx: Tx, keyId: string): Promise<AgentKeyInfo | undefined> {
  const [row] = await tx<KeyRow[]>`${select(tx)} where k.key_id = ${keyId}`;
  return row && info(row);
}

/**
 * Idempotent: revoking a revoked key keeps its first `revokedAt`. False for an unknown key. The caller appends the
 * event that tells the instances.
 */
export async function revokeKey(tx: Tx, keyId: string, now: number): Promise<boolean> {
  const changed = await tx`update agent_keys set revoked_ms = coalesce(revoked_ms, ${now}) where key_id = ${keyId} returning 1`;
  return changed.length > 0;
}

/**
 * Whether every person of the team who reads machine `from` also reads machine `to` (the hub's `peopleSee`): each live
 * person key (a human key, not revoked, its person not removed) whose grants read `from` must read `to` too. What one
 * bot's agents may read of another's (src/artifacts/across.ts). The same machine always passes.
 */
export async function peopleSee(tx: Tx, from: string, to: string): Promise<boolean> {
  if (from === to) return true;
  const rows = await tx<{ grants: string }[]>`
    select k.grants from agent_keys k left join people p on p.team_id = k.team_id and p.person_id = k.person_id
    where k.kind = 'human' and k.revoked_ms is null and p.removed_ms is null`;
  const reads = (grants: Grant[], machine: string) => grants.some((g) => g.machines === "*" || g.machines.includes(machine as never));
  return rows.every((row) => {
    const grants = (typeof row.grants === "string" ? JSON.parse(row.grants) : row.grants) as Grant[];
    return !reads(grants, from) || reads(grants, to);
  });
}

export async function peopleCanRun(tx: Tx, from: string, to: string): Promise<boolean> {
  if (from === to) return true;
  const rows = await tx<KeyRow[]>`${select(tx)} where k.kind = 'human' and k.revoked_ms is null and p.removed_ms is null`;
  return rows.every((row) => {
    const key = info(row);
    if (allows(key, "operate", from)) return allows(key, "operate", to);
    return !allows(key, "read", from) || allows(key, "read", to);
  });
}

/** Active people on this team who have at least one live human key that can read `machineId`. */
export async function peopleWhoCanSeeMachine(tx: Tx, machineId: string): Promise<Set<PersonId>> {
  const rows = await tx<KeyRow[]>`${select(tx)} where k.kind = 'human' and k.revoked_ms is null and p.removed_ms is null and p.person_id is not null`;
  const allowed = new Set<PersonId>();
  for (const row of rows) {
    if (row.person_id === null) continue;
    if (allows(info(row), "read", machineId)) allowed.add(row.person_id);
  }
  return allowed;
}

/** Whether `personId` is an active person on this team with a live human key that can read `machineId`. */
export async function personCanSeeMachine(tx: Tx, personId: PersonId, machineId: string): Promise<boolean> {
  const rows = await tx<KeyRow[]>`${select(tx)} where k.kind = 'human' and k.revoked_ms is null and p.removed_ms is null and p.person_id = ${personId}`;
  return rows.some((row) => allows(info(row), "read", machineId));
}
