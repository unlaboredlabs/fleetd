// The vault's tools, from a person's own device (the hub's vault/tools.ts). Agents never call these. No value
// crosses in the clear: vault_save takes the fields sealed to the team's box key (`hubBoxKey`), vault_reveal answers
// sealed to the one-time key the app sends.
//
// A team's vault key is the service's to hold here (./team_keys.ts), so the vault is never locked and has no passphrase
// or recovery code: vault_status says `file` mode and open, and vault_unlock, which an app may still send, checks the
// person as the hub does and answers the status.
import type { ProjectRef, ToolMap } from "fleetd/contracts";
import { FIELDS, type VaultKind, type VaultScope } from "fleetd/hub/vault/fields";
import type { ItemRow } from "fleetd/hub/vault/item";
import { type Reach, shadowed as lost } from "fleetd/hub/vault/share";
import { ToolError } from "fleetd/shared/errors";
import { allows, allowsEverywhere, type Area, type Call, type Caller, isHuman, outside, projectExists, requireRole, together, unknownProject } from "../area.ts";
import { rekey as rekeySignins } from "../browser/signins.ts";
import { forEveryBot } from "../hidden.ts";
import { everyBot, hiddenFrom, labelled, REMOVED } from "../seeing.ts";
import { byKey } from "../viewer.ts";
import { canEdit, canReveal, canSee, used, type Viewer, viewer, visible } from "./access.ts";
import { within } from "./claude_tools.ts";
import { reachingHere } from "./deliver.ts";
import { importItems, search } from "./import.ts";
import { deleteItem, moveItem, type On, openToHub, restoreItem, saveItem, setReach, summary } from "./items.ts";
import { saveUsedBy, sharedInto, usedByInput } from "./share.ts";
import { auditList, get, open, rewrapAll, select, vaultOf } from "./store.ts";
import { boxPublicKey, rotateVaultKey, sealTo, vaultKey } from "./team_keys.ts";

/** Reveals one person may make in an hour. */
export const REVEALS_PER_HOUR = 30;

/** The vault is a person's own devices' alone. */
function own({ caller }: Pick<Call, "caller">): void {
  if (!isHuman(caller)) {
    throw new ToolError("forbidden", "The vault is a person's: only their own devices list and change it.", "Agents fill and get variables through their nodes.");
  }
}

/** `where` and its values kept to the uses the key may read: those on a machine it reads, and those on none. */
function uses(caller: Caller, where: string, params: (string | number)[]): [string, (string | number)[]] {
  if (allowsEverywhere(caller, "read")) return [where, params];
  const machines = [...new Set(caller.grants.flatMap((g) => (g.machines === "*" ? [] : g.machines)))].filter((m) => allows(caller, "read", m));
  return [`(${where}) and (machine_id is null or machine_id in (select jsonb_array_elements_text($${params.length + 1}::text::jsonb)))`, [...params, JSON.stringify(machines)]];
}

/** Who asks, for the rules of ./access.ts. */
async function person(call: Call): Promise<Viewer> {
  own(call);
  return await viewer(call.tx, call.caller);
}

/** A person's call that opens or seals items: the team's key and who asks, read together. */
async function on(call: Call): Promise<On> {
  own(call);
  const [vt, v] = await together(vaultOf(call), viewer(call.tx, call.caller));
  return { ...vt, clock: call.clock, v };
}

/** `vault_reveal` in its transaction: the fields sealed to the app's one-time key, or the refusal to throw once its row is kept. */
async function reveal(call: Call, input: ToolMap["vault_reveal"]["input"]): Promise<{ sealed: string } | { refused: ToolError }> {
  const o = await on(call);
  const { tx, v } = o;
  const row = await visible(tx, v, input.itemId);
  if (!canReveal(v, row)) {
    await used(o, {
      atMs: call.clock.now(),
      itemId: row.itemId,
      action: "reveal",
      outcome: "refused",
      ...(v.person !== undefined ? { personId: v.person } : {}),
      deviceId: call.caller.keyId,
      ...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
      ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
      data: { label: row.label, kind: row.kind, message: "only its creator or an admin can show it" },
    });
    return { refused: new ToolError("forbidden", `You can't reveal ${row.label}.`, "Its creator or an admin can.") };
  }
  const fields = [...new Set(input.fields as string[])];
  const bad = fields.find((f) => !FIELDS[row.kind].includes(f));
  if (bad) throw new ToolError("invalid", `A ${row.kind} has no field ${bad}.`);
  const now = call.clock.now();
  // One person's reveals are counted one at a time, whichever instances they reach.
  await tx`select pg_advisory_xact_lock(hashtextextended(${`vault reveal ${call.team} ${v.person ?? ""}`}, 0))`;
  const [recent] = await forEveryBot(tx, "a person's reveals of the hour are counted over all the bots", () => tx<{ n: string }[]>`
    select count(*) as n from vault_audit where action = 'reveal' and outcome = 'ok' and person_id = ${v.person ?? ""} and at_ms > ${now - 3600_000}`.execute());
  if (Number(recent?.n ?? 0) >= REVEALS_PER_HOUR) {
    throw new ToolError("failed", `You revealed ${REVEALS_PER_HOUR} values this hour.`, "Wait a little, then try again.", "vault_rate_limited");
  }
  const replyKey = new Uint8Array(Buffer.from(String(input.replyKey), "base64"));
  if (replyKey.length !== 32) throw new ToolError("invalid", "replyKey: expected a 32-byte X25519 public key");
  const secret = open(o, row);
  const out: Record<string, string> = {};
  for (const f of fields) if (secret[f] !== undefined) out[f] = secret[f] as string;
  const bytes = Buffer.from(JSON.stringify(out), "utf8");
  let sealed: string;
  try {
    sealed = Buffer.from(sealTo(replyKey, bytes)).toString("base64");
  } finally {
    bytes.fill(0);
  }
  await used(o, {
    atMs: now,
    itemId: row.itemId,
    action: "reveal",
    outcome: "ok",
    ...(v.person !== undefined ? { personId: v.person } : {}),
    deviceId: call.caller.keyId,
    ...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
    ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
    data: { label: row.label, kind: row.kind, fields },
  });
  return { sealed };
}

/** vault_status: the box key to seal to, and the key's state as an open hub that keeps its key in a file says it. */
async function status(call: Call): Promise<Record<string, unknown>> {
  const [hubBoxKey, vk] = await together(boxPublicKey(call), vaultKey(call));
  return {
    hubBoxKey,
    keyMode: "file",
    keyId: vk.id,
    locked: false,
    keyMissing: false,
    recoverySaved: true,
    migration: { done: true, machines: [] },
  };
}

function filterRows(v: Viewer, rows: ItemRow[], input: ListInput): ItemRow[] {
  const q = input.query?.trim().toLowerCase();
  return rows.filter(
    (row) =>
      canSee(v, row) &&
      (input.scope === undefined || row.scope === input.scope) &&
      (input.kind === undefined || row.kind === input.kind) &&
      (!q || row.label.toLowerCase().includes(q) || (row.envName ?? "").toLowerCase().includes(q) || (row.meta.sites ?? []).some((s) => s.includes(q))),
  );
}

type ListInput = { scope?: VaultScope; machineId?: string; projectId?: string; kind?: VaultKind; query?: string; trash?: boolean; usable?: boolean };

const ROTATED = everyBot("a new key seals every item, also one of a bot its rotator doesn't see: the old key is gone");
export const tools: NonNullable<Area["tools"]> = labelled(REMOVED, ["vault_delete"], labelled(ROTATED, ["vault_rotate"], {
  vault_status: async (call) => {
    own(call);
    const [, out] = await together(viewer(call.tx, call.caller), status(call));
    return out as never;
  },

  vault_list: async (call, input) => {
    own(call);
    const i = input as ListInput;
    const trash = i.trash === true;
    const { tx, caller } = call;
    if (i.machineId !== undefined && i.projectId !== undefined) {
      const r: ProjectRef = { machineId: i.machineId, projectId: i.projectId };
      const needShadow = i.kind === undefined || i.kind === "env";
      const [vt, v, exists, directRows, sharedRows, projectSet] = await together(
        vaultOf(call),
        viewer(tx, caller),
        projectExists(tx, r),
        select(
          tx,
          `(machine_id = $1 and project_id = $2 and scope in ('project', 'order'))${i.usable === true ? " or scope = 'hub'" : ""}`,
          [r.machineId, r.projectId],
          trash,
        ),
        trash ? Promise.resolve<ItemRow[]>([]) : sharedInto(tx, r),
        needShadow ? reachingHere(tx, r) : Promise.resolve(new Map<string, ItemRow>()),
      );
      if (!exists) throw unknownProject(r);
      requireRole(v.caller, "read", r.machineId);
      const o: On = { ...vt, clock: call.clock, v };
      const rows = filterRows(v, trash ? directRows : [...directRows, ...sharedRows], i);
      const shadows = needShadow ? lost(rows, projectSet) : new Map<string, string>();
      const items = rows.map((row) => {
        const by = shadows.get(row.itemId);
        return { ...summary(o, row), ...(by !== undefined ? { shadowedBy: by } : {}) };
      });
      return { items } as never;
    }
    const [vt, v] = await together(vaultOf(call), viewer(tx, caller));
    const o: On = { ...vt, clock: call.clock, v };
    const raw = await select(tx, "scope = 'hub' or (scope = 'person' and person_id = $1)", [v.person ?? null], trash);
    const rows = filterRows(v, raw, i);
    const items = rows.map((row) => summary(o, row));
    return { items } as never;
  },

  vault_get: async (call, input) => {
    own(call);
    const [vt, v, row, activity] = await together(
      vaultOf(call),
      viewer(call.tx, call.caller),
      get(call.tx, input.itemId),
      auditList(call.tx, ...uses(call.caller, "item_id = $1", [input.itemId]), undefined, 20),
    );
    if (!row || !canSee(v, row)) throw new ToolError("not_found", `No vault item ${input.itemId}.`, "List them with vault_list.");
    const o: On = { ...vt, clock: call.clock, v };
    return { item: summary(o, row), activity } as never;
  },

  vault_save: async (call, input) => {
    const o = await on(call);
    const i = input as Record<string, unknown> & { sealed?: string };
    // Who uses a variable alone is its metadata: no new version, nothing sealed again (./share.ts).
    const onlyUsedBy = i.itemId !== undefined && i.usedBy !== undefined && Object.keys(i).every((k) => k === "itemId" || k === "usedBy" || i[k] === undefined);
    if (onlyUsedBy) return { item: await summary(o, await saveUsedBy(o, await visible(o.tx, o.v, String(i.itemId)), usedByInput(i.usedBy))) } as never;
    // Who gets a secret variable, alone: every agent, or only the orders that name it. Its metadata only, as above.
    const onlyReach = i.itemId !== undefined && i.reach !== undefined && Object.keys(i).every((k) => k === "itemId" || k === "reach" || i[k] === undefined);
    if (onlyReach) {
      const row = await visible(o.tx, o.v, String(i.itemId));
      if (!canEdit(o.v, row)) throw new ToolError("forbidden", `You can't change which agents get ${row.label}.`, "Ask someone who operates its bot.");
      return { item: await summary(o, await setReach(o, row, i.reach as Reach, { viewer: o.v })) } as never;
    }
    let row = await saveItem(o, {
      ...(i.itemId !== undefined ? { itemId: String(i.itemId) } : {}),
      ...(i.kind !== undefined ? { kind: i.kind as VaultKind } : {}),
      ...(i.scope !== undefined ? { scope: i.scope as VaultScope } : {}),
      ...(i.machineId !== undefined ? { machineId: String(i.machineId) } : {}),
      ...(i.projectId !== undefined ? { projectId: String(i.projectId) } : {}),
      ...(i.workstreamId !== undefined ? { workstreamId: String(i.workstreamId) } : {}),
      ...(i.label !== undefined ? { label: String(i.label) } : {}),
      ...(i.sites !== undefined ? { sites: i.sites as string[] } : {}),
      ...(i.envName !== undefined ? { envName: String(i.envName) } : {}),
      ...(i.secret !== undefined ? { secret: i.secret === true } : {}),
      ...(i.billingAddress !== undefined ? { billingAddress: String(i.billingAddress) } : {}),
      ...(i.sealed !== undefined ? { fields: (await openToHub(call, i.sealed)) as Record<string, string> } : {}),
      ...(i.reach !== undefined ? { reach: i.reach as Reach } : {}),
    });
    if (i.usedBy !== undefined) row = await saveUsedBy(o, row, usedByInput(i.usedBy));
    return { item: await summary(o, row) } as never;
  },

  vault_delete: async (call, input) => {
    // It runs for every bot, so that no copy of the item stays behind. An item of a bot its caller doesn't see isn't there.
    const o = await on(call);
    const of = await call.tx<ProjectRef[]>`select machine_id as "machineId", project_id as "projectId" from vault_items
      where item_id = ${input.itemId} and machine_id is not null and project_id is not null`;
    if ((await hiddenFrom(call.tx, byKey(call.caller), of)).size) throw new ToolError("not_found", `No vault item ${input.itemId}.`, "List them with vault_list.");
    const deletedMs = await deleteItem(o, input.itemId, input.purge === true);
    return { itemId: input.itemId, ...(deletedMs !== undefined ? { deletedMs } : {}) } as never;
  },

  vault_restore: async (call, input) => {
    const o = await on(call);
    return { item: await summary(o, await restoreItem(o, input.itemId)) } as never;
  },

  vault_move: async (call, input) => {
    const o = await on(call);
    const row = await moveItem(o, input.itemId, {
      ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    });
    return { item: await summary(o, row) } as never;
  },

  // In a transaction of its own: a refused reveal is in the item's activity too, so its creator and the admins see who
  // tried (the hub's `vault_reveal`); the row commits, and the refusal is thrown after (as ./fills.ts does).
  vault_reveal: outside(async (call, input) => {
    const out = await within(call, (tx) => reveal({ ...call, tx }, input));
    if ("refused" in out) throw out.refused;
    return out as never;
  }),

  vault_audit: async (call, input) => {
    const { tx, caller } = call;
    own(call);
    const limit = input.limit ?? 100;
    if (input.itemId !== undefined) {
      const [v, row, entries] = await together(
        viewer(tx, caller),
        get(tx, input.itemId),
        auditList(tx, ...uses(caller, "item_id = $1", [input.itemId]), input.before, limit + 1),
      );
      if (!row || !canSee(v, row)) throw new ToolError("not_found", `No vault item ${input.itemId}.`, "List them with vault_list.");
      return { entries: entries.slice(0, limit), more: entries.length > limit } as never;
    }
    if (input.machineId !== undefined && input.projectId !== undefined) {
      const r = { machineId: input.machineId, projectId: input.projectId };
      requireRole(caller, "read", r.machineId);
      const [v, exists] = await together(viewer(tx, caller), projectExists(tx, r));
      if (!exists) throw unknownProject(r);
      // The project's rows, but never another person's items set aside (an admin doesn't see those either).
      const where = `machine_id = $1 and project_id = $2 and (item_id = '' or item_id not in (select item_id from vault_items where scope = 'person' and person_id <> $3))`;
      const entries = await auditList(tx, where, [r.machineId, r.projectId, v.person ?? ""], input.before, limit + 1);
      return { entries: entries.slice(0, limit), more: entries.length > limit } as never;
    }
    const v = await viewer(tx, caller);
    const where = "item_id in (select item_id from vault_items where scope = 'hub' or (scope = 'person' and person_id = $1))";
    const entries = await auditList(tx, ...uses(caller, where, [v.person ?? ""]), input.before, limit + 1);
    return { entries: entries.slice(0, limit), more: entries.length > limit } as never;
  },

  vault_unlock: async (call, input) => {
    const v = await person(call);
    if (!v.admin) throw new ToolError("forbidden", "Only an owner or admin unlocks the vault.");
    const pass = await openToHub(call, input.sealed);
    if (typeof pass !== "object" || pass === null || typeof (pass as { passphrase?: unknown }).passphrase !== "string") {
      throw new ToolError("invalid", "The sealed value holds no passphrase.", 'Seal {"passphrase": …} to hubBoxKey.');
    }
    // Nothing to open with it: the vault is open already, as on a hub that keeps its key in a file.
    await used(call, {
      atMs: call.clock.now(),
      itemId: "",
      action: "unlock",
      outcome: "ok",
      ...(v.person !== undefined ? { personId: v.person } : {}),
      deviceId: call.caller.keyId,
      data: {},
    });
    return (await status(call)) as never;
  },

  vault_rotate: async (call) => {
    const v = await person(call);
    if (!v.admin) throw new ToolError("forbidden", "Only an owner or admin rotates the vault key.");
    // A fresh key for the team; every item's data key is wrapped again under it, here, and the old key is gone.
    let rewrapped = 0;
    const key = await rotateVaultKey(call, async (from, to) => {
      rewrapped = await rewrapAll(call.tx, from, to);
      // What a service keeps with the vault goes under the new key with its items (src/browser/signins.ts).
      await rekeySignins(call, from, to);
    });
    await used(call, {
      atMs: call.clock.now(),
      itemId: "",
      action: "rotate",
      outcome: "ok",
      ...(v.person !== undefined ? { personId: v.person } : {}),
      deviceId: call.caller.keyId,
      data: { count: rewrapped },
    });
    return { keyId: key.id, rewrapped } as never;
  },

  // The two that ask a node hold no transaction while it works (./import.ts).
  vault_import_search: outside(async (call, input) => {
    own(call);
    const { person } = await within(call, (tx) => viewer(tx, call.caller));
    if (person === undefined) throw new ToolError("forbidden", "Only a person searches their own 1Password.");
    return (await search(call, person, input.query, input.kinds as VaultKind[] | undefined, input.machineId)) as never;
  }),

  vault_import: outside(async (call, input) => {
    own(call);
    return (await importItems(call, input)) as never;
  }),
}));
