// A bot's saved browser sign-ins (shared/signins.ts), kept in the workspace so every browser session of the bot, on
// any machine, starts with them: its lead's, its agents', a person's screen of it, on the person's own machines and
// on fleetd's computers alike.
//
// Two lead calls, the node's own (NODE_OPS: never a process in the session's), in the browser session's name: a
// runner hosting a session for an agent elsewhere makes them too (HOSTED_OPS), as a lead's old session whose screen
// lives on does (SCREEN_OPS).
// - `browser_signins_get`: before the agent gets its browser, the bot's set sealed to the box key of the machine that
//   asked (as a vault fill is), the workspace's own box key to seal a save to, and the bot's epoch; with the vault
//   locked, `held` says so in place of the set.
// - `browser_signins_put`: a session's save, sealed to the workspace's box key, merged into the bot's set per cookie
//   and per site (newest wins), so one session's end never drops what another signed into. A save from before the
//   last Forget browser sign-ins (an older epoch) is dropped.
//
// At rest the set is sealed under the vault's root key in the vault's own envelope (hub/vault/crypto.ts), bound to its
// bot, and rewrapped with the vault's items when the key rotates. Never logged, never in an event, never shown: the
// app sees only whether a bot has any (`signinsKept`). With the vault locked nothing is restored or saved.
import { ToolError } from "../../shared/errors.ts";
import type { ProjectRef } from "../../shared/contracts.ts";
import { seal } from "../../shared/sealed_box.ts";
import { capSignins, hasSignins, mergeSignins, parseSignins, type SavedSignins } from "../../shared/signins.ts";
import type { Hub } from "../api/hub.ts";
import type { LeadCall, LeadCaller } from "../lead_calls/types.ts";
import { leadCalls } from "../lead_calls/index.ts";
import { store } from "../store/hub_store.ts";
import { type Binding, openItem, sealItem } from "../vault/crypto.ts";
import { hubSealTo } from "../vault/aliases.ts";
import { vault } from "../vault/index.ts";
import { openToHub } from "../vault/items.ts";

export const OPS = ["browser_signins_get", "browser_signins_put"] as const;

/** What a bot's sealed set is bound to: a blob moved to another bot's row never opens. */
const signinsBinding = (r: ProjectRef, version: number): Binding => ({
  itemId: "signins",
  kind: "browser_signins",
  scopeKey: `${r.machineId}/${r.projectId}`,
  version,
});

type Row = { sealed: Uint8Array | null; key_id: string | null; version: number; epoch: number; cookies: number; updated_ms: number };

export function registerLeadCalls(hub: Hub): void {
  const calls = leadCalls(hub);
  calls.register("browser_signins_get", (caller) => get(hub, caller));
  calls.register("browser_signins_put", (caller, call) => put(hub, caller, call));
}

const rowOf = (hub: Hub, r: ProjectRef): Row | undefined =>
  hub.db.all<Row>("SELECT sealed, key_id, version, epoch, cookies, updated_ms FROM browser_signins WHERE machine_id = ? AND project_id = ?", [
    r.machineId,
    r.projectId,
  ])[0];

/** Whether the bot has saved sign-ins, for its settings: never what they are. */
export function signinsKept(hub: Hub, r: ProjectRef): boolean {
  const row = rowOf(hub, r);
  return !!row?.sealed && row.cookies > 0;
}

/** The bot's epoch: 0 until its sign-ins were first forgotten. */
export const signinsEpoch = (hub: Hub, r: ProjectRef): number => rowOf(hub, r)?.epoch ?? 0;

/** The bot's set, opened; undefined for none, a vault that can't open it now, or a blob that doesn't open (a lost
 * key): sign-ins are worth no refusal, the bot signs in again. */
function openRow(hub: Hub, r: ProjectRef, row: Row | undefined): SavedSignins | undefined {
  if (!row?.sealed || !row.key_id) return undefined;
  const vt = vault(hub);
  if (vt.problem || vt.keys.locked) return undefined;
  const kek = vt.keys.key(row.key_id);
  if (!kek) return undefined;
  const plain = openItem(kek, signinsBinding(r, row.version), new Uint8Array(row.sealed));
  if (!plain) return undefined;
  try {
    return parseSignins(JSON.parse(Buffer.from(plain).toString("utf8")));
  } catch {
    return undefined;
  } finally {
    plain.fill(0);
  }
}

const refuseAgents = (caller: LeadCaller) => {
  if (caller.agent.kind === "person" || caller.agent.kind === "memory_refresh") {
    throw new ToolError("forbidden", "A bot's browser sign-ins go only to its browser sessions' own machines.");
  }
};

function get(hub: Hub, caller: LeadCaller): Record<string, unknown> {
  refuseAgents(caller);
  const r = caller.projectRef;
  const row = rowOf(hub, r);
  const out = { sealTo: hubSealTo(hub), epoch: row?.epoch ?? 0 };
  const set = openRow(hub, r, row);
  // A set the vault can't open now is said to be held, so the session says why it starts signed out, not that the
  // bot has none.
  const vt = vault(hub);
  if (row?.sealed && row.cookies > 0 && (vt.problem || vt.keys.locked)) return { ...out, held: "the workspace's vault is locked" };
  if (!hasSignins(set)) return out;
  const box = caller.via === undefined ? undefined : store(hub).machineGet(caller.via)?.boxPubKey;
  if (!box) return out;
  const bytes = new Uint8Array(Buffer.from(JSON.stringify(set), "utf8"));
  try {
    return { ...out, sealed: Buffer.from(seal(new Uint8Array(Buffer.from(box, "base64")), bytes)).toString("base64") };
  } finally {
    bytes.fill(0);
  }
}

function put(hub: Hub, caller: LeadCaller, call: LeadCall): Record<string, unknown> {
  refuseAgents(caller);
  const r = caller.projectRef;
  const epoch = Number(call.epoch);
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new ToolError("invalid", "epoch: the one browser_signins_get gave");
  const incoming = parseSignins(openToHub(hub, String(call.sealed ?? "")));
  const vt = vault(hub);
  if (vt.problem || vt.keys.locked) return { saved: false, cookies: 0 };
  const now = hub.clock.now();
  return hub.db.transaction((c) => {
    const row = rowOf(hub, r);
    if ((row?.epoch ?? 0) !== epoch) return { saved: false, cookies: 0, stale: true };
    const merged = capSignins(mergeSignins(openRow(hub, r, row), incoming, now));
    const version = (row?.version ?? 0) + 1;
    const active = vt.keys.active();
    const plain = new Uint8Array(Buffer.from(JSON.stringify(merged), "utf8"));
    let sealed: Uint8Array;
    try {
      sealed = sealItem(active.key, active.id, signinsBinding(r, version), plain);
    } finally {
      plain.fill(0);
    }
    c.query(
      `INSERT INTO browser_signins (machine_id, project_id, sealed, key_id, version, epoch, cookies, bytes, updated_ms)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT (machine_id, project_id) DO UPDATE SET sealed = ?3, key_id = ?4, version = ?5, cookies = ?7, bytes = ?8,
         updated_ms = ?9`,
    ).run(r.machineId, r.projectId, sealed, active.id, version, epoch, merged.cookies.length, sealed.length, now);
    return { saved: true, cookies: merged.cookies.length };
  });
}

/** Forget browser sign-ins: the bot's set goes, and its epoch moves on, so no session open now saves them back. */
export function forgetSignins(hub: Hub, r: ProjectRef): void {
  const now = hub.clock.now();
  hub.db.transaction((c) =>
    c
      .query(
        `INSERT INTO browser_signins (machine_id, project_id, sealed, key_id, version, epoch, cookies, bytes, updated_ms)
         VALUES (?1, ?2, NULL, NULL, 0, 1, 0, 0, ?3)
         ON CONFLICT (machine_id, project_id) DO UPDATE SET sealed = NULL, key_id = NULL, epoch = epoch + 1, cookies = 0,
           bytes = 0, updated_ms = ?3`,
      )
      .run(r.machineId, r.projectId, now),
  );
}
