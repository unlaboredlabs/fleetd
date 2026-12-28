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
// and goes with the team's keys. It goes with the bot (src/projects/erase.ts BY_PROJECT) and the machine it is on
// (src/machines/forget.ts), and moves with a bot that moves (src/machines/move.ts).
import type { ProjectRef } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { seal as sealBox } from "fleetd/shared/sealed_box_core";
import { capSignins, hasSignins, mergeSignins, parseSignins, type SavedSignins, SIGNINS_MAX_BYTES } from "fleetd/shared/signins";
import { ToolError } from "fleetd/shared/errors";
import type { Service, Tx } from "../area.ts";
import { machineBoxKey } from "../link/area.ts";
import { boxPublicKey, open, openBox, seal } from "../vault/team_keys.ts";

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

/** The bot's set, opened; undefined when it has none, or it doesn't open (the team's keys gone). */
async function stored(at: { tx: Tx; service: Service }, row: Row | undefined): Promise<SavedSignins | undefined> {
  if (!row?.sealed) return undefined;
  const plain = await open(at, row.sealed);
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
    const row = await rowOf(tx, caller.projectRef);
    const out: Record<string, unknown> = { sealTo: await boxPublicKey(at), epoch: row?.epoch ?? 0 };
    // A set that won't open, or has nothing in it, is as none: nothing to restore.
    const set = await stored(at, row);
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
    const merged = capSignins(mergeSignins(await stored(at, row), incoming, now), SIGNINS_MAX_BYTES);
    const bytes = Buffer.from(JSON.stringify(merged), "utf8");
    try {
      const sealed = await seal(at, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length));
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

export const LEAD_CALLS: Readonly<Record<"browser_signins_get" | "browser_signins_put", LeadCallHandler>> = {
  browser_signins_get: get,
  browser_signins_put: put,
};
