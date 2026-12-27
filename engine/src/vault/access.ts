// Who may do what with a vault item (the hub's vault/index.ts): what a person's device lists, changes and reveals, and
// the two events every write and every use leave. The rules read the caller's grants and the person they act as, which
// a call reads once (`viewer`), so they stay plain functions of a row.
//
// - hub, the team vault (logins, cards, addresses): everyone lists it and every project's work fills it; its creator
//   (`person_id`) or an admin changes, deletes and reveals it;
// - project (variables): everyone who sees the project; operate on its machine changes it; its creator or an admin
//   reveals it, and makes a secret one plain;
// - order (variables): as its project; its creator or an admin changes it, its creator reveals it;
// - person: an item kept as one person's own, apart from the team vault. Only its owner lists, reveals, moves or
//   deletes it; nothing fills or delivers it.
import type { PersonId, ProjectRef } from "fleetd/contracts";
import type { AuditEntry, NewAudit } from "fleetd/hub/vault/audit_entry";
import type { ItemRow, Viewer as HubViewer } from "fleetd/hub/vault/item";
import { ToolError } from "fleetd/shared/errors";
import { allows, allowsEverywhere, append, type Caller, isHuman, type Run, type Tx } from "../area.ts";
import { eventLine } from "../audit/events.ts";
import { auditWrite, get } from "./store.ts";

export type Viewer = HubViewer;

/** The person `caller` acts as: their own, or the team's first owner for a key with no person (the hub's `who`). */
async function who(tx: Tx, caller: Caller): Promise<PersonId | undefined> {
  if (caller.person) return caller.person.personId;
  const [row] = await tx<{ person_id: string }[]>`
    select person_id from people where role = 'owner' and removed_ms is null order by created_ms, person_id limit 1`;
  return row?.person_id;
}

export async function viewer(tx: Tx, caller: Caller): Promise<Viewer> {
  const person = await who(tx, caller);
  return {
    caller,
    ...(person !== undefined ? { person } : {}),
    admin: allowsEverywhere(caller, "admin"),
    human: isHuman(caller),
  };
}

/** The service's own writes (./loops.ts `copyTeamVars`): no person's device, acting as the team's first owner (the hub's `hubViewer`). */
export async function systemViewer(tx: Tx): Promise<Viewer> {
  const caller = { keyId: "vault-migration", name: "vault migration", prefix: "", grants: [{ role: "admin", machines: "*" }], createdAt: new Date(0).toISOString() } as Caller;
  return { ...(await viewer(tx, caller)), admin: true, human: false, system: true };
}

const projectOf = (row: ItemRow): ProjectRef | undefined =>
  row.machineId !== undefined && row.projectId !== undefined ? { machineId: row.machineId, projectId: row.projectId } : undefined;

/** Whether `v` lists `row`. */
export function canSee(v: Viewer, row: ItemRow): boolean {
  switch (row.scope) {
    case "person":
      return row.personId !== undefined && row.personId === v.person;
    case "hub":
      return true;
    default: {
      const r = projectOf(row);
      return r !== undefined && allows(v.caller, "read", r.machineId);
    }
  }
}

/** Whether `v` made `row` (a team item's `person_id` is its creator). */
function made(v: Viewer, row: ItemRow): boolean {
  return v.person !== undefined && (row.createdBy === v.person || (row.scope === "hub" && row.personId === v.person));
}

/**
 * Whether `v` changes and deletes `row`. A team item only its creator or an admin: a change of a login's or an
 * address's sites that keeps its fields would fill them where the changer picks.
 */
export function canEdit(v: Viewer, row: ItemRow): boolean {
  if (!canSee(v, row)) return false;
  switch (row.scope) {
    case "person":
      return true;
    case "hub":
      return made(v, row) || v.admin;
    case "project":
      return allows(v.caller, "operate", row.machineId);
    case "order":
      return made(v, row) || v.admin;
  }
}

/** Whether `v` may show `row`'s values (reveal, or make a secret variable plain), on any device. */
export function canShow(v: Viewer, row: ItemRow): boolean {
  if (!canSee(v, row)) return false;
  switch (row.scope) {
    case "person":
      return true;
    case "hub":
      return made(v, row) || v.admin;
    case "project":
      return made(v, row) || v.admin;
    case "order":
      return made(v, row);
  }
}

/** Whether `v` reveals `row`'s values: a person's own device only. */
export function canReveal(v: Viewer, row: ItemRow): boolean {
  return v.human && canShow(v, row);
}

/** The row, when `v` may see it; refused as not found otherwise, so ids don't tell anything. */
export async function visible(tx: Tx, v: Viewer, itemId: string, trash = false): Promise<ItemRow> {
  const row = await get(tx, itemId);
  if (!row || !canSee(v, row) || (row.deletedMs !== undefined) !== trash) {
    throw new ToolError("not_found", `No vault item ${itemId}.`, "List them with vault_list.");
  }
  return row;
}

type At = Pick<Run, "tx" | "clock">;

/** Writes an audit row and tells open screens (`vault.used`); returns its number. */
export async function used({ tx, clock }: At, e: NewAudit): Promise<number> {
  const n = await auditWrite(tx, e);
  await usedEvent({ tx, clock }, n, e);
  return n;
}

export async function usedEvent({ tx, clock }: At, n: number, e: Pick<AuditEntry, "itemId" | "action" | "outcome" | "machineId" | "projectId">): Promise<void> {
  if (e.itemId === "") return;
  const event = {
    at: new Date(clock.now()).toISOString(),
    type: "vault.used",
    ...(e.machineId !== undefined && e.projectId !== undefined ? { machineId: e.machineId, projectId: e.projectId } : {}),
    summary: "A vault item was used",
    data: {
      itemId: e.itemId,
      n,
      action: e.action,
      outcome: e.outcome,
      ...(e.machineId !== undefined ? { machineId: e.machineId } : {}),
      ...(e.projectId !== undefined ? { projectId: e.projectId } : {}),
    },
  };
  await append(tx, clock, event);
  // A use whose outcome is known is a line of the audit log; a pending fill's, when it settles.
  await eventLine(tx, clock, event);
}

/** `vault.changed` for an item's metadata: open screens list again. Never a label of a person's item, never a value. */
export async function changed({ tx, clock }: At, row: Pick<ItemRow, "itemId" | "scope" | "personId" | "machineId" | "projectId">): Promise<void> {
  await append(tx, clock, {
    at: new Date(clock.now()).toISOString(),
    type: "vault.changed",
    ...(row.scope !== "person" && row.machineId !== undefined && row.projectId !== undefined ? { machineId: row.machineId, projectId: row.projectId } : {}),
    summary: "A vault item changed",
    data: {
      itemId: row.itemId,
      scope: row.scope,
      ...(row.personId !== undefined ? { personId: row.personId } : {}),
      ...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
      ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
    },
  });
}
