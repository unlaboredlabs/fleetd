// A bot's saved browser sign-ins (the hub's hub/browser/signins.ts): its cookies and site storage, which fleetd's
// broker exports from each of the bot's browser sessions and restores into the next one, on any machine, including
// hosted computers. One set per bot, never another bot's.
//
// - `browser_signins_get`, from the machine hosting the session: the team's box key to seal a save to, the bot's
//   epoch, and its set sealed to that machine's box key, when it has one. No value is in a row but the sealed set.
// - `browser_signins_put`: a session's set, sealed to the team's box key, merged into the bot's (per cookie, the newest
//   wins; a cookie a session saw go is kept gone; per origin for site storage) and capped, by the hub's rules
//   (fleetd/shared/signins). A put whose epoch isn't the bot's comes from a session that began before a Forget: it is
//   dropped, so a forgotten sign-in never comes back. Two puts at once take turns on the bot's row.
// - `forget`: the project's "Forget browser sign-ins" (`project_signins_forget`, src/projects/project_lead.ts): the set
//   goes and the epoch goes up, in the workspace alone; no machine is asked.
//
// At rest the set is sealed under the team's `seal` key (src/vault/team_keys.ts), so it rotates with the master key
// and goes with the team's keys. A service whose master key can be shut (`config.signinsKey: "vault"`, a self-hosted
// workspace that keeps it behind a passphrase) keeps the set under the team's vault key instead, as the hub does: with
// the vault locked nothing is restored (`held` says why the session starts signed out) and nothing is saved. A set
// kept before under the `seal` key still opens there, and goes under the vault's key at its next save, by
// `keepWithVault`, or when the vault key is rotated (`rekey`).
//
// It goes with the bot (src/projects/erase.ts BY_PROJECT) and the machine it is on (src/machines/forget.ts), and
// moves with a bot that moves (src/machines/move.ts).
import type { ProjectRef } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { seal as sealBox } from "fleetd/shared/sealed_box_core";
import { capSignins, hasSignins, mergeSignins, parseSignins, type SavedSignins, SIGNINS_MAX_BYTES } from "fleetd/shared/signins";
import { ToolError } from "fleetd/shared/errors";
import type { Service, Tx } from "../area.ts";
import { machineBoxKey } from "../link/area.ts";
import { bySystem, viewing } from "../viewer.ts";
import { boxPublicKey, open, openBox, openUnderVault, openWithVault, seal, sealUnderVault, sealWithVault, type TeamKey, vaultKey, vaultShut } from "../vault/team_keys.ts";

type LeadCallHandler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** The most a put's sealed box may hold, in base64, as the call's contract has it (LeadCall.json). */
export const PUT_MAX_CHARS = 8_000_000;

/** Only an agent's session has a browser whose sign-ins are its bot's: a person's shell and a memory refresh have none. */
function agentsOnly(caller: LeadCaller): void {
  const kind = caller.agent.kind;
  if (kind === "person" || kind === "memory_refresh") throw new ToolError("forbidden", "A bot's browser sign-ins go only to its browser sessions' own machines.");
}

type Row = { sealed: Uint8Array | null; epoch: number };

const rowOf = async (tx: Tx, r: ProjectRef, lock = false): Promise<Row | undefined> =>
  (
    lock
      ? await tx<Row[]>`select sealed, epoch::integer as epoch from browser_signins where machine_id = ${r.machineId} and project_id = ${r.projectId} for update`
      : await tx<Row[]>`select sealed, epoch::integer as epoch from browser_signins where machine_id = ${r.machineId} and project_id = ${r.projectId}`
  )[0];

/** The bot's saved set as its settings say it (`signinsKept`): whether it has one with a cookie, and its epoch, which
 * says whether a profile kept from before (on its machine's disk, or a copy of fleetd's computers) is still imported. */
export async function keptOf(tx: Tx, r: ProjectRef): Promise<{ cookies: boolean; epoch: number }> {
  const [row] = await tx<{ cookies: number; epoch: number; sealed: boolean }[]>`select cookies::integer as cookies, epoch::integer as epoch, sealed is not null as sealed from browser_signins
    where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return { cookies: (row?.sealed ?? false) && (row?.cookies ?? 0) > 0, epoch: row?.epoch ?? 0 };
}

type At = { tx: Tx; service: Service };

/** What a set kept under the team's vault key is bound as (src/vault/team_keys.ts `sealWithVault`). */
const WITH_VAULT = "browser-signins";

/** The hub's words for a set the vault doesn't give now: the session says them where it starts signed out. */
export const HELD = "the workspace's vault is locked";

/** How a set is sealed and opened at rest, in one transaction. */
type Keeper = { seal(plain: Uint8Array): Promise<Uint8Array>; open(sealed: Uint8Array): Promise<Uint8Array | undefined> };

const withVault = ({ config }: Service): boolean => config.signinsKey === "vault";

/**
 * This service's way to keep a set: under the team's `seal` key, or (`config.signinsKey`) under its vault key, where
 * one kept before under the `seal` key still opens. Undefined while the vault key can't be had: the vault is locked.
 * Whoever locks a bot's row asks for this first, as a vault key rotation takes the key, then the rows (`rekey`).
 */
async function keeper(at: At): Promise<Keeper | undefined> {
  if (!withVault(at.service)) return { seal: (plain) => seal(at, plain), open: (sealed) => open(at, sealed) };
  try {
    await vaultKey(at);
  } catch (error) {
    if (vaultShut(error)) return undefined;
    throw error;
  }
  return {
    seal: (plain) => sealWithVault(at, WITH_VAULT, plain),
    open: async (sealed) => (await openWithVault(at, WITH_VAULT, sealed)) ?? (await open(at, sealed)),
  };
}

/** The bot's set, opened; undefined when it has none, or it doesn't open (the team's keys gone). */
async function stored(keep: Keeper, row: Row | undefined): Promise<SavedSignins | undefined> {
  if (!row?.sealed) return undefined;
  const plain = await keep.open(row.sealed);
  if (!plain) return undefined;
  try {
    return parseSignins(JSON.parse(new TextDecoder().decode(plain)));
  } catch {
    return undefined;
  } finally {
    plain.fill(0);
  }
}

/** The machine a call's sealed set goes to: the one hosting the session, never another. */
const hostOf = (caller: LeadCaller): string => caller.via ?? caller.projectRef.machineId;

const get: LeadCallHandler = (service, team, caller) =>
  service.db.transaction(team, async (tx) => {
    agentsOnly(caller);
    const at = { tx, service };
    // The key before the row, as a save does: a vault key rotation under way ends first, so the row read is under the
    // key had, never one from before it.
    const keep = await keeper(at);
    const row = await rowOf(tx, caller.projectRef);
    const out: Record<string, unknown> = { sealTo: await boxPublicKey(at), epoch: row?.epoch ?? 0 };
    // A set the vault doesn't give now is said to be held, so the session says why it starts signed out, not that
    // the bot has none.
    if (!keep) return row?.sealed ? { ...out, held: HELD } : out;
    // A set that won't open, or has nothing in it, is as none: nothing to restore.
    const set = await stored(keep, row);
    if (!set || !hasSignins(set)) return out;
    const host = hostOf(caller);
    // A machine that takes no sealed values starts signed out, and its session's save still merges in.
    const box = await machineBoxKey(tx, host);
    if (!box) return out;
    const plain = Buffer.from(JSON.stringify(set), "utf8");
    try {
      out.sealed = Buffer.from(sealBox(new Uint8Array(Buffer.from(box, "base64")), new Uint8Array(plain.buffer, plain.byteOffset, plain.length))).toString("base64");
      return out;
    } finally {
      plain.fill(0);
    }
  });

const put: LeadCallHandler = (service, team, caller, call) =>
  service.db.transaction(team, async (tx) => {
    agentsOnly(caller);
    const epoch = call.epoch;
    const sealedIn = call.sealed;
    if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) throw new ToolError("invalid", "epoch: expected the epoch browser_signins_get answered");
    if (typeof sealedIn !== "string" || sealedIn.length === 0) throw new ToolError("invalid", "sealed: expected the set sealed to the workspace's key");
    if (sealedIn.length > PUT_MAX_CHARS) throw new ToolError("invalid", "sealed: the set is larger than a bot's saved sign-ins may be", "Save fewer sites' storage.");
    const r = caller.projectRef;
    const at = { tx, service };
    const now = service.clock.now();
    // With the vault locked nothing is saved: the session's sign-ins stay in its own profile, and its next save merges.
    const keep = await keeper(at);
    if (!keep) return { saved: false, cookies: 0 };
    // The bot's row, made if it has none, and held until this put is written: two puts at once take turns.
    await tx`insert into browser_signins (machine_id, project_id, updated_ms) values (${r.machineId}, ${r.projectId}, ${now}) on conflict do nothing`;
    const row = await rowOf(tx, r, true);
    if (!row || row.epoch !== epoch) return { saved: false, cookies: 0, stale: true };
    const plain = await openBox(at, new Uint8Array(Buffer.from(sealedIn, "base64")));
    if (!plain) throw new ToolError("invalid", "sealed: not sealed to this workspace's key", "Seal it to the sealTo browser_signins_get answered.");
    let incoming: SavedSignins;
    try {
      incoming = parseSignins(JSON.parse(new TextDecoder().decode(plain)));
    } catch {
      throw new ToolError("invalid", "sealed: not a set of saved sign-ins");
    } finally {
      plain.fill(0);
    }
    const merged = capSignins(mergeSignins(await stored(keep, row), incoming, now), SIGNINS_MAX_BYTES);
    const bytes = Buffer.from(JSON.stringify(merged), "utf8");
    try {
      const sealed = await keep.seal(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length));
      await tx`update browser_signins set sealed = ${sealed}, version = version + 1, bytes = ${bytes.length}, cookies = ${merged.cookies.length}, updated_ms = ${now}
        where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    } finally {
      bytes.fill(0);
    }
    return { saved: true, cookies: merged.cookies.length };
  });

/** "Forget browser sign-ins": the set goes and the epoch goes up, so no session that began before saves it back. */
export async function forget(tx: Tx, r: ProjectRef, now: number): Promise<void> {
  await tx`insert into browser_signins (machine_id, project_id, epoch, updated_ms) values (${r.machineId}, ${r.projectId}, 1, ${now})
    on conflict (team_id, machine_id, project_id) do update set sealed = null, bytes = 0, cookies = 0, epoch = browser_signins.epoch + 1, updated_ms = excluded.updated_ms`;
}

type Sealed = { machine: string; project: string; sealed: Uint8Array };
const sealedRows = (tx: Tx) => tx<Sealed[]>`select machine_id as machine, project_id as project, sealed from browser_signins where sealed is not null for update`;
const resealed = (tx: Tx, row: Sealed, sealed: Uint8Array) =>
  tx`update browser_signins set sealed = ${Buffer.from(sealed)} where machine_id = ${row.machine} and project_id = ${row.project}`;

/**
 * For a service that keeps sets under the vault key: the team's sets still under its `seal` key (kept before it did)
 * go under its vault key, all in the caller's transaction, so stopped anywhere each set opens with exactly one of the
 * two. Only the sealing changes: no set, version or epoch. `left`: sets neither key opens, or every one while the
 * vault is locked. Of the bots its caller's transaction sees: `keepAllWithVault` sees every bot.
 */
export async function keepWithVault(at: At): Promise<{ moved: number; left: number }> {
  if (!withVault(at.service)) return { moved: 0, left: 0 };
  // A team with no set is left alone: no vault key is made for it.
  if ((await at.tx`select 1 from browser_signins where sealed is not null limit 1`).length === 0) return { moved: 0, left: 0 };
  let shut = false;
  try {
    await vaultKey(at);
  } catch (error) {
    if (!vaultShut(error)) throw error;
    shut = true;
  }
  const rows = await sealedRows(at.tx);
  if (shut) return { moved: 0, left: rows.length };
  let [moved, left] = [0, 0];
  for (const row of rows) {
    if ((await openWithVault(at, WITH_VAULT, row.sealed)) !== undefined) continue;
    const plain = await open(at, row.sealed);
    if (!plain) {
      left++;
      continue;
    }
    try {
      await resealed(at.tx, row, await sealWithVault(at, WITH_VAULT, plain));
      moved++;
    } finally {
      plain.fill(0);
    }
  }
  return { moved, left };
}

/** `keepWithVault` for every team, one transaction each, and for every bot: one limited to some people too, whoever's work this runs within. */
export async function keepAllWithVault(service: Service): Promise<{ moved: number; left: number }> {
  const total = { moved: 0, left: 0 };
  if (!withVault(service)) return total;
  for (const { team } of await service.db.sql<{ team: string }[]>`select team_id::text as team from teams`) {
    const done = await viewing(bySystem("a workspace's saved browser sign-ins go under its vault key for every bot"), () => service.db.transaction(team, (tx) => keepWithVault({ tx, service })));
    total.moved += done.moved;
    total.left += done.left;
  }
  return total;
}

/**
 * Within a vault key rotation (`rotateVaultKey`'s `rewrap`, src/vault/tools.ts), for a service that keeps sets under
 * the vault key: every set of the team goes under the new key, one still under the `seal` key too. Nothing where the
 * service keeps them under the `seal` key.
 */
export async function rekey(at: At, from: TeamKey, to: TeamKey): Promise<void> {
  if (!withVault(at.service)) return;
  for (const row of await sealedRows(at.tx)) {
    const plain = openUnderVault(at.service, WITH_VAULT, from, row.sealed) ?? (await open(at, row.sealed));
    if (!plain) continue;
    try {
      await resealed(at.tx, row, sealUnderVault(at.service, WITH_VAULT, to, plain));
    } finally {
      plain.fill(0);
    }
  }
}

export const LEAD_CALLS: Readonly<Record<"browser_signins_get" | "browser_signins_put", LeadCallHandler>> = {
  browser_signins_get: get,
  browser_signins_put: put,
};
