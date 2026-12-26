// Writing items (vault_save, vault_delete, vault_restore, vault_move) and reading them as the apps list them.
// The tools and the old APIs' aliases (env vars, secret sinks, imports) all write through here, so every write checks
// the same scope rules and limits, keeps the Rust mirror, delivers variables and leaves its audit row.
import type { HumanRequest, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { openSealed } from "../../shared/sealed_box.ts";
import type { Hub } from "../api/hub.ts";
import { approvals } from "../approvals/index.ts";
import { parseContractSink } from "../approvals/sink.ts";
import { unknownProject } from "../api/refusals.ts";
import { allows } from "../auth/index.ts";
import { allowsEverywhere } from "../auth/allows.ts";
import { boxKey } from "../auth/box_key.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { ENV_TOTAL_MAX_BYTES, envTotalOver, PROJECT_ENV_MAX } from "../projects/settings.ts";
import { store as hubStore } from "../store/hub_store.ts";
import { deliveries, mirrorProjectRow } from "./deliver.ts";
import { checkEnvName, cleanSecret, cleanSites, LABEL_MAX, merge, type Meta, metaOf, type Secret, type VaultKind } from "./fields.ts";
import { type ItemRow, type Viewer, vault } from "./index.ts";
import { answerVar, isAnswer, orderFromAnswer, orderFromSink, type SaveSpec, sinkEnvName, updateApp } from "./item.ts";
import { sinkHeld } from "./sink_delivery.ts";
import { cleanUsedBy, namedOnly, narrowable, ordersOf, type Reach, refKey, shareable, type UsedBy, usedByOf } from "./share.ts";
import { type ItemDraft, ITEMS_MAX } from "./store.ts";

export { type SaveSpec, sinkEnvName } from "./item.ts";

/** What a save says, as vault_save takes it (its `sealed` already opened) or an alias builds it. */
/** `sealed` opened with the hub's box key: its bytes. */
export function openRawToHub(hub: Hub, sealed: string): Uint8Array {
  const bytes = openSealed(boxKey(hub), new Uint8Array(Buffer.from(sealed, "base64")));
  if (!bytes) throw new ToolError("invalid", "The value wasn't sealed to this workspace's key.", "Seal it to hubBoxKey from vault_status and try again.");
  return bytes;
}

/** `sealed` opened with the hub's box key: the JSON it holds. */
export function openToHub(hub: Hub, sealed: string): unknown {
  const bytes = openRawToHub(hub, sealed);
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new ToolError("invalid", "The sealed value isn't JSON.");
  } finally {
    bytes.fill(0);
  }
}

const by = (v: Viewer) => v.person ?? `key:${v.caller.keyId}`;


/** The vault item a `request_secret` env:/file: sink keeps its value in: the same file and the same secret key. */
export function sinkItem(hub: Hub, sink: { kind: "env" | "file"; machineId: string; path: string; secretKey: string }, project?: ProjectRef): ItemRow | undefined {
  return vault(hub)
    .store.select("kind = 'env' AND json_extract(meta, '$.sink.machineId') = ? AND json_extract(meta, '$.sink.path') = ?", [sink.machineId, sink.path])
    .filter((row) => !project || (row.machineId === project.machineId && row.projectId === project.projectId))
    .find((x) => x.meta.sink?.kind === sink.kind && x.meta.sink.secretKey === sink.secretKey);
}

export function moveSecret(hub: Hub, answer: HumanRequest, order: string, name: string): boolean {
  const sink = parseContractSink(answer.secret?.sink ?? "");
  if (!answer.secret || !sink || (sink.kind !== "file" && sink.kind !== "env")) return false;
  const row = sinkItem(hub, { ...sink, kind: sink.kind, secretKey: answer.secret.key }, answer.projectRef);
  if (!row || "fingerprint" in sinkHeld(hub, row)) return false;
  const draft = orderFromSink(answer, row, order, name);
  if (!draft) return false;
  checkEnvLimits(hub, draft, draft.meta.bytes ?? 0, row.itemId);
  const vt = vault(hub);
  const secret = vt.store.open(row);
  const moved = vt.store.update(row, draft, secret, "lead", hub.clock.now());
  after(hub, "request_secret", moved, secret, "move");
  return true;
}

/**
 * The value a person already gave for `answer` (its order's variable, the order open or closed since, or its env: or
 * file: sink's item), kept as variable `name` of the bot's order `order` too and delivered there: nobody enters it
 * again. False when the vault no longer keeps that value as it was given: the person is asked. Refused when the order
 * has another value under `name`, and when the vault keeps the value but can't open it now (locked): no form then.
 */
export function reuseSecret(hub: Hub, answer: HumanRequest, order: string, name: string): boolean {
  const vt = vault(hub);
  const secretKey = answer.secret?.key;
  if (secretKey === undefined) return false;
  const { machineId, projectId } = answer.projectRef;
  const orderVar = (w: string, n: string) =>
    vt.store.select("kind = 'env' AND scope = 'order' AND machine_id = ? AND project_id = ? AND workstream_id = ? AND env_name = ?", [machineId, projectId, w, n])[0];
  const at = answerVar(answer);
  const sink = parseContractSink(answer.secret?.sink ?? "");
  const row = at ? orderVar(at.order, at.name) : sink?.kind === "env" || sink?.kind === "file" ? sinkItem(hub, { ...sink, kind: sink.kind, secretKey }, answer.projectRef) : undefined;
  const draft = row && orderFromAnswer(answer, row, order, name);
  if (!row || !draft) return false;
  const have = orderVar(order, name);
  if (have) {
    // The order has it under this name already: nothing to write. Another value under the name is never written over.
    if (have.meta.secret === true && have.meta.fingerprint === row.meta.fingerprint) return true;
    throw new ToolError("invalid", `${order} has a variable ${name} with another value already.`, "Ask again with another envName.");
  }
  // Kept, but nothing opens it now: said so, since a form would have the person enter what they gave already.
  if (vt.keys.mode === "passphrase" && vt.keys.locked && vt.problem === undefined) {
    throw new ToolError(
      "failed",
      `The vault keeps ${secretKey} for this bot, but it is locked.`,
      "An owner or admin unlocks it in the app: Settings › Vault. Ask again then: nobody enters it again.",
      "vault_locked",
    );
  }
  vt.requireOpen();
  checkEnvLimits(hub, draft, draft.meta.bytes ?? 0);
  if (vt.store.count({ machineId, projectId }) >= ITEMS_MAX) throw new ToolError("invalid", `At most ${ITEMS_MAX} items fit here.`, "Delete some first.");
  const secret = vt.store.open(row);
  // The person who entered it made this one too: theirs to change or delete on the bot's Vault page, as the first was.
  const saved = vt.store.insert(draft, secret, row.createdBy, hub.clock.now());
  after(hub, "request_secret", saved, secret, "create");
  return true;
}

function checkLabel(label: string | undefined): string {
  const l = (label ?? "").trim();
  if (l === "" || l.length > LABEL_MAX || /[\r\n]/.test(l)) throw new ToolError("invalid", `A label is 1 to ${LABEL_MAX} characters on one line.`);
  return l;
}

/** A project `v` may put a variable in. */
function projectFor(hub: Hub, v: Viewer, machineId: string | undefined, projectId: string | undefined): ProjectRef {
  if (machineId === undefined || projectId === undefined) throw new ToolError("invalid", "A variable names its machineId and projectId.");
  const r = { machineId, projectId };
  if (v.system) return r;
  if (!hubStore(hub).projectGet(r)) throw unknownProject(r);
  if (!allows(v.caller, "operate", r.machineId)) {
    throw new ToolError("forbidden", `You can't change ${r.projectId}'s variables.`, "Ask someone who operates the bot.");
  }
  return r;
}

/**
 * The scope fields of a new item, checked against who asks. A login, card or address names no scope: it goes in the
 * team vault. One that names a person's, the hub's or a project's level comes from an app older than the hub.
 */
function scopeOf(hub: Hub, v: Viewer, s: SaveSpec, kind: VaultKind): Pick<ItemDraft, "scope" | "personId" | "machineId" | "projectId" | "workstreamId"> {
  if (kind !== "env") {
    if (s.scope !== undefined) throw updateApp();
    return { scope: "hub", ...(v.person !== undefined ? { personId: v.person } : {}) };
  }
  switch (s.scope) {
    case undefined:
      throw new ToolError("invalid", "A variable names its bot: scope project, machineId and projectId.");
    case "person":
      throw updateApp();
    case "hub":
      throw new ToolError("invalid", "Variables belong to a bot or an order, not the team vault.");
    case "project":
      return { scope: "project", ...projectFor(hub, v, s.machineId, s.projectId) };
    case "order": {
      const r = projectFor(hub, v, s.machineId, s.projectId);
      const w = s.workstreamId;
      const order = w !== undefined && /^W[1-9][0-9]{0,9}$/.test(w) ? workstreamGet(hub.db.conn, w) : undefined;
      if (!v.system && (!order || order.projectRef.machineId !== r.machineId || order.projectRef.projectId !== r.projectId || order.state !== "open")) {
        throw new ToolError("invalid", `${w ?? "That"} is no open order of ${r.projectId}.`, "Name an open order of the bot.");
      }
      return { scope: "order", ...r, workstreamId: w! };
    }
  }
}

/** A project's variables, after `row` is saved, stay within today's limits (100, and 512 KiB together). */
function checkEnvLimits(hub: Hub, row: Pick<ItemDraft, "scope" | "machineId" | "projectId" | "workstreamId" | "envName" | "meta">, bytes: number, replacing?: string): void {
  if ((row.scope !== "project" && row.scope !== "order") || row.meta.sink) return;
  const others = vault(hub)
    .store.select("kind = 'env' AND scope = ? AND machine_id = ? AND project_id = ? AND ifnull(workstream_id, '') = ?", [
      row.scope,
      row.machineId!,
      row.projectId!,
      row.workstreamId ?? "",
    ])
    .filter((x) => x.itemId !== replacing && !x.meta.sink);
  if (others.length + 1 > PROJECT_ENV_MAX) {
    throw new ToolError("invalid", `A ${row.scope} takes at most ${PROJECT_ENV_MAX} variables.`, "Remove some first.");
  }
  const total = others.reduce((n, x) => n + (x.meta.bytes ?? 0), bytes);
  if (total > ENV_TOTAL_MAX_BYTES) throw new ToolError("invalid", envTotalOver(total), "Remove or shorten some, or put large values in files on the machine.");
}

function checkBilling(hub: Hub, v: Viewer, id: string | undefined): void {
  if (id === undefined) return;
  const a = vault(hub).store.get(id);
  if (!a || a.kind !== "address" || a.scope !== "hub" || a.deletedMs !== undefined) {
    throw new ToolError("invalid", `${id} isn't an address in the team vault.`, "Pick one of the team vault's addresses.");
  }
}

/** Saves a new item or a change to one; returns its row. Never logs or returns a value. */
export function saveItem(hub: Hub, v: Viewer, s: SaveSpec, action: "create" | "update" | "import" | "adopt" = s.itemId ? "update" : "create"): ItemRow {
  const vt = vault(hub);
  vt.requireOpen();
  const now = hub.clock.now();
  if (s.sites !== undefined) s.sites = cleanSites(s.sites);
  const sharing = s.usedBy !== undefined && (s.usedBy === "all" || s.usedBy.length > 0);
  const notShareable = () => new ToolError("invalid", "Only a bot's own variables are shared with other bots.", "Leave Used by at this bot.");
  if (s.reach !== undefined && s.reach !== "all" && s.reach !== "orders") throw new ToolError("invalid", "reach: all or orders.");
  if (s.itemId !== undefined) {
    const row = vt.visible(v, s.itemId);
    if (sharing && !shareable(row)) throw notShareable();
    if (!vt.canEdit(v, row)) throw new ToolError("forbidden", `You can't change ${row.label}.`, "Ask its creator or an admin.");
    if (sharing) checkTargets(hub, v, row.label, { machineId: row.machineId!, projectId: row.projectId! }, usedByOf(row.meta), s.usedBy!);
    // A closed order's variable is here only as the bot's kept answer to a key (loops.ts `dropClosed`): changed, it
    // would be no answer any more and go with the next sweep, so the change is refused instead of saved and lost.
    if (!v.system && row.scope === "order" && workstreamGet(hub.db.conn, row.workstreamId ?? "")?.state !== "open") {
      throw new ToolError("invalid", `${row.label}'s order is closed, so it can't change: it is kept as it was entered, for the bot's next order.`, "Delete it, and enter the new value when the bot asks for it again.");
    }
    // Making a secret variable plain shows its value in every list: only who may reveal it does.
    const newValue = typeof s.fields === "object" && s.fields !== null && "value" in s.fields;
    if (row.meta.secret === true && s.secret === false && !newValue && !vt.canShow(v, row)) {
      throw new ToolError("forbidden", `You can't make ${row.label} plain: its value would show.`, "Its creator or an admin can; or give it a new value.");
    }
    const secret: Secret = s.fields === undefined ? vt.store.open(row) : merge(row.kind, vt.store.open(row), s.fields);
    let envName = row.envName;
    if (row.kind === "env" && !row.meta.sink && s.envName !== undefined && s.envName !== row.envName) {
      checkEnvName(s.envName);
      envName = s.envName;
    }
    checkBilling(hub, v, s.billingAddress);
    const meta = metaOf(row.kind, secret, {
      sites: s.sites ?? row.meta.sites,
      secret: s.secret ?? row.meta.secret,
      billingAddress: s.billingAddress ?? row.meta.billingAddress,
      source: row.meta.source,
      ...(row.meta.sink ? { sink: row.meta.sink } : {}),
      ...(row.meta.usedBy !== undefined ? { usedBy: row.meta.usedBy } : {}),
      // Kept for the orders that name it, as it was, unless this save says who gets it.
      ...(s.reach === "orders" ? { orders: ordersOf(row.meta) } : s.reach === undefined && namedOnly(row) ? { orders: ordersOf(row.meta) } : {}),
    } as Partial<Meta>);
    const draft: ItemDraft = {
      kind: row.kind,
      scope: row.scope,
      ...(row.personId !== undefined ? { personId: row.personId } : {}),
      ...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
      ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
      ...(row.workstreamId !== undefined ? { workstreamId: row.workstreamId } : {}),
      ...(envName !== undefined ? { envName } : {}),
      label: row.kind === "env" && !row.meta.sink ? envName! : checkLabel(s.label ?? row.label),
      meta,
    };
    if (row.kind === "env") checkEnvLimits(hub, draft, meta.bytes ?? 0, row.itemId);
    if ((s.reach === "orders" || (s.reach === undefined && namedOnly(row))) && !narrowable({ ...row, meta })) throw notNarrowable(s.reach === undefined);
    const saved = vt.store.update(row, draft, secret, by(v), now);
    if (namedOnly(saved) !== namedOnly(row)) reachChanged(hub, saved, { viewer: v });
    if (envName !== row.envName && row.kind === "env") mirrorProjectRow(hub, row, undefined, true);
    after(hub, v, saved, secret, action, s.held, s.agent);
    return s.usedBy !== undefined ? setUsedBy(hub, saved, s.usedBy, { viewer: v }).row : saved;
  }
  const kind = s.kind;
  if (kind === undefined) throw new ToolError("invalid", "A new item names its kind.");
  const scope = scopeOf(hub, v, s, kind);
  if (sharing && (kind !== "env" || scope.scope !== "project" || s.sink !== undefined)) throw notShareable();
  if (s.reach === "orders" && (kind !== "env" || scope.scope !== "project" || s.sink !== undefined || s.secret === false)) throw notNarrowable(false);
  const secret = cleanSecret(kind, s.fields);
  if (kind === "env") {
    if (s.sink) s.envName = sinkEnvName(s.sink);
    else {
      if (s.envName === undefined) throw new ToolError("invalid", "A variable names its envName.");
      checkEnvName(s.envName);
    }
    if (secret.value === undefined) secret.value = "";
  }
  checkBilling(hub, v, s.billingAddress);
  const meta = metaOf(kind, secret, {
    ...(s.sites !== undefined ? { sites: s.sites } : {}),
    ...(s.secret !== undefined ? { secret: s.secret } : {}),
    ...(s.billingAddress !== undefined ? { billingAddress: s.billingAddress } : {}),
    ...(s.source !== undefined ? { source: s.source } : {}),
    ...(s.sink !== undefined ? { sink: s.sink } : {}),
    ...(s.reach === "orders" ? { orders: [] } : {}),
  });
  const label = s.sink ? checkLabel(s.sink.envName ?? s.sink.secretKey ?? s.sink.path) : kind === "env" ? s.envName! : checkLabel(s.label);
  const draft: ItemDraft = { kind, ...scope, ...(kind === "env" ? { envName: s.envName! } : {}), label, meta };
  if (kind === "env") checkEnvLimits(hub, draft, meta.bytes ?? 0);
  if (sharing) checkTargets(hub, v, label, { machineId: scope.machineId!, projectId: scope.projectId! }, [], s.usedBy!);
  const cap = scope.machineId ? vt.store.count({ machineId: scope.machineId, projectId: scope.projectId! }) : vt.store.count("team");
  if (cap >= ITEMS_MAX) throw new ToolError("invalid", `At most ${ITEMS_MAX} items fit here.`, "Delete some first.");
  const saved = vt.store.insert(draft, secret, by(v), now);
  after(hub, v, saved, secret, action, s.held, s.agent);
  if (namedOnly(saved)) reachChanged(hub, saved, { viewer: v });
  return sharing ? setUsedBy(hub, saved, s.usedBy!, { viewer: v }).row : saved;
}

/** Why a variable can't be kept for the orders that name it; `plain` when a save would make one that is so plain. */
const notNarrowable = (plain: boolean) =>
  plain
    ? new ToolError("invalid", "A variable kept for the orders that name it stays secret: a plain one's value shows in every list.", "Give it to every agent first, or leave it secret.")
    : new ToolError("invalid", "Only a bot's own secret variable is kept for the orders that name it.", "Leave it for every agent, or make it secret.");

/** What every write does after it: the audit row, the event, the Rust mirror and the variables' delivery. */
function after(
  hub: Hub,
  actor: Viewer | "request_secret",
  row: ItemRow,
  secret: Secret | undefined,
  action: "create" | "update" | "import" | "adopt" | "delete" | "restore" | "move",
  held = false,
  agent?: SaveSpec["agent"],
): void {
  const vt = vault(hub);
  const v = actor === "request_secret" ? undefined : actor;
  const order = row.workstreamId ?? agent?.workstreamId;
  vt.used({
    atMs: hub.clock.now(),
    itemId: row.itemId,
    action,
    outcome: "ok",
    ...(v?.person !== undefined ? { personId: v.person } : {}),
    ...(v?.human ? { deviceId: v.caller.keyId } : {}),
    ...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
    ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
    ...(agent?.taskId !== undefined ? { taskId: agent.taskId } : {}),
    ...(order !== undefined ? { workstreamId: order } : {}),
    data: {
      label: row.label,
      kind: row.kind,
      ...(actor === "request_secret" ? { via: actor } : {}),
      ...(row.envName !== undefined ? { names: [row.envName] } : {}),
      ...(agent ? { via: "vault_store", ...(agent.note !== undefined ? { message: agent.note } : {}) } : {}),
    },
  });
  vt.changed(row);
  if (row.kind !== "env") return;
  mirrorProjectRow(hub, row, row.meta.secret ? undefined : secret?.value, action === "delete");
  if (!held) redeliver(hub, row);
}

/**
 * Sends the variable's machines what changed, in the background: an offline one catches up when it links. A shared
 * one's are its bots' machines too, those it was shared with before (`was`) as well, and every machine for "all".
 */
export function redeliver(hub: Hub, row: Pick<ItemRow, "machineId" | "meta">, was?: Meta["usedBy"]): void {
  const d = deliveries(hub);
  const users = [row.meta.usedBy, was];
  const run = users.includes("all")
    ? d.reconcileAll()
    : Promise.all(
        [...new Set([row.machineId, row.meta.sink?.machineId, ...users.flatMap((u) => (Array.isArray(u) ? u.map((x) => x.machineId) : []))])]
          .filter((m): m is string => m !== undefined)
          .map((m) => d.reconcile(m)),
      );
  void run.catch((e) => console.warn("vault: a delivery failed:", (e as Error).message));
}

export function deleteItem(hub: Hub, v: Viewer, itemId: string, purge: boolean): number | undefined {
  const vt = vault(hub);
  const now = hub.clock.now();
  if (purge) {
    const row = vt.visible(v, itemId, true);
    if (!vt.canEdit(v, row)) throw new ToolError("forbidden", `You can't delete ${row.label}.`, "Ask its creator or an admin.");
    vt.store.purge(itemId);
    vt.changed(row);
    return undefined;
  }
  const row = vt.visible(v, itemId);
  if (!vt.canEdit(v, row)) throw new ToolError("forbidden", `You can't delete ${row.label}.`, "Ask its creator or an admin.");
  vt.store.setDeleted(itemId, now, by(v), now);
  after(hub, v, { ...row, deletedMs: now }, undefined, "delete");
  if (hub.db.conn.query("SELECT 1 FROM project_settings WHERE card_ref = ?").get(`vault:${itemId}`)) {
    hub.db.conn.query("UPDATE project_settings SET card_ref = NULL WHERE card_ref = ?").run(`vault:${itemId}`);
  }
  return now;
}

export function restoreItem(hub: Hub, v: Viewer, itemId: string): ItemRow {
  const vt = vault(hub);
  const row = vt.visible(v, itemId, true);
  if (!vt.canEdit(v, row)) throw new ToolError("forbidden", `You can't restore ${row.label}.`, "Ask its creator or an admin.");
  // A closed order's variable is kept only as the bot's answer to a key (./loops.ts `dropClosed`): restored as anything
  // else it would go with the next sweep, so the restore is refused and it stays in the trash.
  if (row.scope === "order" && workstreamGet(hub.db.conn, row.workstreamId ?? "")?.state !== "open") {
    const { deletedMs: _, ...live } = row;
    const answers = row.machineId !== undefined && row.projectId !== undefined ? [...approvals(hub).answers({ machineId: row.machineId, projectId: row.projectId }).values()] : [];
    if (!answers.some((answer) => isAnswer(answer, live))) {
      throw new ToolError("invalid", `${row.label} can't be restored: its order is closed, and it isn't the value the bot's next order would get.`, "It stays in the trash for its 30 days. Enter the value again when the bot asks for it.");
    }
  }
  const now = hub.clock.now();
  try {
    vt.store.setDeleted(itemId, null, by(v), now);
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw new ToolError("invalid", `There is a variable ${row.envName} here already.`, "Delete or rename that one first.");
    throw e;
  }
  const restored = vt.store.get(itemId)!;
  after(hub, v, restored, row.kind === "env" && !row.meta.secret ? vt.store.open(restored) : undefined, "restore");
  return restored;
}

/**
 * `vault_move`: an item set aside by the one-team-vault migration, by its owner, into the team vault (a login, card or
 * address) or into a project as its variable. Sealed again under its new scope.
 */
export function moveItem(hub: Hub, v: Viewer, itemId: string, to: { machineId?: string; projectId?: string }): ItemRow {
  const vt = vault(hub);
  vt.requireOpen();
  const row = vt.visible(v, itemId);
  if (row.scope !== "person" || row.personId !== v.person) {
    throw new ToolError("invalid", `${row.label} isn't set aside.`, "Only an item set aside at the upgrade moves.");
  }
  let scope: Pick<ItemDraft, "scope" | "personId" | "machineId" | "projectId">;
  if (row.kind === "env") {
    scope = { scope: "project", ...projectFor(hub, v, to.machineId, to.projectId) };
  } else {
    if (to.machineId !== undefined || to.projectId !== undefined) throw new ToolError("invalid", "A login, card or address moves to the team vault, not to a bot.");
    scope = { scope: "hub", personId: v.person! };
  }
  const draft: ItemDraft = { kind: row.kind, ...scope, ...(row.envName !== undefined ? { envName: row.envName } : {}), label: row.label, meta: row.meta };
  if (row.kind === "env") checkEnvLimits(hub, draft, row.meta.bytes ?? 0, row.itemId);
  const cap = scope.machineId ? vt.store.count({ machineId: scope.machineId, projectId: scope.projectId! }) : vt.store.count("team");
  if (cap >= ITEMS_MAX) throw new ToolError("invalid", `At most ${ITEMS_MAX} items fit here.`, "Delete some first.");
  const secret = vt.store.open(row);
  const moved = vt.store.update(row, draft, secret, by(v), hub.clock.now());
  after(hub, v, moved, secret, "move");
  return moved;
}

/** An item as the apps list it: metadata only, a plain variable's value, and what the caller may do with it. */
export function summary(hub: Hub, v: Viewer, row: ItemRow): Record<string, unknown> {
  const vt = vault(hub);
  let value: string | undefined;
  if (row.kind === "env" && row.meta.secret === false && !vt.keys.locked) {
    try {
      value = vt.store.open(row).value;
    } catch {}
  }
  return {
    itemId: row.itemId,
    kind: row.kind,
    scope: row.scope,
    label: row.label,
    meta: row.meta,
    ...(row.envName !== undefined ? { envName: row.envName } : {}),
    ...(row.personId !== undefined ? { personId: row.personId } : {}),
    ...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
    ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
    ...(row.workstreamId !== undefined ? { workstreamId: row.workstreamId } : {}),
    ...(value !== undefined ? { value } : {}),
    version: row.version,
    createdMs: row.createdMs,
    updatedMs: row.updatedMs,
    updatedBy: row.updatedBy,
    ...(row.deletedMs !== undefined ? { deletedMs: row.deletedMs } : {}),
    canEdit: vt.canEdit(v, row),
    canReveal: vt.canReveal(v, row),
  };
}

/** Who changes a variable's users, for its audit rows. */
export type ShareBy = { viewer?: Viewer; by?: string; personId?: string; taskId?: string; via?: string };

const targetsOf = (u: UsedBy) => (u === "all" ? ["*"] : u.map(refKey));

/**
 * Whether `owner`'s variable `label`, used by `was`, may come to be used by `next`: every bot named is one of the
 * workspace's, and a person (`v`) gives it only to bots they operate: each bot it didn't reach before on a machine
 * they operate, every bot with Operate on every machine. A bot that has it keeps it and taking one away asks nothing
 * more; a lead's call names no person's device, and is its bot's own.
 */
function checkTargets(hub: Hub, v: Viewer | undefined, label: string, owner: ProjectRef, was: UsedBy, next: UsedBy): void {
  if (next !== "all") for (const r of next) if (!hubStore(hub).projectGet(r)) throw unknownProject(r);
  const usedBy = cleanUsedBy(next, owner);
  if (!v || usedBy === undefined || was === "all") return;
  if (usedBy === "all") {
    if (allowsEverywhere(v.caller, "operate")) return;
    throw new ToolError("forbidden", `You can't share ${label} with all bots: that needs Operate on every machine.`, "Name the bots you operate, or ask an owner or admin of the workspace.");
  }
  const closed = usedBy.find((r) => !was.some((x) => refKey(x) === refKey(r)) && !allows(v.caller, "operate", r.machineId));
  if (closed) {
    throw new ToolError("forbidden", `You can't share ${label} with ${hubStore(hub).projectGet(closed)?.title ?? closed.projectId}: that needs Operate on its machine.`, "Ask someone who operates that bot.");
  }
}

/**
 * Sets which bots use a bot's own variable (share.ts): `next` "all", the bots it names, or [] for its own bot only.
 * Checks every named bot is one of the workspace's, writes the metadata alone (the value stays sealed as it was), one
 * `share` row for the bots it gained and one `unshare` row for those it lost, and delivers to every machine concerned.
 * Returns the row as saved and what it was before.
 */
export function setUsedBy(hub: Hub, row: ItemRow, next: UsedBy, who: ShareBy): { row: ItemRow; was: UsedBy } {
  const vt = vault(hub);
  if (!shareable(row)) throw new ToolError("invalid", `${row.label} isn't a bot's own variable: only those are shared with other bots.`);
  const owner = { machineId: row.machineId!, projectId: row.projectId! };
  const was = usedByOf(row.meta);
  checkTargets(hub, who.viewer, row.label, owner, was, next);
  const usedBy = cleanUsedBy(next, owner);
  const before = new Set(targetsOf(was));
  const after_ = new Set(targetsOf(usedBy ?? []));
  const gained = [...after_].filter((t) => !before.has(t));
  const lost = [...before].filter((t) => !after_.has(t));
  if (gained.length === 0 && lost.length === 0) return { row, was };
  const { usedBy: _, ...rest } = row.meta;
  const meta = { ...rest, ...(usedBy !== undefined ? { usedBy } : {}) };
  const now = hub.clock.now();
  const saved = vt.store.setMeta(row, meta, who.viewer ? by(who.viewer) : (who.by ?? "system"), now);
  const personId = who.viewer?.person ?? who.personId;
  for (const [action, to] of [["share", gained], ["unshare", lost]] as const) {
    if (to.length === 0) continue;
    vt.used({
      atMs: now,
      itemId: row.itemId,
      action,
      outcome: "ok",
      ...(personId !== undefined ? { personId } : {}),
      ...(who.viewer?.human ? { deviceId: who.viewer.caller.keyId } : {}),
      machineId: owner.machineId,
      projectId: owner.projectId,
      ...(who.taskId !== undefined ? { taskId: who.taskId } : {}),
      data: { label: row.label, kind: row.kind, names: [row.envName!], to, ...(who.via !== undefined ? { via: who.via } : {}) },
    });
  }
  vt.changed(saved);
  redeliver(hub, saved, was);
  return { row: saved, was };
}

/** The audit row of a variable's change of reach, or of an order naming it. Never a value. */
function reachChanged(hub: Hub, row: ItemRow, who: ShareBy, order?: string): void {
  const vt = vault(hub);
  const personId = who.viewer?.person ?? who.personId;
  vt.used({
    atMs: hub.clock.now(),
    itemId: row.itemId,
    action: order !== undefined ? "named_for_order" : namedOnly(row) ? "kept_for_orders" : "for_every_agent",
    outcome: "ok",
    ...(personId !== undefined ? { personId } : {}),
    ...(who.viewer?.human ? { deviceId: who.viewer.caller.keyId } : {}),
    machineId: row.machineId!,
    projectId: row.projectId!,
    ...(who.taskId !== undefined ? { taskId: who.taskId } : {}),
    ...(order !== undefined ? { workstreamId: order } : {}),
    data: { label: row.label, kind: row.kind, names: [row.envName!], ...(who.via !== undefined ? { via: who.via } : {}) },
  });
}

/**
 * Sets who gets a bot's own secret variable (share.ts): every agent ("all"), or only the agents of the orders that name
 * it ("orders"). Writes the metadata alone (the value stays sealed as it was) and one audit row, and delivers: kept
 * for named orders, the variable leaves its bots' files at the next pass. Returns the row as saved.
 */
export function setReach(hub: Hub, row: ItemRow, reach: Reach, who: ShareBy): ItemRow {
  const vt = vault(hub);
  if (reach !== "all" && reach !== "orders") throw new ToolError("invalid", "reach: all or orders.");
  if ((reach === "orders") === namedOnly(row)) return row;
  if (reach === "orders" && !narrowable(row)) throw notNarrowable(false);
  const { orders: _, ...rest } = row.meta;
  const meta: Meta = reach === "orders" ? { ...rest, orders: [] } : rest;
  const saved = vt.store.setMeta(row, meta, who.viewer ? by(who.viewer) : (who.by ?? "system"), hub.clock.now());
  reachChanged(hub, saved, who);
  vt.changed(saved);
  redeliver(hub, saved);
  return saved;
}

/**
 * An open order names a variable kept for named orders: its agents get it, in the order's file, until it closes.
 * `order` is checked by the caller. Returns the row as saved; unchanged when the order names it already.
 */
export function nameOrder(hub: Hub, row: ItemRow, order: string, who: ShareBy): ItemRow {
  const vt = vault(hub);
  const orders = ordersOf(row.meta);
  if (!namedOnly(row) || orders.includes(order)) return row;
  const saved = vt.store.setMeta(row, { ...row.meta, orders: [...orders, order] }, who.viewer ? by(who.viewer) : (who.by ?? "system"), hub.clock.now());
  reachChanged(hub, saved, who, order);
  vt.changed(saved);
  redeliver(hub, saved);
  return saved;
}
