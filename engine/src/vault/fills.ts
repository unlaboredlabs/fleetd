// The nodes' and agents' vault calls (the hub's vault/calls.ts): `vault_fill` and `vault_filled` from the node hosting
// a browser, `vault_items` for an agent to see what it may use. Who a fill is for comes from the service's own rows
// (the browser session's project, task and host), never from the call; the item's scope, kind and site and the rate
// limits are checked; the audit row is written; and only then is the value opened, sealed to the hosting node's box
// key. An agent never sees a value: its tool gets a label back. What a session does once a value is filled (it
// refuses reading values back) is its node's own.
//
// What the hub keeps in memory or writes on its own, and what it is here:
// - A refused fill's audit row (and the chat's line at the third refusal of a session) is written before the refusal
//   is thrown; here they are written in the call's transaction, which commits, and the refusal is thrown after.
// - A fill whose node takes no sealed values writes its row and settles it `failed`, both in one transaction.
// - The audit row a `vault_filled` settles is locked first, so of two reports at once (a retry, on either instance)
//   one settles it and tells open screens; the other answers the same and changes nothing.
//
// The rules of where and how often an item fills (`onSite`, `onAny`, `resolve`, the hourly limits) and the fields
// are the hub's, imported (fleetd/hub/vault/fill, fleetd/hub/vault/fields). The package doesn't export its calls.ts,
// so `pageHost`, `sessionContext`, `addressAllowed`, `Fills.check`, `Fills.plain` and the refusal line are copied from
// it, each named as there.
import type { ProjectRef } from "fleetd/contracts";
import type { AuditData, AuditEntry, NewAudit } from "fleetd/hub/vault/audit_entry";
import { checkEnvName, FIELDS, hostOf, type Secret, totpCode, type VaultKind } from "fleetd/hub/vault/fields";
import { FILLS_PER_HOST_HOUR, FILLS_PER_ITEM_HOUR, onAny, onSite, resolve } from "fleetd/hub/vault/fill";
import type { ItemRow, UseContext } from "fleetd/hub/vault/item";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { seal } from "fleetd/shared/sealed_box_core";
import { ToolError } from "fleetd/shared/errors";
import type { Run, Service, Tx } from "../area.ts";
import { getOn as browserSession, runsOn } from "../browser/store.ts";
import { recordActivity, vaultRefusalWake } from "../chat/activity.ts";
import { forEveryBot } from "../hidden.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { machineBoxKey } from "../link/area.ts";
import { failure } from "../log.ts";
import { projectPurchases } from "../projects/purchases.ts";
import { used, usedEvent } from "./access.ts";
import { setup, whoseForTask } from "./claude_accounts.ts";
import { notNamedOf, variablesOf } from "./deliver.ts";
import { open, select, vaultOf } from "./store.ts";

export const OPS = ["vault_fill", "vault_filled", "vault_items"] as const;
type Op = (typeof OPS)[number];
type LeadCallHandler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

const HOUR_MS = 3_600_000;
/** Refusals of one session within ten minutes that put a line in the project's chat. */
const REFUSALS_LINE = 3;
const REFUSALS_WINDOW_MS = 10 * 60_000;
/** A purchase's window: an address fills at its shop within it. */
const PURCHASE_WINDOW_MS = 15 * 60_000;
/** The project's newest purchases an address fill looks at. */
const PURCHASES_LOOKED_AT = 50;

/** The page's host, lowercase; refused for anything but https (the hub's `pageHost`). */
function pageHost(url: unknown, what: string): string {
  if (typeof url !== "string") throw new ToolError("invalid", `${what}: expected the page's address`);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ToolError("invalid", `${what} isn't an address`);
  }
  if (u.protocol !== "https:") throw new ToolError("forbidden", `${what} isn't https: fleetd fills only over https.`, "Open the site over https.");
  const host = hostOf(u.hostname);
  if (!host) throw new ToolError("forbidden", `${u.hostname} isn't a site fleetd fills on.`);
  return host;
}

const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** The order task `taskId` works on (the hub's `orderOfTask`). */
export async function orderOfTask(tx: Tx, taskId: string): Promise<string | undefined> {
  const n = /^T([1-9][0-9]{0,9})$/.exec(taskId)?.[1];
  if (n === undefined) return undefined;
  const [row] = await tx<{ workstream_id: string }[]>`select workstream_id from tasks where n = ${Number(n)}`;
  return row?.workstream_id;
}

/** Whose work a session of `r` is: a task's order starter; a lead's is the team's (the hub's `personFor`). */
export async function personFor(tx: Tx, taskId: string | undefined): Promise<{ personId?: string; workstreamId?: string }> {
  if (taskId === undefined) return {};
  const order = await orderOfTask(tx, taskId);
  const whose = await whoseForTask(tx, await setup(tx), order);
  return { ...("person" in whose ? { personId: whose.person } : {}), ...(order !== undefined ? { workstreamId: order } : {}) };
}

/** Who a browser session works for, from its own row, and the machine hosting it (the hub's `sessionContext`). */
export async function sessionContext(tx: Tx, caller: LeadCaller, sessionId: unknown): Promise<{ ctx: UseContext; host: string; sessionId: string }> {
  if (typeof sessionId !== "string" || !/^B[0-9a-f]{32}$/.test(sessionId)) throw new ToolError("invalid", "sessionId: expected a browser session id");
  const s = await browserSession(tx, sessionId);
  if (!s || !sameProject(s.projectRef, caller.projectRef)) {
    throw new ToolError("not_found", `No browser session ${sessionId} of this bot.`, "Fill only in a session this agent opened.");
  }
  if (s.state !== "live") throw new ToolError("forbidden", `The browser session ${sessionId} has ended.`, "Open a new one.");
  const host = await runsOn(tx, s);
  if (caller.via !== undefined && caller.via !== host) {
    throw new ToolError("forbidden", "Only the machine hosting a browser session fills in it.", "Fill from the session's own node.");
  }
  const { personId, workstreamId } = await personFor(tx, s.taskId);
  return {
    ctx: {
      projectRef: s.projectRef,
      ...(s.taskId !== undefined ? { taskId: s.taskId } : {}),
      ...(workstreamId !== undefined ? { workstreamId } : {}),
      ...(personId !== undefined ? { personId } : {}),
      threadId: s.threadId,
    },
    host,
    sessionId,
  };
}

/** The items (no variables) any session may fill: the team vault's (the hub's `usable`). */
export const usable = (tx: Tx) => select(tx, "kind <> 'env' and scope = 'hub'", []);

/**
 * The address fill's own sites: a checkout recorded in the session, the item's sites, the team vault's logins' sites
 * (the hub's `addressAllowed`).
 */
async function addressAllowed(tx: Tx, now: number, rows: ItemRow[], row: ItemRow, host: string, sessionId: string, ctx: UseContext): Promise<boolean> {
  if (onAny(host, row.meta.sites)) return true;
  for (const q of await projectPurchases(tx, ctx.projectRef, PURCHASES_LOOKED_AT)) {
    const p = q.purchase;
    if (p?.sessionId === sessionId && now - Date.parse(q.createdAt) <= PURCHASE_WINDOW_MS && onSite(host, p.shop.domain)) return true;
  }
  return rows.some((l) => l.kind === "login" && onAny(host, l.meta.sites));
}

const refuse = (message: string, fix: string) => new ToolError("forbidden", message, fix);

/** Fills of `itemId` for project `r` in the last hour, refusals aside (the hub's audit `fillsForItem`). */
async function fillsForItem(tx: Tx, itemId: string, r: ProjectRef, now: number): Promise<number> {
  const [x] = await tx<{ n: string }[]>`
    select count(*) as n from vault_audit where item_id = ${itemId} and machine_id = ${r.machineId} and project_id = ${r.projectId}
      and action in ('fill', 'purchase') and outcome <> 'refused' and at_ms > ${now - HOUR_MS}`;
  return Number(x?.n ?? 0);
}

/** Fills a browser host made in the last hour, for any bot (the hub's audit `fillsOnHost`). */
async function fillsOnHost(tx: Tx, host: string, now: number): Promise<number> {
  const [x] = await forEveryBot(tx, "a computer's hourly fills are counted over all its bots", () => tx<{ n: string }[]>`
    select count(*) as n from vault_audit where at_ms > ${now - HOUR_MS} and action in ('fill', 'purchase') and outcome <> 'refused'
      and data ->> 'host' = ${host}`.execute());
  return Number(x?.n ?? 0);
}

/** Refusals one browser session drew in the last ten minutes (the hub's audit `refusalsIn`). */
async function refusalsIn(tx: Tx, sessionId: string, now: number): Promise<number> {
  const [x] = await tx<{ n: string }[]>`
    select count(*) as n from vault_audit where at_ms > ${now - REFUSALS_WINDOW_MS} and action = 'fill_refused' and data ->> 'sessionId' = ${sessionId}`;
  return Number(x?.n ?? 0);
}

/** Refuses a fill of `row` the item's kind, sites or the hourly limits don't allow (the hub's `Fills.check`). */
async function check(tx: Tx, now: number, rows: ItemRow[], row: ItemRow, field: string, site: string, frame: string | undefined, sessionId: string, ctx: UseContext, host: string): Promise<void> {
  if (row.kind === "card") throw refuse(`${row.label} is a card: cards fill only into a recorded purchase.`, "Use purchase_request, then purchase_fill.");
  if (field === "address") {
    if (row.kind !== "address") throw refuse(`${row.label} isn't an address.`, "Name an address item from vault_items.");
    for (const h of [site, ...(frame !== undefined ? [frame] : [])]) {
      if (!(await addressAllowed(tx, now, rows, row, h, sessionId, ctx))) {
        throw refuse(
          `${row.label} doesn't fill on ${h}: an address fills at a checkout recorded in this session, on its own sites, or on a site the workspace vault has a login for.`,
          "Record the purchase first with purchase_request, or ask the person to add the site to the address.",
        );
      }
    }
  } else if (field !== "value") {
    if (row.kind !== "login") throw refuse(`${row.label} isn't a login.`, "Name a login from vault_items.");
    const name = field === "otp" ? "totp" : field;
    if (!row.meta.fields?.includes(name as never)) {
      // No authenticator secret: the one way left is the person, who may add the secret as they give the code.
      throw field === "otp"
        ? refuse(`${row.label} has no authenticator secret to make a code from.`, "Call request_sign_in with otp: the person gives the code, and may add the secret so the next one fills by itself.")
        : refuse(`${row.label} has no ${field}.`, "Ask the person to add it in the vault.");
    }
    for (const h of [site, ...(frame !== undefined ? [frame] : [])]) {
      if (!onAny(h, row.meta.sites)) {
        throw refuse(`${row.label} is for ${(row.meta.sites ?? []).join(", ") || "no site"}, not ${h}.`, "Fill it only on its own site; check the address bar for a look-alike.");
      }
    }
  }
  // The item's and the host's fills counted under their locks, the item's first, held until this fill's row is
  // written: two fills at once on two instances don't both see room for one.
  for (const key of [`vault fill item ${row.itemId}`, `vault fill host ${host}`]) {
    await tx`select pg_advisory_xact_lock(hashtextextended(current_setting('fleetd.team') || ' ' || ${key}, 0))`;
  }
  if ((await fillsForItem(tx, row.itemId, ctx.projectRef, now)) >= FILLS_PER_ITEM_HOUR) {
    throw new ToolError("failed", `${row.label} filled ${FILLS_PER_ITEM_HOUR} times this hour.`, "Wait, then try again; say so in your result.", "vault_rate_limited");
  }
  if ((await fillsOnHost(tx, host, now)) >= FILLS_PER_HOST_HOUR) {
    throw new ToolError("failed", `${host} filled ${FILLS_PER_HOST_HOUR} values this hour.`, "Wait, then try again.", "vault_rate_limited");
  }
}

/** What the node gets: one field's value (a fresh one-time code for `otp`), or the address fields; and the sites (the hub's `Fills.plain`). */
function plain(now: number, row: ItemRow, field: string, secret: Secret): Record<string, unknown> {
  if (field === "address") {
    const out: Record<string, unknown> = {};
    for (const f of FIELDS.address) if (secret[f] !== undefined) out[f] = secret[f];
    return { ...out, sites: row.meta.sites ?? [] };
  }
  const value = field === "otp" ? totpCode(secret.totp ?? "", now) : (secret[field] ?? "");
  return { value, sites: row.meta.sites ?? [] };
}

/** Closes a pending row once; false when it was no longer pending (the hub's audit `settle`). The row is locked first. */
async function settle(tx: Tx, n: number, outcome: "ok" | "failed", extra: AuditData): Promise<boolean> {
  const [x] = await tx<{ outcome: string; data: AuditData }[]>`select outcome, data from vault_audit where n = ${n} for update`;
  if (!x || x.outcome !== "pending") return false;
  const changed = await tx`update vault_audit set outcome = ${outcome}, data = ${{ ...x.data, ...extra }}::jsonb where n = ${n} returning n`;
  if (changed.length !== 1) throw new Error(`vault: audit row ${n} wasn't settled`);
  return true;
}

/** `vault_fill`: the value for one field, sealed to the node hosting the browser (the hub's `Fills.fill`). */
async function fill(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clock = service.clock;
  const out = await service.db.transaction(team, async (tx): Promise<{ result: Record<string, unknown> } | { refused: ToolError }> => {
    const run: Pick<Run, "tx" | "service" | "clock"> = { tx, service, clock };
    const { ctx, host, sessionId } = await sessionContext(tx, caller, call.sessionId);
    const field = String(call.field ?? "");
    if (!["username", "password", "otp", "address", "value"].includes(field)) throw new ToolError("invalid", "field: username, password, otp, address or value");
    const site = pageHost(call.page, "page");
    const frame = call.frame !== undefined && call.frame !== null ? pageHost(call.frame, "frame") : undefined;
    const base: AuditData = { fields: [field], site, ...(frame !== undefined ? { frame } : {}), host, sessionId };
    const audit = (itemId: string, row: ItemRow | undefined, action: NewAudit["action"], outcome: NewAudit["outcome"], extra: AuditData = {}) =>
      used(run, {
        atMs: clock.now(),
        itemId,
        action,
        outcome,
        ...(ctx.personId !== undefined ? { personId: ctx.personId } : {}),
        machineId: ctx.projectRef.machineId,
        projectId: ctx.projectRef.projectId,
        ...(ctx.threadId !== undefined ? { threadId: ctx.threadId } : {}),
        ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
        ...(ctx.workstreamId !== undefined ? { workstreamId: ctx.workstreamId } : {}),
        data: { ...base, ...(row ? { label: row.label, kind: row.kind } : {}), ...extra },
      });
    const vt = await vaultOf(run);
    const rows = field === "value" ? [] : await usable(tx);
    let row: ItemRow | undefined;
    try {
      if (field === "value") {
        if (!caller.threadId || caller.threadId !== ctx.threadId) throw refuse("This is another agent's browser session.", "Fill in your own browser session.");
        const name = String(call.name ?? "");
        checkEnvName(name);
        const { order, project } = await variablesOf(tx, ctx.projectRef, ctx.workstreamId);
        row = [...order, ...project].find((candidate) => candidate.envName === name);
        if (!row || name === "OP_SERVICE_ACCOUNT_TOKEN") {
          const kept = name !== "OP_SERVICE_ACCOUNT_TOKEN" && (await notNamedOf(tx, ctx.projectRef, ctx.workstreamId)).includes(name);
          throw new ToolError("not_found", `No vault variable ${name} this session may use.`, kept ? notNamedHint([name], ctx.taskId !== undefined) : "List variables with vault_items kind env.");
        }
      } else {
        row = resolve(rows, call.item, call.ref);
      }
      await check(tx, clock.now(), rows, row, field, site, frame, sessionId, ctx, host);
    } catch (e) {
      if (e instanceof ToolError && (e.code === "forbidden" || e.code === "not_found" || e.reason === "vault_rate_limited")) {
        await audit(row?.itemId ?? "", row, "fill_refused", "refused", { message: e.message.slice(0, 300) });
        // The third refusal of one session within ten minutes: one quiet line in the project's chat, not an ask.
        // A line that isn't posted is only warned of: the refusal and its audit row stand (the hub's `refusalLine`).
        if ((await refusalsIn(tx, sessionId, clock.now())) === REFUSALS_LINE) {
          try {
            await tx`savepoint refusal_line`;
            const label = row?.label ?? "a vault item";
            const text = `An agent tried to fill ${label} on ${site}; refused`;
            await recordActivity(tx, clock, ctx.projectRef, { kind: "vault", tone: "warning", label: `Refused vault fill on ${site}`, detail: text, text });
            await wakeLead(tx, clock, ctx.projectRef, { kind: "line", line: "request", text: vaultRefusalWake(label, site) });
            await tx`release savepoint refusal_line`;
          } catch (error) {
            await tx`rollback to savepoint refusal_line`;
            console.warn(`vault: the refusal line wasn't posted: ${failure(error)}`);
          }
        }
        return { refused: e };
      }
      throw e;
    }
    const auditId = await audit(row.itemId, row, "fill", "pending");
    const box = await machineBoxKey(tx, host);
    if (!box) {
      // Its use is told as any settled one is: the workspace's audit log has the failed fill.
      if (await settle(tx, auditId, "failed", { message: `${host} publishes no box key` })) {
        await usedEvent({ tx, clock }, auditId, { itemId: row.itemId, action: "fill", outcome: "failed", machineId: caller.projectRef.machineId, projectId: caller.projectRef.projectId });
      }
      return { refused: new ToolError("failed", `${host}'s node takes no sealed values.`, `Update fleetd on ${host}.`) };
    }
    const bytes = Buffer.from(JSON.stringify(plain(clock.now(), row, field, open(vt, row))), "utf8");
    try {
      // The plaintext itself, not a copy: the wipe below covers what seal read.
      const sealed = Buffer.from(seal(new Uint8Array(Buffer.from(box, "base64")), new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length))).toString("base64");
      return { result: { itemId: row.itemId, label: row.label, auditId, sealed } };
    } finally {
      bytes.fill(0);
    }
  });
  if ("refused" in out) throw out.refused;
  return out.result;
}

/** `vault_filled`: the fill's outcome, once, from the node it was sealed to (the hub's `Fills.filled`). */
async function filled(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  return await service.db.transaction(team, async (tx) => {
    const n = Number(call.auditId);
    const [x] = Number.isSafeInteger(n)
      ? await tx<Pick<AuditEntry, "itemId" | "action" | "machineId" | "projectId" | "data">[]>`
          select item_id as "itemId", action, machine_id as "machineId", project_id as "projectId", data from vault_audit where n = ${n}`
      : [];
    const r = caller.projectRef;
    if (!x || x.machineId !== r.machineId || x.projectId !== r.projectId || (x.action !== "fill" && x.action !== "purchase")) {
      throw new ToolError("not_found", `No fill ${String(call.auditId)} of this bot.`);
    }
    if (caller.via !== undefined && x.data.host !== caller.via) throw new ToolError("forbidden", "Only the machine that filled reports the fill.");
    const ok = call.ok === true;
    const message = typeof call.message === "string" ? call.message.slice(0, 300) : undefined;
    const outcome = ok ? "ok" : "failed";
    if (await settle(tx, n, outcome, { typed: call.typed === true, ...(message !== undefined ? { message } : {}) })) {
      await usedEvent({ tx, clock: service.clock }, n, { itemId: x.itemId, action: x.action, outcome, machineId: x.machineId, projectId: x.projectId });
    }
    return { auditId: n };
  });
}

/**
 * `vault_items`: the team vault's logins, cards and addresses (labels, sites and fields) and the variables in the
 * session's environment, by name. Never a value (the hub's `Fills.items`).
 */
async function items(service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>): Promise<Record<string, unknown>> {
  return await service.db.transaction(team, async (tx) => {
    const agent = caller.agent;
    const taskId = agent.kind === "task" ? agent.taskId : undefined;
    const workstreamId = taskId !== undefined ? await orderOfTask(tx, taskId) : undefined;
    const kind = typeof call.kind === "string" ? (call.kind as VaultKind) : undefined;
    const site = typeof call.site === "string" ? hostOf(call.site) : undefined;
    const out: Record<string, unknown>[] = [];
    if (kind === undefined || kind !== "env") {
      for (const row of await usable(tx)) {
        if (kind !== undefined && row.kind !== kind) continue;
        if (site !== undefined && row.kind === "login" && !onAny(site, row.meta.sites)) continue;
        if (site !== undefined && row.kind !== "login") continue;
        out.push({
          itemId: row.itemId,
          kind: row.kind,
          label: row.label,
          ...(row.kind === "login" ? { sites: row.meta.sites ?? [], fields: row.meta.fields ?? [] } : {}),
          ...(row.kind === "address" && row.meta.sites?.length ? { sites: row.meta.sites } : {}),
        });
      }
    }
    if ((kind === undefined || kind === "env") && site === undefined) {
      // The hub's `envRows`: the project's variables, an order's over them by name, in the order of their names.
      const { project, order } = await variablesOf(tx, caller.projectRef, workstreamId);
      const byName = new Map<string, ItemRow>();
      for (const row of [...project, ...order]) byName.set(row.envName ?? "", row);
      for (const [, row] of [...byName.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        out.push({ itemId: row.itemId, kind: "env", label: row.label, envName: row.envName });
      }
      // The bot's variables this session doesn't hold, by name: an agent says so to its lead, a lead names its order.
      const orderOnly = await notNamedOf(tx, caller.projectRef, workstreamId);
      if (orderOnly.length > 0) return { items: out, orderOnly, next: notNamedHint(orderOnly, taskId !== undefined) };
    }
    return { items: out };
  });
}

/** How a session gets a variable kept for the orders that name it (the hub's words): an agent asks its lead by name, a lead names the order. */
const notNamedHint = (names: string[], agent: boolean): string => {
  const these = names.length === 1 ? `${names[0]} is` : `${names.join(", ")} are`;
  return agent
    ? `${these} kept for the orders that name ${names.length === 1 ? "it" : "them"}, and yours doesn't. If your task needs ${names.length === 1 ? "it" : "one"}, tell your lead with ask_lead, by name.`
    : `${these} kept for the orders that name ${names.length === 1 ? "it" : "them"}: no agent gets ${names.length === 1 ? "it" : "one"} until you name it for its order (vault_share with name and workstreamId). An approved command (gated_run) reads one by name.`;
};

/** The three calls, for the leads area's dispatch (src/vault/lead_calls.ts). */
export const LEAD_CALLS: Readonly<Record<Op, LeadCallHandler>> = { vault_fill: fill, vault_filled: filled, vault_items: items };
