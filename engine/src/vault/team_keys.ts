// A team's own keys, and the one place in the service that holds key material.
//
// The hub keeps one root key in a file or the keyring and its box key in node-box-key.pem, and holds both in memory.
// Here each team has three keys as rows of vault_team_keys, each wrapped by the master key (./master_key.ts) and
// bound to the team, its purpose and its id: `vault` seals the team's vault items, `seal` what other areas keep at
// rest, `box` is the X25519 secret the apps seal to (what the hub's `hubBoxKey` and `boxPubKey` show). A key is made
// the first time it is needed and unwrapped inside the caller's transaction: `seal` keys are reused within that
// transaction alone (never cached past it), so any instance serves any call and a deleted team's keys are gone with
// its rows.
//
// Other areas import `seal`, `open`, `boxPublicKey`, `openBox` and `sealTo` and keep the bytes in their own tables.
// No key, wrapped key or opened value is logged or put in an error here, and none may be by a caller.
import { gcmOpen, gcmSeal, newKey } from "fleetd/hub/vault/crypto";
import { ToolError } from "fleetd/shared/errors";
import { openSealed, publicKeyOf, seal as sealBox } from "fleetd/shared/sealed_box_core";
import type { Service, Tx } from "../area.ts";
import { SUPPORT_EMAIL } from "../support.ts";

/** Where a key is used: a team's transaction (the team is the transaction's) and the instance. Any `Call` or `Run` fits. */
export type At = { readonly tx: Tx; readonly service: Service };

type Purpose = "vault" | "seal" | "box";
type Row = { purpose: Purpose; key_id: string; wrapped: Uint8Array; master_key_id: string; team: string };
export type TeamKey = { id: string; key: Uint8Array; team: string };

// What each is bound to starts with what the service seals as (./master_key.ts `sealedAs`), read from its master key.
const wrapAad = ({ config }: Service, team: string, purpose: string, keyId: string) => Buffer.from(`${config.masterKey.sealedAs}/team-key/1|${team}|${purpose}|${keyId}`);
const sealAad = ({ config }: Service, team: string) => Buffer.from(`${config.masterKey.sealedAs}/seal/1|${team}`);

const unusable = () =>
  new ToolError("failed", "The vault key can't be used: this server can't open it.", `Try again in a few minutes; if it stays, write to ${SUPPORT_EMAIL}.`, "vault_key_bad");

function unwrap({ service }: At, row: Row): Uint8Array {
  const { masterKey, masterKeyOld } = service.config;
  const by = [masterKey, masterKeyOld].find((k) => k?.id === row.master_key_id);
  const key = by?.unwrap(new Uint8Array(row.wrapped), wrapAad(service, row.team, row.purpose, row.key_id));
  if (!key) {
    console.error(`vault: the ${row.purpose} key of team ${row.team} doesn't open with a master key this instance was given`);
    throw unusable();
  }
  return key;
}

type Lock = "none" | "share" | "update";
const COLUMNS = "purpose, key_id, wrapped, master_key_id, team_id::text as team";
const rowsOf = (tx: Tx, purpose: Purpose, lock: Lock) =>
  tx.unsafe<Row[]>(`select ${COLUMNS} from vault_team_keys where purpose = $1${lock === "none" ? "" : ` for ${lock}`}`, [purpose]);

/** Unwrapped `seal` key reused within a single transaction only; collected when the transaction ends. */
const sealKeys = new WeakMap<Tx, Promise<TeamKey | undefined>>();

async function loadTeamKey(at: At, purpose: Purpose, make: boolean, lock: Lock): Promise<TeamKey | undefined> {
  const { tx, service } = at;
  let [row] = await rowsOf(tx, purpose, lock);
  if (!row) {
    if (!make) return undefined;
    const [{ team }] = (await tx<{ team: string }[]>`select current_setting('fleetd.team')::uuid::text as team`) as [{ team: string }];
    const master = service.config.masterKey;
    // Two instances making a team's first key at once: one row wins, and both read that one.
    await tx`insert into vault_team_keys (purpose, key_id, wrapped, master_key_id, created_ms)
      values (${purpose}, 'k1', ${Buffer.from(master.wrap(newKey(), wrapAad(service, team, purpose, "k1")))}, ${master.id}, ${service.clock.now()})
      on conflict (team_id, purpose) do nothing`;
    [row] = await rowsOf(tx, purpose, lock);
    if (!row) throw new Error("a team's key was removed while it was made");
  }
  return { id: row.key_id, key: unwrap(at, row), team: row.team };
}

/**
 * The team's key for `purpose`; undefined when it has none and `make` is false. A `share` lock holds the row until
 * the transaction ends, so a rotation (`rotateVaultKey`, which takes it for `update`) waits for whoever seals under
 * the key it replaces.
 */
async function teamKey(at: At, purpose: Purpose, make: boolean, lock: Lock = "none"): Promise<TeamKey | undefined> {
  if (purpose !== "seal" || lock !== "none") return loadTeamKey(at, purpose, make, lock);
  const { tx } = at;
  const cached = sealKeys.get(tx);
  if (cached) {
    if (!make) return cached;
    const found = await cached;
    if (found) return found;
  }
  const pending = loadTeamKey(at, purpose, make, lock).catch((error: unknown) => {
    if (sealKeys.get(tx) === pending) sealKeys.delete(tx);
    throw error;
  });
  sealKeys.set(tx, pending);
  return pending;
}

/** Sealed for the team of `at.tx` to keep at rest, in a bytea column of the caller's own table. */
export async function seal(at: At, plain: Uint8Array): Promise<Uint8Array> {
  const key = (await teamKey(at, "seal", true)) as TeamKey;
  return gcmSeal(key.key, plain, sealAad(at.service, key.team));
}

/** What `seal` made; undefined when it isn't this team's: another team's bytes, damage, or the team's keys dropped. */
export async function open(at: At, sealed: Uint8Array): Promise<Uint8Array | undefined> {
  const key = await teamKey(at, "seal", false);
  return (key && gcmOpen(key.key, sealed, sealAad(at.service, key.team))) ?? undefined;
}

/** The team's box public key in standard base64: what an app seals a value to. */
export async function boxPublicKey(at: At): Promise<string> {
  const key = (await teamKey(at, "box", true)) as TeamKey;
  return Buffer.from(publicKeyOf(key.key)).toString("base64");
}

/** A libsodium sealed box an app made to `boxPublicKey`; undefined when it isn't one. */
export async function openBox(at: At, sealed: Uint8Array): Promise<Uint8Array | undefined> {
  const key = await teamKey(at, "box", false);
  return (key && openSealed(key.key, sealed)) ?? undefined;
}

/** A sealed box to a machine's box key: only that machine's node opens it. No team's key is involved. */
export const sealTo = (publicKey: Uint8Array, plain: Uint8Array): Uint8Array => sealBox(publicKey, plain);

/** The key the team's vault items are sealed under, held shared until the transaction ends. */
export const vaultKey = async (at: At): Promise<TeamKey> => (await teamKey(at, "vault", true, "share")) as TeamKey;

// What an area keeps locked with the vault's items is bound to the team and to what it is (`what`), never to a row.
const withVaultAad = ({ config }: Service, team: string, what: string) => Buffer.from(`${config.masterKey.sealedAs}/with-vault/1|${team}|${what}`);

/**
 * Whether `error` is a master key saying it can't give a team's vault key now. The service's own is a file that is
 * always there; one kept behind a passphrase or in a keyring (a self-hosted workspace's) is shut until it is opened,
 * and what is kept with the vault then waits as its items do.
 */
export const vaultShut = (error: unknown): boolean =>
  error instanceof ToolError && (error.reason === "vault_locked" || error.reason === "vault_key_missing" || error.reason === "vault_key_bad");

/** `plain` sealed under a vault key of the team: `sealWithVault` with the key at hand, as within `rotateVaultKey`'s `rewrap`. */
export const sealUnderVault = (service: Service, what: string, key: TeamKey, plain: Uint8Array): Uint8Array => gcmSeal(key.key, plain, withVaultAad(service, key.team, what));

/** What `sealUnderVault` made with `key`; undefined when it isn't: sealed another way, another team's, or damage. */
export const openUnderVault = (service: Service, what: string, key: TeamKey, sealed: Uint8Array): Uint8Array | undefined =>
  gcmOpen(key.key, sealed, withVaultAad(service, key.team, what)) ?? undefined;

/**
 * Sealed under the team's vault key, for what an area keeps locked with the vault's items (`what` names it), in a
 * bytea column of the caller's own table. Throws what the master key throws while it is shut (`vaultShut`). A caller
 * that also locks rows of its own asks for this first: a rotation takes the vault key, then those rows.
 */
export const sealWithVault = async (at: At, what: string, plain: Uint8Array): Promise<Uint8Array> => sealUnderVault(at.service, what, await vaultKey(at), plain);

/** What `sealWithVault` made; undefined when it isn't, or the team has no vault key. */
export async function openWithVault(at: At, what: string, sealed: Uint8Array): Promise<Uint8Array | undefined> {
  const key = await teamKey(at, "vault", false, "share");
  return key && openUnderVault(at.service, what, key, sealed);
}

/**
 * Replaces the team's vault key (`vault_rotate`): `rewrap` is handed the old and the new one to put every item under
 * the new, in this transaction; the old key is gone when it commits. Whoever seals an item meanwhile waits, then
 * reads the new key.
 */
export async function rotateVaultKey(at: At, rewrap: (from: TeamKey, to: TeamKey) => Promise<void>): Promise<TeamKey> {
  const { tx, service } = at;
  const from = (await teamKey(at, "vault", true, "update")) as TeamKey;
  const to = { id: `k${Number(/^k(\d+)$/.exec(from.id)?.[1] ?? 0) + 1}`, key: newKey(), team: from.team };
  await rewrap(from, to);
  const master = service.config.masterKey;
  await tx`update vault_team_keys set key_id = ${to.id}, wrapped = ${Buffer.from(master.wrap(to.key, wrapAad(service, to.team, "vault", to.id)))}, master_key_id = ${master.id}, created_ms = ${service.clock.now()}
    where purpose = 'vault'`;
  return to;
}

/**
 * A team's deletion: its keys go, and with them every vault item and everything any area sealed for it, in the
 * tables and in any copy of them. Deleting the team's row does the same (the table cascades from teams).
 */
export async function dropTeamKeys(tx: Tx): Promise<void> {
  sealKeys.delete(tx);
  await tx`delete from vault_team_keys`;
}

/**
 * A master key rotation, for the team of `at.tx`: each of its keys still wrapped by the master key before
 * (MASTER_KEY_OLD_FILE) is wrapped again by the one of now. Only the wrapping changes: no item and nothing an area
 * sealed is touched. Answers how many it wrapped again, and how many are left under a key this instance wasn't given.
 */
export async function rewrapTeamKeys(at: At): Promise<{ rewrapped: number; left: number }> {
  const { tx, service } = at;
  const { masterKey, masterKeyOld } = service.config;
  const rows = await tx.unsafe<Row[]>(`select ${COLUMNS} from vault_team_keys where master_key_id <> $1 for update`, [masterKey.id]);
  let rewrapped = 0;
  for (const row of rows) {
    const aad = wrapAad(service, row.team, row.purpose, row.key_id);
    const key = masterKeyOld?.id === row.master_key_id ? masterKeyOld.unwrap(new Uint8Array(row.wrapped), aad) : null;
    if (!key) continue;
    await tx`update vault_team_keys set wrapped = ${Buffer.from(masterKey.wrap(key, aad))}, master_key_id = ${masterKey.id} where purpose = ${row.purpose}`;
    rewrapped++;
  }
  sealKeys.delete(tx);
  return { rewrapped, left: rows.length - rewrapped };
}

/** `rewrapTeamKeys` for every team, one transaction each. */
export async function rewrapAllTeams(service: Service): Promise<{ rewrapped: number; left: number }> {
  const total = { rewrapped: 0, left: 0 };
  for (const { team } of await service.db.sql<{ team: string }[]>`select team_id::text as team from teams`) {
    const done = await service.db.transaction(team, (tx) => rewrapTeamKeys({ tx, service }));
    total.rewrapped += done.rewrapped;
    total.left += done.left;
  }
  return total;
}

/** How long the start's walk of the teams' keys may take (two beats): past it the instance starts, and says the walk wasn't ended. */
export const OPENS_WITHIN_MS = 10_000;

/**
 * An instance checks at start that it can open the kept keys (the area's `check`, ./area.ts): when teams have keys and none of them
 * is under a master key it was given, it doesn't start. One key that is, is enough: during a rotation some are under
 * the key before, and an instance given only one of the two still opens its share. Each team's rows are read in a
 * transaction of its own, as their row security has it, oldest team first and no further than the first that fits.
 * A walk that isn't over in `withinMs` holds no start back: it is logged, and the instance starts.
 */
export async function opensKeptKeys(service: Service, withinMs = OPENS_WITHIN_MS): Promise<void> {
  const { masterKey, masterKeyOld } = service.config;
  const given = [masterKey.id, masterKeyOld?.id];
  const until = performance.now() + withinMs;
  const teams = await service.db.sql<{ team: string }[]>`select team_id::text as team from teams order by created_at`;
  let kept = false;
  for (const [read, { team }] of teams.entries()) {
    if (performance.now() >= until) {
      console.warn(`vault: at start, ${read} of ${teams.length} teams' keys were read in ${withinMs / 1000} s and none is under a master key this instance was given: starting without having read the rest`);
      return;
    }
    const under = await service.db.one(team, (tx) => tx<{ by: string }[]>`select distinct master_key_id as by from vault_team_keys`);
    if (under.some((row) => given.includes(row.by))) return;
    kept ||= under.length > 0;
  }
  if (kept)
    throw new Error(
      "none of the kept team keys is under a master key this instance was given (MASTER_KEY_FILE, and MASTER_KEY_OLD_FILE during a rotation). Not starting: nothing kept sealed would open here, and the next keys would be made under another master key",
    );
}

/**
 * Service-wide secrets, belonging to no team: wrapped by the master key itself and bound to `bound`, kept by the caller
 * with the id of the master key that wrapped them.
 */
const ownAad = ({ config }: Service, bound: string) => Buffer.from(`${config.masterKey.sealedAs}/own-secret/1|${bound}`);
export type OwnSealed = { wrapped: Uint8Array; by: string };

export function sealOwn(service: Service, bound: string, plain: Uint8Array): OwnSealed {
  const master = service.config.masterKey;
  return { wrapped: master.wrap(plain, ownAad(service, bound)), by: master.id };
}

/** What `sealOwn` made, by the master key of now or the one before; undefined when this instance has neither. */
export function openOwn(service: Service, bound: string, sealed: OwnSealed): Uint8Array | undefined {
  const { masterKey, masterKeyOld } = service.config;
  const by = [masterKey, masterKeyOld].find((k) => k?.id === sealed.by);
  return by?.unwrap(sealed.wrapped, ownAad(service, bound)) ?? undefined;
}

/** A master key rotation: `sealed` wrapped again by the master key of now; undefined when it is already, or doesn't open. */
export function resealOwn(service: Service, bound: string, sealed: OwnSealed): OwnSealed | undefined {
  if (sealed.by === service.config.masterKey.id) return undefined;
  const plain = openOwn(service, bound, sealed);
  return plain ? sealOwn(service, bound, plain) : undefined;
}
