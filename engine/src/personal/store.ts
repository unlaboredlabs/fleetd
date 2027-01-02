// Persistence for personal computers (`personal_computers`, `personal_computer_links`, `personal_computer_runs`):
// completely separate from `machines`, `machine_links`, and `connections` so a personal computer is never placed on,
// counted, limited, updated or checked as one of the workspace's machines.
import { randomUUID } from "node:crypto";
import type { PersonalComputer, PersonalComputerActive, PersonalComputerChangedData, PersonalComputerPlatform } from "fleetd/contracts";
import { base32 } from "fleetd/hub/auth/node_rules";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { PC_NAME_MAX_CHARS, pcDigestLine, type PcActiveWork } from "fleetd/shared/personal_computer";
import { acquireLease, addJob, append, type JobHandler, next, releaseLease, type Tx } from "../area.ts";
import type { Holder } from "../link/rows.ts";
import { forEveryBot } from "../hidden.ts";
import { DEAD_SECONDS } from "../liveness.ts";
import { mayUsePersonalComputer } from "../plugs/frame.ts";

export const PRUNE_JOB = "personal.prune";
export const PERSONAL_COMPUTER_NEEDS_ACCOUNT = "personal_computer_needs_account";
export const PERSONAL_COMPUTER_NEEDS_ACCOUNT_MESSAGE = "Sign in with your own account to let bots use this computer.";
export const PERSONAL_COMPUTER_NEEDS_ACCOUNT_FIX = "Sign in with your own account first.";
const PRUNE_EVERY_SECONDS = 3_600;
const PRUNE_HOLD_SECONDS = 3 * 3_600;

export type StoredPersonalComputer = {
  computerId: string;
  personId: string;
  name: string;
  platform: PersonalComputerPlatform;
  pubKey: string;
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
};

export type LivePersonalComputer = StoredPersonalComputer & {
  online: boolean;
  linkId?: number;
  active?: PersonalComputerActive;
};

type ComputerRow = {
  computer_id: string;
  person_id: string;
  name: string;
  platform: string;
  pub_key: string;
  created_ms: string;
  last_seen_ms: string | null;
  revoked_ms: string | null;
};

type LiveComputerRow = ComputerRow & {
  live: boolean;
  link_id: string | null;
  active: PcActiveWork | null;
};

/** `pc_` + 10 base32 characters (matches `PC_ID_PATTERN`). */
export function newPersonalComputerId(): string {
  return `pc_${base32(crypto.getRandomValues(new Uint8Array(7))).slice(0, 10)}`;
}

export function cleanComputerName(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/gu, " ");
  if (!trimmed) throw new ToolError("invalid", "Give this computer a name.");
  const chars = [...trimmed];
  return chars.length > PC_NAME_MAX_CHARS ? chars.slice(0, PC_NAME_MAX_CHARS).join("") : trimmed;
}

export function checkEd25519PubKey(pubKey: string): string {
  const trimmed = pubKey.trim();
  let bytes: Buffer;
  try {
    bytes = Buffer.from(trimmed, "base64");
  } catch {
    throw new ToolError("invalid", "pubKey must be a base64-encoded 32-byte Ed25519 public key.");
  }
  if (bytes.length !== 32 || bytes.toString("base64") !== trimmed) {
    throw new ToolError("invalid", "pubKey must be a base64-encoded 32-byte Ed25519 public key.");
  }
  return trimmed;
}

function fromRow(row: ComputerRow): StoredPersonalComputer {
  const platform: PersonalComputerPlatform = row.platform === "macos" ? "macos" : "linux";
  return {
    computerId: row.computer_id,
    personId: row.person_id,
    name: row.name,
    platform,
    pubKey: row.pub_key,
    createdAt: isoMs(Number(row.created_ms)),
    ...(row.last_seen_ms !== null ? { lastSeenAt: isoMs(Number(row.last_seen_ms)) } : {}),
    ...(row.revoked_ms !== null ? { revokedAt: isoMs(Number(row.revoked_ms)) } : {}),
  };
}

function fromLiveRow(row: LiveComputerRow): LivePersonalComputer {
  const base = fromRow(row);
  const online = row.live === true && row.revoked_ms === null;
  return {
    ...base,
    online,
    ...(online && row.link_id !== null ? { linkId: Number(row.link_id) } : {}),
    ...(online && row.active !== null ? { active: row.active } : {}),
  };
}

export function toWireComputer(row: LivePersonalComputer): PersonalComputer {
  return {
    computerId: row.computerId,
    personId: row.personId,
    name: row.name,
    platform: row.platform,
    online: row.online,
    createdAt: row.createdAt,
    ...(row.lastSeenAt !== undefined ? { lastSeenAt: row.lastSeenAt } : {}),
    ...(row.active !== undefined ? { active: row.active } : {}),
  };
}

export async function emitPersonalComputerChanged(
  tx: Tx,
  clock: Clock,
  data: PersonalComputerChangedData,
  summary: string,
): Promise<void> {
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "personal_computer.changed",
    summary,
    data,
  });
}

export async function createPersonalComputer(
  tx: Tx,
  clock: Clock,
  input: { personId: string; name: string; platform: PersonalComputerPlatform; pubKey: string },
): Promise<{ computer: LivePersonalComputer; becameFirst: boolean }> {
  const before = await hasPersonalComputers(tx);
  const computerId = newPersonalComputerId();
  const name = cleanComputerName(input.name);
  const pubKey = checkEd25519PubKey(input.pubKey);
  const now = clock.now();
  await tx`insert into personal_computers (computer_id, person_id, name, platform, pub_key, created_ms)
    values (${computerId}, ${input.personId}, ${name}, ${input.platform}, ${pubKey}, ${now})`;
  await emitPersonalComputerChanged(
    tx,
    clock,
    { personId: input.personId, computerId, change: "enabled" },
    `Enabled personal computer ${name}`,
  );
  const stored = (await getPersonalComputerLive(tx, computerId))!;
  return { computer: stored, becameFirst: !before };
}

export async function getPersonalComputer(tx: Tx, computerId: string, lock = false): Promise<StoredPersonalComputer | undefined> {
  const [row] = lock
    ? await tx<ComputerRow[]>`select computer_id, person_id, name, platform, pub_key, created_ms, last_seen_ms, revoked_ms
        from personal_computers where computer_id = ${computerId} for update`
    : await tx<ComputerRow[]>`select computer_id, person_id, name, platform, pub_key, created_ms, last_seen_ms, revoked_ms
        from personal_computers where computer_id = ${computerId}`;
  return row ? fromRow(row) : undefined;
}

export async function getPersonalComputerLive(tx: Tx, computerId: string): Promise<LivePersonalComputer | undefined> {
  const [row] = await tx<LiveComputerRow[]>`
    select c.computer_id, c.person_id, c.name, c.platform, c.pub_key, c.created_ms, c.last_seen_ms, c.revoked_ms,
      l.link_id, l.active,
      (l.connection_id is not null and l.instance_id is not null and exists (
        select 1 from instances i where i.instance_id = l.instance_id and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})
      )) as live
    from personal_computers c
    left join personal_computer_links l on l.team_id = c.team_id and l.computer_id = c.computer_id
    where c.computer_id = ${computerId}`;
  return row ? fromLiveRow(row) : undefined;
}

export async function listEnabledForPerson(tx: Tx, personId: string): Promise<LivePersonalComputer[]> {
  const rows = await tx<LiveComputerRow[]>`
    select c.computer_id, c.person_id, c.name, c.platform, c.pub_key, c.created_ms, c.last_seen_ms, c.revoked_ms,
      l.link_id, l.active,
      (l.connection_id is not null and l.instance_id is not null and exists (
        select 1 from instances i where i.instance_id = l.instance_id and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})
      )) as live
    from personal_computers c
    left join personal_computer_links l on l.team_id = c.team_id and l.computer_id = c.computer_id
    where c.person_id = ${personId} and c.revoked_ms is null
    order by c.created_ms, c.computer_id`;
  return rows.map(fromLiveRow);
}

export async function listAllEnabled(tx: Tx): Promise<LivePersonalComputer[]> {
  const rows = await tx<LiveComputerRow[]>`
    select c.computer_id, c.person_id, c.name, c.platform, c.pub_key, c.created_ms, c.last_seen_ms, c.revoked_ms,
      l.link_id, l.active,
      (l.connection_id is not null and l.instance_id is not null and exists (
        select 1 from instances i where i.instance_id = l.instance_id and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})
      )) as live
    from personal_computers c
    join people p on p.team_id = c.team_id and p.person_id = c.person_id and p.removed_ms is null
    left join personal_computer_links l on l.team_id = c.team_id and l.computer_id = c.computer_id
    where c.revoked_ms is null and ${mayUsePersonalComputer(tx, tx`c.person_id`)}
    order by c.created_ms, c.computer_id`;
  return rows.map(fromLiveRow);
}

/**
 * Whether anyone still here with an account has had a personal computer, on or off. A lead keeps the tool either way,
 * so a call after the switch went off is told so, instead of the tool being gone without a word.
 */
export async function hasPersonalComputers(tx: Tx): Promise<boolean> {
  const [row] = await tx`
    select 1 from personal_computers c
    join people p on p.team_id = c.team_id and p.person_id = c.person_id and p.removed_ms is null
    where ${mayUsePersonalComputer(tx, tx`c.person_id`)}
    limit 1`;
  return Boolean(row);
}

/** The names of `personId`'s computers whose switch was turned off, the latest first. */
export async function listSwitchedOff(tx: Tx, personId: string): Promise<string[]> {
  const rows = await tx<{ name: string }[]>`
    select name from personal_computers where person_id = ${personId} and revoked_ms is not null
    order by revoked_ms desc, computer_id`;
  return rows.map((row) => row.name);
}

export async function pcDigestLineForPerson(tx: Tx, personId?: string): Promise<string | undefined> {
  if (!personId || !(await hasSignedInAccount(tx, personId))) return undefined;
  const computers = await listEnabledForPerson(tx, personId);
  return pcDigestLine(computers);
}

export async function isOwnerActive(tx: Tx, personId: string): Promise<boolean> {
  const [row] = await tx`select 1 from people where person_id = ${personId} and removed_ms is null`;
  return Boolean(row);
}

/**
 * Whether `personId` is an active member who may have a personal computer (src/plugs/frame.ts `mayUsePersonalComputer`):
 * on the cloud, one who signed in with an account of their own.
 * When `keyId` is given, also requires that device key to be active and created at or after the account link so a
 * device paired before the account existed can never turn on personal computer access.
 */
export async function hasSignedInAccount(tx: Tx, personId: string, keyId?: string): Promise<boolean> {
  if (keyId !== undefined) {
    const [row] = await tx`
      select 1 from people p
      join agent_keys k on k.team_id = p.team_id and k.person_id = p.person_id and k.key_id = ${keyId}
      where p.person_id = ${personId} and p.removed_ms is null
        and k.revoked_ms is null and ${mayUsePersonalComputer(tx, personId, tx`k.created_ms`)}`;
    return Boolean(row);
  }
  const [row] = await tx`
    select 1 from people p
    where p.person_id = ${personId} and p.removed_ms is null and ${mayUsePersonalComputer(tx, personId)}`;
  return Boolean(row);
}

export async function holder(tx: Tx, computerId: string): Promise<Holder | undefined> {
  const [row] = await tx<{ instance_id: string; address: string; link_id: string }[]>`
    select l.instance_id::text as instance_id, i.address, l.link_id
    from personal_computer_links l
    join instances i on i.instance_id = l.instance_id
    where l.computer_id = ${computerId}
      and l.connection_id is not null
      and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})`;
  return row ? { instanceId: row.instance_id, address: row.address, linkId: Number(row.link_id) } : undefined;
}

export async function welcomeLink(
  tx: Tx,
  clock: Clock,
  instanceId: string,
  connectionId: string,
  computerId: string,
  name: string,
): Promise<
  | { ok: true; linkId: number; computer: StoredPersonalComputer; replaced?: Holder }
  | { ok: false; reason: "not_found" | "revoked" }
> {
  const existing = await getPersonalComputer(tx, computerId, true);
  if (!existing) return { ok: false, reason: "not_found" };
  if (existing.revokedAt !== undefined || !(await hasSignedInAccount(tx, existing.personId))) {
    return { ok: false, reason: "revoked" };
  }
  const replaced = await holder(tx, computerId);
  const linkId = await next(tx, "pc_links");
  const now = clock.now();
  const cleanName = cleanComputerName(name);
  await tx`update personal_computers set last_seen_ms = ${now}, name = ${cleanName} where computer_id = ${computerId}`;
  await tx`insert into personal_computer_links (computer_id, link_id, connection_id, instance_id, active, connected_ms, seen_ms)
    values (${computerId}, ${linkId}, ${connectionId}::uuid, ${instanceId}::uuid, null, ${now}, ${now})
    on conflict (team_id, computer_id) do update
      set link_id = excluded.link_id,
          connection_id = excluded.connection_id,
          instance_id = excluded.instance_id,
          active = null,
          connected_ms = excluded.connected_ms,
          seen_ms = excluded.seen_ms`;
  await emitPersonalComputerChanged(
    tx,
    clock,
    { personId: existing.personId, computerId, change: "online" },
    `${cleanName} came online`,
  );
  return { ok: true, linkId, computer: { ...existing, name: cleanName, lastSeenAt: isoMs(now) }, replaced };
}

export async function heartbeatLink(tx: Tx, clock: Clock, computerId: string, linkId: number): Promise<"ok" | "revoked"> {
  const existing = await getPersonalComputer(tx, computerId);
  if (!existing || existing.revokedAt !== undefined || !(await hasSignedInAccount(tx, existing.personId))) {
    return "revoked";
  }
  const now = clock.now();
  await tx`update personal_computers set last_seen_ms = ${now} where computer_id = ${computerId} and revoked_ms is null`;
  await tx`update personal_computer_links set seen_ms = ${now} where computer_id = ${computerId} and link_id = ${linkId}`;
  return "ok";
}

export async function updateLinkActive(
  tx: Tx,
  clock: Clock,
  computerId: string,
  linkId: number,
  active: PcActiveWork | null,
): Promise<void> {
  const existing = await getPersonalComputer(tx, computerId);
  if (!existing || existing.revokedAt !== undefined) return;
  const now = clock.now();
  const updated = await tx`
    update personal_computer_links set active = ${active}::jsonb, seen_ms = ${now}
    where computer_id = ${computerId} and link_id = ${linkId}
    returning 1`;
  if (updated.length === 0) return;
  await emitPersonalComputerChanged(
    tx,
    clock,
    { personId: existing.personId, computerId, change: active ? "busy" : "idle" },
    active ? `${existing.name} is busy` : `${existing.name} is idle`,
  );
}

export async function unlink(tx: Tx, clock: Clock, computerId: string, connectionId: string, lastFrameMs: number): Promise<void> {
  const updated = await tx`
    update personal_computer_links
    set connection_id = null, instance_id = null, active = null, seen_ms = ${lastFrameMs}
    where computer_id = ${computerId} and connection_id = ${connectionId}::uuid
    returning 1`;
  if (updated.length === 0) return;
  const existing = await getPersonalComputer(tx, computerId);
  if (existing && existing.revokedAt === undefined) {
    await emitPersonalComputerChanged(
      tx,
      clock,
      { personId: existing.personId, computerId, change: "offline" },
      `${existing.name} went offline`,
    );
  }
}

export async function revokePersonalComputer(
  tx: Tx,
  clock: Clock,
  computerId: string,
): Promise<{
  revoked: boolean;
  personId?: string;
  name?: string;
  holder?: Holder;
}> {
  const existing = await getPersonalComputer(tx, computerId, true);
  if (!existing) return { revoked: false };
  const currentHolder = await holder(tx, computerId);
  const now = clock.now();
  const changed = await tx`
    update personal_computers set revoked_ms = ${now}, pub_key = ''
    where computer_id = ${computerId} and revoked_ms is null
    returning 1`;
  await tx`update personal_computer_links set connection_id = null, instance_id = null, active = null where computer_id = ${computerId}`;
  await forEveryBot(tx, "a computer that is disabled stops for every bot", () =>
    tx`update personal_computer_runs set stopped = true, stopped_by_person = true, result = null where computer_id = ${computerId}`.execute());
  const revoked = changed.length > 0;
  if (revoked) {
    await emitPersonalComputerChanged(
      tx,
      clock,
      { personId: existing.personId, computerId, change: "disabled" },
      `Disabled personal computer ${existing.name}`,
    );
  }
  return { revoked, personId: existing.personId, name: existing.name, holder: currentHolder };
}

/** Called inside `removePerson`'s transaction (src/people/forget.ts): revokes all personal computers and forgets their keys. */
export async function forgetPerson(tx: Tx, personId: string, now: number): Promise<void> {
  const rows = await tx<{ computer_id: string }[]>`
    update personal_computers set revoked_ms = ${now}, pub_key = ''
    where person_id = ${personId} and revoked_ms is null
    returning computer_id`;
  await tx`update personal_computer_runs set stopped = true, stopped_by_person = true, result = null where person_id = ${personId}`;
  if (rows.length === 0) return;
  const ids = rows.map((r) => r.computer_id);
  await tx`update personal_computer_links set connection_id = null, instance_id = null, active = null where computer_id = any(${tx.array(ids, "text")})`;
}

/** Starts the team's prune chain for expired personal computer command results unless one runs. */
export async function keepPruned(tx: Tx): Promise<void> {
  const chain = randomUUID();
  if (await acquireLease(tx, PRUNE_JOB, chain, PRUNE_HOLD_SECONDS)) {
    await addJob(tx, PRUNE_JOB, { chain }, PRUNE_EVERY_SECONDS);
  }
}

export const prune: JobHandler = async ({ tx, clock }, job) => {
  const { chain } = job.data as { chain: string };
  if (!(await acquireLease(tx, PRUNE_JOB, chain, PRUNE_HOLD_SECONDS))) return;
  const now = clock.now();
  await tx`delete from personal_computer_runs where expires_ms <= ${now}`;
  const [left] = await tx<{ n: string }[]>`select count(*) as n from personal_computer_runs`;
  if (Number(left?.n ?? 0) > 0) await addJob(tx, PRUNE_JOB, { chain }, PRUNE_EVERY_SECONDS);
  else await releaseLease(tx, PRUNE_JOB, chain);
};
