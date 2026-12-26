// What the CLI writes to the hub's database itself, beside a running hub (SQLite WAL makes that safe): keys
// (hub/auth), people and invites (hub/people, hub/pair), the events those changes announce (hub/store/event_log) and
// the claims a revoked key releases (hub/work). Ported from those Rust modules as the CLI calls them, row for row.
import type { Database } from "bun:sqlite";
import type { AgentKeyInfo, Grant, KnownHubEventType, Role } from "../shared/contracts.ts";
import { dirname, join } from "node:path";
import { databaseTrouble } from "../hub/backup/trouble.ts";
import { isoMs, sha256 } from "../hub/auth/allows.ts";
import { info, KEY_PREFIX, type KeyRow as StoredKeyRow, shownPrefix } from "../hub/auth/key_rules.ts";
import { base32, ENROLL_CODE_ID_LEN, ENROLL_PREFIX, ENROLL_TTL_MS, NAMELESS, secret } from "../hub/auth/node_rules.ts";
import { cleanName, OWNER_FALLBACK, roleOf } from "../hub/people/roles.ts";
import { trim } from "../hub/store/new_event.ts";
import { HOSTED_ID, hostedIdRefused } from "../hub/hosted_gone/rules.ts";
import { AuditLog } from "../hub/audit/store.ts";
import { HubDb } from "../hub/store/db.ts";
import { isLiveHubHome, refuseLiveHubWrite } from "./common.ts";
import { localWorkspace } from "./login.ts";

export { cleanName, ENROLL_CODE_ID_LEN };
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** The hub home's database, opened beside a running hub. Inside an agent's session the live hub's opens read-only:
 * the CLI only reads it there (common `isLiveHubHome`). */
export function openHub(home: string): HubDb {
  try {
    return isLiveHubHome(home) ? HubDb.openReadonly(home) : HubDb.open(home);
  } catch (error) {
    throw new Error(databaseTrouble(error, join(home, "hub.sqlite")) ?? (error as Error).message);
  }
}

/** What a command that works on this machine's own workspace says where there is none. */
export const noWorkspaceHere = (home: string) => `no workspace in ${home}; run this on the workspace's machine`;

/**
 * {@link openHub} where this machine holds a workspace; throws {@link noWorkspaceHere} where it doesn't. Opening the
 * database makes one, and only `fleetd init` sets a workspace up: a command run on a computer with only the CLI leaves
 * nothing behind, so later commands still say "Run `fleetd login` first."
 */
export function openWorkspace(home: string): HubDb {
  if (!localWorkspace(home)) throw new Error(noWorkspaceHere(home));
  return openHub(home);
}

/** Refuses `what`, a write to the live hub's database, inside an agent's session, with the line naming what works. */
export function writable(db: HubDb, what: string) {
  if (db.path !== undefined) refuseLiveHubWrite(dirname(db.path), what);
}

// ---- keys ----

export type KeyInfo = AgentKeyInfo;
type KeyRow = Omit<StoredKeyRow, "person_removed">;

const KEY_COLUMNS = `k.key_id, k.name, k.kind, k.prefix, k.grants, k.created_ms, k.last_used_ms, k.revoked_ms,
  p.person_id, p.name AS person_name, p.role AS person_role`;
const KEY_FROM = "agent_keys k LEFT JOIN people p ON p.person_id = k.person_id";

/** `grants` as serde writes them: `[{"role":"admin","machines":"*"}]`. */
const grantsJson = (grants: Grant[]) => JSON.stringify(grants.map((g) => ({ role: g.role, machines: g.machines })));

/** A key; a human key belongs to the hub's owner unless `person` names someone. */
export function createKey(
  db: HubDb,
  name: string,
  grants: Grant[],
  kind: "agent" | "human",
  person?: string,
): { info: KeyInfo; key: string } {
  writable(db, "Creating a workspace key");
  const personId = kind === "agent" ? null : (person ?? ensureOwner(db).personId);
  const now = Date.now();
  const key = secret(KEY_PREFIX);
  const keyId = `key_${base32(randomBytes(5))}`;
  db.conn
    .query(
      `INSERT INTO agent_keys (key_id, hash, prefix, name, grants, created_ms, kind, person_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(keyId, sha256(key), shownPrefix(key), name, grantsJson(grants), now, kind, personId);
  return { info: getKey(db, keyId)!, key };
}

export function getKey(db: HubDb, keyId: string): KeyInfo | undefined {
  const row = db.conn.query<KeyRow, [string]>(`SELECT ${KEY_COLUMNS} FROM ${KEY_FROM} WHERE k.key_id = ?`).get(keyId);
  return row ? info(row) : undefined;
}

export function listKeys(db: HubDb): KeyInfo[] {
  return db.conn
    .query<KeyRow, []>(`SELECT ${KEY_COLUMNS} FROM ${KEY_FROM} ORDER BY k.created_ms, k.key_id`)
    .all()
    .map(info);
}

/** Revokes a key. Throws when there is no key. */
export function revokeKey(db: HubDb, keyId: string): void {
  writable(db, "Revoking a workspace key");
  const changed = db.conn
    .query("UPDATE agent_keys SET revoked_ms = COALESCE(revoked_ms, ?) WHERE key_id = ?")
    .run(Date.now(), keyId).changes;
  if (changed === 0) throw new Error(`no agent key ${keyId}; run \`fleetd workspace key list\` to see key ids`);
}

/** Whether `key` is a live key of this hub (hub/auth `verify`, without its last-used write). */
export function keyWorks(db: HubDb, key: string): boolean {
  if (!/^fld_[a-z2-7]{52}$/.test(key)) return false;
  const row = db.conn
    .query<{ revoked_ms: number | null; removed: number | null }, [string]>(
      `SELECT k.revoked_ms, p.removed_ms AS removed FROM agent_keys k LEFT JOIN people p ON p.person_id = k.person_id
       WHERE k.hash = ?`,
    )
    .get(sha256(key));
  return row !== null && row.revoked_ms === null && row.removed === null;
}

// ---- enroll codes ----

/** One-time, valid for 15 minutes; it replaces the machine's open one. With no machine, it enrolls a node under the
 * name it asks for, made unique (hub/auth/nodes.ts), and replaces none. Never one for HOSTED_ID, which no computer takes.
 * `mac`: an owner or admin made it for the agents' Mac (the workspace's machine_join), the one kind a machine joins as
 * that with. */
export function createEnrollToken(db: HubDb, machineId: string | undefined, mac = false): { token: string; expiresAt: string } {
  if (machineId === HOSTED_ID) throw new Error(hostedIdRefused("nothing joins as it."));
  writable(db, "Making an enroll code");
  const now = Date.now();
  const expires = now + ENROLL_TTL_MS;
  const token = secret(ENROLL_PREFIX);
  db.transaction((c) => {
    if (machineId !== undefined) {
      c.query("DELETE FROM enroll_tokens WHERE machine_id = ? AND used_ms IS NULL AND expires_ms > ?").run(machineId, now);
    }
    c.query("INSERT INTO enroll_tokens (hash, machine_id, expires_ms) VALUES (?, ?, ?)").run(
      sha256(token),
      machineId ?? NAMELESS,
      expires,
    );
    if (mac) c.query("UPDATE enroll_tokens SET mac = 1 WHERE hash = ?").run(sha256(token));
  });
  return { token, expiresAt: isoMs(expires) };
}

export type OpenEnrollCode = { id: string; machineId: string; createdAt: string; expiresAt: string };

export function openEnrollTokens(db: HubDb): OpenEnrollCode[] {
  return db.conn
    .query<{ id: string; machine_id: string; expires_ms: number }, [number, number]>(
      `SELECT substr(hash, 1, ?1) AS id, machine_id, expires_ms FROM enroll_tokens
       WHERE used_ms IS NULL AND expires_ms > ?2 ORDER BY expires_ms, hash`,
    )
    .all(ENROLL_CODE_ID_LEN, Date.now())
    .map((r) => ({
      id: r.id,
      machineId: r.machine_id,
      createdAt: isoMs(r.expires_ms - ENROLL_TTL_MS),
      expiresAt: isoMs(r.expires_ms),
    }));
}

/** Takes back the open enroll code `id` names; the machine it was for, or undefined. */
export function revokeEnrollToken(db: HubDb, id: string): string | undefined {
  writable(db, "Revoking an enroll code");
  const row = db.conn
    .query<{ machine_id: string }, [number, string, number]>(
      `DELETE FROM enroll_tokens WHERE substr(hash, 1, ?1) = ?2 AND length(?2) = ?1
       AND used_ms IS NULL AND expires_ms > ?3 RETURNING machine_id`,
    )
    .get(ENROLL_CODE_ID_LEN, id, Date.now());
  return row?.machine_id;
}

// ---- people ----

export type HubRole = "owner" | "admin" | "member";
export type Person = { personId: string; name: string; role: HubRole; createdAt: string; removedAt?: string };

const PEOPLE_COLUMNS = "person_id, name, role, created_ms, removed_ms";
type PersonRow = { person_id: string; name: string; role: string; created_ms: number; removed_ms: number | null };
const person = (r: PersonRow): Person => ({
  personId: r.person_id,
  name: cleanName(r.name) ?? OWNER_FALLBACK,
  role: roleOf(r.role) as HubRole,
  createdAt: isoMs(r.created_ms),
  ...(r.removed_ms === null ? {} : { removedAt: isoMs(r.removed_ms) }),
});

const getOn = (c: Database, id: string) => {
  const row = c.query<PersonRow, [string]>(`SELECT ${PEOPLE_COLUMNS} FROM people WHERE person_id = ?`).get(id);
  return row ? person(row) : undefined;
};

const OWNER = `SELECT ${PEOPLE_COLUMNS} FROM people WHERE role = 'owner' AND removed_ms IS NULL ORDER BY created_ms, rowid LIMIT 1`;

/** The hub's owner, made from the machine's user when the hub has none. */
export function ensureOwner(db: HubDb): Person {
  const now = Date.now();
  const user = ["USER", "LOGNAME", "USERNAME"].map((v) => process.env[v]).find((v) => v && v.trim()) ?? "Owner";
  if (db.readonly) {
    // The live hub from an agent's session: its owner as it is; a hub that has none yet would need a write.
    const owner = db.conn.query<PersonRow, []>(OWNER).get();
    if (owner) return person(owner);
    writable(db, "Making the workspace's owner");
  }
  return db.transaction((c) => {
    let owner = c.query<PersonRow, []>(OWNER).get();
    if (!owner) {
      const id = `p_${base32(randomBytes(5))}`;
      c.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, 'owner', ?)").run(
        id,
        cleanName(user) ?? "Owner",
        now,
      );
      owner = c.query<PersonRow, [string]>(`SELECT ${PEOPLE_COLUMNS} FROM people WHERE person_id = ?`).get(id)!;
    }
    c.query("UPDATE agent_keys SET person_id = ? WHERE kind = 'human' AND person_id IS NULL").run(owner.person_id);
    return person(owner);
  });
}

export const getPerson = (db: HubDb, id: string) => getOn(db.conn, id);

export function listPeople(db: HubDb, includeRemoved: boolean): Person[] {
  return db.conn
    .query<PersonRow, [number]>(
      `SELECT ${PEOPLE_COLUMNS} FROM people WHERE ?1 OR removed_ms IS NULL ORDER BY created_ms, rowid`,
    )
    .all(includeRemoved ? 1 : 0)
    .map(person);
}

export function createPerson(db: HubDb, name: string, role: HubRole): Person {
  writable(db, "Adding a person");
  const now = Date.now();
  const id = `p_${base32(randomBytes(5))}`;
  db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, ?)").run(id, name, role, now);
  return { personId: id, name, role, createdAt: isoMs(now) };
}

export function setPersonRole(db: HubDb, id: string, role: HubRole): Person | undefined {
  writable(db, "Changing a person's role");
  return db.transaction((c) => {
    c.query("UPDATE people SET role = COALESCE(?2, role) WHERE person_id = ?1").run(id, role);
    return getOn(c, id);
  });
}

/** Removes a person: devices revoked, open invites closed; their projects stay. How many devices went. */
export function removePerson(db: HubDb, id: string): [Person, number] | undefined {
  writable(db, "Removing a person");
  const now = Date.now();
  return db.transaction((c) => {
    c.query("UPDATE people SET removed_ms = COALESCE(removed_ms, ?2) WHERE person_id = ?1").run(id, now);
    const revoked = c.query("UPDATE agent_keys SET revoked_ms = ?2 WHERE person_id = ?1 AND revoked_ms IS NULL").run(id, now)
      .changes;
    c.query(
      "UPDATE pair_codes SET revoked_ms = ?2 WHERE person_id = ?1 AND used_ms IS NULL AND revoked_ms IS NULL",
    ).run(id, now);
    const p = getOn(c, id);
    return p ? ([p, revoked] as [Person, number]) : undefined;
  });
}

/** The owners beside `id` who can get in: still on the hub, with a device that still works. */
export function otherOwners(db: HubDb, id: string): number {
  return db.conn
    .query<{ n: number }, [string]>(
      `SELECT COUNT(*) AS n FROM people p
       WHERE p.role = 'owner' AND p.removed_ms IS NULL AND p.person_id != ?1
         AND EXISTS (SELECT 1 FROM agent_keys k WHERE k.person_id = p.person_id AND k.kind = 'human'
                     AND k.revoked_ms IS NULL)`,
    )
    .get(id)!.n;
}

// ---- pairing codes and invites (hub/pair) ----

const CODE_TTL_MS = 15 * 60_000;
const INVITE_TTL_MS = 7 * 24 * 60 * 60_000;
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A fresh code, `XXXX-XXXX`: 40 random bits. */
export function newCode(): string {
  const bits = [...randomBytes(5)].reduce((acc, b) => acc * 256n + BigInt(b), 0n);
  let chars = "";
  for (let i = 7; i >= 0; i--) chars += ALPHABET[Number((bits >> BigInt(i * 5)) & 31n)];
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

const canon = (code: string) => code.replace("-", "");

export type Invite = {
  inviteId: string;
  person: { personId: string; name: string };
  state: "open" | "used" | "revoked" | "expired";
  createdAt: string;
  expiresAt: string;
};

/** One-time, valid for 15 minutes: `name` names the key when the device sends none. */
export function createPairCode(db: HubDb, name: string | undefined, role: Role, personId?: string) {
  writable(db, "Making a pair code");
  const now = Date.now();
  const expires = now + CODE_TTL_MS;
  const code = newCode();
  db.conn
    .query("INSERT INTO pair_codes (hash, name, expires_ms, role, created_ms, person_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(sha256(canon(code)), name ?? null, expires, role, now, personId ?? null);
  return { code, expiresAt: isoMs(expires) };
}

const INVITE_QUERY = `SELECT c.invite_id, c.person_id, p.name, c.created_ms, c.expires_ms, c.used_ms, c.revoked_ms
  FROM pair_codes c LEFT JOIN people p ON p.person_id = c.person_id`;
type InviteRow = {
  invite_id: string;
  person_id: string | null;
  name: string | null;
  created_ms: number | null;
  expires_ms: number;
  used_ms: number | null;
  revoked_ms: number | null;
};
const invite = (r: InviteRow, now: number): Invite => ({
  inviteId: r.invite_id,
  person: { personId: r.person_id ?? "", name: cleanName(r.name ?? "") ?? "someone" },
  state: r.used_ms !== null ? "used" : r.revoked_ms !== null ? "revoked" : r.expires_ms <= now ? "expired" : "open",
  createdAt: isoMs(r.created_ms ?? r.expires_ms - INVITE_TTL_MS),
  expiresAt: isoMs(r.expires_ms),
});

export function createInvite(db: HubDb, personId: string) {
  writable(db, "Making an invite");
  const now = Date.now();
  const expires = now + INVITE_TTL_MS;
  const code = newCode();
  const inviteId = `inv_${base32(randomBytes(5))}`;
  db.conn
    .query(
      `INSERT INTO pair_codes (hash, name, expires_ms, role, created_ms, person_id, invite_id, created_by)
       VALUES (?, NULL, ?, 'admin', ?, ?, ?, NULL)`,
    )
    .run(sha256(canon(code)), expires, now, personId, inviteId);
  return { minted: { code, expiresAt: isoMs(expires) }, inviteId };
}

/** Open invites, newest first. */
export function openInvites(db: HubDb): Invite[] {
  const now = Date.now();
  return db.conn
    .query<InviteRow, [number]>(
      `${INVITE_QUERY} WHERE c.invite_id IS NOT NULL AND (c.used_ms IS NULL AND c.revoked_ms IS NULL AND c.expires_ms > ?1)
       ORDER BY c.created_ms DESC, c.invite_id`,
    )
    .all(now)
    .map((r) => invite(r, now));
}

/** Takes an open invite back: the invite, and whether this call revoked it. */
export function revokeInvite(db: HubDb, id: string): [Invite, boolean] | undefined {
  writable(db, "Revoking an invite");
  const now = Date.now();
  const changed = db.conn
    .query("UPDATE pair_codes SET revoked_ms = ?2 WHERE invite_id = ?1 AND used_ms IS NULL AND revoked_ms IS NULL")
    .run(id, now).changes;
  const row = db.conn.query<InviteRow, [string]>(`${INVITE_QUERY} WHERE c.invite_id = ?`).get(id);
  return row ? [invite(row, now), changed > 0] : undefined;
}

// ---- events ----

/** Appends one event to the hub's log, as hub/store/event_log `append` stores it. */
export function appendEvent(
  db: HubDb,
  event: { type: KnownHubEventType; machineId?: string; projectId?: string; summary: string; data?: unknown },
) {
  writable(db, "Writing to the workspace's event log");
  const now = Date.now();
  db.conn.query("DELETE FROM events WHERE created_ms < ?").run(now - RETENTION_MS);
  db.conn
    .query("INSERT INTO events (created_ms, type, machine_id, data) VALUES (?, ?, ?, ?)")
    .run(now, event.type, event.machineId ?? null, JSON.stringify(trim({ at: isoMs(now), ...event })));
}

/** `people.changed` (hub/people/tools `announce`). */
export function announcePeople(
  db: HubDb,
  change: string,
  who: { personId: string; name: string },
  summary: string,
  inviteId?: string,
) {
  const data = {
    change,
    person: { personId: who.personId, name: who.name },
    ...(inviteId === undefined ? {} : { inviteId }),
  };
  appendEvent(db, { type: "people.changed", summary, data });
  const kind = CLI_AUDIT[change];
  if (kind !== undefined) {
    new AuditLog(db, () => Date.now()).record({ kind, actor: CLI_ACTOR, target: who.name, summary, ...(inviteId === undefined ? {} : { data: { inviteId } }) });
  }
}

/** The people changes `fleetd invite` and `fleetd people` make, as the workspace's audit log names them (hub/audit). */
const CLI_AUDIT: Record<string, string> = {
  invited: "invite.created",
  invite_revoked: "invite.revoked",
  role_changed: "person.role",
  removed: "person.removed",
};
/** Who did it: whoever runs fleetd on the workspace's own machine. */
const CLI_ACTOR = { kind: "workspace", name: "fleetd CLI" } as const;

// ---- work claims (hub/work `release_owner`) ----

const CLAIM_ORDER = [
  "claimId",
  "repoKey",
  "base",
  "projectRef",
  "owner",
  "title",
  "keys",
  "branch",
  "paths",
  "observed",
  "authorEmail",
  "state",
  "end",
  "createdAt",
  "renewedAt",
  "expiresAt",
];

/** Releases the active claims a key holds; their ids. */
export function releaseClaims(db: HubDb, keyId: string, reason: string): string[] {
  writable(db, "Releasing a key's claims");
  const now = Date.now();
  const released = db.transaction((c) => {
    const rows = c
      .query<{ data: string }, [string]>(
        "SELECT data FROM work_claims WHERE state = 'active' AND owner_key = ? ORDER BY n",
      )
      .all(keyId);
    return rows.map(({ data }) => {
      const claim = JSON.parse(data);
      claim.state = "released";
      claim.end = { at: isoMs(now), reason: [...reason].slice(0, 200).join("") };
      const ordered: Record<string, unknown> = {};
      for (const k of CLAIM_ORDER) if (claim[k] !== undefined && claim[k] !== null) ordered[k] = claim[k];
      c.query("UPDATE work_claims SET state = ?, expires_ms = ?, ended_ms = ?, data = ? WHERE n = ?").run(
        "released",
        Date.parse(claim.expiresAt) || 0,
        now,
        JSON.stringify(ordered),
        Number(String(claim.claimId).slice(1)),
      );
      return ordered as any;
    });
  });
  for (const claim of released) {
    const data = {
      claimId: claim.claimId,
      repoKey: claim.repoKey,
      base: claim.base,
      ...(claim.projectRef ? { projectRef: claim.projectRef } : {}),
      ownerKind: claim.owner?.kind,
      state: "released",
      reason: claim.end.reason,
    };
    appendEvent(db, {
      type: "work.ended",
      ...(claim.projectRef ? { machineId: claim.projectRef.machineId, projectId: claim.projectRef.projectId } : {}),
      summary: [...`${claim.claimId} was released: ${claim.title}`].slice(0, 200).join(""),
      data,
    });
  }
  return released.map((c) => c.claimId);
}
