// The vault's part of a project's purchases (the hub's vault/aliases.ts card functions): the card a project pays with
// as the apps show it, the check on a card a person picks, the card sealed to the node filling a checkout once, and
// its `purchase` audit row closed when the node says how the fill went. A card is shown by its label and last four
// digits only; its number and security code leave the vault only sealed to the node's box key.
//
// `vaultCardId`, the label's shape and the pick's refusal are the hub's (fleetd/hub/vault/card_rules), imported.
import type { ProjectRef } from "fleetd/contracts";
import type { AuditData } from "fleetd/hub/vault/audit_entry";
import { cardShown, notInVault, vaultCardId } from "fleetd/hub/vault/card_rules";
import { seal } from "fleetd/shared/sealed_box_core";
import { CAP_VAULT_FILL } from "fleetd/shared/node_link";
import { ToolError } from "fleetd/shared/errors";
import type { Run, Tx } from "../area.ts";
import { machineBoxKey, machineLink } from "../link/area.ts";
import { used, usedEvent } from "./access.ts";
import { get, open, select, vaultOf } from "./store.ts";
import { botSettingsPath } from "../settings_path.ts";

export { vaultCardId };

/** The vault card's label as the chat and the apps show it: "Visa (Personal) ••4242" (the hub's `cardLabelOf`). */
export async function cardLabelOf(tx: Tx, ref: string): Promise<{ label: string; brand?: string; last4?: string } | undefined> {
  const id = vaultCardId(ref);
  if (id === undefined) return undefined;
  const row = await get(tx, id);
  if (!row || row.kind !== "card") return undefined;
  return cardShown(row.label, row.meta);
}

/** A live card of the team vault, by its item id. */
const teamCard = async (tx: Tx, id: string) => (await select(tx, "kind = 'card' and scope = 'hub' and item_id = $1", [id]))[0];

/** Checks a card a person picks for a project: a live card of the team vault (the hub's `checkCardPick`). */
export async function checkCardPick(tx: Tx, ref: string): Promise<void> {
  const id = vaultCardId(ref);
  if (id === undefined) return;
  if (!(await teamCard(tx, id))) throw notInVault();
}

/**
 * The card for a claimed purchase, sealed to the node hosting the checkout, once; and its `purchase` audit row,
 * which `purchaseSettled` closes (the hub's `sealedCardFor`). Undefined for a card that isn't the vault's. A lead's
 * call names no person: the lead runs on the team's own account.
 */
export async function sealedCardFor(run: Pick<Run, "tx" | "service" | "clock">, r: ProjectRef, ref: string, requestId: string, host: string, sessionId: string): Promise<string | undefined> {
  const { tx, clock } = run;
  const id = vaultCardId(ref);
  if (id === undefined) return undefined;
  const vt = await vaultOf(run);
  const link = await machineLink(tx, host);
  if (!(link?.linked === true && link.capabilities.includes(CAP_VAULT_FILL))) {
    throw new ToolError("failed", `Update fleetd on ${host}: its node can't fill a vault card yet.`, "Tell the person; the purchase can be asked again after.");
  }
  const row = await teamCard(tx, id);
  if (!row) throw new ToolError("forbidden", "The bot's card is gone from the workspace vault.", `Ask the person to pick a card again in ${botSettingsPath(undefined, "Payments")}.`);
  const box = await machineBoxKey(tx, host);
  if (!box) throw new ToolError("failed", `${host}'s node takes no sealed values.`, `Update fleetd on ${host}.`);
  const secret = open(vt, row) as Record<string, unknown>;
  const card = { number: secret.number, month: secret.month, year: secret.year, cvc: secret.cvc, name: secret.name };
  const bytes = Buffer.from(JSON.stringify(card), "utf8");
  let sealed: string;
  try {
    sealed = Buffer.from(seal(new Uint8Array(Buffer.from(box, "base64")), new Uint8Array(bytes))).toString("base64");
  } finally {
    bytes.fill(0);
  }
  await used(run, {
    atMs: clock.now(),
    itemId: row.itemId,
    action: "purchase",
    outcome: "pending",
    machineId: r.machineId,
    projectId: r.projectId,
    data: { label: row.label, kind: "card", host, sessionId, purchaseId: requestId },
  });
  return sealed;
}

/** Closes a purchase's audit row once its fill is reported (the hub's `purchaseSettled`). */
export async function purchaseSettled(run: Pick<Run, "tx" | "clock">, r: ProjectRef, requestId: string, ok: boolean, typed: boolean): Promise<void> {
  const { tx } = run;
  const [row] = await tx<{ n: string; item_id: string; data: AuditData }[]>`
    select n, item_id, data from vault_audit
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and action = 'purchase' and outcome = 'pending' and data ->> 'purchaseId' = ${requestId}
    order by n desc limit 1`;
  if (!row) return;
  const outcome = ok ? "ok" : "failed";
  const settled = await tx`update vault_audit set outcome = ${outcome}, data = ${{ ...row.data, typed }}::jsonb where n = ${Number(row.n)} and outcome = 'pending' returning n`;
  if (settled.length === 1) await usedEvent(run, Number(row.n), { itemId: row.item_id, action: "purchase", outcome, machineId: r.machineId, projectId: r.projectId });
}
