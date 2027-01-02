// The vault's rows (the hub's vault/store.ts and audit.ts): `vault_items` (readable metadata beside one sealed
// envelope) and `vault_audit`, a team's own by row security. Every write seals the item's fields again under a
// fresh data key and a new version, wrapped by the team's vault key (./team_keys.ts).
//
// A call reads the team's key once, before any row it opens (`vaultOf`): the key's row stays locked shared until
// the call's transaction ends, so a rotation waits for it, and the rows read after are under that key.
import type { ProjectRef } from "fleetd/contracts";
import type { AuditData, AuditEntry, NewAudit } from "fleetd/hub/vault/audit_entry";
import { openItem, rewrap, sealItem } from "fleetd/hub/vault/crypto";
import type { Meta, Secret } from "fleetd/hub/vault/fields";
import { bindingOf, damaged, type ItemDraft, type ItemRow, newItemId } from "fleetd/hub/vault/item";
import { ToolError } from "fleetd/shared/errors";
import { randomUUID } from "node:crypto";
import { acquireLease, addJob, type Run, type Service, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { type TeamKey, vaultKey } from "./team_keys.ts";

/** One call's hold on the vault: its transaction, the instance, and the team's key as it is for this call. */
export type Vault = { readonly tx: Tx; readonly service: Service; readonly key: TeamKey };

export const vaultOf = async ({ tx, service }: Pick<Run, "tx" | "service">): Promise<Vault> => ({ tx, service, key: await vaultKey({ tx, service }) });

type Raw = {
  item_id: string;
  kind: ItemRow["kind"];
  scope: ItemRow["scope"];
  person_id: string | null;
  machine_id: string | null;
  project_id: string | null;
  workstream_id: string | null;
  env_name: string | null;
  label: string;
  meta: string;
  sealed: Uint8Array;
  sealed_scope: string | null;
  key_id: string;
  version: string;
  created_ms: string;
  created_by: string;
  updated_ms: string;
  updated_by: string;
  deleted_ms: string | null;
};

function rowOf(x: Raw): ItemRow {
  let meta = { source: { kind: "typed" } } as Meta;
  try {
    meta = JSON.parse(x.meta) as Meta;
  } catch {}
  return {
    itemId: x.item_id,
    kind: x.kind,
    scope: x.scope,
    ...(x.person_id !== null ? { personId: x.person_id } : {}),
    ...(x.machine_id !== null ? { machineId: x.machine_id } : {}),
    ...(x.project_id !== null ? { projectId: x.project_id } : {}),
    ...(x.workstream_id !== null ? { workstreamId: x.workstream_id } : {}),
    ...(x.env_name !== null ? { envName: x.env_name } : {}),
    label: x.label,
    meta,
    sealed: new Uint8Array(x.sealed),
    ...(x.sealed_scope !== null ? { sealedScope: x.sealed_scope } : {}),
    keyId: x.key_id,
    version: Number(x.version),
    createdMs: Number(x.created_ms),
    createdBy: x.created_by,
    updatedMs: Number(x.updated_ms),
    updatedBy: x.updated_by,
    ...(x.deleted_ms !== null ? { deletedMs: Number(x.deleted_ms) } : {}),
  };
}

/** A unique index refused the write: the name is taken. The transaction is over with it. */
const taken = (e: unknown) => (e as { errno?: unknown }).errno === "23505";
const nameTaken = (envName: string | undefined, fix: string) => new ToolError("invalid", `There is a variable ${envName} here already.`, fix);

// The hub's `ORDER BY kind, label COLLATE NOCASE, item_id`: bytes, with A to Z folded.
const ORDER = `order by kind collate "C", translate(label, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') collate "C", item_id collate "C"`;

export async function get(tx: Tx, itemId: string): Promise<ItemRow | undefined> {
  const [x] = await tx<Raw[]>`select team_id, item_id, kind, scope, person_id, machine_id, project_id, workstream_id, env_name, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by, deleted_ms, sealed_scope from vault_items where item_id = ${itemId}`;
  return x ? rowOf(x) : undefined;
}

/** Every item `where` picks (a SQL condition over vault_items, its values `$1`…), live ones unless `trash`. */
export async function select(tx: Tx, where: string, params: (string | number | null)[], trash = false): Promise<ItemRow[]> {
  const live = trash ? "deleted_ms is not null" : "deleted_ms is null";
  return (await tx.unsafe<Raw[]>(`select team_id, item_id, kind, scope, person_id, machine_id, project_id, workstream_id, env_name, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by, deleted_ms, sealed_scope from vault_items where ${live} and (${where}) ${ORDER}`, params)).map(rowOf);
}

/** How many live items count against the team vault's or a project's limit. */
export async function count(tx: Tx, of: "team" | ProjectRef): Promise<number> {
  const [x] =
    of === "team"
      ? await forEveryBot(tx, "the workspace's own items are no bot's", () => tx<{ n: string }[]>`select count(*) as n from vault_items where deleted_ms is null and scope = 'hub'`.execute())
      : await tx<{ n: string }[]>`select count(*) as n from vault_items where deleted_ms is null and machine_id = ${of.machineId} and project_id = ${of.projectId}`;
  return Number(x?.n ?? 0);
}

/** The item's secret fields. Throws when the row doesn't open under the team's key: it was changed outside fleetd. */
export function open(vt: Vault, row: ItemRow): Secret {
  const plain = openItem(vt.key.key, bindingOf(row), row.sealed);
  if (!plain) throw damaged(row.itemId);
  try {
    return JSON.parse(Buffer.from(plain).toString("utf8")) as Secret;
  } finally {
    plain.fill(0);
  }
}

function seal(vt: Vault, row: Parameters<typeof bindingOf>[0], secret: Secret): Buffer {
  const plain = new Uint8Array(Buffer.from(JSON.stringify(secret), "utf8"));
  try {
    return Buffer.from(sealItem(vt.key.key, vt.key.id, bindingOf(row), plain));
  } finally {
    plain.fill(0);
  }
}

/** Writes a new item; returns its row. */
export async function insert(vt: Vault, d: ItemDraft, secret: Secret, by: string, at: number, itemId = newItemId()): Promise<ItemRow> {
  const version = 1;
  const sealed = seal(vt, { ...d, itemId, version }, secret);
  const [x] = await vt.tx<Raw[]>`
    insert into vault_items (item_id, kind, scope, person_id, machine_id, project_id, workstream_id, env_name, label, meta, sealed, key_id, version,
      created_ms, created_by, updated_ms, updated_by)
    values (${itemId}, ${d.kind}, ${d.scope}, ${d.personId ?? null}, ${d.machineId ?? null}, ${d.projectId ?? null}, ${d.workstreamId ?? null},
      ${d.envName ?? null}, ${d.label}, ${JSON.stringify(d.meta)}, ${sealed}, ${vt.key.id}, ${version}, ${at}, ${by}, ${at}, ${by})
    on conflict do nothing returning team_id, item_id, kind, scope, person_id, machine_id, project_id, workstream_id, env_name, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by, deleted_ms, sealed_scope`;
  if (!x) throw nameTaken(d.envName, "Edit that one, or pick another name.");
  return rowOf(x);
}

/** Writes `row`'s new metadata and fields as its next version (a fresh data key, a new AAD under the scope it has now). */
export async function update(vt: Vault, row: ItemRow, d: ItemDraft, secret: Secret, by: string, at: number): Promise<ItemRow> {
  const version = row.version + 1;
  const sealed = seal(vt, { ...d, itemId: row.itemId, version }, secret);
  let rows: Raw[];
  try {
    rows = await vt.tx<Raw[]>`
      update vault_items set scope = ${d.scope}, person_id = ${d.personId ?? null}, machine_id = ${d.machineId ?? null}, project_id = ${d.projectId ?? null},
        workstream_id = ${d.workstreamId ?? null}, env_name = ${d.envName ?? null}, label = ${d.label}, meta = ${JSON.stringify(d.meta)}, sealed = ${sealed},
        sealed_scope = null, key_id = ${vt.key.id}, version = ${version}, updated_ms = ${at}, updated_by = ${by}
      where item_id = ${row.itemId} and version = ${row.version}
      returning team_id, item_id, kind, scope, person_id, machine_id, project_id, workstream_id, env_name, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by, deleted_ms, sealed_scope`;
  } catch (e) {
    if (taken(e)) throw nameTaken(d.envName, "Edit that one, or pick another name.");
    throw e;
  }
  const [x] = rows;
  if (!x) throw new ToolError("failed", "The item changed meanwhile.", "Open it again and retry.");
  return rowOf(x);
}

/**
 * `row`'s metadata alone, its envelope and version as they are (who uses a variable: `meta.usedBy`). Refused when the
 * row changed since it was read.
 */
export async function updateMeta(tx: Tx, row: ItemRow, meta: Meta, by: string, at: number): Promise<ItemRow> {
  const [x] = await tx<Raw[]>`
    update vault_items set meta = ${JSON.stringify(meta)}, updated_ms = ${at}, updated_by = ${by}
    where item_id = ${row.itemId} and version = ${row.version} and deleted_ms is null
    returning team_id, item_id, kind, scope, person_id, machine_id, project_id, workstream_id, env_name, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by, deleted_ms, sealed_scope`;
  if (!x) throw new ToolError("failed", "The item changed meanwhile.", "Open it again and retry.");
  return rowOf(x);
}

/** Into the trash (`deletedMs`) or out of it (null). Out of it, a live variable of the same name refuses. */
export async function setDeleted(tx: Tx, row: ItemRow, deletedMs: number | null, by: string, at: number): Promise<void> {
  try {
    await tx`update vault_items set deleted_ms = ${deletedMs}, updated_ms = ${at}, updated_by = ${by} where item_id = ${row.itemId}`;
  } catch (e) {
    if (taken(e)) throw nameTaken(row.envName, "Delete or rename that one first.");
    throw e;
  }
}

/**
 * Removes an item for good, with its deliveries. The item is locked first, which a pass recording a delivery of it holds
 * (./deliver.ts `stillThere`), and goes last: a delivery is found by whose item it is.
 */
export async function purge(tx: Tx, itemId: string): Promise<void> {
  const [item] = await tx`select 1 from vault_items where item_id = ${itemId} for update`;
  if (!item) return;
  await forEveryBot(tx, "an item goes with its deliveries to every bot", () => tx`delete from vault_deliveries where item_id = ${itemId}`.execute());
  await tx`delete from vault_items where item_id = ${itemId}`;
}

/**
 * Every item of the team, the trash too, from under `from` to under `to` (a rotation): only each item's data key is
 * wrapped again, its own ciphertext stays. Returns how many; throws, undoing all of it, when one doesn't open.
 */
export async function rewrapAll(tx: Tx, from: TeamKey, to: TeamKey): Promise<number> {
  const rows = await tx<{ item_id: string; version: string; sealed: Uint8Array }[]>`select item_id, version, sealed from vault_items for update`;
  for (const x of rows) {
    const sealed = rewrap(from.key, to.key, to.id, { itemId: x.item_id, version: Number(x.version) }, new Uint8Array(x.sealed));
    if (!sealed) throw damaged(x.item_id);
    await tx`update vault_items set sealed = ${Buffer.from(sealed)}, key_id = ${to.id} where item_id = ${x.item_id}`;
  }
  return rows.length;
}

// --- the audit log: one row per use, naming who, which item (and its label then), where and how. Never a value.

type RawAudit = {
  n: string;
  at_ms: string;
  item_id: string;
  action: AuditEntry["action"];
  outcome: AuditEntry["outcome"];
  person_id: string | null;
  device_id: string | null;
  machine_id: string | null;
  project_id: string | null;
  thread_id: string | null;
  task_id: string | null;
  workstream_id: string | null;
  data: AuditData | null;
};

const entryOf = (x: RawAudit): AuditEntry => ({
  n: Number(x.n),
  atMs: Number(x.at_ms),
  itemId: x.item_id,
  action: x.action,
  outcome: x.outcome,
  ...(x.person_id !== null ? { personId: x.person_id } : {}),
  ...(x.device_id !== null ? { deviceId: x.device_id } : {}),
  ...(x.machine_id !== null ? { machineId: x.machine_id } : {}),
  ...(x.project_id !== null ? { projectId: x.project_id } : {}),
  ...(x.thread_id !== null ? { threadId: x.thread_id } : {}),
  ...(x.task_id !== null ? { taskId: x.task_id } : {}),
  ...(x.workstream_id !== null ? { workstreamId: x.workstream_id } : {}),
  data: x.data ?? {},
});

export const SWEEP_JOB = "vault.sweep";
/** The hub's SWEEP_EVERY_MS. */
export const SWEEP_EVERY_SECONDS = 300;
/** The sweep's lease outlives a run's lease and its retries. */
export const SWEEP_HOLD_SECONDS = 3 * 3_600;

/**
 * Starts the team's sweep (./loops.ts) if none runs. It looks before it takes the lease: taking one that is held
 * changes nothing and still locks its row until this transaction ends, one more row for the team's writes to queue
 * on. So a write whose look crosses the sweep's last run, which ends the chain of an empty vault, starts none; the
 * next write does.
 */
async function ensureSweep(tx: Tx): Promise<void> {
  const held = await tx`select 1 from leases where name = ${SWEEP_JOB} and expires_at >= now()`;
  if (held.length > 0) return;
  const chain = randomUUID();
  if (await acquireLease(tx, SWEEP_JOB, chain, SWEEP_HOLD_SECONDS)) await addJob(tx, SWEEP_JOB, { chain }, SWEEP_EVERY_SECONDS);
}

/** Writes an audit row; returns its number. The team's sweep, which drops it one day, starts if none runs. */
export async function auditWrite(tx: Tx, e: NewAudit): Promise<number> {
  await ensureSweep(tx);
  const [x] = (await tx<{ n: string }[]>`
    insert into vault_audit (at_ms, item_id, action, outcome, person_id, device_id, machine_id, project_id, thread_id, task_id, workstream_id, data)
    values (${e.atMs}, ${e.itemId}, ${e.action}, ${e.outcome}, ${e.personId ?? null}, ${e.deviceId ?? null}, ${e.machineId ?? null}, ${e.projectId ?? null},
      ${e.threadId ?? null}, ${e.taskId ?? null}, ${e.workstreamId ?? null}, ${e.data}::jsonb)
    returning n`) as [{ n: string }];
  return Number(x.n);
}

/**
 * Newest first: rows `where` picks (its values `$1`…), before `before` (a row number).
 * Only what the asker sees: the vault's log tells of the bots of whoever reads it.
 */
export async function auditList(tx: Tx, where: string, params: (string | number)[], before: number | undefined, limit: number): Promise<AuditEntry[]> {
  const args = before !== undefined ? [...params, before] : [...params];
  const cond = before !== undefined ? `(${where}) and n < $${args.length}` : where;
  args.push(Math.max(1, Math.min(500, limit)));
  return (await tx.unsafe<RawAudit[]>(`select team_id, n, at_ms, item_id, action, outcome, person_id, device_id, machine_id, project_id, thread_id, task_id, workstream_id, data from vault_audit where ${cond} order by n desc limit $${args.length}`, args)).map(entryOf);
}
