// The last step before events_list, events_wait or /app serializes an event. Never edit the log's shared object.
import type { ChatMessage, HubEvent, MemoryChange } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { allows } from "../auth/index.ts";
import { chat, jsTake } from "../chat/index.ts";
import { EVENT_MESSAGE_MAX } from "../chat/rules.ts";
import { getMemoryChange, visibleChangeTo } from "../memory/changes_store.ts";

/** Whose they are is in the event: another person's sidebar order, pins, sections, read marks, inbox and personal computers are theirs alone. */
const PERSONAL: ReadonlySet<string> = new Set(["sidebar.order", "chat.pins", "chat.sections", "chat.reads", "inbox.changed", "personal_computer.changed"]);

function someoneElses(caller: Caller, event: HubEvent): boolean {
  if (!PERSONAL.has(event.type)) return false;
  const whose = (event.data as { personId?: unknown } | undefined)?.personId;
  const me = caller.kind === "human" ? caller.person?.personId : undefined;
  // Data that doesn't decode (a malformed PersonId) is nobody's to see, as the Rust hub reads it.
  return typeof whose !== "string" || !/^p_[a-z2-7]{8}$/.test(whose) || me === undefined || whose !== me;
}

function matches(event: HubEvent, change: MemoryChange, id: string): boolean {
  return event.machineId !== undefined && event.projectId !== undefined && change.messageId === id &&
    change.projectRef?.machineId === event.machineId && change.projectRef.projectId === event.projectId;
}

/** Authorize the link as well as the words. Old labels, details and summaries are not evidence of ownership. */
export function eventFor(hub: Hub, caller: Caller, event: HubEvent): HubEvent | undefined {
  if (event.machineId !== undefined && !allows(caller, "read", event.machineId)) return undefined;
  if (someoneElses(caller, event)) return undefined;
  const viewer = caller.kind === "human" ? caller.person?.personId : undefined;
  const data = event.data as Record<string, unknown> | undefined;
  if (event.type === "memory.changed" && data?.scope !== "project") {
    // Older invalidations named a personal topic but didn't record whose. The app only needs to reread.
    return { ...event, summary: "user.md changed", data: { scope: "user", projectRef: null, topic: null } };
  }
  if (event.type === "chat.activity") {
    if (!data || data.truncated) return undefined;
    if (data.kind !== "memory" && data.kind !== "memory_refreshed" && data.memoryId === undefined) return event;
    const id = data.memoryId;
    // Old unlinked partial Undos have no reliable scope. New project-only ones are explicitly marked at write.
    if (id === undefined) {
      // Before sharedMemory, only a skipped nightly refresh emitted an unlinked memory warning.
      const legacyWarning = data.kind === "memory" && data.tone === "warning" && data.undone === undefined && data.detail === undefined;
      if (data.sharedMemory !== true && !legacyWarning) return undefined;
      const { sharedMemory, ...activity } = data;
      return { ...event, data: activity };
    }
    if (typeof id !== "string") return undefined;
    const stored = getMemoryChange(hub.db, id);
    if (stored?.personId !== undefined && stored.personId !== viewer) return undefined;
    const change = stored?.change ?? chat(hub).byId(id);
    if (!change || !matches(event, change, id)) return undefined;
    const shown = visibleChangeTo(hub.db, change, viewer);
    if (!shown) return undefined;
    if (shown.remembered?.scope === "project") return event;
    // Rebuild from the authorized view, including the count on a mixed project/personal refresh.
    let text = shown.text;
    if (data.undone === true) {
      text = shown.remembered?.forgotten ? `Restored: ${shown.remembered.text}` : `Undid: ${shown.remembered?.text ?? shown.text}`;
    }
    const label = jsTake(text.trim().replace(/\s+/gu, " "), 400);
    return {
      ...event,
      summary: jsTake(label, 200),
      data: { projectRef: shown.projectRef, kind: data.kind, memoryId: id, label, ...(data.undone === true ? { undone: true } : {}) },
    };
  }
  if (event.type === "chat.message" || event.type === "chat.message_pins") {
    // Old system messages can be embedded, omitted, compact stubs, or hydrated by the Activity query.
    if (data?.truncated) return undefined;
    const embedded = data?.message as ChatMessage | undefined;
    if (event.type === "chat.message" && data?.author !== "system" && embedded?.author !== "system" && !embedded?.remembered && !embedded?.memoryRefreshed) return event;
    const id = data?.messageId;
    if (typeof id !== "string") return undefined;
    const message = chat(hub).byId(id) ?? embedded;
    if (!message || !matches(event, message, id)) return undefined;
    let projected: MemoryChange | undefined;
    for (const line of [message, embedded]) {
      if (!line || (!line.remembered && !line.memoryRefreshed)) continue;
      if (!matches(event, line, id)) return undefined;
      const shown = visibleChangeTo(hub.db, line, viewer);
      if (!shown) return undefined;
      if (shown !== line) projected = shown;
    }
    if (projected) {
      // Keep the old message shape and Undo link, but no original summary, text or unrelated fields.
      if (event.type !== "chat.message" || !projected.memoryRefreshed) return undefined;
      const { projectRef, messageId, seq, createdAt } = message;
      const { text, memoryRefreshed } = projected;
      const safe = { projectRef, messageId, seq, author: "system", state: "final" };
      const body = { ...safe, createdAt, text, memoryRefreshed };
      // An omitted body on the stream may stand for a large refresh. Keep only the link and summary
      // there; Activity's hydrated history and memory_get supply the authorized details.
      if (!embedded && Buffer.byteLength(JSON.stringify(body)) > EVENT_MESSAGE_MAX) {
        body.memoryRefreshed = { items: [], total: memoryRefreshed.total ?? memoryRefreshed.items.length };
      }
      return { ...event, summary: text, data: { ...safe, message: body } };
    }
  }
  return event;
}
