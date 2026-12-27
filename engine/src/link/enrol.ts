// Enroll codes and node keys (the hub's hub/auth/nodes.ts; its rules and words are fleetd/hub/auth/node_rules,
// imported): a one-time `fle_`
// code from a join line, burned by a node's first hello, which records its ed25519 key. A code that names no
// machine takes the name the node asks for, made unique in the team.
//
// The hub runs each of these in its one database lock, so two hellos never enroll at once. Here every enrollment
// of a team first takes the team's `enrol` counter row, which is held until its transaction ends: two nodes that
// ask for one free name at the same moment, on two instances, settle one after the other. Machine ids are unique
// in a team and nowhere else: every statement runs as the team.
import { sha256 } from "fleetd/hub/auth/allows";
import {
  anotherComputer,
  codeRefusal,
  ENROLL_PREFIX,
  ENROLL_TTL_MS,
  enrolledAs,
  NAMELESS,
  SPENT_CODE_KEPT_MS,
  secret,
  suffixed,
  Unauthorized,
} from "fleetd/hub/auth/node_rules";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { next, type Tx } from "../area.ts";
import { machineJoins } from "../plugs/frame.ts";

export { ENROLL_TTL_MS, NAMELESS, SPENT_CODE_KEPT_MS, Unauthorized };

export type EnrollToken = { token: string; expiresMs: number };

/** Why a node's hello is refused when its key isn't the one enrolled. What starts nodes reads these words. */
export const KEY_MISMATCH = "key does not match the key enrolled for";

/**
 * One-time, valid for 15 minutes; replaces the machine's open one. With no machine, it enrolls a node under the
 * name it asks for, made unique (freeId), and replaces none. Codes spent more than a day ago go here too, where
 * the hub prunes them on a timer. `runner`: the service made it for itself, the one kind of code that enrolls
 * RUNNER_ID. `mac`: an owner or admin made it for the agents' Mac, the one kind a machine joins as that with.
 */
export async function createEnrollToken(tx: Tx, clock: Clock, machineId: string | undefined, runner = false, mac = false): Promise<EnrollToken> {
  const now = clock.now();
  const expiresMs = now + ENROLL_TTL_MS;
  const token = secret(ENROLL_PREFIX);
  await tx`delete from enroll_tokens where coalesce(used_ms, expires_ms) < ${now - SPENT_CODE_KEPT_MS}`;
  if (machineId !== undefined) await tx`delete from enroll_tokens where machine_id = ${machineId} and used_ms is null and expires_ms > ${now}`;
  await tx`insert into enroll_tokens (hash, machine_id, expires_ms, runner, mac) values (${sha256(token)}, ${machineId ?? NAMELESS}, ${expiresMs}, ${runner}, ${mac})`;
  return { token, expiresMs };
}

export type NodeKey = { pubKey: string; fingerprint?: string };

/** The machine's enrolled key. `held`: kept from being revoked until the transaction ends, as a hello needs it. */
export async function nodeKey(tx: Tx, machineId: string, held = false): Promise<NodeKey | undefined> {
  const [row] = held
    ? await tx<{ pub_key: string; fingerprint: string | null }[]>`select pub_key, fingerprint from node_keys where machine_id = ${machineId} for share`
    : await tx<{ pub_key: string; fingerprint: string | null }[]>`select pub_key, fingerprint from node_keys where machine_id = ${machineId}`;
  return row && { pubKey: row.pub_key, ...(row.fingerprint === null ? {} : { fingerprint: row.fingerprint }) };
}

export async function setFingerprint(tx: Tx, machineId: string, fingerprint: string): Promise<void> {
  await tx`update node_keys set fingerprint = ${fingerprint} where machine_id = ${machineId}`;
}

/** Burns the token and records `pubKey` as the machine's node key; throws Unauthorized with why it can't. Whether
 * the code was made for the agents' Mac. */
async function consume(tx: Tx, now: number, token: string, machineId: string, pubKey: string): Promise<boolean> {
  const hash = sha256(token);
  // One statement, so two nodes racing on one token cannot both win.
  const burned = await tx<{ mac: boolean }[]>`
    update enroll_tokens set used_ms = ${now} where hash = ${hash} and machine_id in (${machineId}, ${NAMELESS})
      and used_ms is null and expires_ms > ${now} returning mac`;
  if (burned.length === 1) {
    await tx`
      insert into node_keys (machine_id, pub_key) values (${machineId}, ${pubKey})
      on conflict (team_id, machine_id) do update set pub_key = excluded.pub_key`;
    return burned[0]?.mac === true;
  }
  const [row] = await tx<{ machine_id: string; expires_ms: string; used_ms: string | null }[]>`
    select machine_id, expires_ms, used_ms from enroll_tokens where hash = ${hash}`;
  throw codeRefusal(row && { machine_id: row.machine_id, expires_ms: Number(row.expires_ms), used_ms: row.used_ms === null ? null : Number(row.used_ms) }, machineId, now);
}

/**
 * The id a nameless code enrolls `pubKey` under: the one that key holds already (the computer joins again), else
 * `wish`, or `wish-2`, `wish-3`… when a machine, its node key or an open code for one has it.
 *
 * A nameless code never takes an enrolled machine's id: a reinstalled computer, whose key is new, rejoins with a code
 * that names it (machine_join rejoin).
 */
async function freeId(tx: Tx, now: number, wish: string, pubKey: string): Promise<string> {
  const [held] = await tx<{ machine_id: string }[]>`select machine_id from node_keys where pub_key = ${pubKey} limit 1`;
  if (held) return held.machine_id;
  const taken = async (id: string) => {
    // RUNNER_ID is never a computer's.
    if (id === RUNNER_ID) return true;
    const [other] = await tx`
      select 1 from node_keys where machine_id = ${id}
      union all select 1 from machines where machine_id = ${id}
      union all select 1 from enroll_tokens where machine_id = ${id} and used_ms is null and expires_ms > ${now}`;
    return other !== undefined;
  };
  let id = wish;
  for (let k = 2; await taken(id); k++) id = suffixed(wish, k);
  return id;
}

/**
 * Enrolls the machine's node from the computer `fingerprint` names: refused when that id is already another
 * computer's, or the key is enrolled under another id. The id it enrolled under: `machineId`, or for a nameless
 * token the one freeId settles; and `mac`, whether its code was made for the agents' Mac.
 */
export async function enrollNode(tx: Tx, clock: Clock, token: string, machineId: string, pubKey: string, fingerprint?: string): Promise<{ machineId: string; mac: boolean }> {
  await next(tx, "enrol");
  const now = clock.now();
  // A spent nameless one too, so its refusal says it was used.
  const [nameless] = await tx`select 1 from enroll_tokens where hash = ${sha256(token)} and machine_id = ${NAMELESS}`;
  if (nameless) machineId = await freeId(tx, now, machineId, pubKey);
  // RUNNER_ID stands for fleetd's own computers: a code a person made never enrolls a computer as it.
  if (machineId === RUNNER_ID) {
    const [code] = await tx<{ runner: boolean }[]>`select runner from enroll_tokens where hash = ${sha256(token)}`;
    if (code?.runner !== true) throw new Unauthorized(`${RUNNER_ID} is the service's own runner: no join code enrolls a computer as it`);
  }
  const [theirs] = await tx<{ machine_id: string }[]>`select machine_id from node_keys where pub_key = ${pubKey} and machine_id != ${machineId} limit 1`;
  if (theirs) throw enrolledAs(theirs.machine_id);
  const ours = (await nodeKey(tx, machineId))?.fingerprint;
  if (fingerprint !== undefined && ours !== undefined && fingerprint !== ours) throw anotherComputer(machineId);
  const mac = await consume(tx, now, token, machineId, pubKey);
  // The team's pick of where agents run stays as it was.
  if (machineId !== RUNNER_ID) await machineJoins(tx);
  if (fingerprint !== undefined) await setFingerprint(tx, machineId, fingerprint);
  return { machineId, mac };
}

/** Whether `pubKey` is the key `machineId` was removed with: its node is told it was removed, not that it is unknown. */
export async function removedKey(tx: Tx, machineId: string, pubKey: string): Promise<boolean> {
  return (await tx`select 1 from removed_node_keys where machine_id = ${machineId} and pub_key = ${pubKey}`).length > 0;
}

/**
 * The machine leaves the team: its node key, its open join codes and its record go; `revoked` says it had a key. The
 * key is kept as removed (`removedKey`), so a node that dials later, asleep or offline until then, hears why. A
 * link it still holds closes with 4001 once the removal committed (links.ts `removed`), or else at its next
 * heartbeat (rows.ts `forgetRevoked`), on whichever instance holds it, which says machine.removed, forgets again
 * what the link wrote and drops the link's row, as the hub's link does.
 *
 * The key goes first and the link's row is locked after it, the order a hello takes them in: a hello that read the
 * key is welcomed before the removal, and one after it finds no key.
 */
export async function removeMachine(tx: Tx, machineId: string, now: number): Promise<{ revoked: boolean }> {
  const keys = await tx<{ pub_key: string }[]>`delete from node_keys where machine_id = ${machineId} returning pub_key`;
  for (const { pub_key } of keys) {
    await tx`
      insert into removed_node_keys (machine_id, pub_key, removed_ms) values (${machineId}, ${pub_key}, ${now})
      on conflict (team_id, machine_id) do update set pub_key = excluded.pub_key, removed_ms = excluded.removed_ms`;
  }
  await tx`select 1 from machine_links where machine_id = ${machineId} for update`;
  await tx`delete from enroll_tokens where machine_id = ${machineId} and used_ms is null`;
  await tx`delete from machines where machine_id = ${machineId}`;
  await tx`delete from machine_links where machine_id = ${machineId} and connection_id is null`;
  return { revoked: keys.length > 0 };
}
