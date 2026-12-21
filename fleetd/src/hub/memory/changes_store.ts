// Stored memory changes (remembered, forgotten, refreshed) outside `chat_messages`, plus legacy fallback reads from
// old `chat_messages` rows so Settings > Memory and Activity show full history and Undo without keeping system lines
// in chat.
import type { ChatMessage, MemoryChange, MemoryNote, PersonId, ProjectRef, RememberedItem } from "../../shared/contracts.ts";
import type { HubDb } from "../store/db.ts";
import { lineItems } from "./refresh_store.ts";
import { listed, refreshedSummary } from "./refresh_rules.ts";
import { scopeOf, type Target } from "./target.ts";

/** Persists a memory change (remembered/forgotten or memoryRefreshed) in `memory_changes`. */
export function putMemoryChange(db: HubDb, change: MemoryChange, createdMs: number, personId?: PersonId): void {
  db.conn
    .query(
      `INSERT INTO memory_changes (message_id, machine_id, project_id, person_id, created_ms, data)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (message_id) DO UPDATE SET data = excluded.data`,
    )
    .run(change.messageId, change.projectRef.machineId, change.projectRef.projectId, personId ?? null, createdMs, JSON.stringify(change));
}

/** Reads a single stored memory change by its reserved `messageId`. */
export function getMemoryChange(db: HubDb, messageId: string): { change: MemoryChange; personId?: PersonId } | undefined {
  const row = db.all<{ person_id: string | null; data: string }>("SELECT person_id, data FROM memory_changes WHERE message_id = ?", [messageId])[0];
  if (!row) return undefined;
  try {
    const change = JSON.parse(row.data) as MemoryChange;
    return { change, ...(row.person_id !== null ? { personId: row.person_id } : {}) };
  } catch {
    return undefined;
  }
}

/** Updates an existing `memory_changes` row (e.g., when Undo marks items undone). */
export function updateMemoryChange(db: HubDb, messageId: string, change: MemoryChange): boolean {
  const res = db.conn.query("UPDATE memory_changes SET data = ? WHERE message_id = ?").run(JSON.stringify(change), messageId);
  return res.changes > 0;
}

/** Projects a legacy `chat_messages` row carrying `remembered` or `memoryRefreshed` into a `MemoryChange`. */
function legacyToChange(m: ChatMessage): MemoryChange | undefined {
  if (m.remembered !== undefined) {
    // Held rules waiting on an admin's OK stay in `held` and in chat until answered.
    if (m.remembered.hold === "waiting") return undefined;
    return { messageId: m.messageId, projectRef: m.projectRef, createdAt: m.createdAt, text: m.text, remembered: m.remembered };
  }
  if (m.memoryRefreshed !== undefined) {
    return { messageId: m.messageId, projectRef: m.projectRef, createdAt: m.createdAt, text: m.text, memoryRefreshed: m.memoryRefreshed };
  }
  return undefined;
}

/** Whether `viewerPerson` (undefined for shared/anonymous) may see a personal-scope item. */
export function visibleItemTo(
  db: HubDb,
  item: RememberedItem,
  viewerPerson: PersonId | undefined,
  userOnly = false,
  hasPeople?: boolean,
): boolean {
  if (userOnly) return item.scope === "user" && item.person === viewerPerson;
  if (item?.scope === "project") return true;
  if (item?.scope !== "user") return false;
  if (item.person !== undefined) return item.person === viewerPerson;
  // Before people, user.md really was shared. A missing owner on a multi-person hub isn't permission.
  return !(hasPeople ?? Boolean(db.conn.query("SELECT 1 FROM people WHERE removed_ms IS NULL LIMIT 1").get()));
}

/** A mixed refresh's original text may describe hidden items. Rebuild it alongside the filtered list. */
export function visibleChangeTo(
  db: HubDb,
  change: MemoryChange,
  person: PersonId | undefined,
  userOnly = false,
  hasPeople?: boolean,
): MemoryChange | undefined {
  const include = (item: RememberedItem) => visibleItemTo(db, item, person, userOnly, hasPeople);
  if (change.remembered !== undefined) return !change.memoryRefreshed && include(change.remembered) ? change : undefined;
  if (Array.isArray(change.memoryRefreshed?.items)) {
    const refreshed = change.memoryRefreshed;
    // Filter before capping, just as Undo maps positions on the complete list.
    const all = refreshed.total === undefined ? refreshed.items : lineItems(db, change.messageId) ?? refreshed.items;
    const items = all.filter(include);
    if (items.length === 0) return undefined;
    if (items.length === all.length && (refreshed.total ?? all.length) === all.length) return change;
    return {
      ...change,
      messageId: userOnly ? userRefreshId(change.messageId) : change.messageId,
      text: refreshedSummary(items),
      memoryRefreshed: listed(items),
    };
  }
  return undefined;
}

// Existing clients pass just the displayed message id and a zero-based index (or Undo all).
// Give a filtered Your memory view a distinct, reversible ChatMessageId outside SQLite's 19-digit rowids.
// This selects a view, never a permission: the hub recomputes its items for the authenticated caller.
const userRefreshId = (id: string) => `m1${id.slice(1).padStart(19, "0")}`;
export const userRefreshSource = (id: string) => /^m1[0-9]{19}$/.test(id) ? `m${id.slice(2).replace(/^0+/, "")}` : undefined;

function parseRows<T>(rows: { data: string }[]): T[] {
  const out: T[] = [];
  for (const row of rows) {
    try {
      out.push(JSON.parse(row.data) as T);
    } catch {}
  }
  return out;
}

function mergeChanges(primary: MemoryChange[], legacy: MemoryChange[], limit: number): MemoryChange[] {
  const byId = new Map<string, MemoryChange>();
  for (const c of primary) byId.set(c.messageId, c);
  for (const c of legacy) if (!byId.has(c.messageId)) byId.set(c.messageId, c);
  return [...byId.values()].sort((a, b) => (b.createdAt > a.createdAt ? 1 : b.createdAt < a.createdAt ? -1 : 0)).slice(0, limit);
}

/** Recent memory changes for bot `r` (new `memory_changes` + legacy `chat_messages`), newest first, respecting personal privacy. */
export function listProjectMemoryChanges(db: HubDb, r: ProjectRef, viewerPerson: PersonId | undefined, limit = 100): MemoryChange[] {
  const hasPeople = Boolean(db.conn.query("SELECT 1 FROM people WHERE removed_ms IS NULL LIMIT 1").get());
  const fresh = parseRows<MemoryChange>(
    db.all<{ data: string }>(
      `SELECT data FROM memory_changes WHERE machine_id = ?1 AND project_id = ?2 AND (person_id IS NULL OR person_id = ?3)
       ORDER BY created_ms DESC, rowid DESC LIMIT ?4`,
      [r.machineId, r.projectId, viewerPerson ?? null, limit * 2],
    ),
  )
    .map((c) => visibleChangeTo(db, c, viewerPerson, false, hasPeople))
    .filter((c): c is MemoryChange => c !== undefined);

  const legacy = parseRows<ChatMessage>(
    db.all<{ data: string }>(
      `SELECT data FROM chat_messages
       WHERE +machine_id = ?1 AND +project_id = ?2
         AND (json_type(data, '$.remembered') IS NOT NULL OR json_type(data, '$.memoryRefreshed') IS NOT NULL)
       ORDER BY n DESC LIMIT ?3`,
      [r.machineId, r.projectId, limit * 2],
    ),
  )
    .map(legacyToChange)
    .filter((c): c is MemoryChange => c !== undefined)
    .map((c) => visibleChangeTo(db, c, viewerPerson, false, hasPeople))
    .filter((c): c is MemoryChange => c !== undefined);

  return mergeChanges(fresh, legacy, limit);
}

/** Recent `memory_changes` rows for `person` (personal + shared), using `memory_changes_person` on each branch. */
function queryUserMemoryChanges(db: HubDb, person: PersonId | undefined, limit: number): { data: string }[] {
  if (person === undefined) {
    return db.all<{ data: string }>(
      "SELECT data FROM memory_changes WHERE person_id IS NULL ORDER BY created_ms DESC, rowid DESC LIMIT ?1",
      [limit],
    );
  }
  return db.all<{ data: string }>(
    `SELECT data FROM (
       SELECT data, created_ms, rowid AS rid FROM (
         SELECT data, created_ms, rowid FROM memory_changes
          WHERE person_id = ?1
          ORDER BY created_ms DESC, rowid DESC LIMIT ?2
       )
       UNION ALL
       SELECT data, created_ms, rowid AS rid FROM (
         SELECT data, created_ms, rowid FROM memory_changes
          WHERE person_id IS NULL
          ORDER BY created_ms DESC, rowid DESC LIMIT ?2
       )
     ) ORDER BY created_ms DESC, rid DESC LIMIT ?2`,
    [person, limit],
  );
}

/** Recent user-scope memory changes for `person` (or shared `user.md` when `person` is undefined), newest first. */
export function listUserMemoryChanges(db: HubDb, person: PersonId | undefined, limit = 100): MemoryChange[] {
  const pickUser = (change: MemoryChange) => visibleChangeTo(db, change, person, true);
  const fresh = parseRows<MemoryChange>(queryUserMemoryChanges(db, person, limit * 3))
    .map(pickUser)
    .filter((c): c is MemoryChange => c !== undefined);

  const legacy = parseRows<ChatMessage>(
    db.all<{ data: string }>(
      `SELECT data FROM chat_messages
       WHERE (json_type(data, '$.remembered') IS NOT NULL OR json_type(data, '$.memoryRefreshed') IS NOT NULL)
       ORDER BY n DESC LIMIT ?1`,
      [limit * 3],
    ),
  )
    .map(legacyToChange)
    .filter((c): c is MemoryChange => c !== undefined)
    .map(pickUser)
    .filter((c): c is MemoryChange => c !== undefined);

  return mergeChanges(fresh, legacy, limit);
}

/** Merged newest 400 memory changes for a project or user scope, using index-friendly queries. */
function mergedChangesForScope(db: HubDb, project: ProjectRef | undefined, person: PersonId | undefined): MemoryChange[] {
  const freshRows =
    project !== undefined
      ? db.all<{ data: string }>(
          `SELECT data FROM memory_changes
           WHERE machine_id = ?1 AND project_id = ?2 AND (person_id IS NULL OR person_id = ?3)
           ORDER BY created_ms DESC, rowid DESC LIMIT 400`,
          [project.machineId, project.projectId, person ?? null],
        )
      : queryUserMemoryChanges(db, person, 400);
  const fresh = parseRows<MemoryChange>(freshRows);
  const legacyRows =
    project !== undefined
      ? db.all<{ data: string }>(
          `SELECT data FROM chat_messages
           WHERE +machine_id = ?1 AND +project_id = ?2
             AND (json_type(data, '$.remembered') IS NOT NULL OR json_type(data, '$.memoryRefreshed') IS NOT NULL)
           ORDER BY n DESC LIMIT 400`,
          [project.machineId, project.projectId],
        )
      : db.all<{ data: string }>(
          `SELECT data FROM chat_messages
           WHERE (json_type(data, '$.remembered') IS NOT NULL OR json_type(data, '$.memoryRefreshed') IS NOT NULL)
           ORDER BY n DESC LIMIT 400`,
        );
  const legacy = parseRows<ChatMessage>(legacyRows)
    .map(legacyToChange)
    .filter((c): c is MemoryChange => c !== undefined);
  return mergeChanges(fresh, legacy, 400);
}

/** Extracts `MemoryNote[]` grouped by topic (core = `undefined`) for a whole project or user scope in 2 queries. */
export function notesByTopic(
  db: HubDb,
  scope: "project" | "user",
  project: ProjectRef | undefined,
  person: PersonId | undefined,
): Map<string | undefined, MemoryNote[]> {
  const merged = mergedChangesForScope(db, project, person);
  const byTopic = new Map<string | undefined, MemoryNote[]>();
  for (const c of merged) {
    const items = c.remembered && c.memoryRefreshed?.items
      ? [c.remembered, ...c.memoryRefreshed.items]
      : c.remembered
        ? [c.remembered]
        : (c.memoryRefreshed?.items ?? []);
    for (const item of items) {
      if (item.undone === true || item.forgotten === true || item.scope !== scope || item.person !== person) continue;
      let list = byTopic.get(item.topic);
      if (!list) {
        list = [];
        byTopic.set(item.topic, list);
      }
      if (list.length < 200) list.push({ text: item.text, at: c.createdAt, projectRef: c.projectRef, messageId: c.messageId });
    }
  }
  return byTopic;
}

/** Extracts `MemoryNote[]` for file `t` from both `memory_changes` and legacy `chat_messages`, newest first. */
export function notesForTarget(db: HubDb, t: Target): MemoryNote[] {
  const scope = scopeOf(t);
  const merged = mergedChangesForScope(db, t.project, t.person);
  const out: MemoryNote[] = [];
  for (const c of merged) {
    const items = c.remembered && c.memoryRefreshed?.items
      ? [c.remembered, ...c.memoryRefreshed.items]
      : c.remembered
        ? [c.remembered]
        : (c.memoryRefreshed?.items ?? []);
    for (const item of items) {
      if (item.undone === true || item.forgotten === true || item.scope !== scope || item.topic !== t.topic || item.person !== t.person) continue;
      if (out.length < 200) out.push({ text: item.text, at: c.createdAt, projectRef: c.projectRef, messageId: c.messageId });
    }
  }
  return out;
}
