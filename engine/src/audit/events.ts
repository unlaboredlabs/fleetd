// The audit log's lines of what happens outside a tool call (the hub's audit/record.ts `fromEvent`, in its words): a
// person joining, a new device, a merge, a use of the vault (its own `vault_audit` row, read by number once its outcome
// is known). The hub makes them as its log appends the event; here each writer of such an event calls `eventLine`
// right after its `append`, in the same transaction, so the event and its line commit together.
import type { PersonRef } from "fleetd/contracts";
import type { NewEvent } from "fleetd/hub/store/new_event";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../area.ts";
import { auditList } from "../vault/store.ts";
import { type Actor, audit, type AuditLine } from "./record.ts";

type Data = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

const VAULT_KINDS: Record<string, string> = {
  create: "vault.created",
  update: "vault.changed",
  move: "vault.changed",
  adopt: "vault.changed",
  import: "vault.created",
  delete: "vault.deleted",
  restore: "vault.changed",
  reveal: "vault.revealed",
  fill: "vault.filled",
  purchase: "vault.filled",
  fill_refused: "vault.refused",
};
const VAULT_VERBS: Record<string, string> = {
  create: "Added",
  update: "Changed",
  move: "Moved",
  adopt: "Took in",
  import: "Imported",
  delete: "Deleted",
  restore: "Restored",
  reveal: "Showed",
  fill: "Filled",
  purchase: "Paid with",
  fill_refused: "Was refused a fill of",
};

/** What a person's own vault item is in the log. */
export const PERSONAL = "a personal item";

async function personName(tx: Tx, id: string | undefined): Promise<string | undefined> {
  if (id === undefined) return undefined;
  const [row] = await tx<{ name: string }[]>`select name from people where person_id = ${id}`;
  return row?.name;
}

/** A use of the vault, once its outcome is known: a pending fill's line is written when it settles. */
async function vaultLine(tx: Tx, n: number): Promise<AuditLine | undefined> {
  const [e] = await auditList(tx, "n = $1", [n], undefined, 1);
  if (!e || e.outcome === "pending") return undefined;
  const kind = VAULT_KINDS[e.action];
  if (!kind) return undefined;
  const data = e.data as { label?: string; site?: string };
  const [item] = e.itemId === undefined ? [] : await tx<{ label: string; scope: string }[]>`select label, scope from vault_items where item_id = ${e.itemId}`;
  // A person's own item is theirs: the log, which admins read, never names it or where it was used, as the vault's
  // own history shows admins none of it.
  const personal = item?.scope === "person";
  const label = personal ? PERSONAL : (data.label ?? item?.label ?? "a vault item");
  // A use inside a task or a lead's turn is an agent's, for its person; one from a device, the person's own.
  const byAgent = e.threadId !== undefined || e.taskId !== undefined || e.action === "fill" || e.action === "purchase" || e.action === "fill_refused";
  const name = await personName(tx, e.personId);
  const actor: Actor = byAgent ? { kind: "agent", name: name !== undefined ? `${name}'s agent` : "An agent", ...(e.personId !== undefined ? { personId: e.personId } : {}) } : e.personId !== undefined ? { kind: "person", personId: e.personId } : { kind: "workspace", name: "Someone" };
  const where = data.site !== undefined && !personal ? ` on ${data.site}` : "";
  const outcome = e.outcome === "refused" || e.action === "fill_refused" ? "refused" : e.outcome === "failed" ? "failed" : "ok";
  const named = personal ? PERSONAL : `"${label}"`;
  return {
    kind,
    actor,
    ...(e.machineId !== undefined && e.projectId !== undefined ? { bot: { machineId: e.machineId, projectId: e.projectId } } : {}),
    target: label,
    outcome,
    summary: `${VAULT_VERBS[e.action] ?? "Used"} ${named}${where}${outcome === "failed" ? " (it failed)" : ""}`,
    data: { ...(e.itemId !== undefined ? { itemId: e.itemId } : {}), vaultAudit: n },
  };
}

/** The line an event makes, if any. */
async function lineOf(tx: Tx, e: NewEvent): Promise<AuditLine | undefined> {
  const data = (e.data ?? {}) as Data;
  const bot = e.machineId !== undefined && e.projectId !== undefined ? { machineId: e.machineId, projectId: e.projectId } : undefined;
  switch (e.type) {
    case "people.changed": {
      if (data.change !== "joined") return undefined;
      const person = data.person as { personId: string; name: string } | undefined;
      if (!person) return undefined;
      return { kind: "person.joined", actor: { kind: "person", personId: person.personId }, target: person.name, summary: e.summary, data: { inviteId: str(data.inviteId) ?? null } };
    }
    case "key.paired": {
      // A browser's sign-in pairs a key each time: the sign-in's own line says it (`signin`).
      if (data.web === true) return undefined;
      const personId = str(data.personId);
      const device = str(data.deviceName) ?? "a device";
      return {
        kind: "device.added",
        actor: personId !== undefined ? { kind: "person", personId } : { kind: "workspace", name: "fleetd" },
        target: device,
        summary: `Added the device ${device}`,
        data: { keyId: str(data.keyId) ?? null },
      };
    }
    case "pr.merged":
    case "pr.merged_outside": {
      const pr = typeof data.prNumber === "number" ? `#${data.prNumber}` : "a PR";
      const repo = str(data.repo);
      const outside = e.type === "pr.merged_outside" || data.byHand === true || "mergedBy" in data;
      const askedBy = outside ? undefined : (data.askedBy as PersonRef | undefined);
      return {
        kind: "pr.merged",
        actor: outside ? { kind: "workspace", name: str(data.mergedBy) ?? "Someone on GitHub" } : askedBy ? { kind: "person", personId: askedBy.personId } : { kind: "workspace", name: "fleetd's merge train" },
        ...(bot ? { bot } : {}),
        target: pr,
        summary: `Merged ${pr}${repo ? ` into ${repo}` : ""}${outside ? " on GitHub" : ""}`,
        data: { prUrl: str(data.prUrl) ?? null },
      };
    }
    case "vault.used":
      return typeof data.n === "number" && data.outcome !== "pending" ? await vaultLine(tx, data.n) : undefined;
  }
  return undefined;
}

/** The line of `e`, just appended in `tx`, when it makes one. */
export async function eventLine(tx: Tx, clock: Clock, e: NewEvent): Promise<void> {
  const line = await lineOf(tx, e);
  if (line) await audit(tx, clock, line);
}
