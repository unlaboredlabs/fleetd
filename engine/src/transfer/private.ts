// What an owner's export leaves out: what belongs to another person, which the owner can't read in the service any other
// way.
//
// On a hub, whoever runs `fleetd export` holds the hub's root key and could read all of it anyway; in a shared service an
// owner doesn't see another person's own vault items (src/vault/access.ts) and holds none of their sign-ins. So an
// export made with an owner's key carries:
// - no other person's own vault item (scope `person`: what the team vault's upgrade set aside for them), nor its
//   deliveries, audit or events;
// - no other person's GitHub connection, Claude subscription or choice, Google sign-in or choice (model_accounts),
//   1Password token or vault import, no other
//   person's own memory (`people/<person>.md`), and none of their own chat pins, read marks, chat sections or sidebar order.
// Every project is the team's: machines, projects with everything of them, the shared parts of saved prompts
// (see promptForExport), orders and people stay. An export made without an owner's key, to move a team between two
// services, is the team's whole and carries no secrets.
//
// Filter whole rows in SQL with the exporter in `fleetd.export_person`; project mixed records in the same
// page transaction, before the export encodes them.
import type { ChatMessage, HubEvent, RememberedItem } from "fleetd/contracts";
import { listed, refreshedSummary } from "fleetd/hub/memory/refresh_rules";
import type { Target } from "fleetd/hub/memory/target";
import type { On } from "fleetd/hub/projects/setup_plan";
import type { Tx } from "../area.ts";
import { memorySessions, sessionKey } from "../artifacts/memory_sessions.ts";
import { fullRefreshes, sharedEvents } from "../chat/memory_events.ts";
import { promptForExport } from "../leads/prompt_memory.ts";

const ME = "current_setting('fleetd.export_person')";
/** Another person's own vault item, by its id. */
const theirItem = (item: string) => `not exists (select 1 from vault_items v where v.item_id = ${item} and v.scope = 'person' and v.person_id is distinct from ${ME})`;

/** Tables that are one person's own, by `person_id`: sign-ins, and their own settings (pins, sections, sidebar, Claude). */
const PERSONAL = new Set(["github_accounts", "onepassword_tokens", "vault_imports", "chat_pins", "chat_reads", "chat_sections", "chat_inbox_answers", "sidebar_orders", "claude_choices", "model_choices", "memory_tidies"]);

/** The SQL conditions a row `x` of `table`, with the hub's `columns`, meets to be in an owner's export. */
export function ownRows(table: string, columns: readonly string[]): string[] {
  const has = (c: string) => columns.includes(c);
  const out: string[] = [];
  // The vault's events name the item they are about.
  if (table === "events") out.push(theirItem("x.data -> 'data' ->> 'itemId'"), `(x.type not in ('chat.reads', 'inbox.changed') or x.data #>> '{data,personId}' = ${ME})`);
  if (table === "chat_message_pins") out.push(`exists (select 1 from chat_messages m where m.n = x.message_n
    and (not (m.data ? 'remembered' or m.data ? 'memoryRefreshed') or m.data #>> '{remembered,scope}' = 'project'))`);
  if (PERSONAL.has(table)) out.push(`x.person_id = ${ME}`);
  if (table === "claude_accounts" || table === "model_accounts") out.push(`not exists (select 1 from people p where p.person_id = x.account and p.person_id <> ${ME})`);
  if (table === "vault_items") out.push(`not (x.scope = 'person' and x.person_id is distinct from ${ME})`);
  if (has("item_id") && table !== "vault_items") out.push(theirItem("x.item_id"));
  return out;
}

type Row = Record<string, unknown>;

/** An owner's download also carries historical events and the records behind Undo. Filter before encoding;
 * pagination still advances over all the original rows. An export with no owner is left whole. */
export async function ownerPage(tx: Tx, table: string, rows: Row[], person: string): Promise<Row[]> {
  if (table === "threads" || table === "memory_imports") {
    const refs = rows.map((r) => ({ machineId: r.machine_id as string, threadId: r.thread_id as string }));
    const hidden = await memorySessions(tx, refs);
    return rows.filter((_, i) => !hidden.has(sessionKey(refs[i]!)));
  }
  if (table === "events") {
    const events = rows.map((r) => ({ ...(r.data as HubEvent), type: r.type, seq: Number(r.seq) }) as HubEvent);
    const shared = await sharedEvents(events, (load) => load(tx), false, true);
    const bySeq = new Map(shared.map(({ seq, ...event }) => [seq, event]));
    return rows.filter((r) => {
      r.data = bySeq.get(Number(r.seq));
      return r.data !== undefined;
    });
  }
  if (table === "session_prompts") for (const r of rows) promptForExport(r, person);
  const allowed = (i: RememberedItem) => i?.scope === "project" || (i?.scope === "user" && i.person === person);
  if (table === "memory_refresh_lines" || table === "memory_refreshes") {
    return rows.filter((r) => {
      try {
        const items: RememberedItem[] = JSON.parse(r.items as string).filter(allowed);
        r.items = JSON.stringify(items);
        if (r.snapshot && JSON.parse(r.snapshot as string)?.person !== person) r.snapshot = null;
        return table === "memory_refreshes" || items.length > 0;
      } catch {
        return false;
      }
    });
  }
  if (table === "model_setup") {
    // What the setup changed in another person's memory: that memory isn't in the export either.
    const theirs = (x: { target: Target }) => x.target.person !== undefined && x.target.person !== person;
    for (const r of rows) {
      const on = r.data as On;
      r.data = { ...on, given: on.given.filter((x) => !theirs(x)), taken: on.taken.filter((x) => !theirs(x)) };
    }
    return rows;
  }
  if (table !== "chat_messages" && table !== "memory_changes") return rows;
  const full = await fullRefreshes(tx, rows.map((r) => r.data as ChatMessage));
  return rows.filter((r) => {
    const m = r.data as ChatMessage;
    if (m.remembered !== undefined) return !m.memoryRefreshed && allowed(m.remembered) && (r.person_id == null || r.person_id === person);
    if (m.memoryRefreshed === undefined) return table === "chat_messages";
    if (!Array.isArray(m.memoryRefreshed?.items)) return false;
    const items = (full.get(m.messageId) ?? m.memoryRefreshed.items).filter(allowed);
    if (!items.length) return false;
    if (items.length !== m.memoryRefreshed.items.length || m.memoryRefreshed.total !== undefined) {
      m.text = refreshedSummary(items);
      m.memoryRefreshed = listed(items);
      if (table === "memory_changes") r.person_id = items.some((i) => i.scope === "user") ? person : null;
    }
    return true;
  });
}

/** For a row of memory_files, as `x`: not another person's own. */
export const ownMemory = () => `x.person_id in ('', ${ME})`;

/** Makes `person` the exporter for the rules above, for the rest of the transaction. */
export async function exportAs(tx: Tx, person: string): Promise<void> {
  await tx`select set_config('fleetd.export_person', ${person}, true)`;
}

/** What an owner's export left out, a plain line each, counted in the same transaction. */
export async function leftOutLines(tx: Tx): Promise<string[]> {
  const [n] = await tx<{ items: string; claude: string; models: string; onepassword: string; memory: string; imports: string; settings: string }[]>`
    select (select count(*) from vault_items where scope = 'person' and person_id is distinct from current_setting('fleetd.export_person')) as items,
      (select count(*) from claude_accounts a join people p on p.person_id = a.account where p.person_id <> current_setting('fleetd.export_person')) as claude,
      (select count(*) from model_accounts a join people p on p.person_id = a.account where p.person_id <> current_setting('fleetd.export_person')) as models,
      (select count(*) from onepassword_tokens where person_id <> current_setting('fleetd.export_person')) as onepassword,
      (select count(*) from memory_files where person_id not in ('', current_setting('fleetd.export_person'))) as memory,
      (select count(*) from vault_imports where person_id <> current_setting('fleetd.export_person')) as imports,
      (select count(distinct person_id) from (select person_id from chat_pins union all select person_id from chat_sections union all select person_id from chat_reads
        union all select person_id from sidebar_orders union all select person_id from claude_choices
        union all select person_id from model_choices) o
        where person_id <> current_setting('fleetd.export_person')) as settings`;
  const count = (v: string | undefined) => Number(v ?? 0);
  const line = (k: number, one: string, many: string) => (k === 0 ? [] : [`${k} ${k === 1 ? one : many}`]);
  return [
    ...line(count(n?.items), "vault item that is another person's own", "vault items that are other people's own"),
    ...line(count(n?.claude), "Claude subscription of another person", "Claude subscriptions of other people"),
    ...line(count(n?.models), "Google sign-in of another person", "Google sign-ins of other people"),
    ...line(count(n?.onepassword), "1Password connection of another person", "1Password connections of other people"),
    ...line(count(n?.memory), "memory file of another person's own", "memory files of other people's own"),
    ...line(count(n?.imports), "vault import of another person", "vault imports of other people"),
    ...line(count(n?.settings), "other person's own settings (chat pins, read marks and sections, sidebar order, Claude and Google choices)", "other people's own settings (chat pins, read marks and sections, sidebar order, Claude and Google choices)"),
  ].map((l) => `${l}: they belong to that person, and an owner's export leaves them out`);
}
