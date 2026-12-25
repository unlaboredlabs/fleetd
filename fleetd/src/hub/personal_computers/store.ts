// Persistence for personal computers (`personal_computers` table): completely separate from `machines` and `node_keys`
// so a personal computer never runs agents, never hosts screens, and never counts as a machine anywhere.
import type { Database } from "bun:sqlite";
import type { PersonalComputer, PersonalComputerActive, PersonalComputerPlatform } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { PC_NAME_MAX_CHARS } from "../../shared/personal_computer.ts";
import { base32 } from "../auth/nodes.ts";
import { isoMs } from "../store/time.ts";

export type PersonalComputerRow = {
  computer_id: string;
  person_id: string;
  name: string;
  platform: string;
  pub_key: string;
  created_ms: number;
  last_seen_ms: number | null;
  revoked_ms: number | null;
};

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

const COLUMNS = "computer_id, person_id, name, platform, pub_key, created_ms, last_seen_ms, revoked_ms";

/** `pc_` + 10 base32 characters (matches `PC_ID_PATTERN`). */
export function newPersonalComputerId(): string {
  // 7 random bytes -> 12 base32 chars, take 10 (50 bits of entropy).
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

function fromRow(row: PersonalComputerRow): StoredPersonalComputer {
  const platform: PersonalComputerPlatform = row.platform === "macos" ? "macos" : "linux";
  return {
    computerId: row.computer_id,
    personId: row.person_id,
    name: row.name,
    platform,
    pubKey: row.pub_key,
    createdAt: isoMs(row.created_ms),
    ...(row.last_seen_ms !== null ? { lastSeenAt: isoMs(row.last_seen_ms) } : {}),
    ...(row.revoked_ms !== null ? { revokedAt: isoMs(row.revoked_ms) } : {}),
  };
}

export function toWireComputer(
  row: StoredPersonalComputer,
  live?: { online: boolean; active?: PersonalComputerActive },
): PersonalComputer {
  return {
    computerId: row.computerId,
    personId: row.personId,
    name: row.name,
    platform: row.platform,
    online: live?.online ?? false,
    createdAt: row.createdAt,
    ...(row.lastSeenAt !== undefined ? { lastSeenAt: row.lastSeenAt } : {}),
    ...(live?.active !== undefined ? { active: live.active } : {}),
  };
}

export function createPersonalComputer(
  db: Database,
  input: { personId: string; name: string; platform: PersonalComputerPlatform; pubKey: string; nowMs: number },
): StoredPersonalComputer {
  const computerId = newPersonalComputerId();
  const name = cleanComputerName(input.name);
  const pubKey = checkEd25519PubKey(input.pubKey);
  db.query(
    `INSERT INTO personal_computers (computer_id, person_id, name, platform, pub_key, created_ms)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(computerId, input.personId, name, input.platform, pubKey, input.nowMs);
  return getPersonalComputer(db, computerId)!;
}

export function getPersonalComputer(db: Database, computerId: string): StoredPersonalComputer | undefined {
  const row = db
    .query<PersonalComputerRow, [string]>(`SELECT ${COLUMNS} FROM personal_computers WHERE computer_id = ?`)
    .get(computerId);
  return row ? fromRow(row) : undefined;
}

export function listEnabledForPerson(db: Database, personId: string): StoredPersonalComputer[] {
  const rows = db
    .query<PersonalComputerRow, [string]>(
      `SELECT ${COLUMNS} FROM personal_computers WHERE person_id = ? AND revoked_ms IS NULL ORDER BY created_ms, rowid`,
    )
    .all(personId);
  return rows.map(fromRow);
}

export function listAllEnabled(db: Database): StoredPersonalComputer[] {
  const rows = db
    .query<PersonalComputerRow, []>(
      `SELECT ${COLUMNS} FROM personal_computers WHERE revoked_ms IS NULL ORDER BY created_ms, rowid`,
    )
    .all();
  return rows.map(fromRow);
}

/** Names of `personId`'s computers whose switch was turned off, the latest first. */
export function listSwitchedOff(db: Database, personId: string): string[] {
  return db
    .query<{ name: string }, [string]>(
      `SELECT name FROM personal_computers WHERE person_id = ? AND revoked_ms IS NOT NULL
       GROUP BY name ORDER BY MAX(revoked_ms) DESC, MAX(rowid) DESC`,
    )
    .all(personId)
    .map((row) => row.name);
}

/**
 * Whether anyone still in the workspace has a personal computer, switched on or off again: leads then have the
 * `personal_computer` tool. It stays once the switch is off, so a call says why it is refused instead of the tool being gone.
 */
export function hasPersonalComputers(db: Database): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM personal_computers c JOIN people p ON p.person_id = c.person_id AND p.removed_ms IS NULL LIMIT 1`,
      )
      .get() !== null
  );
}

export function touchPersonalComputerSeen(db: Database, computerId: string, nowMs: number, name?: string): void {
  if (name !== undefined) {
    db.query("UPDATE personal_computers SET last_seen_ms = ?, name = ? WHERE computer_id = ? AND revoked_ms IS NULL").run(
      nowMs,
      cleanComputerName(name),
      computerId,
    );
  } else {
    db.query("UPDATE personal_computers SET last_seen_ms = ? WHERE computer_id = ? AND revoked_ms IS NULL").run(
      nowMs,
      computerId,
    );
  }
}

/** Revokes one computer (idempotent). Returns true if it was active before this call. */
export function revokePersonalComputer(db: Database, computerId: string, nowMs: number): boolean {
  return (
    db
      .query("UPDATE personal_computers SET revoked_ms = ? WHERE computer_id = ? AND revoked_ms IS NULL")
      .run(nowMs, computerId).changes > 0
  );
}

/** Revokes all enabled personal computers owned by `personId` (called when a person leaves or is removed). */
export function revokeAllForPerson(db: Database, personId: string, nowMs: number): string[] {
  const rows = db
    .query<{ computer_id: string }, [string]>(
      "SELECT computer_id FROM personal_computers WHERE person_id = ? AND revoked_ms IS NULL",
    )
    .all(personId);
  if (rows.length === 0) return [];
  db.query("UPDATE personal_computers SET revoked_ms = ? WHERE person_id = ? AND revoked_ms IS NULL").run(nowMs, personId);
  return rows.map((r) => r.computer_id);
}
