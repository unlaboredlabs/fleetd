// Transient chat status and Activity records: shared non-message system notices (bot memory,
// setup, skills, connections, lead restarts/errors, failover, automations, worktrees, stops) live here and
// announce as `chat.activity` rather than persisting a system row in `chat_messages`. Old `chat_messages` system rows
// stay untouched for Activity and Undo, hidden from chat views by `isChatVisible`.
import type {
  ChatActivityEventData,
  ChatActivityKind,
  ChatMessage,
  ChatWaitNotice as WaitNotice,
  MemoryChange,
  MemoryRefreshed,
  ProjectRef,
  RememberedItem,
  SetupChanged,
  SkillSaved,
  WorktreesKept,
} from "fleetd/contracts";
import { isChatVisible as visible, isWaitingChatItem, jsTake, parse, serialize } from "fleetd/hub/chat/rules";
import { oneLine } from "fleetd/hub/leads/text";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { append, eventsFirst, type Tx } from "../area.ts";
import type { Stop } from "../vault/account_stop.ts";
import { privateMemory } from "./memory_events.ts";

/** `stop`: the model's account refused for a reason only a person can fix. The apps say "Stopped: <line>". Its
 * `person`, in a chat's state alone: whose own sign-in it is, who gets their button; absent: the owners and admins. */
export type ChatWaitNotice = WaitNotice & { stop?: Stop & { person?: string } };
export type { ChatActivityEventData, ChatActivityKind, MemoryChange };
export { isWaitingChatItem };
export const isChatVisible = (m: ChatMessage) => !privateMemory(m) && visible(m);

export type ChatActivityTone = "quiet" | "warning" | "danger";

/** Latest wait-ending activity on a project, with its sticky warning/danger notice when applicable. */
export type WaitEnded = {
  at: string;
  n: number;
  notice?: ChatWaitNotice;
  /** The one person `notice.stop` waits on, whose own sign-in it is; absent: the workspace's owners and admins. */
  stopFor?: string;
};

/** Where a stop came from: the account that refused, when it goes on by itself once that answers, and its person. */
export type StoppedOn = { account?: string; threadId: string; person?: string };

export type NewActivity = {
  /** Short transient status & Activity heading (<= 160 chars). */
  label: string;
  /** Longer Activity detail (<= 400 chars). Defaults to `text` when `text` differs from `label`. */
  detail?: string;
  /** Full text kept on the stored record (defaults to `detail ?? label`). */
  text?: string;
  kind?: ChatActivityKind;
  tone?: ChatActivityTone;
  source?: string;
  endsWait?: true;
  stop?: Stop;
  stopped?: StoppedOn;
  remembered?: RememberedItem;
  memoryRefreshed?: MemoryRefreshed;
  setupChanged?: SetupChanged;
  skillSaved?: SkillSaved;
  worktreesKept?: WorktreesKept;
  /** Optional event summary override (defaults to `label`). */
  summary?: string;
  createdMs?: number;
};

const LABEL_MAX = 400;
const DETAIL_MAX = 400;
const SUMMARY_MAX = 200;
/** Event log replaces `data` over 2048 B with `{ truncated: true }`; keep margin below that. */
const DATA_BYTES_MAX = 1800;

const nOf = (id: string): number | undefined => (/^m[1-9][0-9]{0,15}$/.test(id) ? Number(id.slice(1)) : undefined);
const canonical = (m: ChatMessage): ChatMessage => parse(serialize(m));

/** Clips `s` to one line of at most `max` UTF-16 units. */
export function clipLabel(s: string, max = LABEL_MAX): string {
  const flat = s.replace(/\s+/gu, " ").trim();
  if (flat.length <= max) return flat;
  return `${jsTake(flat, Math.max(1, max - 1)).trimEnd()}…`;
}

/** Clips `s` to at most `max` UTF-16 units without collapsing intentional punctuation. */
export function clipDetail(s: string, max = DETAIL_MAX): string {
  const trimmed = s.trim();
  if (trimmed.length <= max) return trimmed;
  return `${jsTake(trimmed, Math.max(1, max - 1)).trimEnd()}…`;
}

/** Ensures `data` serializes under `DATA_BYTES_MAX` so `events.ts` `trim()` never drops it. */
function fitEventData(data: ChatActivityEventData): ChatActivityEventData {
  if (Buffer.byteLength(JSON.stringify(data)) <= DATA_BYTES_MAX) return data;
  let out: ChatActivityEventData = { ...data };
  if (out.detail !== undefined) {
    let max = Math.min(out.detail.length, 240);
    while (max >= 0) {
      const next: ChatActivityEventData = max === 0 ? (({ detail: _d, ...rest }) => rest)(out) : { ...out, detail: clipDetail(out.detail, max) };
      if (Buffer.byteLength(JSON.stringify(next)) <= DATA_BYTES_MAX) return next;
      max = max > 40 ? max - 40 : 0;
    }
    const { detail: _d, ...rest } = out;
    out = rest;
  }
  if (Buffer.byteLength(JSON.stringify(out)) <= DATA_BYTES_MAX) return out;
  return { ...out, label: clipLabel(out.label, 80) };
}

/** Appends a `chat.activity` event for `r`, keeping `data` safely under the 2 KB log limit. */
export async function emitActivityEvent(tx: Tx, clock: Clock, r: ProjectRef, data: ChatActivityEventData, summary?: string): Promise<void> {
  const fitted = fitEventData(data);
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "chat.activity",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: clipLabel(summary ?? fitted.label, SUMMARY_MAX),
    data: fitted,
  });
}

/**
 * Records a non-chat system activity item in `chat_activity` and emits `chat.activity` for transient status + Activity.
 * Deduplicates by `(machine_id, project_id, source)` when `source` is provided.
 */
export async function recordActivity(tx: Tx, clock: Clock, r: ProjectRef, n: NewActivity): Promise<{ message: ChatMessage; created: boolean }> {
  if (n.source !== undefined) {
    const existing = await activityBySource(tx, r, n.source);
    if (existing) return { message: existing, created: false };
  }
  await eventsFirst(tx);
  const createdMs = n.createdMs ?? clock.now();
  const fullText = (n.text ?? n.detail ?? n.label).trim();
  // Reserve an ordinary Undo id, but keep the private record only in the change store. Older instances already
  // read and update these records (the same path as an imported memory change).
  if (privateMemory(n)) {
    const [row] = await tx<{ n: string }[]>`select fleetd_next('chat_messages') as n`;
    const message = fromMemoryChange({
      messageId: `m${row!.n}`,
      projectRef: r,
      createdAt: isoMs(createdMs),
      text: fullText,
      ...(n.remembered ? { remembered: n.remembered } : {}),
      ...(n.memoryRefreshed ? { memoryRefreshed: n.memoryRefreshed } : {}),
    });
    await mirrorMemoryChange(tx, message, createdMs);
    return { message, created: true };
  }
  const label = clipLabel(n.label, LABEL_MAX);
  const rawDetail = n.detail ?? (fullText !== label ? fullText : undefined);
  const detail = rawDetail !== undefined && rawDetail.trim() !== "" && rawDetail.trim() !== label ? clipDetail(rawDetail, DETAIL_MAX) : undefined;
  const kind = n.kind ?? "info";

  const inserted =
    n.source !== undefined
      ? await tx<{ n: string }[]>`
          insert into chat_activity (machine_id, project_id, created_ms, kind, tone, label, source, ends_wait, data)
          values (${r.machineId}, ${r.projectId}, ${createdMs}, ${kind}, ${n.tone ?? null}, ${label}, ${n.source}, ${n.endsWait === true ? 1 : 0}, '{}'::jsonb)
          on conflict (team_id, machine_id, project_id, source) where source is not null do nothing
          returning n`
      : await tx<{ n: string }[]>`
          insert into chat_activity (machine_id, project_id, created_ms, kind, tone, label, source, ends_wait, data)
          values (${r.machineId}, ${r.projectId}, ${createdMs}, ${kind}, ${n.tone ?? null}, ${label}, null, ${n.endsWait === true ? 1 : 0}, '{}'::jsonb)
          returning n`;

  const row = inserted[0];
  if (!row) {
    // Lost a race on `source`: return the existing record without emitting a duplicate event.
    const existing = n.source !== undefined ? await activityBySource(tx, r, n.source) : undefined;
    if (existing) return { message: existing, created: false };
    throw new Error("chat_activity insert returned no row");
  }

  const message: ChatMessage = {
    messageId: `m${row.n}`,
    projectRef: { machineId: r.machineId, projectId: r.projectId },
    seq: 0,
    author: "system",
    text: fullText,
    attachments: [],
    createdAt: isoMs(createdMs),
    state: "final",
    ...(n.endsWait === true ? { endsWait: true } : {}),
    ...(n.remembered !== undefined ? { remembered: n.remembered } : {}),
    ...(n.memoryRefreshed !== undefined ? { memoryRefreshed: n.memoryRefreshed } : {}),
    ...(n.setupChanged !== undefined ? { setupChanged: n.setupChanged } : {}),
    ...(n.skillSaved !== undefined ? { skillSaved: n.skillSaved } : {}),
    ...(n.worktreesKept !== undefined ? { worktreesKept: n.worktreesKept } : {}),
  };
  const stored = canonical(message);
  // A stop is the server's own fact beside the message (`takeStop` and `stopOf` below read it).
  const facts = n.stop ? { stop: n.stop, ...(n.stopped ? { stopped: n.stopped } : {}) } : {};
  await tx`update chat_activity set data = ${{ ...stored, ...facts }}::jsonb where n = ${Number(row.n)}`;
  await mirrorMemoryChange(tx, stored, createdMs);

  const eventData: ChatActivityEventData = {
    projectRef: { machineId: r.machineId, projectId: r.projectId },
    label,
    ...(detail !== undefined ? { detail } : {}),
    kind,
    ...(n.tone !== undefined ? { tone: n.tone } : {}),
    ...(n.endsWait === true ? { endsWait: true } : {}),
    ...(n.stop !== undefined ? { stop: n.stop } : {}),
    ...(n.remembered !== undefined || n.memoryRefreshed !== undefined ? { memoryId: stored.messageId } : {}),
    ...(n.setupChanged !== undefined ? { setupId: stored.messageId, setupKind: n.setupChanged.kind } : {}),
    ...(n.remembered?.undone === true || n.setupChanged?.undone === true ? { undone: true } : {}),
    ...(n.skillSaved !== undefined ? { skillName: n.skillSaved.name } : {}),
  };
  await emitActivityEvent(tx, clock, r, eventData, n.summary ?? label);
  return { message: stored, created: true };
}

/**
 * Records changes made to memory at once (a model setup's lines) for Recent changes alone, each with its Undo: no line
 * and no status in any chat, as a private one above.
 */
export async function recordMemoryChanges(tx: Tx, clock: Clock, changes: readonly { projectRef: ProjectRef; text: string; remembered: RememberedItem }[]): Promise<void> {
  if (changes.length === 0) return;
  await eventsFirst(tx);
  const now = clock.now();
  const ids = await tx<{ n: string }[]>`select fleetd_next('chat_messages') as n from generate_series(1, ${changes.length}::int)`;
  for (const [i, change] of changes.entries()) await mirrorMemoryChange(tx, fromMemoryChange({ ...change, messageId: `m${ids[i]!.n}`, createdAt: isoMs(now) }), now);
}

function toMemoryChange(m: ChatMessage): MemoryChange | undefined {
  if (m.remembered !== undefined) {
    if (m.remembered.hold === "waiting" || m.remembered.hold === "dropped") return undefined;
    return { messageId: m.messageId, projectRef: m.projectRef, createdAt: m.createdAt, text: m.text, remembered: m.remembered };
  }
  if (m.memoryRefreshed !== undefined) {
    return { messageId: m.messageId, projectRef: m.projectRef, createdAt: m.createdAt, text: m.text, memoryRefreshed: m.memoryRefreshed };
  }
  return undefined;
}

function personOfChange(c: MemoryChange): string | null {
  if (c.remembered !== undefined) return c.remembered.scope === "user" ? (c.remembered.person ?? null) : null;
  if (c.memoryRefreshed !== undefined) {
    const people = new Set(c.memoryRefreshed.items.filter((i) => i.scope === "user").map((i) => i.person ?? ""));
    return people.size === 1 ? ([...people][0] || null) : null;
  }
  return null;
}

async function mirrorMemoryChange(tx: Tx, m: ChatMessage, createdMs: number): Promise<void> {
  const change = toMemoryChange(m);
  if (!change) return;
  await tx`insert into memory_changes (message_id, machine_id, project_id, person_id, created_ms, data)
    values (${change.messageId}, ${change.projectRef.machineId}, ${change.projectRef.projectId}, ${personOfChange(change)}, ${createdMs}, ${change}::jsonb)
    on conflict (team_id, message_id) do update set data = excluded.data`;
}

function fromMemoryChange(c: MemoryChange): ChatMessage {
  return canonical({
    messageId: c.messageId,
    projectRef: c.projectRef,
    seq: 0,
    author: "system",
    text: c.text,
    attachments: [],
    createdAt: c.createdAt,
    state: "final",
    ...(c.remembered !== undefined ? { remembered: c.remembered } : {}),
    ...(c.memoryRefreshed !== undefined ? { memoryRefreshed: c.memoryRefreshed } : {}),
  });
}

type Row = { data: ChatMessage };

export async function activityById(tx: Tx, id: string): Promise<ChatMessage | undefined> {
  const n = nOf(id);
  if (n !== undefined) {
    const [row] = await tx<Row[]>`select data from chat_activity where n = ${n}`;
    if (row) return canonical(row.data);
  }
  const [imported] = await tx<{ data: MemoryChange }[]>`select data from memory_changes where message_id = ${id}`;
  return imported ? fromMemoryChange(imported.data) : undefined;
}

export async function activityBySource(tx: Tx, r: ProjectRef, source: string): Promise<ChatMessage | undefined> {
  const [row] = await tx<Row[]>`select data from chat_activity where machine_id = ${r.machineId} and project_id = ${r.projectId} and source = ${source}`;
  return row ? canonical(row.data) : undefined;
}

/**
 * Whether a person's Stop since message `c` (a `chat_messages` row) ended it: a Stop in a team of several ends only what
 * its presser asked (`only`, ./flow.ts `recordStop`).
 */
export const stoppedAfter = (tx: Tx) => tx`exists (select 1 from chat_activity a where a.machine_id = c.machine_id and a.project_id = c.project_id
  and a.kind = 'stop' and a.n > c.n and (not a.data ? 'only' or a.data ->> 'only' = c.data #>> '{person,personId}'))`;

/** Updates a stored `chat_activity` (or hub-imported `memory_changes`) record in place; undefined when none exists. */
export async function updateActivity(tx: Tx, id: string, f: (m: ChatMessage) => boolean): Promise<ChatMessage | undefined> {
  const n = nOf(id);
  if (n !== undefined) {
    const [row] = await tx<Row[]>`select data from chat_activity where n = ${n} for update`;
    if (row) {
      const message = canonical(row.data);
      if (!f(message)) return undefined;
      const next = canonical(message);
      await tx`update chat_activity set data = ${next}::jsonb where n = ${n}`;
      await mirrorMemoryChange(tx, next, Date.parse(next.createdAt) || 0);
      return next;
    }
  }
  const [imported] = await tx<{ created_ms: string; data: MemoryChange }[]>`select created_ms, data from memory_changes where message_id = ${id} for update`;
  if (!imported) return undefined;
  const message = fromMemoryChange(imported.data);
  if (!f(message)) return undefined;
  const next = canonical(message);
  await mirrorMemoryChange(tx, next, Number(imported.created_ms));
  return next;
}

/**
 * Newest activity rows carrying `remembered` or `memoryRefreshed` (merging `chat_activity` + hub-imported `memory_changes`).
 * Only what the asker sees: without a bot, those of the bots of whoever looks.
 */
export async function rememberedActivities(tx: Tx, r: ProjectRef | undefined, limit: number): Promise<ChatMessage[]> {
  const [actRows, importedRows] = await Promise.all([
    tx<Row[]>`select data from chat_activity where (data ? 'remembered' or data ? 'memoryRefreshed')
      and (${r?.machineId ?? null}::text is null or (machine_id = ${r?.machineId ?? null} and project_id = ${r?.projectId ?? null}))
      order by n desc limit ${limit}`,
    tx<{ data: MemoryChange }[]>`select data from memory_changes
      where (${r?.machineId ?? null}::text is null or (machine_id = ${r?.machineId ?? null} and project_id = ${r?.projectId ?? null}))
      order by created_ms desc limit ${limit}`,
  ]);
  const byId = new Map<string, ChatMessage>();
  for (const row of actRows) {
    const m = canonical(row.data);
    byId.set(m.messageId, m);
  }
  for (const row of importedRows) {
    const m = fromMemoryChange(row.data);
    if (!byId.has(m.messageId)) byId.set(m.messageId, m);
  }
  return [...byId.values()].sort((a, b) => (b.createdAt > a.createdAt ? 1 : b.createdAt < a.createdAt ? -1 : 0)).slice(0, limit);
}

type WaitRow = { n: string; created_ms: string; tone: string | null; label: string | null; text: string | null; stop: Stop | null; stop_for: string | null; resumed: boolean };
const waitColumns = (tx: Tx) => tx`n, created_ms, tone, label, data ->> 'text' as text, data -> 'stop' as stop, data #>> '{stopped,person}' as stop_for, data ? 'resumed' as resumed`;

function toWaitEnded(row: WaitRow): WaitEnded {
  const at = isoMs(Number(row.created_ms));
  const n = Number(row.n);
  const label = (row.label ?? row.text ?? "").trim();
  // A stop that went on again says nothing more.
  if (!row.resumed && (row.tone === "warning" || row.tone === "danger") && label !== "") {
    return { at, n, notice: { label, tone: row.tone, at, ...(row.stop ? { stop: row.stop } : {}) }, ...(row.stop_for ? { stopFor: row.stop_for } : {}) };
  }
  return { at, n };
}

/** Latest wait-ending activity (`endsWait: true`) on `r`, with its sticky notice when warning/danger. */
export async function waitEndedOf(tx: Tx, r: ProjectRef): Promise<WaitEnded | undefined> {
  const [row] = await tx<WaitRow[]>`
    select ${waitColumns(tx)} from chat_activity
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and ends_wait = 1
    order by created_ms desc, n desc limit 1`;
  return row ? toWaitEnded(row) : undefined;
}

/** Batched latest wait-ending activity per project key (`machineId/projectId`). */
export async function waitEndedMany(tx: Tx, refs: readonly ProjectRef[]): Promise<Map<string, WaitEnded>> {
  const out = new Map<string, WaitEnded>();
  if (refs.length === 0) return out;
  const keys = refs.map((r) => ({ m: r.machineId, p: r.projectId }));
  const rows = await tx<({ m: string; p: string } & WaitRow)[]>`
    select k.m, k.p, a.n, a.created_ms, a.tone, a.label, a.text, a.stop, a.stop_for, a.resumed
    from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text)
    cross join lateral (
      select ${waitColumns(tx)} from chat_activity
      where machine_id = k.m and project_id = k.p and ends_wait = 1
      order by created_ms desc, n desc limit 1
    ) a`;
  for (const row of rows) out.set(`${row.m}/${row.p}`, toWaitEnded(row));
  return out;
}

/** What `r`'s lead last stopped on for its model's account, while it hasn't gone on since. */
export async function stopOf(tx: Tx, r: ProjectRef): Promise<{ n: number; stopped?: StoppedOn } | undefined> {
  const [row] = await tx<{ n: string; stopped: StoppedOn | null; resumed: boolean }[]>`
    select n, data -> 'stopped' as stopped, data ? 'resumed' as resumed from chat_activity
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and ends_wait = 1 and (data ? 'stop' or source like 'lead_auth:%')
    order by created_ms desc, n desc limit 1`;
  return row && !row.resumed ? { n: Number(row.n), ...(row.stopped ? { stopped: row.stopped } : {}) } : undefined;
}

/** Marks stop `n` gone on. False when another transaction did first: whoever gets true is the one that wakes the lead. */
export async function takeStop(tx: Tx, n: number): Promise<boolean> {
  return (await tx`update chat_activity set data = data || '{"resumed":true}'::jsonb where n = ${n} and not data ? 'resumed' returning n`).length > 0;
}

// ---- Wake-line helpers for events the person should hear (the lead writes the chat message in its own words) ----

export function watcherFindingWake(name: string, finding: string): string {
  return `- Watcher "${oneLine(name, 80)}" noticed something: ${oneLine(finding, 400)}. Tell the person in your own words if it needs their attention.`;
}

export function personRemovedWake(fromName: string, toName: string, count: number): string {
  const what = count === 1 ? "1 waiting item or question" : `${count} waiting items or questions`;
  const verb = count === 1 ? "was" : "were";
  return `- ${oneLine(fromName, 80)} was removed from the workspace, so ${what} for them ${verb} reassigned to ${oneLine(toName, 80)}. Let ${oneLine(toName, 80)} know in your own words.`;
}

export function vaultRefusalWake(label: string, site: string): string {
  return `- An agent was refused a vault fill for "${oneLine(label, 80)}" on ${oneLine(site, 120)} three times in ten minutes. Let the person know in your own words if they need to grant access or look into it.`;
}

export function connectionBrokenWake(name: string, problem: string, where?: string): string {
  const at = where ? ` (${oneLine(where, 80)})` : "";
  return `- The connection "${oneLine(name, 80)}" ${oneLine(problem, 240)}${at}. Tell the person in your own words if they need to reconnect or check it.`;
}

export function repoFailedWake(asked: string, what: string, message: string, fix?: string, link?: string): string {
  const fixPart = fix ? ` Fix: ${oneLine(fix, 200)}.` : "";
  const wherePart = link ? ` Connections: ${link}.` : "";
  return `- A person tried to add the repo ${oneLine(asked, 120)} to this bot, and ${what}: ${oneLine(message, 240)}.${fixPart}${wherePart} Tell them plainly in your own words what went wrong and how to fix it; when they ask, add it again with repo_add.`;
}

/** The same for a repo fleetd's GitHub App doesn't reach: `next` is what the lead sends instead of a fix in words. */
export function repoUnreachedWake(asked: string, what: string, message: string, next: string): string {
  return `- A person tried to add the repo ${oneLine(asked, 120)} to this bot, and ${what}: ${oneLine(message, 240)}. Tell them briefly in your own words what went wrong. ${next}.`;
}
