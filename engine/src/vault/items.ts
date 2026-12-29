// Writing items (vault_save, vault_delete, vault_restore, vault_move) and reading them as the apps list them:
// the hub's vault/items.ts. Every write checks the same scope rules and limits, keeps the project's `project_env`
// row beside a project variable, leaves its audit row and events and queues the variable's way to its machines
// (./deliver.ts), all in the call's transaction.
import type { HumanRequest, ProjectRef } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { checkEnvName, cleanSecret, cleanSites, LABEL_MAX, type Meta, merge, metaOf, type Secret, type VaultKind } from "fleetd/hub/vault/fields";
import { keyAnswers } from "fleetd/hub/approvals/outcome";
import { kindText, projectKey } from "fleetd/hub/approvals/request";
import { isAnswer, type ItemDraft, type ItemRow, ITEMS_MAX, orderFromAnswer, orderFromSink, type SaveSpec, sinkEnvName, updateApp } from "fleetd/hub/vault/item";
import { namedOnly, narrowable, ordersOf, type Reach } from "fleetd/hub/vault/share";
import { ToolError } from "fleetd/shared/errors";
import { allows, projectExists, type Run, unknownProject } from "../area.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { canEdit, canReveal, canShow, changed, used, type Viewer, visible } from "./access.ts";
import { redeliver, sinkCanMove } from "./deliver.ts";
import { cardForget, ENV_TOTAL_MAX_BYTES, envApply, envTotalOver, PROJECT_ENV_MAX } from "../projects/settings.ts";
import { count, get, insert, open, purge, select, setDeleted, update, updateMeta, type Vault } from "./store.ts";
import { type At, openBox } from "./team_keys.ts";

/** One vault call: its transaction and the team's key (./store.ts), the clock, and who asks. */
export type On = Vault & { readonly clock: Run["clock"]; readonly v: Viewer };
type Write = On | (Vault & { readonly clock: Run["clock"]; readonly v: "request_secret" });

/** `sealed` opened with the team's box key (the apps' `hubBoxKey`): its bytes. */
export async function openRawToHub(at: At, sealed: string): Promise<Uint8Array> {
  const bytes = await openBox(at, new Uint8Array(Buffer.from(sealed, "base64")));
  if (!bytes) throw new ToolError("invalid", "The value wasn't sealed to this workspace's key.", "Seal it to hubBoxKey from vault_status and try again.");
  return bytes;
}

/** `sealed` opened with the team's box key: the JSON it holds. */
export async function openToHub(at: At, sealed: string): Promise<unknown> {
  const bytes = await openRawToHub(at, sealed);
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new ToolError("invalid", "The sealed value isn't JSON.");
  } finally {
    bytes.fill(0);
  }
}

const by = (v: Viewer) => v.person ?? `key:${v.caller.keyId}`;

function checkLabel(label: string | undefined): string {
  const l = (label ?? "").trim();
  if (l === "" || l.length > LABEL_MAX || /[\r\n]/.test(l)) throw new ToolError("invalid", `A label is 1 to ${LABEL_MAX} characters on one line.`);
  return l;
}

/** A project `v` may put a variable in. */
async function projectFor({ tx, v }: On, machineId: string | undefined, projectId: string | undefined): Promise<ProjectRef> {
  if (machineId === undefined || projectId === undefined) throw new ToolError("invalid", "A variable names its machineId and projectId.");
  const r = { machineId, projectId };
  if (!(await projectExists(tx, r))) throw unknownProject(r);
  if (!allows(v.caller, "operate", r.machineId)) {
    throw new ToolError("forbidden", `You can't change ${r.projectId}'s variables.`, "Ask someone who operates the bot.");
  }
  return r;
}

/**
 * The scope fields of a new item, checked against who asks. A login, card or address names no scope: it goes in the
 * team vault. One that names a person's, the hub's or a project's level comes from an app older than the hub.
 */
async function scopeOf(on: On, s: SaveSpec, kind: VaultKind): Promise<Pick<ItemDraft, "scope" | "personId" | "machineId" | "projectId" | "workstreamId">> {
  const { tx, v } = on;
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
      throw new ToolError("invalid", "Variables belong to a bot or an order, not the workspace vault.");
    case "project":
      return { scope: "project", ...(await projectFor(on, s.machineId, s.projectId)) };
    case "order": {
      const r = await projectFor(on, s.machineId, s.projectId);
      const w = s.workstreamId;
      const order = w !== undefined && /^W[1-9][0-9]{0,9}$/.test(w) ? await workstreamGet(tx, w) : undefined;
      if (!order || order.projectRef.machineId !== r.machineId || order.projectRef.projectId !== r.projectId || order.state !== "open") {
        throw new ToolError("invalid", `${w ?? "That"} is no open order of ${r.projectId}.`, "Name an open order of the bot.");
      }
      return { scope: "order", ...r, workstreamId: w as string };
    }
  }
}

/** A project's variables, after `row` is saved, stay within the hub's limits (100, and 512 KiB together). */
async function checkEnvLimits({ tx }: Write, row: Pick<ItemDraft, "scope" | "machineId" | "projectId" | "workstreamId" | "meta">, bytes: number, replacing?: string): Promise<void> {
  if ((row.scope !== "project" && row.scope !== "order") || row.meta.sink) return;
  const others = (
    await select(tx, "kind = 'env' and scope = $1 and machine_id = $2 and project_id = $3 and coalesce(workstream_id, '') = $4", [
      row.scope,
      row.machineId as string,
      row.projectId as string,
      row.workstreamId ?? "",
    ])
  ).filter((x) => x.itemId !== replacing && !x.meta.sink);
  if (others.length + 1 > PROJECT_ENV_MAX) {
    throw new ToolError("invalid", `A ${row.scope} takes at most ${PROJECT_ENV_MAX} variables.`, "Remove some first.");
  }
  const total = others.reduce((n, x) => n + (x.meta.bytes ?? 0), bytes);
  if (total > ENV_TOTAL_MAX_BYTES) throw new ToolError("invalid", envTotalOver(total), "Remove or shorten some, or put large values in files on the machine.");
}

async function checkBilling({ tx }: On, id: string | undefined): Promise<void> {
  if (id === undefined) return;
  const a = await get(tx, id);
  if (!a || a.kind !== "address" || a.scope !== "hub" || a.deletedMs !== undefined) {
    throw new ToolError("invalid", `${id} isn't an address in the workspace vault.`, "Pick one of the workspace vault's addresses.");
  }
}

/** Saves a new item or a change to one; returns its row. Never logs or returns a value. */
export async function saveItem(on: On, s: SaveSpec, action: "create" | "update" | "import" | "adopt" = s.itemId ? "update" : "create"): Promise<ItemRow> {
  const { tx, v } = on;
  const now = on.clock.now();
  if (s.sites !== undefined) s.sites = cleanSites(s.sites);
  if (s.reach !== undefined && s.reach !== "all" && s.reach !== "orders") throw new ToolError("invalid", "reach: all or orders.");
  if (s.itemId !== undefined) {
    const row = await visible(tx, v, s.itemId);
    if (!canEdit(v, row)) throw new ToolError("forbidden", `You can't change ${row.label}.`, "Ask its creator or an admin.");
    // A closed order's variable is here only as the bot's kept answer to a key (./loops.ts `dropClosed`): changed, it
    // would be no answer any more and go with the next sweep, so the change is refused instead of saved and lost.
    if (row.scope === "order" && (await workstreamGet(tx, row.workstreamId ?? ""))?.state !== "open") {
      throw new ToolError("invalid", `${row.label}'s order is closed, so it can't change: it is kept as it was entered, for the bot's next order.`, "Delete it, and enter the new value when the bot asks for it again.");
    }
    // Making a secret variable plain shows its value in every list: only who may reveal it does.
    const newValue = typeof s.fields === "object" && s.fields !== null && "value" in s.fields;
    if (row.meta.secret === true && s.secret === false && !newValue && !canShow(v, row)) {
      throw new ToolError("forbidden", `You can't make ${row.label} plain: its value would show.`, "Its creator or an admin can; or give it a new value.");
    }
    const secret: Secret = s.fields === undefined ? open(on, row) : merge(row.kind, open(on, row), s.fields);
    let envName = row.envName;
    if (row.kind === "env" && !row.meta.sink && s.envName !== undefined && s.envName !== row.envName) {
      checkEnvName(s.envName);
      envName = s.envName;
    }
    await checkBilling(on, s.billingAddress);
    const meta = metaOf(row.kind, secret, {
      sites: s.sites ?? row.meta.sites,
      secret: s.secret ?? row.meta.secret,
      billingAddress: s.billingAddress ?? row.meta.billingAddress,
      source: row.meta.source,
      ...(row.meta.sink ? { sink: row.meta.sink } : {}),
      // Who uses it stays as it is: vault_save's `usedBy` sets it apart (./share.ts).
      ...(row.meta.usedBy !== undefined ? { usedBy: row.meta.usedBy } : {}),
      // Kept for the orders that name it, as it was, unless this save says who gets it.
      ...(s.reach === "orders" || (s.reach === undefined && namedOnly(row)) ? { orders: ordersOf(row.meta) } : {}),
    } as Partial<Meta>);
    const draft: ItemDraft = {
      kind: row.kind,
      scope: row.scope,
      ...(row.personId !== undefined ? { personId: row.personId } : {}),
      ...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
      ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
      ...(row.workstreamId !== undefined ? { workstreamId: row.workstreamId } : {}),
      ...(envName !== undefined ? { envName } : {}),
      label: row.kind === "env" && !row.meta.sink ? (envName as string) : checkLabel(s.label ?? row.label),
      meta,
    };
    if (row.kind === "env") await checkEnvLimits(on, draft, meta.bytes ?? 0, row.itemId);
    if ((s.reach === "orders" || (s.reach === undefined && namedOnly(row))) && !narrowable({ ...row, meta })) throw notNarrowable(s.reach === undefined);
    const saved = await update(on, row, draft, secret, by(v), now);
    if (namedOnly(saved) !== namedOnly(row)) await reachChanged(on, saved, { viewer: v });
    if (envName !== row.envName && row.kind === "env") await mirrorProjectRow(on, row, undefined, true);
    await after(on, saved, secret, action, s.held, s.agent);
    return saved;
  }
  const kind = s.kind;
  if (kind === undefined) throw new ToolError("invalid", "A new item names its kind.");
  const scope = await scopeOf(on, s, kind);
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
  await checkBilling(on, s.billingAddress);
  const meta = metaOf(kind, secret, {
    ...(s.sites !== undefined ? { sites: s.sites } : {}),
    ...(s.secret !== undefined ? { secret: s.secret } : {}),
    ...(s.billingAddress !== undefined ? { billingAddress: s.billingAddress } : {}),
    ...(s.source !== undefined ? { source: s.source } : {}),
    ...(s.sink !== undefined ? { sink: s.sink } : {}),
    ...(s.reach === "orders" ? { orders: [] } : {}),
  });
  const label = s.sink ? checkLabel(s.sink.envName ?? s.sink.secretKey ?? s.sink.path) : kind === "env" ? (s.envName as string) : checkLabel(s.label);
  const draft: ItemDraft = { kind, ...scope, ...(kind === "env" ? { envName: s.envName as string } : {}), label, meta };
  if (kind === "env") await checkEnvLimits(on, draft, meta.bytes ?? 0);
  const cap = await count(tx, scope.machineId ? { machineId: scope.machineId, projectId: scope.projectId as string } : "team");
  if (cap >= ITEMS_MAX) throw new ToolError("invalid", `At most ${ITEMS_MAX} items fit here.`, "Delete some first.");
  const saved = await insert(on, draft, secret, by(v), now);
  await after(on, saved, secret, action, s.held, s.agent);
  if (namedOnly(saved)) await reachChanged(on, saved, { viewer: v });
  return saved;
}

/** Why a variable can't be kept for the orders that name it; `plain` when a save would make one that is so plain (the hub's words). */
const notNarrowable = (plain: boolean) =>
  plain
    ? new ToolError("invalid", "A variable kept for the orders that name it stays secret: a plain one's value shows in every list.", "Give it to every agent first, or leave it secret.")
    : new ToolError("invalid", "Only a bot's own secret variable is kept for the orders that name it.", "Leave it for every agent, or make it secret.");

/** Who changes which agents get a variable: a person's device (`viewer`), or a lead's call (`by`). */
export type ReachBy = { viewer?: Viewer; by?: string; personId?: string; via?: string };

/** The audit row of a variable's change of reach, or of an order naming it (the hub's `reachChanged`). Never a value. */
async function reachChanged(on: Pick<On, "tx" | "clock">, row: ItemRow, who: ReachBy, order?: string): Promise<void> {
  const personId = who.viewer?.person ?? who.personId;
  await used(on, {
    atMs: on.clock.now(),
    itemId: row.itemId,
    action: order !== undefined ? "named_for_order" : namedOnly(row) ? "kept_for_orders" : "for_every_agent",
    outcome: "ok",
    ...(personId !== undefined ? { personId } : {}),
    ...(who.viewer?.human ? { deviceId: who.viewer.caller.keyId } : {}),
    machineId: row.machineId as string,
    projectId: row.projectId as string,
    ...(order !== undefined ? { workstreamId: order } : {}),
    data: { label: row.label, kind: row.kind, names: [row.envName as string], ...(who.via !== undefined ? { via: who.via } : {}) },
  });
}

const reachBy = (who: ReachBy) => (who.viewer ? by(who.viewer) : (who.by ?? "system"));

/**
 * Sets who gets a bot's own secret variable (the hub's items.ts `setReach`): every agent ("all"), or only the agents of
 * the orders that name it ("orders"). Writes the metadata alone (the value stays sealed as it was, the version too)
 * and one audit row, and asks for a pass: kept for named orders, the variable leaves its bots' files at the next
 * one. Locks the row first. Answers the row as saved.
 */
export async function setReach(on: Pick<On, "tx" | "clock">, row: ItemRow, reach: Reach, who: ReachBy): Promise<ItemRow> {
  const { tx } = on;
  if (reach !== "all" && reach !== "orders") throw new ToolError("invalid", "reach: all or orders.");
  await tx`select 1 from vault_items where item_id = ${row.itemId} for update`;
  const fresh = (await get(tx, row.itemId)) ?? row;
  if ((reach === "orders") === namedOnly(fresh)) return fresh;
  if (reach === "orders" && !narrowable(fresh)) throw notNarrowable(false);
  const { orders: _, ...rest } = fresh.meta;
  const saved = await updateMeta(tx, fresh, reach === "orders" ? { ...rest, orders: [] } : rest, reachBy(who), on.clock.now());
  await reachChanged(on, saved, who);
  await changed(on, saved);
  await redeliver(tx, saved);
  return saved;
}

/**
 * An open order names a variable kept for named orders (the hub's `nameOrder`): its agents get it, in the order's
 * file, until it closes. `order` is checked by the caller. Answers the row as saved; unchanged when the order names
 * it already.
 */
export async function nameOrder(on: Pick<On, "tx" | "clock">, row: ItemRow, order: string, who: ReachBy): Promise<ItemRow> {
  const { tx } = on;
  await tx`select 1 from vault_items where item_id = ${row.itemId} for update`;
  const fresh = (await get(tx, row.itemId)) ?? row;
  const orders = ordersOf(fresh.meta);
  if (!namedOnly(fresh) || orders.includes(order)) return fresh;
  const saved = await updateMeta(tx, fresh, { ...fresh.meta, orders: [...orders, order] }, reachBy(who), on.clock.now());
  await reachChanged(on, saved, who, order);
  await changed(on, saved);
  await redeliver(tx, saved);
  return saved;
}

/** Keeps the `project_env` row of a project variable: a plain one's value, a secret's fingerprint and size. */
async function mirrorProjectRow({ tx, clock }: Write, row: ItemRow, value: string | undefined, removed: boolean): Promise<void> {
  if (row.scope !== "project" || row.kind !== "env" || !row.envName || row.meta.sink) return;
  const r = { machineId: row.machineId as string, projectId: row.projectId as string };
  const at = isoMs(clock.now());
  if (removed) await envApply(tx, r, [], [row.envName], at);
  else if (row.meta.secret) await envApply(tx, r, [{ name: row.envName, fingerprint: row.meta.fingerprint ?? "", bytes: row.meta.bytes ?? 0 }], [], at);
  else await envApply(tx, r, [{ name: row.envName, value: value ?? "", bytes: row.meta.bytes ?? 0 }], [], at);
}

/**
 * What every write does after it: the audit row, the events, the project's own row of a variable and its delivery.
 * An agent's store (./agent_store.ts) names its task, its order and its note in the audit row.
 */
async function after(
  on: Write,
  row: ItemRow,
  secret: Secret | undefined,
  action: "create" | "update" | "import" | "adopt" | "delete" | "restore" | "move",
  held = false,
  agent?: SaveSpec["agent"],
): Promise<void> {
  const v = on.v === "request_secret" ? undefined : on.v;
  const order = row.workstreamId ?? agent?.workstreamId;
  await used(on, {
    atMs: on.clock.now(),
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
      ...(on.v === "request_secret" ? { via: on.v } : {}),
      ...(row.envName !== undefined ? { names: [row.envName] } : {}),
      ...(agent ? { via: "vault_store", ...(agent.note !== undefined ? { message: agent.note } : {}) } : {}),
    },
  });
  await changed(on, row);
  if (row.kind !== "env") return;
  await mirrorProjectRow(on, row, row.meta.secret ? undefined : secret?.value, action === "delete");
  if (!held) await redeliver(on.tx, row);
}

export async function moveSecret(vault: Vault, answer: HumanRequest, row: ItemRow, order: string, name: string): Promise<boolean> {
  const draft = orderFromSink(answer, row, order, name);
  if (!draft || !(await sinkCanMove(vault.tx, row))) return false;
  const on: Write = { ...vault, clock: vault.service.clock, v: "request_secret" };
  await checkEnvLimits(on, draft, draft.meta.bytes ?? 0, row.itemId);
  const saved = await update(on, row, draft, open(on, row), "lead", on.clock.now());
  await after(on, saved, undefined, "move");
  return true;
}

/**
 * The value a person already gave for `answer`, which `row` keeps (its order's variable, the order open or closed
 * since, or its env: or file: sink's item), kept as variable `name` of the bot's order `order` too and delivered
 * there: nobody enters it again (the hub's vault/items.ts `reuseSecret`). False when `row` isn't that value as it was
 * given any more: the person is asked. Refused when the order has another value under `name`.
 */
export async function reuseSecret(vault: Vault, answer: HumanRequest, row: ItemRow, order: string, name: string): Promise<boolean> {
  const draft = orderFromAnswer(answer, row, order, name);
  if (!draft) return false;
  const on: Write = { ...vault, clock: vault.service.clock, v: "request_secret" };
  const { machineId, projectId } = answer.projectRef;
  const [have] = await select(on.tx, "kind = 'env' and scope = 'order' and machine_id = $1 and project_id = $2 and workstream_id = $3 and env_name = $4", [machineId, projectId, order, name]);
  if (have) {
    // The order has it under this name already: nothing to write. Another value under the name is never written over.
    if (have.meta.secret === true && have.meta.fingerprint === row.meta.fingerprint) return true;
    throw new ToolError("invalid", `${order} has a variable ${name} with another value already.`, "Ask again with another envName.");
  }
  await checkEnvLimits(on, draft, draft.meta.bytes ?? 0);
  if ((await count(on.tx, { machineId, projectId })) >= ITEMS_MAX) throw new ToolError("invalid", `At most ${ITEMS_MAX} items fit here.`, "Delete some first.");
  const secret = open(on, row);
  // The person who entered it made this one too: theirs to change or delete on the bot's Vault page, as the first was.
  const saved = await insert(on, draft, secret, row.createdBy, on.clock.now());
  await after(on, saved, secret, "create");
  return true;
}

/** Into the trash, or with `purge` out of it for good; answers when it was deleted, nothing for a purge. */
export async function deleteItem(on: On, itemId: string, purgeIt: boolean): Promise<number | undefined> {
  const { tx, v } = on;
  const now = on.clock.now();
  if (purgeIt) {
    const row = await visible(tx, v, itemId, true);
    if (!canEdit(v, row)) throw new ToolError("forbidden", `You can't delete ${row.label}.`, "Ask its creator or an admin.");
    await purge(tx, itemId);
    await changed(on, row);
    return undefined;
  }
  const row = await visible(tx, v, itemId);
  if (!canEdit(v, row)) throw new ToolError("forbidden", `You can't delete ${row.label}.`, "Ask its creator or an admin.");
  await setDeleted(tx, row, now, by(v), now);
  await after(on, { ...row, deletedMs: now }, undefined, "delete");
  await cardForget(tx, `vault:${itemId}`);
  return now;
}

/** A bot's answer to each key it was given (`keyAnswers`): the value a person entered for it last. */
export async function botAnswers(tx: On["tx"], bot: string): Promise<HumanRequest[]> {
  const rows = await tx<{ data: HumanRequest }[]>`select data from requests where project_key = ${bot} and kind = ${kindText("secret")} and state = 'stored' order by n desc`;
  return [...keyAnswers(rows.map((x) => x.data)).values()];
}

export async function restoreItem(on: On, itemId: string): Promise<ItemRow> {
  const { tx, v } = on;
  const row = await visible(tx, v, itemId, true);
  if (!canEdit(v, row)) throw new ToolError("forbidden", `You can't restore ${row.label}.`, "Ask its creator or an admin.");
  // A closed order's variable is kept only as the bot's answer to a key (./loops.ts `dropClosed`): restored as anything
  // else it would go with the next sweep, so the restore is refused and it stays in the trash.
  if (row.scope === "order" && (await workstreamGet(tx, row.workstreamId ?? ""))?.state !== "open") {
    const { deletedMs: _, ...live } = row;
    const answers = row.machineId !== undefined && row.projectId !== undefined ? await botAnswers(tx, projectKey({ machineId: row.machineId, projectId: row.projectId })) : [];
    if (!answers.some((answer) => isAnswer(answer, live))) {
      throw new ToolError("invalid", `${row.label} can't be restored: its order is closed, and it isn't the value the bot's next order would get.`, "It stays in the trash for its 30 days. Enter the value again when the bot asks for it.");
    }
  }
  await setDeleted(tx, row, null, by(v), on.clock.now());
  const restored = (await get(tx, itemId)) as ItemRow;
  await after(on, restored, row.kind === "env" && !row.meta.secret ? open(on, restored) : undefined, "restore");
  return restored;
}

/**
 * `vault_move`: an item set aside by the one-team-vault migration, by its owner, into the team vault (a login, card or
 * address) or into a project as its variable. Sealed again under its new scope.
 */
export async function moveItem(on: On, itemId: string, to: { machineId?: string; projectId?: string }): Promise<ItemRow> {
  const { tx, v } = on;
  const row = await visible(tx, v, itemId);
  if (row.scope !== "person" || row.personId !== v.person) {
    throw new ToolError("invalid", `${row.label} isn't set aside.`, "Only an item set aside at the upgrade moves.");
  }
  let scope: Pick<ItemDraft, "scope" | "personId" | "machineId" | "projectId">;
  if (row.kind === "env") {
    scope = { scope: "project", ...(await projectFor(on, to.machineId, to.projectId)) };
  } else {
    if (to.machineId !== undefined || to.projectId !== undefined) throw new ToolError("invalid", "A login, card or address moves to the workspace vault, not to a bot.");
    scope = { scope: "hub", personId: v.person as string };
  }
  const draft: ItemDraft = { kind: row.kind, ...scope, ...(row.envName !== undefined ? { envName: row.envName } : {}), label: row.label, meta: row.meta };
  if (row.kind === "env") await checkEnvLimits(on, draft, row.meta.bytes ?? 0, row.itemId);
  const cap = await count(tx, scope.machineId ? { machineId: scope.machineId, projectId: scope.projectId as string } : "team");
  if (cap >= ITEMS_MAX) throw new ToolError("invalid", `At most ${ITEMS_MAX} items fit here.`, "Delete some first.");
  const secret = open(on, row);
  const moved = await update(on, row, draft, secret, by(v), on.clock.now());
  await after(on, moved, secret, "move");
  return moved;
}

/** An item as the apps list it: metadata only, a plain variable's value, and what the caller may do with it. */
export function summary(on: On, row: ItemRow): Record<string, unknown> {
  const { v } = on;
  let value: string | undefined;
  if (row.kind === "env" && row.meta.secret === false) {
    try {
      value = open(on, row).value;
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
    canEdit: canEdit(v, row),
    canReveal: canReveal(v, row),
  };
}
