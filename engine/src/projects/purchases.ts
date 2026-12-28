// A project's purchases (the hub's hub/project_lead/purchases.ts and approvals/purchases.ts): the card it
// pays with, what it paid, and its node's calls for its lead's `purchase_request` and `purchase_fill`.
// - `project_card_set`, from a person's own device: the card the project pays with, kept as its reference only
//   (`project_settings.card_ref`).
// - `project_purchases`: the card and the project's purchases, newest first, with what the person said.
// - `purchase_open`, `purchase_claim`, `purchase_filled`: its node's calls. Only a project's lead buys; a purchase is a
//   request (chat's `requests`) approved as it opens, with no ask, and its card is filled once, by the node, within the
//   fill window (chat's `chat.fill_expiry` fails it after). A vault card goes to the node sealed to its box key, with
//   its `purchase` audit row (src/vault/cards.ts); its fill posts a quiet "Paid …" line in the chat.
// - `secure_input_open`, `secure_input_claim`, `secure_input_filled`: its node's calls for `request_secure_input` and
//   `secure_input_fill`, which the hub registers beside them: a field the person types (a secret request with a
//   `fill:` sink), or one filled from 1Password, claimed and filled as a purchase's card is.
//
// What differs from the hub: a claim past its window, and a claim whose card couldn't be sealed, write what they came
// to in their transaction and are refused after it commits, where the hub writes each change on its own. The request
// is read before its row is locked, and the lock (chat's `change`) checks its state again: of two claims at once
// exactly one moves it, as on the hub.
//
// The hub's rules and words for purchases and secure inputs are imported (fleetd/hub/project_lead/purchase_rules,
// fleetd/hub/approvals/purchase_rules).
import type { HumanRequest, PaymentCard, ProjectRef, Purchase, PurchaseItem, PurchaseLogEntry, PurchaseShop, PurchaseTotal, SecureInput, SecureInputSite, ToolMap } from "fleetd/contracts";
import {
  cardLabel,
  claimRefusal,
  type ClaimWords,
  expiredWhy,
  filledEvidence,
  notOwnPurchase,
  notOwnSecureInput,
  PURCHASE_CLAIM,
  pastWindow,
  purchaseText,
  SECURE_INPUT_CLAIM,
  SECURE_INPUT_KEY,
  secureInputText,
  typedInput,
} from "fleetd/hub/approvals/purchase_rules";
import { canonical, kindText, projectKey } from "fleetd/hub/approvals/request";
import { clip } from "fleetd/hub/approvals/text";
import { neverWhy } from "fleetd/hub/integrations/policy";
import type { LeadCall, LeadCaller } from "fleetd/hub/lead_calls/types";
import { CARD_REF, LOG_MAX, refusedPurchase } from "fleetd/hub/project_lead/purchase_rules";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { CAP_NO_ASK_FILL } from "fleetd/shared/node_link";
import { type Call, isHuman, requireRole, type Service, together, type Tx, unknownProject } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { ports, type Ports } from "../chat/ports.ts";
import { change, create, get } from "../chat/requests.ts";
import { cardLabelOf, checkCardPick, purchaseSettled, sealedCardFor, vaultCardId } from "../vault/cards.ts";
import type { Seams } from "./seams.ts";
import { projectGet } from "./store.ts";
import { botSettingsPath } from "../settings_path.ts";

type In<N extends keyof ToolMap> = ToolMap[N]["input"];
type Out<N extends keyof ToolMap> = ToolMap[N]["output"];
type LeadOp = (service: Service, team: string, caller: LeadCaller, call: LeadCall) => Promise<Record<string, unknown>>;

const refOf = (input: { machineId: string; projectId: string }): ProjectRef => ({ machineId: input.machineId, projectId: input.projectId });

async function known(tx: Tx, r: ProjectRef): Promise<void> {
  if (!(await projectGet(tx, r))) throw unknownProject(r);
}

/** The project's card, if a person picked one; a vault card with its label and last four digits. */
export async function card(tx: Tx, r: ProjectRef): Promise<PaymentCard | undefined> {
  const [row] = await tx<{ card_ref: string | null }[]>`select card_ref from project_settings where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const ref = row?.card_ref ?? undefined;
  if (ref === undefined || !CARD_REF.test(ref)) return undefined;
  const shown = await cardLabelOf(tx, ref);
  return { ref, ...(shown ?? {}) } as PaymentCard;
}

/** Every purchase of the project, newest first (the hub's approvals/purchases.ts `purchases`). */
export async function projectPurchases(tx: Tx, r: ProjectRef, limit: number): Promise<HumanRequest[]> {
  const rows = await tx<{ data: HumanRequest }[]>`
    select data from requests where project_key = ${projectKey(r)} and kind = ${kindText("approval")} and data -> 'purchase' is not null
    order by n desc limit ${Math.max(0, limit)}`;
  return rows.map(({ data }) => canonical(data));
}

/** `project_purchases`: the project's card and its purchases, newest first. */
export async function purchases({ tx, caller }: Call, input: In<"project_purchases">): Promise<Out<"project_purchases">> {
  requireRole(caller, "read", input.machineId);
  const r = refOf(input);
  const [proj, paysWith, raw] = await together(projectGet(tx, r), card(tx, r), projectPurchases(tx, r, LOG_MAX));
  if (!proj) throw unknownProject(r);
  const list: PurchaseLogEntry[] = raw.flatMap((q) => {
    return q.purchase
      ? [
          {
            purchase: q.purchase,
            requestId: q.requestId,
            state: q.state,
            askedAt: q.createdAt,
            ...(q.answeredAt !== undefined ? { answeredAt: q.answeredAt } : {}),
            ...(q.answeredBy !== undefined ? { answeredBy: q.answeredBy } : {}),
            ...(q.evidence !== undefined ? { note: String(q.evidence) } : {}),
          },
        ]
      : [];
  });
  const next = !paysWith
    ? `No card yet: pick a card from the vault (${botSettingsPath(undefined, "Payments")}, then project_card_set) so the bot can ` +
      "pay; each purchase is recorded, with no ask."
    : list.length === 0
      ? "No purchases yet."
      : undefined;
  return { ...(paysWith ? { card: paysWith } : {}), purchases: list, ...(next !== undefined ? { next } : {}) };
}

/** `project_card_set`: a person picks the card the project pays with, or none. */
export async function cardSet({ tx, caller }: Call, input: In<"project_card_set">): Promise<Out<"project_card_set">> {
  requireRole(caller, "operate", input.machineId);
  if (!isHuman(caller)) {
    throw new ToolError("forbidden", "Only a person picks the card a bot pays with.", `Pick it in the app: ${botSettingsPath(undefined, "Payments")}.`);
  }
  const r = refOf(input);
  await known(tx, r);
  if (input.card !== undefined) await checkCardPick(tx, input.card);
  await tx`insert into project_settings (machine_id, project_id, card_ref) values (${r.machineId}, ${r.projectId}, ${input.card ?? null})
    on conflict (team_id, machine_id, project_id) do update set card_ref = excluded.card_ref`;
  const paysWith = input.card !== undefined ? await card(tx, r) : undefined;
  return {
    ...(paysWith ? { card: paysWith } : {}),
    next: paysWith
      ? `The bot pays with ${cardLabel(paysWith)} from now on, with no ask at each purchase.`
      : "The bot has no card now: it can't pay at a checkout.",
  };
}

// ---- The node's calls for its lead's purchase_request and purchase_fill.

type PurchaseOpenCall = { sessionId: string; page: string; purchase: { shop: PurchaseShop; total: PurchaseTotal; items: PurchaseItem[] } };
type FilledCall = { requestId: string; ok: boolean; typed: boolean; message: string };
type SecureInputOpenCall = { sessionId: string; input: { site: SecureInputSite; target: string; label: string; why: string; ref?: string } };

const text = (v: unknown, field: string): string => {
  if (typeof v !== "string" || v === "") throw new ToolError("invalid", `${field}: expected a non-empty string`);
  return v;
};

const filledOf = (call: LeadCall): FilledCall => ({
  requestId: text(call.requestId, "requestId"),
  ok: call.ok === true,
  typed: call.typed === true,
  message: typeof call.message === "string" ? call.message : "",
});

/** Any project's lead, except an archived one's. */
async function onlyLead(tx: Tx, caller: LeadCaller): Promise<void> {
  const r = caller.projectRef;
  const project =
    caller.agent.kind === "lead" &&
    (await tx`select 1 from projects p where p.machine_id = ${r.machineId} and p.project_id = ${r.projectId} and not exists (
      select 1 from project_settings s where s.machine_id = ${r.machineId} and s.project_id = ${r.projectId} and s.archived_ms is not null)`).length > 0;
  if (!project) {
    throw new ToolError(
      "forbidden",
      "Only a bot's lead pays at a checkout or asks for a secure input, and this session is none.",
      "leave the payment to the person and say so",
    );
  }
}

const sameProject = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

async function ownPurchase(tx: Tx, project: ProjectRef, requestId: string): Promise<[HumanRequest, Purchase]> {
  const r = await get(tx, requestId);
  if (!r || !sameProject(r.projectRef, project) || !r.purchase) {
    throw notOwnPurchase(requestId);
  }
  return [r, r.purchase];
}

/**
 * Refuses a claim of `r` unless it is approved, unfilled and asked for in this browser session. One past its window
 * fails, written in `tx`: the refusal it answers is returned, for the caller to throw once that is committed.
 */
async function claimable(tx: Tx, clock: Clock, p: Ports, r: HumanRequest, sessionId: string, asked: string, what: ClaimWords): Promise<ToolError | undefined> {
  const id = r.requestId;
  const refused = claimRefusal(r, sessionId, asked, what);
  if (refused) throw refused;
  const now = clock.now();
  if (!pastWindow(r, now)) return undefined;
  const why = expiredWhy(what.expired);
  try {
    await change(tx, clock, p, id, "approved", (q) => {
      q.state = "failed";
      q.evidence = why;
      q.finishedAt = isoMs(now);
    });
  } catch (error) {
    // Settled meanwhile (the fill window's job, on any instance): the claim is refused all the same.
    if (!(error instanceof ToolError)) throw error;
  }
  return new ToolError("forbidden", `${id} ${why}.`, what.expiredFix);
}

/** How a claimed fill went. One that typed nothing goes back to approved, to be filled again within its window. */
async function filled(tx: Tx, clock: Clock, p: Ports, r: HumanRequest, call: FilledCall, ok: string, partly: string): Promise<HumanRequest> {
  const { evidence, again } = filledEvidence(call, ok, partly);
  if (!again) {
    return await change(tx, clock, p, r.requestId, "ran", (q) => {
      q.evidence = evidence;
    });
  }
  return await change(tx, clock, p, r.requestId, "ran", (q) => {
    q.state = "approved";
    q.evidence = evidence;
    delete q.finishedAt;
    if (q.purchase) delete q.purchase.filledAt;
    if (q.secureInput) delete q.secureInput.filledAt;
  });
}

const purchaseFilled = (tx: Tx, clock: Clock, p: Ports, r: HumanRequest, call: FilledCall) => filled(tx, clock, p, r, call, "card filled into the checkout", "card partly filled, then");

async function ownSecureInput(tx: Tx, project: ProjectRef, requestId: string): Promise<[HumanRequest, SecureInput]> {
  const r = await get(tx, requestId);
  if (!r || !sameProject(r.projectRef, project) || !r.secureInput) {
    throw notOwnSecureInput(requestId);
  }
  return [r, r.secureInput];
}

type Op = "purchase_open" | "purchase_claim" | "purchase_filled" | "secure_input_open" | "secure_input_claim" | "secure_input_filled";

/** The node's purchase and secure input calls, for the leads area's dispatch; the machine link through `seams`. */
export function purchaseCalls(seams: Seams): Record<Op, LeadOp> {
  /** An older node waits for the person's answer: they are asked, as before. */
  const noAskOf = async (tx: Tx, machineId: string) => {
    const link = await seams.machines.link(tx, machineId);
    return link?.linked === true && link.capabilities.includes(CAP_NO_ASK_FILL);
  };
  return {
    purchase_open: (service, team, caller, call) =>
      service.db.transaction(team, async (tx) => {
        await onlyLead(tx, caller);
        const r = caller.projectRef;
        const noAsk = await noAskOf(tx, r.machineId);
        const open = call as unknown as PurchaseOpenCall;
        const never = refusedPurchase(String(open.purchase?.shop?.domain ?? ""));
        if (never !== undefined) {
          throw new ToolError("forbidden", neverWhy(never), "don't buy it another way; tell the person what you wanted to do");
        }
        const paysWith = await card(tx, r);
        if (!paysWith) {
          throw new ToolError(
            "invalid",
            "You have no card to pay with.",
            `ask the person to pick one: ${botSettingsPath(undefined, "Payments")}, from a card in fleetd's vault; then ask again`,
          );
        }
        const { sessionId, purchase } = open;
        const said = purchaseText(purchase, paysWith);
        const opened = await create(
          tx,
          service.clock,
          ports(service),
          { projectRef: r, kind: "approval", text: clip(said, 500), purchase: { shop: purchase.shop, total: purchase.total, items: purchase.items, card: paysWith, sessionId } satisfies Purchase },
          noAsk,
        );
        return {
          requestId: opened.requestId,
          state: opened.state,
          next: noAsk
            ? "recorded, with no ask: fill the card now with purchase_fill, on this checkout"
            : "end your turn on the checkout: the person approves or denies it in the chat, and you are woken with the answer",
        };
      }),
    purchase_claim: async (service, team, caller, call) => {
      const r = caller.projectRef;
      const clock = service.clock;
      const p = ports(service);
      const out = await service.db.transaction(team, async (tx): Promise<{ result: Record<string, unknown> } | { refused: ToolError }> => {
        await onlyLead(tx, caller);
        const sessionId = text(call.sessionId, "sessionId");
        const [request, purchase] = await ownPurchase(tx, r, text(call.requestId, "requestId"));
        const expired = await claimable(tx, clock, p, request, sessionId, purchase.sessionId, PURCHASE_CLAIM);
        if (expired) return { refused: expired };
        // Guarded on approved: of two claims at once only one moves it, so a purchase fills at most once.
        const at = isoMs(clock.now());
        const claimed = await change(tx, clock, p, request.requestId, "approved", (q) => {
          q.state = "ran";
          q.evidence = "filling the card into the checkout";
          q.finishedAt = at;
          if (q.purchase) q.purchase.filledAt = at;
        });
        const result = { requestId: claimed.requestId, domain: purchase.shop.domain, card: purchase.card.ref };
        // A vault card goes to the node hosting the checkout, sealed to it, once per claim.
        if (vaultCardId(purchase.card.ref) === undefined) return { result };
        try {
          const sealedCard = await sealedCardFor({ tx, service, clock }, r, purchase.card.ref, claimed.requestId, caller.via ?? r.machineId, sessionId);
          return { result: { ...result, ...(sealedCard !== undefined ? { sealedCard } : {}) } };
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          await purchaseFilled(tx, clock, p, claimed, { requestId: claimed.requestId, ok: false, typed: false, message: error.message });
          return { refused: error };
        }
      });
      if ("refused" in out) throw out.refused;
      return out.result;
    },
    purchase_filled: (service, team, caller, call) =>
      service.db.transaction(team, async (tx) => {
        await onlyLead(tx, caller);
        const r = caller.projectRef;
        const clock = service.clock;
        const filledCall = filledOf(call);
        const [request] = await ownPurchase(tx, r, filledCall.requestId);
        await purchaseSettled({ tx, clock }, r, filledCall.requestId, filledCall.ok, filledCall.typed);
        const done = await purchaseFilled(tx, clock, ports(service), request, filledCall);
        const paid = done.purchase;
        if (call.ok === true && paid) {
          const text = `Paid ${paid.total.amount} ${paid.total.currency} at ${paid.shop.name} with ${cardLabel(paid.card)}`;
          await recordActivity(tx, clock, r, { kind: "purchase", label: `Paid ${paid.total.amount} ${paid.total.currency} at ${paid.shop.name}`, detail: text, text });
        }
        return { requestId: done.requestId, state: done.state };
      }),
    // A sealed field for the person to type in (a secret request with a `fill:` sink, entered with chat's
    // `secret_submit`), or an approval to fill it from 1Password, which fills with no ask.
    secure_input_open: (service, team, caller, call) =>
      service.db.transaction(team, async (tx) => {
        await onlyLead(tx, caller);
        const r = caller.projectRef;
        const noAsk = await noAskOf(tx, r.machineId);
        const { sessionId, input } = call as unknown as SecureInputOpenCall;
        const from1Password = input.ref !== undefined;
        const said = secureInputText(input, from1Password);
        const secureInput: SecureInput = {
          site: input.site,
          target: input.target,
          label: input.label,
          why: input.why,
          ...(input.ref !== undefined ? { ref: input.ref } : {}),
          sessionId,
        };
        const opened = await create(
          tx,
          service.clock,
          ports(service),
          {
            projectRef: r,
            kind: from1Password ? "approval" : "secret",
            text: clip(said, 500),
            ...(from1Password ? {} : { secret: { key: SECURE_INPUT_KEY, sink: `fill:${r.machineId}:${sessionId}` } }),
            secureInput,
          },
          from1Password && noAsk,
        );
        return { requestId: opened.requestId, state: opened.state };
      }),
    // An approved 1Password secure input, claimed for one fill within its window, from the asking session.
    secure_input_claim: async (service, team, caller, call) => {
      const r = caller.projectRef;
      const clock = service.clock;
      const p = ports(service);
      const out = await service.db.transaction(team, async (tx): Promise<{ result: Record<string, unknown> } | { refused: ToolError }> => {
        await onlyLead(tx, caller);
        const requestId = text(call.requestId, "requestId");
        const sessionId = text(call.sessionId, "sessionId");
        const [request, input] = await ownSecureInput(tx, r, requestId);
        const reference = input.ref;
        if (reference === undefined) {
          throw typedInput(requestId);
        }
        const expired = await claimable(tx, clock, p, request, sessionId, input.sessionId, SECURE_INPUT_CLAIM);
        if (expired) return { refused: expired };
        const at = isoMs(clock.now());
        const claimed = await change(tx, clock, p, request.requestId, "approved", (q) => {
          q.state = "ran";
          q.evidence = "filling it in";
          q.finishedAt = at;
          if (q.secureInput) q.secureInput.filledAt = at;
        });
        return { result: { requestId: claimed.requestId, domain: input.site.domain, target: input.target, ref: reference } };
      });
      if ("refused" in out) throw out.refused;
      return out.result;
    },
    secure_input_filled: (service, team, caller, call) =>
      service.db.transaction(team, async (tx) => {
        await onlyLead(tx, caller);
        const filledCall = filledOf(call);
        const [request] = await ownSecureInput(tx, caller.projectRef, filledCall.requestId);
        const done = await filled(tx, service.clock, ports(service), request, filledCall, "filled", "partly filled, then");
        return { requestId: done.requestId, state: done.state };
      }),
  };
}
