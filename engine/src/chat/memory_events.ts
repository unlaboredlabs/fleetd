// Personal changes (and their Undo links) belong on the person's Memory page, never in the shared event stream.
// Older rows, and events an older instance writes, are held to it too.
import type { ChatMessage, HubEvent, MemoryChange, RememberedItem, ThreadRef } from "fleetd/contracts";
import { EVENT_MESSAGE_MAX } from "fleetd/hub/chat/rules";
import { listed, refreshedSummary } from "fleetd/hub/memory/refresh_rules";
import type { Tx } from "../area.ts";
import { memorySessions, PRIVATE_SESSION, sessionKey } from "../artifacts/memory_sessions.ts";

type MemoryFields = Pick<ChatMessage, "remembered" | "memoryRefreshed">;

/** A missing person is not proof of bot scope. */
export function privateMemory(m: MemoryFields): boolean {
  if (m.remembered !== undefined && m.remembered?.scope !== "project") return true;
  const list = m.memoryRefreshed;
  return list !== undefined && (!Array.isArray(list?.items) || !list.items.length || list.items.some((i) => i?.scope !== "project"));
}

/** A content-free invalidation: even the name of a person's topic is theirs. */
export const userMemoryChanged = () => ({ summary: "user.md changed", data: { scope: "user", projectRef: null, topic: null } });

type Data = { sharedMemory?: boolean; author?: string; messageId?: string; message?: ChatMessage; kind?: string; tone?: string; memoryId?: string; truncated?: boolean; scope?: string };
const dataOf = (e: HubEvent) => (e.data ?? {}) as Data;

/** Only these events need a lookup. An old system message can be an inline stub or have no inline copy at all. */
function reference(e: HubEvent): string | undefined {
  const d = dataOf(e);
  // A skipped nightly refresh is a machine warning, not a change. Unlike unlinked partial Undo notices it has
  // always had this distinct kind and tone (artifacts/refresh.ts startNight).
  if (e.type === "chat.activity" && d.kind === "memory_refreshed" && d.tone === "warning" && d.memoryId === undefined) return undefined;
  if (e.type === "chat.activity" && (d.kind === "memory" || d.kind === "memory_refreshed" || d.memoryId !== undefined)) return d.memoryId ?? "";
  if (e.type === "chat.message_pins" || (e.type === "chat.message" && (d.author === "system" || d.message?.author === "system" || d.message?.remembered || d.message?.memoryRefreshed))) return d.messageId ?? "";
  return undefined;
}

/** Older refreshes can list only a prefix. Filter the complete list before capping or computing Undo positions. */
export async function fullRefreshes(tx: Tx, messages: (MemoryChange | ChatMessage)[]): Promise<Map<string, RememberedItem[]>> {
  const ids = messages.filter((m) => m.memoryRefreshed?.total !== undefined).map((m) => m.messageId);
  const full = new Map<string, RememberedItem[]>();
  if (!ids.length) return full;
  const rows = await tx<{ message_id: string; items: string }[]>`select message_id, items from memory_refresh_lines where message_id = any(${tx.array(ids, "text")})`;
  for (const row of rows) {
    try {
      const items = JSON.parse(row.items);
      if (Array.isArray(items)) full.set(row.message_id, items);
    } catch {
      // As in lineItems, fall back to the listed prefix on unreadable older rows.
    }
  }
  return full;
}

type Row = { machine_id: string; project_id: string; id: string; data: ChatMessage | MemoryChange; person: string | null };
type Records = Map<string, Row | null>;
type Read = <T>(load: (tx: Tx) => Promise<T>) => Promise<T>;

/** One batched lookup per page that needs it, under the same team's row security. The two tables can mirror the
 * same change: a private or conflicting record wins. Neither a label nor a null memory_changes.person_id grants access. */
async function records(tx: Tx, ids: string[]) {
  const ns = tx.array(ids.map((id) => id.slice(1)), "text");
  const rows = await tx<Row[]>`
    select machine_id, project_id, 'm' || n as id, data, null as person from chat_messages where n = any(${ns}::bigint[])
    union all select machine_id, project_id, 'm' || n, data, null from chat_activity where n = any(${ns}::bigint[])
    union all select machine_id, project_id, message_id, data, person_id from memory_changes where message_id = any(${tx.array(ids, "text")})`;
  const found: Records = new Map();
  for (const row of rows) {
    const prior = found.get(row.id);
    const m = row.data;
    if (
      prior === null || m.messageId !== row.id || m.projectRef?.machineId !== row.machine_id || m.projectRef.projectId !== row.project_id ||
      (prior && (prior.machine_id !== row.machine_id || prior.project_id !== row.project_id)) ||
      (m.remembered && m.memoryRefreshed) || (!m.memoryRefreshed && (row.person !== null || privateMemory(m)))
    ) {
      found.set(row.id, null);
    } else if (!prior || row.person !== null || privateMemory(m)) {
      found.set(row.id, row);
    }
  }
  const full = await fullRefreshes(tx, rows.map((r) => r.data));
  for (const [id, items] of full) {
    const refresh = found.get(id)?.data.memoryRefreshed;
    if (refresh) refresh.items = items;
  }
  return found;
}

/** Project the client-facing page, not its cursor: even a page entirely hidden must advance the stream. */
export async function sharedEvents(events: HubEvent[], read: Read, hydrate = false, exporting = false): Promise<HubEvent[]> {
  const ids = new Set<string>();
  const refs: ThreadRef[] = [];
  for (const event of events) {
    if (event.machineId && event.threadId) refs.push({ machineId: event.machineId, threadId: event.threadId });
    const id = reference(event);
    if (typeof id === "string" && /^m[1-9][0-9]{0,15}$/.test(id)) ids.add(id);
  }
  const page = ids.size || refs.length ? await read(async (tx) => ({
    found: ids.size ? await records(tx, [...ids]) : undefined,
    hidden: await memorySessions(tx, refs),
  })) : undefined;
  const shown: HubEvent[] = [];
  for (const event of events) {
    // Rows of this type are for no client: they stay off client streams and exports.
    if (event.type === "review.cause_sent") continue;
    if (event.type === PRIVATE_SESSION || (event.machineId && event.threadId && page?.hidden.has(sessionKey({ machineId: event.machineId, threadId: event.threadId })))) continue;
    const d = dataOf(event);
    if (event.type === "memory.changed" && d.scope !== "project") {
      shown.push({ ...event, ...userMemoryChanged() });
      continue;
    }
    if ((event.type === "chat.activity" || event.type === "chat.message") && (!event.data || d.truncated)) continue;
    // The hub marks project-only partial Undo and skipped refreshes. Preserve that proof for a
    // subsequent import, but do not expose the internal field on the app or tool wire.
    if (event.type === "chat.activity" && d.kind === "memory" && d.memoryId === undefined && d.sharedMemory === true) {
      const { sharedMemory: _, ...data } = d;
      shown.push(exporting ? event : { ...event, data });
      continue;
    }
    const needsProjection = event.type === "chat.message" && d.message && (privateMemory(d.message) || d.message.memoryRefreshed?.total !== undefined);
    const id = reference(event);
    if (id === undefined) {
      shown.push(event);
      continue;
    }
    const row = page?.found?.get(id);
    if (!row || row.machine_id !== event.machineId || row.project_id !== event.projectId) continue;
    const m = row.data;
    if (needsProjection || row.person !== null || privateMemory(m) || m.memoryRefreshed?.total !== undefined) {
      // A mixed (or abbreviated) refresh can still describe shared work. Never pass through its original text,
      // summary, inline message or total. Undo all already skips other people's items.
      if (!Array.isArray(m.memoryRefreshed?.items)) continue;
      const items = m.memoryRefreshed.items.filter((i) => i?.scope === "project");
      if (!items.length) continue;
      const label = refreshedSummary(items);
      if (event.type === "chat.message" && "author" in m && m.author === "system") {
        const safe = { projectRef: m.projectRef, messageId: id, seq: m.seq, author: "system", state: "final" };
        const message = { ...safe, createdAt: m.createdAt, text: label, memoryRefreshed: listed(items) };
        if (!hydrate && Buffer.byteLength(JSON.stringify(message)) > EVENT_MESSAGE_MAX) message.memoryRefreshed = { items: [], total: items.length };
        shown.push({ ...event, summary: label, data: { ...safe, message } });
        continue;
      }
      if (event.type !== "chat.activity") continue;
      const undone = items.every((i) => i.undone === true);
      shown.push({ ...event, summary: label, data: { projectRef: m.projectRef, kind: "memory_refreshed", label, memoryId: id, ...(undone ? { undone: true } : {}) } });
      continue;
    }
    if (event.type === "chat.activity") {
      if (!m.remembered && !m.memoryRefreshed) continue;
      if (m.remembered?.hold === "dropped") {
        // Keep the link for checking the stored event, but don't offer Undo on a change that was never kept.
        const { memoryId: _, ...data } = d;
        shown.push({ ...event, data });
        continue;
      }
    } else if (hydrate && event.type === "chat.message") {
      if (!("author" in m) || m.author !== "system" || m.remembered?.hold === "waiting") continue;
      if (!d.message) {
        shown.push({ ...event, data: { ...d, message: m } });
        continue;
      }
    }
    shown.push(event);
  }
  return shown;
}
