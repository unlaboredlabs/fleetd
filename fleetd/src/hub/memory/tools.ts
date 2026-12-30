// memory_get, memory_set, memory_undo and memory_hold_answer: Settings > Memory, the chat's Undo, and an admin's Keep
// or Don't keep on a bot memory change held for their OK (hold_rules.ts). A person's own edit or Undo is never held.
// Writes are a person's (human keys): an agent changes memory only through its lead's `remember` and `forget`. Each
// person's own memory is theirs alone, admins included, except to delete a removed person's. The caps are an admin's;
// the shared user.md of before people is read and edited as Your memory only on a hub with no people yet.
import type { ChatMessage, MemoryFile, MemoryHoldAnswerInput, MemoryHoldAnswerOutput, MemoryRefreshed, PersonId, ProjectRef, RememberedItem, Role } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { allows } from "../auth/index.ts";
import type { Hub } from "../api/hub.ts";
import { isHuman, requireRole } from "../api/grants.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { state } from "../chat/flow.ts";
import { chat } from "../chat/index.ts";
import { requireHuman, unknownProject } from "../leads/seams.ts";
import { store } from "../store/hub_store.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import { mayChangeBot } from "../api/bot_admin.ts";
import { nowMs } from "../store/time.ts";
import { changed } from "./calls.ts";
import { getMemoryChange, listProjectMemoryChanges, listUserMemoryChanges, notesByTopic, updateMemoryChange, userRefreshSource, visibleItemTo } from "./changes_store.ts";
import { activePeople, isIndexLine, linesOf, Memory, projectTarget, type Target, type You, youTarget, userTarget } from "./index.ts";
import { authors, authorsByTopic, held, personRef, taught, taughtBy as whoTaught } from "./lines.ts";
import { registerImportAndRefresh } from "./import.ts";
import { refreshedSummary } from "./refresh_rules.ts";
import { lineItems, listed, putLineItems } from "./refresh_store.ts";
import { lastTidied, pageLine, setPageLine } from "./tidy.ts";
import { sameSnapshot } from "./tidy_rules.ts";
import { getTidy, lineSnapshot } from "./tidy_store.ts";

/** The caller's own memory: their person's; the shared user.md on a hub with no people; nobody's for a key with none. */
function mine(hub: Hub, caller: Caller): You {
  if (isHuman(caller) && caller.person) return { kind: "person", person: caller.person.personId };
  return activePeople(hub.db).length === 0 ? { kind: "shared" } : { kind: "nobody" };
}

function knownProject(hub: Hub, caller: Caller, r: ProjectRef, role: Role): void {
  requireRole(caller, role, r.machineId);
  if (!store(hub).projectGet(r)) throw unknownProject(r);
}

const allowsEverywhere = (caller: Caller, role: Role) => caller.grants.some((g) => g.machines === "*" && allows({ ...caller, grants: [g] }, role));


type PersonRow = { name: string; role: string; removed_ms: number | null };

const personOf = (hub: Hub, p: PersonId) =>
  hub.db.all<PersonRow>("SELECT name, role, removed_ms FROM people WHERE person_id = ?", [p])[0];

function theirs(hub: Hub, p: PersonId): ToolError {
  const name = personOf(hub, p)?.name || p;
  return new ToolError("forbidden", `${name}'s memory is theirs: only they read and edit it.`);
}

/** An owner's or admin's device with admin on every machine (people/tools.rs `administrator`). */
function administrator(hub: Hub, caller: Caller): boolean {
  if (!caller.person || !isHuman(caller)) return false;
  const role = personOf(hub, caller.person.personId)?.role;
  return (role === "owner" || role === "admin") && allowsEverywhere(caller, "admin");
}

/** Another person's memory is edited by nobody: an owner or admin only deletes it once they are removed. */
function removedPersons(hub: Hub, caller: Caller, p: PersonId, text: string): void {
  const removed = personOf(hub, p)?.removed_ms != null;
  if (removed && !text.trim() && administrator(hub, caller)) return;
  const refusal = theirs(hub, p);
  throw new ToolError(
    refusal.code,
    refusal.message,
    "Edit your own (memory_set without personId). An owner or admin may delete a removed person's memory, with empty text.",
  );
}

/** Only its person undoes an entry of their own memory; one of the shared user.md is an admin's, once the hub has people. */
function mayUndo(hub: Hub, caller: Caller, item: RememberedItem): void {
  if (item.scope === "project") return;
  const me = caller.person?.personId;
  if (item.person !== undefined) {
    if (item.person === me) return;
    throw theirs(hub, item.person);
  }
  if (mine(hub, caller).kind === "shared" || allowsEverywhere(caller, "admin")) return;
  throw new ToolError("forbidden", "That entry is in the shared memory, which only the workspace's owners and admins edit now.");
}

/**
 * Undo on a "Memory refreshed" line: the change at `index`, or every change not yet undone, newest first. Each one
 * undone is marked, even when a later one can't be: that one says why. Undo all of a tidy's line whose person's memory
 * is still as the tidy left it puts it back exactly as the tidy found it.
 */
function undoRefreshed(
  hub: Hub,
  caller: Caller,
  message: ChatMessage,
  refreshed: MemoryRefreshed,
  index: number | undefined,
  userOnly: boolean,
  // The line as its chat (or the Memory page, for a tidy's own line) shows it, marked.
  shown: (refreshed: MemoryRefreshed, meta: { allUndone: boolean; undoneItems: RememberedItem[] }) => void = (now) =>
    chat(hub).setMemoryRefreshed(message, now),
) {
  const r = message.projectRef;
  const id = message.messageId;
  const items = lineItems(hub.db, id) ?? refreshed.items.map((i) => ({ ...i }));
  const viewer = caller.person?.personId;
  if (userOnly && mine(hub, caller).kind === "nobody") throw new ToolError("forbidden", "Only a person can undo their own memory.");
  const positions = items.flatMap((item, i) => visibleItemTo(hub.db, item, viewer, userOnly) ? [i] : []);
  const snapshot = index === undefined && positions.length === items.length ? lineSnapshot(hub.db, id) : undefined;
  if (snapshot && items.every((i) => i.undone !== true)) {
    const memory = Memory.of(hub);
    if (sameSnapshot(memory.snapshot(snapshot.person), snapshot.after)) {
      if (caller.person?.personId !== snapshot.person) throw theirs(hub, snapshot.person);
      memory.restore(snapshot.person, snapshot.before);
      changed(hub, undefined, undefined, caller.name);
      const undone = items.map((i) => ({ ...i, undone: true }));
      putLineItems(hub.db, r, id, undone);
      shown(listed(undone), { allUndone: true, undoneItems: undone });
      return { ok: true as const };
    }
  }
  let picked: number[];
  if (index !== undefined) {
    const original = positions[index];
    if (original === undefined) throw new ToolError("not_found", `That line has ${positions.length} changes, not a change ${index}.`);
    mayUndo(hub, caller, items[original] as RememberedItem);
    picked = [original];
  } else picked = positions.reverse();
  const memory = Memory.of(hub);
  let failed: unknown;
  const undoneItems: RememberedItem[] = [];
  for (const i of picked) {
    const item = items[i] as RememberedItem;
    let allowed = true;
    try {
      mayUndo(hub, caller, item);
    } catch {
      allowed = false;
    }
    // Undo all leaves another person's memory alone.
    if (item.undone === true || !allowed) continue;
    try {
      memory.undo(r, item);
    } catch (error) {
      failed = error;
      break;
    }
    changed(hub, item.scope === "project" ? r : undefined, item.topic, caller.name);
    items[i] = { ...item, undone: true };
    undoneItems.push(item);
  }
  if (undoneItems.length > 0) {
    putLineItems(hub.db, r, id, items);
    shown(listed(items), { allUndone: items.every((i) => i.undone === true), undoneItems });
  }
  if (failed !== undefined) throw failed;
  return { ok: true as const, ...(undoneItems.length === 0 ? { next: "Already undone." } : {}) };
}

/** A person's edit of a bot's memory file: each line it adds is theirs (lines.ts). */
function taughtByEdit(hub: Hub, caller: Caller, memory: Memory, t: Target, edited: string): void {
  // Every line but a blank or a topic's is an entry, written with "- " or without.
  const entries = (text: string) => linesOf(text).flatMap((line) => {
    const l = line.trimEnd();
    return l.trim() === "" || isIndexLine(l) ? [] : [l.replace(/^(- )+/, "")];
  });
  const before = new Set(entries(memory.read(t)));
  for (const entry of entries(edited)) {
    if (!before.has(entry)) taught(hub.db, t.project as ProjectRef, t.topic, entry, caller.person?.personId, nowMs(hub.clock));
  }
}

/** An admin's Keep or Don't keep on a bot memory change held for their OK. */
export function answerHeld(hub: Hub, caller: Caller, input: MemoryHoldAnswerInput): MemoryHoldAnswerOutput {
  requireHuman(caller, "memory_hold_answer");
  const r = input.projectRef;
  knownProject(hub, caller, r, "operate");
  if (!mayChangeBot(hub, caller, r.machineId)) {
    throw new ToolError("forbidden", "Only the workspace's owners and admins keep a held memory line.", `Ask one of them, or to make you an admin in ${settingsPath("People")}.`);
  }
  const message = chat(hub).byId(input.messageId);
  const item = message?.remembered;
  if (!message || item?.scope !== "project" || message.projectRef.machineId !== r.machineId || message.projectRef.projectId !== r.projectId || item.hold === undefined) {
    throw new ToolError("not_found", "That memory line isn't waiting in this bot.");
  }
  if (item.hold !== "waiting") return { ok: true, next: item.hold === "kept" ? "Already kept." : "Already answered: not kept." };
  const name = (caller.person && personRef(hub.db, caller.person.personId)?.name) ?? caller.name;
  const topic = item.topic === undefined ? {} : { topic: item.topic };
  if (!input.keep) {
    const dropped = `Not kept by ${name}: ${item.text}`;
    chat(hub).setRemembered(message, { ...item, hold: "dropped" }, dropped);
    // Dropped rules were never written to memory, so omit memoryId to avoid attaching a dead Undo button in Activity.
    chat(hub).activity(r, { kind: "memory", label: dropped, sharedMemory: true });
    state(hub, r);
    // Memory is as it was, but its waiting list is shorter: an open Memory reads it again.
    changed(hub, r, item.topic, caller.name);
    return { ok: true };
  }
  // The admin's call, which no cap refuses: past one, the lead makes room at its next write.
  const memory = Memory.of(hub);
  if (item.forgotten === true) {
    memory.forget(r, undefined, { scope: "project", ...topic, entry: item.text }, true);
  } else {
    // The entry it was to replace may have gone since: then it is added.
    const still = item.replaced !== undefined && linesOf(memory.read(projectTarget(r, item.topic))).some((l) => l.trimEnd() === `- ${item.replaced}`);
    memory.remember(r, undefined, { scope: "project", ...topic, text: item.text, ...(still ? { replaces: item.replaced } : {}) }, true);
    // A rewording nobody asked for (the nightly refresh's) leaves the line its teacher's.
    const teacher = item.by ?? (item.replaced === undefined ? undefined : whoTaught(hub.db, r, item.topic, item.replaced));
    taught(hub.db, r, item.topic, item.text, teacher?.personId, nowMs(hub.clock));
  }
  changed(hub, r, item.topic, caller.name);
  const said = item.forgotten === true ? `Forgot, kept by ${name}: ${item.text}` : `Remembered, kept by ${name}: ${item.text}`;
  chat(hub).setRemembered(message, { ...item, hold: "kept" }, said);
  chat(hub).activity(r, { kind: "memory", label: said, memoryId: message.messageId });
  // No longer waiting on the admins.
  state(hub, r);
  return { ok: true };
}

export function register(tools: Registry): void {
  registerImportAndRefresh(tools);
  tools.add("memory_get", (hub, caller, input) => {
    const memory = Memory.of(hub);
    const own = youTarget(mine(hub, caller));
    const userNotes = own ? notesByTopic(hub.db, "user", undefined, own.person) : undefined;
    const user: MemoryFile = own
      ? memory.file(own, userNotes!.get(undefined) ?? [])
      : { scope: "user", text: "", chars: 0, cap: memory.caps.user, notes: [] };
    const userFiles = own
      ? memory.topicsOf(own).map((topic) => memory.file(userTarget(own.person, topic), userNotes!.get(topic) ?? []))
      : [];
    const tidy = own?.person === undefined ? undefined : getTidy(hub.db, own.person);
    const tidied = own?.person === undefined ? undefined : lastTidied(hub, own.person, tidy);
    const tidyRun = tidy?.lastRun;
    const yours = { user, ...(userFiles.length ? { userFiles } : {}), ...(tidied ? { tidied } : {}), ...(tidyRun ? { tidyRun } : {}) };
    const r = input.projectRef;
    if (!r) {
      const changes = own ? listUserMemoryChanges(hub.db, own.person) : [];
      return { ...yours, changes, caps: memory.caps, next: "memory_get with projectRef adds that bot's MEMORY.md and topic files." };
    }
    knownProject(hub, caller, r, "read");
    const projectNotes = notesByTopic(hub.db, "project", r, undefined);
    const authorsFor = authorsByTopic(hub.db, r);
    const files = [undefined, ...memory.topics(r)].map((topic) => {
      const file = memory.file(projectTarget(r, topic), projectNotes.get(topic) ?? []);
      const taughtBy = authorsFor(topic, file.text);
      return taughtBy.length > 0 ? { ...file, authors: taughtBy } : file;
    });
    const waiting = held(hub, r);
    const changes = listProjectMemoryChanges(hub.db, r, own?.person);
    return {
      ...yours,
      files,
      changes,
      ...(waiting.length > 0 ? { held: waiting } : {}),
      projectChars: files.reduce((n, f) => n + f.chars, 0),
      projectCap: memory.caps.project,
      caps: memory.caps,
    };
  });

  tools.add("memory_set", (hub, caller, input) => {
    requireHuman(caller, "memory_set");
    let project: ProjectRef | undefined;
    if (input.scope === "project" && input.projectRef) {
      knownProject(hub, caller, input.projectRef, "operate");
      project = input.projectRef;
    }
    const me = caller.person?.personId;
    let you: You;
    if (input.personId !== undefined && input.personId !== me) {
      removedPersons(hub, caller, input.personId, input.text);
      you = { kind: "person", person: input.personId };
    } else you = mine(hub, caller);
    if (!project && input.topic === "user") {
      throw new ToolError("invalid", "user.md is the core of your memory; name the topic something else.");
    }
    const own = youTarget(you);
    let t: Target | undefined = project ? projectTarget(project, input.topic) : own && userTarget(own.person, input.topic);
    if (!t) {
      throw new ToolError(
        "forbidden",
        "User memory is a person's own, and this key belongs to no person.",
        "Edit it from your own device (a human key from an invite or `fleetd pair`).",
      );
    }
    const memory = Memory.of(hub);
    if (project) {
      taughtByEdit(hub, caller, memory, t, input.text);
      memory.set(t, input.text);
      changed(hub, project, input.topic, caller.name);
      const file = memory.file(t);
      const taughtBy = authors(hub.db, project, input.topic, file.text);
      return { file: taughtBy.length > 0 ? { ...file, authors: taughtBy } : file };
    }
    memory.set(t, input.text);
    changed(hub, project, input.topic, caller.name);
    t = t as Target;
    return { file: Memory.of(hub).file(t) };
  });

  tools.add("memory_hold_answer", answerHeld);

  tools.add("memory_undo", (hub, caller, input) => {
    requireHuman(caller, "memory_undo");
    const emitUndone = (r: ProjectRef, memoryId: string, item: RememberedItem) => {
      if (store(hub).projectGet(r)) {
        const label = item.scope === "user" ? "Undid a personal memory change"
          : item.hold === "waiting" ? `Cancelled: ${item.text}`
          : item.forgotten === true ? `Restored: ${item.text}` : `Undid: ${item.text}`;
        chat(hub).activity(r, { kind: "memory", memoryId, undone: true, label });
      }
    };
    const emitRefreshedUndo = (
      r: ProjectRef,
      memoryId: string,
      refreshed: MemoryRefreshed,
      meta: { allUndone: boolean; undoneItems: RememberedItem[] },
    ) => {
      if (!store(hub).projectGet(r)) return;
      if (meta.allUndone) {
        chat(hub).activity(r, { kind: "memory_refreshed", memoryId, undone: true, label: `Undid: ${refreshedSummary(refreshed.items)}` });
      } else {
        // Partial Undo has no link to authorize on replay. Keep personal details in Recent changes alone.
        if (meta.undoneItems.some((item) => item.scope !== "project")) return;
        const one = meta.undoneItems.length === 1 ? meta.undoneItems[0] : undefined;
        const label =
          one !== undefined
            ? one.forgotten === true
              ? `Restored: ${one.text}`
              : `Undid: ${one.text}`
            : `Undid ${meta.undoneItems.length} memory changes`;
        // Partial undo keeps the parent refresh active (with Undo all), so omit memoryId and undone on the parent.
        chat(hub).activity(r, { kind: "memory", label, sharedMemory: true });
      }
    };
    // A tidy's line on its person's Memory page: theirs to undo, whatever their grants on its machine.
    const page = pageLine(hub, input.messageId);
    if (page) {
      if (caller.person?.personId !== page.person) throw theirs(hub, page.person);
      const { line, person } = page;
      const stored = getMemoryChange(hub.db, line.messageId)?.change;
      return undoRefreshed(hub, caller, line, line.memoryRefreshed as MemoryRefreshed, input.item, false, (now, meta) => {
        setPageLine(hub, person, { ...line, memoryRefreshed: now });
        if (stored) updateMemoryChange(hub.db, line.messageId, { ...stored, memoryRefreshed: now });
        emitRefreshedUndo(line.projectRef, line.messageId, now, meta);
      });
    }
    const r = input.projectRef;
    requireRole(caller, "operate", r.machineId);
    const notFound = () => new ToolError("not_found", `No remembered change ${input.messageId} in this bot.`);
    // Check memory_changes (new activity-backed changes) first, then fall back to legacy chat_messages.
    const userSource = userRefreshSource(input.messageId);
    const source = userSource ?? input.messageId;
    const row = getMemoryChange(hub.db, source);
    const stored = row?.change;
    if (stored) {
      if (stored.projectRef.machineId !== r.machineId || stored.projectRef.projectId !== r.projectId) throw notFound();
      if (row.personId !== undefined && row.personId !== caller.person?.personId) throw theirs(hub, row.personId);
      if (stored.memoryRefreshed) {
        const synthetic = {
          messageId: stored.messageId,
          projectRef: stored.projectRef,
          seq: 0,
          author: "system",
          text: stored.text,
          createdAt: stored.createdAt,
          state: "final",
          memoryRefreshed: stored.memoryRefreshed,
        } as ChatMessage;
        return undoRefreshed(hub, caller, synthetic, stored.memoryRefreshed, input.item, userSource !== undefined, (now, meta) => {
          updateMemoryChange(hub.db, stored.messageId, { ...stored, memoryRefreshed: now });
          emitRefreshedUndo(r, stored.messageId, now, meta);
        });
      }
      const item = stored.remembered;
      if (!item || userSource !== undefined) throw notFound();
      mayUndo(hub, caller, item);
      if (item.undone === true) return { ok: true, next: "Already undone." };
      Memory.of(hub).undo(r, item);
      changed(hub, item.scope === "project" ? r : undefined, item.topic, caller.name);
      updateMemoryChange(hub.db, stored.messageId, { ...stored, remembered: { ...item, undone: true } });
      emitUndone(r, stored.messageId, item);
      return { ok: true };
    }
    const message = chat(hub).byId(source);
    if (!message || message.projectRef.machineId !== r.machineId || message.projectRef.projectId !== r.projectId) throw notFound();
    if (message.memoryRefreshed) {
      return undoRefreshed(hub, caller, message, message.memoryRefreshed, input.item, userSource !== undefined, (now, meta) => {
        chat(hub).setMemoryRefreshed(message, now);
        emitRefreshedUndo(r, message.messageId, now, meta);
      });
    }
    const item = message.remembered;
    if (!item || userSource !== undefined) throw notFound();
    mayUndo(hub, caller, item);
    if (item.undone === true) return { ok: true, next: "Already undone." };
    // A held line isn't in memory: its Undo only takes the ask back.
    if (item.hold === "waiting") {
      chat(hub).setRemembered(message, { ...item, hold: "dropped", undone: true });
      emitUndone(r, message.messageId, item);
      state(hub, r);
      changed(hub, r, item.topic, caller.name);
      return { ok: true };
    }
    if (item.hold === "dropped") return { ok: true, next: "It was never kept." };
    Memory.of(hub).undo(r, item);
    changed(hub, item.scope === "project" ? r : undefined, item.topic, caller.name);
    chat(hub).setRemembered(message, { ...item, undone: true });
    emitUndone(r, message.messageId, item);
    return { ok: true };
  });
}

