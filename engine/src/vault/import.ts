// 1Password as an optional source (the hub's vault/import.ts): never the day-to-day path. A lead searches the
// person's 1Password (titles, kinds and sites, never values) and proposes items; the import card in the chat is the
// one confirm in the vault. On Import, a node holding the person's token reads the items and seals their fields to
// the team's box key, so no value crosses the service in the clear or reaches the agent; each is stored with its
// `op://` reference as the source and 1Password is never asked for it again. Logins, cards and addresses always go
// in the team vault.
//
// A node is asked with no transaction held. What the hub keeps in memory, the candidates of a person's searches,
// is the team's rows (`vault_import_seen`), so a proposal names its items on whichever instance it is made; an
// import's proposal is locked and looked at again once the node has answered, so one answered meanwhile (the
// other instance's Import or Dismiss) stores nothing twice.
import { randomBytes } from "node:crypto";
import type { ProjectRef, VaultImportCard, VaultImportCardItem, VaultImportError, VaultImportInput } from "fleetd/contracts";
import { CARD_REPLY } from "fleetd/hub/approvals/outcome";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { isoMs } from "fleetd/hub/store/time";
import { cleanSites, FIELDS, hostOf, type VaultKind } from "fleetd/hub/vault/fields";
import { updateApp } from "fleetd/hub/vault/item";
import { ToolError } from "fleetd/shared/errors";
import { CAP_VAULT } from "fleetd/shared/node_link";
import { allows, type Caller, type Service, type Tx } from "../area.ts";
import { emitActivityEvent } from "../chat/activity.ts";
import { ensureChat } from "../chat/flow.ts";
import { add, announce, retell, update } from "../chat/messages.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { canEdit, type Viewer, viewer } from "./access.ts";
import { setup } from "./claude_accounts.ts";
import { type Out, within } from "./claude_tools.ts";
import { type On, openToHub, saveItem, summary } from "./items.ts";
import { sessionCall } from "./node.ts";
import { nodeCan, token } from "./onepassword.ts";
import { get, select, vaultOf } from "./store.ts";
import { boxPublicKey } from "./team_keys.ts";

/** One item of a person's 1Password as a search names it (the contract's VaultImportCandidate). */
type Candidate = { ref: string; title: string; kind: VaultKind; vault: string; sites?: string[]; imported?: string };
type Card = VaultImportCard;
/** Where a node is asked from: no transaction of its own. */
type Where = { service: Service; team: string };

const OP_ITEM = /^op:\/\/[^/?\r\n]+\/[^/?\r\n]+$/;
/** The candidates kept per person. */
const SEEN_MAX = 500;

/** A machine online and new enough that holds `person`'s 1Password token; `want` alone when given. */
async function holder(tx: Tx, person: string, want?: string): Promise<string | undefined> {
  const held = (await token(tx, person))?.sealedOn.map((s) => s.machineId) ?? [];
  for (const m of want === undefined ? held : held.filter((x) => x === want)) {
    if ((await nodeCan(tx, m, CAP_VAULT)) === "yes") return m;
  }
  return undefined;
}

const noToken = async (tx: Tx, person: string) =>
  (await token(tx, person)) === undefined
    ? "No 1Password token is saved: add one in Settings › Account › 1Password to import from it."
    : "No machine holding the 1Password token is online with a node new enough to read it.";

/**
 * The items already imported from each `op://` reference.
 * Only what the asker sees: what was imported for a hidden bot isn't said.
 */
async function importedRefs(tx: Tx): Promise<Map<string, string>> {
  const rows = await select(tx, "meta::jsonb -> 'source' ->> 'kind' = '1password'", []);
  return new Map(rows.map((r) => [r.meta.source?.kind === "1password" ? r.meta.source.ref : "", r.itemId]));
}

/** Keeps the candidates of `person`'s search, one per reference, the oldest beyond SEEN_MAX dropped. */
async function remember(tx: Tx, person: string, items: Candidate[]): Promise<void> {
  const last = [...new Map(items.map((c) => [c.ref, c])).values()];
  if (last.length === 0) return;
  await tx`insert into vault_import_seen (person_id, ref, data)
    select ${person}, c ->> 'ref', c from jsonb_array_elements(${last as never}::jsonb) with ordinality as t(c, i) order by i
    on conflict (team_id, person_id, ref) do update set data = excluded.data`;
  await tx`delete from vault_import_seen where person_id = ${person}
    and n in (select n from vault_import_seen where person_id = ${person} order by n desc offset ${SEEN_MAX})`;
}

/** What `person`'s searches found of `refs`. */
async function seen(tx: Tx, person: string, refs: string[]): Promise<Map<string, Candidate>> {
  const rows = await tx<{ ref: string; data: Candidate }[]>`select ref, data from vault_import_seen where person_id = ${person} and ref in ${tx(refs)}`;
  return new Map(rows.map((r) => [r.ref, r.data]));
}

/** Searches the person's 1Password; metadata only. */
export async function search(w: Where, person: string, query: string, kinds?: VaultKind[], machineId?: string): Promise<{ items: Candidate[]; error?: string }> {
  const at = await w.service.db.transaction(w.team, async (tx) => {
    const m = await holder(tx, person, machineId);
    return m !== undefined ? { m } : { error: await noToken(tx, person) };
  });
  if (at.m === undefined) return { items: [], error: at.error };
  const m = at.m;
  let out: Record<string, unknown>;
  try {
    out = await sessionCall(w, m, { op: "vault_import_search", personId: person, query, ...(kinds ? { kinds } : {}) });
  } catch (e) {
    return { items: [], error: `${m} couldn't search 1Password: ${(e as Error).message}` };
  }
  if (typeof out.error === "string") return { items: [], error: out.error };
  return await w.service.db.transaction(w.team, async (tx) => {
    const done = await importedRefs(tx);
    const items = (Array.isArray(out.items) ? (out.items as Candidate[]) : [])
      .filter((c) => typeof c?.ref === "string" && OP_ITEM.test(c.ref) && (kinds === undefined || kinds.includes(c.kind)))
      .map((c) => ({
        ref: c.ref,
        title: String(c.title ?? "").slice(0, 200),
        kind: c.kind,
        vault: String(c.vault ?? ""),
        ...(Array.isArray(c.sites) ? { sites: c.sites.map(String).slice(0, 20) } : {}),
        ...(done.has(c.ref) ? { imported: done.get(c.ref) as string } : {}),
      }));
    await remember(tx, person, items);
    return { items };
  });
}

/** The person whose 1Password a lead imports from: the team's owner, as for any project's lead. */
async function leadPerson(tx: Tx): Promise<string | undefined> {
  return (await setup(tx)).owner;
}

const leadOnly = (caller: LeadCaller) => {
  if (caller.agent.kind !== "lead") {
    throw new ToolError("forbidden", "Only a bot's lead searches 1Password for imports.", "Ask your lead with ask_lead.");
  }
};

/** A lead call this area answers: in the team of the machine that made it, for the agent the link found. */
export type LeadCallHandler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** `vault_import_search` from a lead: the search, in the 1Password of the person its project works for. */
const leadSearch: LeadCallHandler = async (service, team, caller, call) => {
  leadOnly(caller);
  const person = await service.db.transaction(team, (tx) => leadPerson(tx));
  if (person === undefined) return { items: [], error: "Nobody's 1Password to search in this workspace." };
  const kinds = Array.isArray(call.kinds) ? (call.kinds as VaultKind[]) : undefined;
  return await search({ service, team }, person, typeof call.query === "string" ? call.query : "", kinds);
};

/** `vault_import_propose`: an import card in the chat; the person confirms with one tap. */
const propose: LeadCallHandler = async (service, team, caller, call) => {
  leadOnly(caller);
  const r = caller.projectRef;
  const w = { service, team };
  const person = await service.db.transaction(team, (tx) => leadPerson(tx));
  if (person === undefined) throw new ToolError("failed", "Nobody's 1Password to import from in this workspace.");
  const refs = Array.isArray(call.refs) ? [...new Set(call.refs.map(String))] : [];
  if (refs.length === 0 || refs.length > 50 || refs.some((x) => !OP_ITEM.test(x))) {
    throw new ToolError("invalid", "refs: 1 to 50 op://<vault>/<item> references from vault_import_search.");
  }
  const why = typeof call.why === "string" ? call.why.trim().slice(0, 500) : "";
  if (why === "") throw new ToolError("invalid", "why: say in a line why these items are needed.");
  const found = () => service.db.transaction(team, (tx) => seen(tx, person, refs));
  let known = await found();
  if (refs.some((x) => !known.has(x))) {
    await search(w, person, "");
    known = await found();
  }
  const items: VaultImportCardItem[] = refs.map((ref) => {
    const c = known.get(ref);
    if (!c) throw new ToolError("not_found", `${ref} isn't in the person's 1Password.`, "Use a ref vault_import_search returned.");
    return { ref, title: c.title, kind: c.kind, ...(c.sites?.[0] ? { site: c.sites[0] } : {}) };
  });
  const proposalId = `VP${randomBytes(16).toString("hex")}`;
  const card: Card = { proposalId, why, scope: "hub", items, state: "open" };
  await service.db.transaction(team, async (tx) => {
    await ensureChat(tx, service.clock, r);
    const text = `Import ${items.length === 1 ? (items[0] as VaultImportCardItem).title : `${items.length} items`} from 1Password?`;
    const { message } = await add(tx, service.clock, r, { author: "lead", text, vaultImport: card, source: `vault_import:${proposalId}` });
    await tx`insert into vault_imports (proposal_id, machine_id, project_id, person_id, thread_id, state, data, created_ms)
      values (${proposalId}, ${r.machineId}, ${r.projectId}, ${person}, ${caller.threadId ?? null}, 'open',
        ${{ ...card, messageId: message.messageId } as never}::jsonb, ${service.clock.now()})`;
    await retell(tx, service.clock, r);
  });
  return { proposalId, next: `The person imports or dismisses it in chat. You're woken when they answer. ${CARD_REPLY}` };
};

/** The lead's calls of this area, which the leads area dispatches by op. */
export const LEAD_CALLS: Readonly<Record<"vault_import_search" | "vault_import_propose", LeadCallHandler>> = {
  vault_import_search: leadSearch,
  vault_import_propose: propose,
};

type Proposal = { r: ProjectRef; card: Card; messageId?: string };

/** The open proposal `id`, when the viewer operates on its project's machine; its row is locked until the transaction ends. */
async function openProposal(tx: Tx, v: Viewer, id: string): Promise<Proposal> {
  const [row] = await tx<{ machine_id: string; project_id: string; state: string; data: Card & { messageId?: string } }[]>`
    select machine_id, project_id, state, data from vault_imports where proposal_id = ${id} for update`;
  const r = row ? { machineId: row.machine_id, projectId: row.project_id } : undefined;
  if (!row || !r || !allows(v.caller, "operate", r.machineId)) throw new ToolError("not_found", `No import ${id}.`);
  if (row.state !== "open") throw new ToolError("invalid", `That import is ${row.state} already.`);
  const { messageId, ...card } = row.data;
  return { r, card, ...(messageId !== undefined ? { messageId } : {}) };
}

/** Dismisses proposal `id` for the person whose key `caller` is, in `tx` (an inbox's Dismiss). */
export async function dismissImport(tx: Tx, clock: Service["clock"], caller: Caller, id: string): Promise<void> {
  const v = await viewer(tx, caller);
  if (v.person === undefined) throw new ToolError("forbidden", "Only a person imports from their 1Password.");
  await settle(tx, clock, await openProposal(tx, v, id), "dismissed");
}

/** The person answered the proposal: its row and its card in the chat say so, and its lead is woken. */
async function settle(tx: Tx, clock: Service["clock"], p: Proposal, state: "imported" | "dismissed", imported?: number): Promise<void> {
  const now = clock.now();
  const card: Card = { ...p.card, state, answeredMs: now, ...(imported !== undefined ? { imported } : {}) };
  await tx`update vault_imports set state = ${state}, data = ${{ ...card, ...(p.messageId !== undefined ? { messageId: p.messageId } : {}) } as never}::jsonb, answered_ms = ${now}
    where proposal_id = ${card.proposalId} and state = 'open'`;
  if (p.messageId !== undefined) {
    const shown = await update(tx, p.messageId, (m) => {
      m.vaultImport = card;
      m.updatedAt = isoMs(now);
      return true;
    });
    if (shown) {
      await announce(tx, clock, shown);
      await retell(tx, clock, p.r);
    }
  }
  const what = state === "dismissed" ? "dismissed the import" : `imported ${imported ?? 0} of ${p.card.items.length} items into the vault`;
  await emitActivityEvent(tx, clock, p.r, {
    projectRef: p.r,
    kind: "vault",
    label: state === "dismissed" ? "Dismissed 1Password import" : `Imported ${imported ?? 0} ${imported === 1 ? "item" : "items"} from 1Password`,
  });
  await wakeLead(tx, clock, p.r, { kind: "line", line: "request", text: `The person ${what} (${card.proposalId}).` });
}

type Read = { ref: string; kind: VaultKind; sealed: string };
type Fields = { title?: string; sites?: string[]; login?: object; card?: object; address?: object };

/** `vault_import`: a proposal's items (or the person's own pick) read from 1Password into the vault. */
export async function importItems(out: Out, input: VaultImportInput): Promise<{ items: Record<string, unknown>[]; errors: VaultImportError[] }> {
  const { service, caller, clock } = out;
  const proposed = (tx: Tx, v: Viewer) => (input.proposalId !== undefined ? openProposal(tx, v, input.proposalId) : undefined);
  const ask = await within(out, async (tx) => {
    const v = await viewer(tx, caller);
    if (v.person === undefined) throw new ToolError("forbidden", "Only a person imports from their 1Password.");
    const proposal = await proposed(tx, v);
    if (input.dismiss === true) {
      if (proposal) await settle(tx, clock, proposal, "dismissed");
      return undefined;
    }
    const refs = input.refs ?? proposal?.card.items.map((i) => i.ref) ?? [];
    if (proposal && refs.some((x) => !proposal.card.items.some((i) => i.ref === x))) {
      throw new ToolError("invalid", "Import only the items the card lists.");
    }
    // `scope`, `machineId` and `projectId` only an older app sends: it is refused, saying to update.
    if (input.scope !== undefined || input.machineId !== undefined || input.projectId !== undefined) throw updateApp();
    const m = await holder(tx, v.person);
    if (m === undefined) throw new ToolError("machine_offline", await noToken(tx, v.person), "Try again once a machine holding your token is online.");
    return { person: v.person, m, refs, to: await boxPublicKey({ tx, service }) };
  });
  if (ask === undefined) return { items: [], errors: [] };
  const { refs } = ask;
  const read = await sessionCall(out, ask.m, { op: "vault_import_read", personId: ask.person, refs, to: ask.to });
  const errors: VaultImportError[] = Array.isArray(read.errors)
    ? (read.errors as VaultImportError[]).map((e) => ({ ref: String(e.ref), message: String(e.message).slice(0, 300) }))
    : [];
  return await within(out, async (tx) => {
    const on: On = { ...(await vaultOf({ tx, service })), clock, v: await viewer(tx, caller) };
    // Answered while the node read (the other instance's Import, or Dismiss): refused here, and nothing is stored.
    const proposal = await proposed(tx, on.v);
    const done = await importedRefs(tx);
    const items: Record<string, unknown>[] = [];
    for (const one of Array.isArray(read.items) ? (read.items as Read[]) : []) {
      if (!refs.includes(one.ref)) continue;
      // One item that can't be stored leaves the others and the transaction as they were.
      await tx`savepoint vault_import_item`;
      try {
        const f = (await openToHub(on, one.sealed)) as Fields;
        const kind: VaultKind = one.kind;
        const fields = kind === "login" ? f.login : kind === "card" ? f.card : kind === "address" ? f.address : undefined;
        if (!fields || !FIELDS[kind]) throw new ToolError("invalid", `a ${kind} can't be imported`);
        const sites = cleanSites((f.sites ?? []).map((s) => hostOf(String(s))).filter((s): s is string => s !== undefined));
        const existing = done.has(one.ref) ? await get(tx, done.get(one.ref) as string) : undefined;
        const row = await saveItem(
          on,
          existing !== undefined && existing.scope === "hub" && canEdit(on.v, existing)
            ? { itemId: existing.itemId, fields, sites, label: String(f.title ?? "Imported").slice(0, 120) }
            : {
                kind,
                label: String(f.title ?? "Imported").slice(0, 120) || "Imported",
                sites,
                fields,
                source: { kind: "1password", ref: one.ref, importedMs: clock.now() },
              },
          "import",
        );
        items.push(await summary(on, row));
        await tx`release savepoint vault_import_item`;
      } catch (e) {
        await tx`rollback to savepoint vault_import_item`;
        errors.push({ ref: one.ref, message: e instanceof ToolError ? e.message : "it couldn't be stored" });
      }
    }
    if (proposal) await settle(tx, clock, proposal, "imported", items.length);
    return { items, errors };
  });
}
