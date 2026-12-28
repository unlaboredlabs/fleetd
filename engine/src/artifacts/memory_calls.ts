// A lead's `remember`, `forget` and `memory_read` (the hub's hub/memory/calls.ts), for the leads
// area's dispatch (src/leads/calls.ts `OPS`): scoped to the caller's project by its session. User scope is a person's
// own memory (its core `user.md` and its topics): the one whose message the turn answers, and refused when that is
// nobody. A nightly refresh's changes are kept for its one line at the end (./refresh.ts), and so are a person's tidy's
// (./tidy.ts), whose session reaches only that person's memory.
//
// What the hub keeps in memory, and where it is here:
// - The registry the memory module registers its calls into at start. Here `LEAD_CALLS`, which the dispatcher imports.
// - A refresh's changes so far, a JSON array its one statement appends to. Here the same column of the project's
//   `memory_refreshes` row, appended to by one statement in the call's transaction, where its memory write commits.
//
// A bot's line records who taught it (./memory_lines.ts), and a change whose call says it loosens (effect `loosens`),
// taught by someone who isn't an admin, waits for an admin's OK instead (the hub's hold_rules, imported): its chat line
// waits on the workspace's owners and admins, and nothing is written until one keeps it (./memory.ts
// `memoryHoldAnswer`). The nightly refresh's, when its own call says so. A line a person taught leaves or changes only
// in a turn a person is behind (`taughtStays`): a lead's turn for nobody adds lines, and is told so for the rest.
import type { MemoryScope, PersonId, PersonRef, ProjectRef, RememberedItem } from "fleetd/contracts";
import { CARD_REPLY } from "fleetd/hub/approvals/outcome";
import { holdsForAdmin, MEMORY_EFFECTS, type MemoryEffect, TAUGHT_STAYS, TAUGHT_STAYS_FIX } from "fleetd/hub/memory/hold_rules";
import type { LeadCall, LeadCaller } from "fleetd/hub/lead_calls/types";
import { FILE_CAP_MAX, type ForgetCall, INDEX_FILE, isTopic, nameOf, projectTarget, type RememberCall, userTarget, type You } from "fleetd/hub/memory/target";
import { ToolError } from "fleetd/shared/errors";
import type { Service, Tx } from "../area.ts";
import { add, ensureChat, recordActivity } from "../chat/area.ts";
import { retell } from "../chat/messages.ts";
import { ownTurn } from "../leads/own_turn.ts";
import { requester } from "../leads/requester.ts";
import { Memory, memoryChanged, youOf } from "./memory.ts";
import { anyAdmin, heldLines, isAdmin, taught, whoTaught } from "./memory_lines.ts";

export const OPS = ["remember", "forget", "memory_read"] as const;

type Handler = (service: Service, team: string, caller: LeadCaller, call: Record<string, unknown>) => Promise<Record<string, unknown>>;

const invalid = (why: string) => new ToolError("invalid", `Invalid ${why}.`);

function scopeOf(call: LeadCall): MemoryScope {
  if (call.scope !== "user" && call.scope !== "project") throw invalid(`${call.op} call: scope is user or project`);
  topicOk(call.op, call.scope, call.topic);
  return call.scope;
}

/** A topic, when the call names one: a slug, other than `memory`, and in user scope other than `user` (its core). */
function topicOk(op: string, scope: MemoryScope, topic: unknown): void {
  if (topic === undefined) return;
  if (typeof topic !== "string" || !isTopic(topic)) throw invalid(`${op} call: topic is a lowercase slug, [a-z0-9][a-z0-9-]{0,47}, other than memory`);
  if (scope === "user" && topic === "user") throw invalid(`${op} call: user.md is the core of user memory; name the topic something else`);
}

const lineOf =
  (max: number) =>
  (s: unknown): s is string =>
    typeof s === "string" && s.length >= 1 && s.length <= max && !/[\r\n]/.test(s);
/** Words quoted from an entry (`replaces`, `entry`): enough to match one. */
const entryOk = lineOf(1000);
/** An entry's own text: one line, as long as a file may be (no cap per entry). */
const textOk = lineOf(FILE_CAP_MAX);

/**
 * Whose user memory the running refresh of `r` adds to (the hub's refresh_store `youOver`): the one person who wrote in
 * the chat it reads, from past `watermark` to `readTo`.
 */
export { youOf };

export async function youOver(tx: Tx, r: ProjectRef, watermark: number, readTo: number): Promise<You> {
  const rows = await tx<{ id: string }[]>`
    select distinct data #>> '{person,personId}' as id from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq > ${watermark} and seq <= ${readTo} and held = 0
      and data ->> 'author' = 'human' and data #>> '{person,personId}' is not null
    limit 2`;
  if (rows.length === 0) return youOf(tx, undefined);
  if (rows.length === 1) return youOf(tx, rows[0]?.id);
  return { kind: "nobody" };
}

/** Whose user memory the running refresh of `r` adds to (the hub's `refreshYou`). */
async function refreshYou(tx: Tx, r: ProjectRef): Promise<You> {
  const [row] = await tx<{ watermark: string; read_to: string | null }[]>`
    select watermark, read_to from memory_refreshes where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return youOver(tx, r, Number(row?.watermark ?? 0), row?.read_to == null ? Number.MAX_SAFE_INTEGER : Number(row.read_to));
}

/** The person a tidy session's calls reach: its agent's, as the directory found it from the tidy's row. */
const tidyOf = (caller: LeadCaller): PersonId | undefined => (caller.agent.kind === "memory_refresh" ? caller.agent.person : undefined);

/** Never fall back to the sole remaining person for a lead call with no verified requester. */
async function youForTurn(tx: Tx, caller: LeadCaller): Promise<You> {
  const { person } = await requester(tx, caller);
  return person ? { kind: "person", person: person.personId } : { kind: "nobody" };
}

/** Whose memory a call of `scope` writes: in user scope the person behind the turn; refused when that is nobody. */
async function whose(tx: Tx, caller: LeadCaller, scope: MemoryScope): Promise<PersonId | undefined> {
  if (scope === "project") return undefined;
  const r = caller.projectRef;
  const tidy = tidyOf(caller);
  if (tidy !== undefined) return tidy;
  const refresh = caller.agent.kind === "memory_refresh";
  const you = refresh ? await refreshYou(tx, r) : await youForTurn(tx, caller);
  if (you.kind === "person") return you.person;
  if (you.kind === "shared") return undefined;
  const own = refresh ? undefined : await ownTurn(tx, caller);
  if (own) throw own;
  throw new ToolError(
    "invalid",
    "User memory is each person's own, and no one person's message is behind this turn.",
    refresh ? "Several people wrote in this chat: leave user memory as it is tonight." : "Remember it in project scope, or in user scope when that person writes to you.",
  );
}

/** Keeps what the running refresh of project `r` just changed, for its line at the end (the hub's `record`). One statement. */
async function record(tx: Tx, r: ProjectRef, item: RememberedItem): Promise<void> {
  await tx`update memory_refreshes set items = (coalesce(nullif(items, ''), '[]')::jsonb || jsonb_build_array(${item}::jsonb))::text
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_id is not null`;
}

/** Keeps what the running tidy of `person` just changed, for its line at the end. One statement. */
async function recordTidy(tx: Tx, person: PersonId, item: RememberedItem): Promise<void> {
  await tx`update memory_tidies set items = (coalesce(nullif(items, ''), '[]')::jsonb || jsonb_build_array(${item}::jsonb))::text
    where person_id = ${person} and thread_id is not null`;
}

/** The chat line that says what was remembered or forgotten and offers Undo, and the event for Settings > Memory. */
async function remembered(service: Service, tx: Tx, r: ProjectRef, caller: LeadCaller, item: RememberedItem): Promise<void> {
  const clock = service.clock;
  const changed = () => memoryChanged(tx, clock, item.scope === "project" ? r : undefined, item.topic, caller.by);
  const tidy = tidyOf(caller);
  if (tidy !== undefined) {
    await recordTidy(tx, tidy, item);
    return changed();
  }
  // The refresh's row and the chat before the event, as every writer of them takes them: one lock order.
  if (caller.agent.kind === "memory_refresh") {
    await record(tx, r, item);
    return changed();
  }
  const where = item.scope === "user" ? ` for every bot${item.topic !== undefined ? ` (${item.topic})` : ""}` : item.topic !== undefined ? ` (${item.topic})` : "";
  const text =
    item.forgotten === true
      ? item.reason !== undefined
        ? `Forgot${where}: ${item.text} (${item.reason})`
        : `Forgot${where}: ${item.text}`
      : `Remembered${where}: ${item.text}`;
  const label =
    item.forgotten === true
      ? item.scope === "user"
        ? "Forgot for every bot"
        : "Forgot"
      : item.scope === "user"
        ? "Remembered for every bot"
        : "Remembered";
  const detail = item.reason !== undefined ? `${item.text} (${item.reason})` : item.text;
  await recordActivity(tx, clock, r, { kind: "memory", label, detail, text, remembered: item });
  await changed();
}

/** Whether a project line waits for an admin's OK. One an admin's message may have asked for, in background work it
 * joined, is refused for a turn of that admin's own instead (../leads/own_turn.ts). */
async function holds(tx: Tx, caller: LeadCaller, effect: MemoryEffect | undefined, by: PersonRef | undefined): Promise<boolean> {
  if (!holdsForAdmin(effect, await isAdmin(tx, by?.personId), await anyAdmin(tx))) return false;
  const own = by || caller.agent.kind !== "lead" ? undefined : await ownTurn(tx, caller, (p) => isAdmin(tx, p.personId));
  if (own) throw own;
  return true;
}

const topicOf = (topic: string | undefined) => (topic === undefined ? {} : { topic });

/**
 * A call with no person behind its turn (`behind` undefined) takes out or replaces no line of the bot's memory that a
 * person taught: `line`, the whole entry of the project's file `topic`. Refused before anything is held or written.
 * A line the lead taught itself still goes; the nightly refresh and a person's tidy aren't a lead's turn. A person's
 * message that joined background work gets a turn of their own for it (../leads/own_turn.ts).
 */
async function taughtStays(tx: Tx, caller: LeadCaller, behind: PersonRef | undefined, topic: string | undefined, line: string): Promise<void> {
  if (behind !== undefined || caller.agent.kind === "memory_refresh") return;
  if ((await whoTaught(tx, caller.projectRef, topic, line)) === undefined) return;
  throw (await ownTurn(tx, caller)) ?? new ToolError("forbidden", TAUGHT_STAYS, TAUGHT_STAYS_FIX);
}

/**
 * A change held for an admin's OK (the hub's `hold`), checked as its write would be: a chat line that waits on the
 * workspace's owners and admins, and nothing written to memory until one keeps it. The same change held twice is one.
 * With `memory` (a lead's or the nightly upkeep's remember), one that would pass a cap with the changes already waiting
 * is refused now, so the proposer makes room rather than the admin at Keep.
 */
export async function hold(tx: Tx, service: Service, r: ProjectRef, item: RememberedItem, by: PersonRef | undefined, memory?: Memory): Promise<Record<string, unknown>> {
  const clock = service.clock;
  const file = nameOf(projectTarget(r, item.topic));
  const what = item.forgotten === true ? "Taking this line out" : "A line that loosens what asks or merges";
  const next = `Held for an admin's OK: ${what.toLowerCase()} waits until an owner or admin keeps it. Memory is as it was: act as it says until then. ${CARD_REPLY}`;
  const same = (m: RememberedItem) => m.text === item.text && m.topic === item.topic && (m.forgotten === true) === (item.forgotten === true);
  const waiting = (await heldLines(tx, r)).flatMap((m) => (m.remembered ? [m.remembered] : []));
  if (waiting.some(same)) return { file, held: true, next };
  if (memory) await memory.roomForHeld(r, item, waiting);
  const text = item.forgotten === true ? `Waiting for an admin's OK to forget: ${item.text}` : `Waiting for an admin's OK: ${item.text}`;
  await ensureChat(tx, clock, r);
  await add(tx, clock, r, { author: "system", text, remembered: { ...item, ...(by ? { by } : {}), hold: "waiting" } });
  // It waits on the admins now: their needs-you changes with it, and an open Memory tab lists it.
  await retell(tx, clock, r);
  await memoryChanged(tx, clock, r, item.topic, by?.name ?? "the lead");
  return { file, held: true, next };
}

/** A call's strings without NUL, which no text column holds: the hub's files keep it, and the rest of the line is kept here. */
const withoutNul = (call: LeadCall): LeadCall =>
  Object.fromEntries(Object.entries(call).map(([k, v]) => [k, typeof v === "string" ? v.replaceAll("\u0000", "") : v])) as LeadCall;

/** One op, in a transaction of its own. */
async function answer(service: Service, team: string, caller: LeadCaller, asked: LeadCall): Promise<Record<string, unknown>> {
  const r = caller.projectRef;
  const call = withoutNul(asked);
  return await service.db.transaction(team, async (tx) => {
    // A tidy's own writes aren't outside writes to its run.
    const memory = await Memory.of(tx, team, service.clock, tidyOf(caller));
    if (call.op === "remember") {
      const scope = scopeOf(call);
      if (!textOk(call.text)) throw invalid(`remember call: text is one line of 1 to ${FILE_CAP_MAX} characters`);
      if (call.replaces !== undefined && !entryOk(call.replaces)) throw invalid("remember call: replaces is one line of 1 to 1000 characters");
      const remember: RememberCall = {
        scope,
        text: call.text,
        ...(call.topic === undefined ? {} : { topic: call.topic as string }),
        ...(call.replaces === undefined ? {} : { replaces: call.replaces as string }),
      };
      if (scope === "project") {
        if (!MEMORY_EFFECTS.includes(call.effect as MemoryEffect)) {
          throw new ToolError(
            "invalid",
            "Invalid remember call: in project scope, effect says what the line does: loosens or none.",
            "loosens: it makes this bot ask less before acting, or merge or deploy with less review. Else none.",
          );
        }
        if (call.own !== undefined && typeof call.own !== "boolean") throw invalid("remember call: own is true or false");
        const taughtBy = (await requester(tx, caller)).person;
        const { already, replaced } = await memory.wouldRemember(r, undefined, remember);
        if (already) return { file: nameOf(projectTarget(r, remember.topic)), next: "Already remembered, word for word." };
        if (replaced !== undefined) await taughtStays(tx, caller, taughtBy, remember.topic, replaced);
        if (await holds(tx, caller, call.effect as MemoryEffect, taughtBy)) {
          return await hold(tx, service, r, { scope: "project", ...topicOf(remember.topic), text: call.text, ...(replaced === undefined ? {} : { replaced }) }, taughtBy, memory);
        }
        const { target, item, chars } = await memory.remember(r, undefined, remember);
        let next = "Already remembered, word for word.";
        if (item) {
          const by = call.own === true ? undefined : taughtBy;
          // A person's line the nightly refresh rewords stays that person's.
          const kept = caller.agent.kind === "memory_refresh" && replaced !== undefined ? await whoTaught(tx, r, remember.topic, replaced) : undefined;
          await taught(tx, r, remember.topic, call.text, by?.personId ?? kept, service.clock.now());
          await remembered(service, tx, r, caller, { ...item, ...(by ? { by } : {}) });
          next = `Remembered in ${nameOf(target)}. Sessions get it from their next start; you already know it.`;
        }
        return { file: nameOf(target), chars, cap: memory.cap(target), next };
      }
      const { target, item, chars } = await memory.remember(r, await whose(tx, caller, scope), remember);
      let next = "Already remembered, word for word.";
      if (item) {
        await remembered(service, tx, r, caller, item);
        next = `Remembered in ${nameOf(target)}. Sessions get it from their next start; you already know it.`;
      }
      return { file: nameOf(target), chars, cap: memory.cap(target), next };
    }
    if (call.op === "forget") {
      const scope = scopeOf(call);
      if (!entryOk(call.entry)) throw invalid("forget call: entry is one line of 1 to 1000 characters");
      if (call.effect !== undefined && !MEMORY_EFFECTS.includes(call.effect as MemoryEffect)) throw invalid("forget call: effect is loosens or none");
      const forget: ForgetCall = {
        scope,
        entry: call.entry,
        ...(call.topic === undefined ? {} : { topic: call.topic as string }),
        ...(typeof call.reason === "string" ? { reason: call.reason } : {}),
      };
      if (scope === "project") {
        const taughtBy = (await requester(tx, caller)).person;
        // The file's lock from here, as `forget` takes it: the entry found is the one that goes.
        await memory.lock(projectTarget(r, forget.topic));
        const whole = await memory.entryOf(projectTarget(r, forget.topic), forget.entry);
        await taughtStays(tx, caller, taughtBy, forget.topic, whole);
        if (await holds(tx, caller, call.effect as MemoryEffect | undefined, taughtBy)) {
          const reason = forget.reason === undefined ? {} : { reason: forget.reason };
          return await hold(tx, service, r, { scope: "project", ...topicOf(forget.topic), text: whole, forgotten: true, ...reason }, taughtBy);
        }
      }
      const { target, item, chars } = await memory.forget(r, await whose(tx, caller, scope), forget);
      await remembered(service, tx, r, caller, item);
      return { file: nameOf(target), chars, cap: memory.cap(target), next: `Forgot it from ${nameOf(target)}. Sessions go without it from their next start.` };
    }
    if (call.op === "memory_read") {
      const scope = call.scope === undefined ? "project" : scopeOf(call);
      if (typeof call.topic !== "string") throw invalid("memory_read call: topic is a lowercase slug, [a-z0-9][a-z0-9-]{0,47}, other than memory");
      topicOk(call.op, scope, call.topic);
      const t = scope === "user" ? userTarget(await whose(tx, caller, scope), call.topic) : projectTarget(r, call.topic);
      const text = await memory.read(t);
      const core = scope === "user" ? "user.md" : INDEX_FILE;
      return { topic: call.topic, text, ...(text.trim() ? {} : { next: `There is no topic ${call.topic} yet; ${core} lists the ones there are.` }) };
    }
    throw new ToolError("invalid", `${call.op} is not a memory call.`);
  });
}

/** What src/leads/calls.ts imports. */
export const LEAD_CALLS: Readonly<Record<(typeof OPS)[number], Handler>> = {
  remember: (service, team, caller, call) => answer(service, team, caller, call as LeadCall),
  forget: (service, team, caller, call) => answer(service, team, caller, call as LeadCall),
  memory_read: (service, team, caller, call) => answer(service, team, caller, call as LeadCall),
};
