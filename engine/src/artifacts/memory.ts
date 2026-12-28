// What the leads remember (the hub's hub/memory): memory_get, memory_set and memory_undo, and a
// lead's `remember` and `forget` for whoever serves the lead calls (`remember`, `forget`), with the hub's rules and
// words. A core (`user.md`, `MEMORY.md`) is the always-on part, then one `- [topic](topic.md)` line per topic. A
// project write past a cap is refused, never truncated; a person's own write is never refused for size: it lands, and
// asks for a tidy of their memory (`askTidy`, which ./tidy.ts runs).
//
// What the hub leans on that an instance doesn't have:
// - Markdown files under its home: `people/<person>.md` (one person's own core) and `people/<person>/<topic>.md` its
//   topics, a shared `user.md` (topics in `user/`) on a hub from before people, and per project `MEMORY.md` and its
//   topic files. Here each file is a row of `memory_files`, a person's by its person (a topic named
//   `topics/<topic>.md`, so a topic `user` is no core), a project's by its machine and id.
// - Writes that never interleave. Here a write first takes the lock of what it writes (one person's file, or one
//   project's files together, whose cap they share) for its transaction.
// - The chat, in the same process: memory_undo marks the chat line it undoes, and a file shows the notes of the chat
//   lines that wrote it. Here those are the chat area's rows, through its functions (`memoryChat`).
import type {
  ChatMessage,
  MemoryCaps,
  MemoryFile,
  MemoryGetInput,
  MemoryGetOutput,
  MemoryHoldAnswerInput,
  MemoryHoldAnswerOutput,
  MemoryNote,
  MemoryRefreshed,
  MemoryScope,
  MemorySetInput,
  MemorySetOutput,
  MemoryUndoInput,
  MemoryUndoOutput,
  PersonId,
  ProjectRef,
  RememberedItem,
} from "fleetd/contracts";
import { redact } from "fleetd/hub/memory/redact";
// The fleetd package doesn't export its memory renderer.
import { renderMemory } from "../../node_modules/fleetd/fleetd/src/hub/memory/render.ts";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { allowsEverywhere, append, type Call, type Caller, isHuman, perInstance, projectExists, requireHuman, requireRole, together, type Tx, unknownProject } from "../area.ts";
import {
  CAP_MIN,
  coreOf,
  DEFAULT_CAPS,
  FILE_CAP_MAX,
  type ForgetCall,
  INDEX_FILE,
  isTopic,
  linesOf,
  nameOf,
  PROJECT_CAP_MAX,
  projectTarget,
  type RememberCall,
  scopeOf,
  type Target,
  USER_FILE,
  userTarget,
  type You,
  youTarget,
} from "fleetd/hub/memory/target";
import { listed, REFRESHED_LISTED, refreshedSummary } from "fleetd/hub/memory/refresh_rules";
import { sameSnapshot, type Snapshot } from "fleetd/hub/memory/tidy_rules";
import { byId, type MemoryChange, rememberedMessages, setMemoryRefreshed, setRemembered } from "../chat/area.ts";
import { fullRefreshes, userMemoryChanged } from "../chat/memory_events.ts";
import { retell } from "../chat/messages.ts";
import { mayAdminBot } from "../projects/admin_only.ts";
import { settingsPath } from "../settings_path.ts";
import { appendMigratedRules, deliverPendingInstructions, isIndexLine, migrateInstructionsToMemory } from "./instructions_migration.ts";
import { authors, authorsAll, authorsFrom, held, personRef, taught, whoTaught } from "./memory_lines.ts";
import { wakeRefresh } from "./refresh_tick.ts";
import { lastTidy, pageLine, setPageLine } from "./tidy.ts";

export {
  appendMigratedRules,
  CAP_MIN,
  coreOf,
  DEFAULT_CAPS,
  deliverPendingInstructions,
  FILE_CAP_MAX,
  type ForgetCall,
  INDEX_FILE,
  isIndexLine,
  isTopic,
  migrateInstructionsToMemory,
  nameOf,
  PROJECT_CAP_MAX,
  projectTarget,
  type RememberCall,
  scopeOf,
  type Target,
  USER_FILE,
  userTarget,
  type You,
  youTarget,
};
export { listed, REFRESHED_LISTED };

const entryLine = (text: string) => `- ${text}`;
const indexLine = (topic: string) => `- [${topic}](${topic}.md)`;
const chars = (text: string) => [...text].length;
const joinLines = (lines: string[]) => (lines.length === 0 ? "" : `${lines.join("\n")}\n`);
const invalid = (message: string, fix?: string) => new ToolError("invalid", message, fix);
/** What a person does when a bot memory write is past a cap: the lead's fix names `remember` and its `replaces`. */
const PERSON_FIX = "Merge entries that overlap, or delete ones that no longer hold, then try again.";
const capRefusal = (message: string, fix: string) => new ToolError("invalid", message, fix, undefined, PERSON_FIX);
const FILE_FIX = "Merge or replace: fold this into an entry it overlaps (remember with replaces), or drop one that no longer holds.";
const PROJECT_FIX = "Merge or replace: fold topics together, or drop entries that no longer hold.";

function secretRefusal(text: string): void {
  if (redact(text) !== text) throw invalid("That looks like a secret, and memory never holds one.", "Leave the value out; a secret goes through request_secret.");
}

/** The one entry of `lines` (file `t`) that contains `words`: quoted words are an optimistic lock. */
function oneEntry(t: Target, lines: string[], words: string): number {
  const hits = lines.flatMap((l, i) => (!isIndexLine(l) && l.includes(words) ? [i] : []));
  if (hits.length === 1) return hits[0] as number;
  throw invalid(
    hits.length === 0 ? `No entry of ${nameOf(t)} contains "${words}".` : `${hits.length} entries of ${nameOf(t)} contain "${words}".`,
    "Quote words of exactly one entry as it reads now (memory_read for a topic).",
  );
}

const targetFor = (scope: MemoryScope, r: ProjectRef, person: PersonId | undefined, topic: string | undefined): Target =>
  scope === "project" ? projectTarget(r, topic) : userTarget(person, topic);

/** Whether `t` is a person's own memory (their core or a topic), which tidies instead of refusing a write. */
const personal = (t: Target) => !t.project && t.person !== undefined;

/** The name of a user topic's row: under `topics/`, so no topic is the core's `user.md`. */
const USER_TOPIC_PREFIX = "topics/";

/** A file's key in `memory_files`: its machine and project ('' for a person's), its person ('' for none), its name. */
const keyOf = (t: Target): [string, string, string, string] =>
  t.project
    ? [t.project.machineId, t.project.projectId, "", nameOf(t)]
    : ["", "", t.person ?? "", t.topic === undefined ? USER_FILE : `${USER_TOPIC_PREFIX}${t.topic}.md`];

/**
 * A write left `person`'s own memory past a cap: a tidy of it is due from `now` (the hub's tidy_store `askTidy`),
 * unless one runs or is already due. ./tidy.ts's pass starts it TIDY_DEBOUNCE_MS after, so a burst of writes gets one.
 */
export async function askTidy(tx: Tx, person: PersonId, now: number): Promise<void> {
  await tx`insert into memory_tidies (person_id, due_ms) values (${person}, ${now})
    on conflict (team_id, person_id) do update set due_ms = excluded.due_ms
    where memory_tidies.thread_id is null and memory_tidies.due_ms is null`;
}

/** Something other than `person`'s running tidy wrote their memory: Undo all of its line goes item by item. */
async function noteOutsideWrite(tx: Tx, person: PersonId): Promise<void> {
  await tx`update memory_tidies set outside = 1 where person_id = ${person} and thread_id is not null`;
}

/** The caps the team keeps; each one not set has its default. */
export async function memoryCaps(tx: Tx): Promise<MemoryCaps> {
  const caps = { ...DEFAULT_CAPS };
  for (const { key, value } of await tx<{ key: string; value: string }[]>`select key, value from memory_settings`) {
    const v = Number(value);
    const fileOk = v >= CAP_MIN && v <= FILE_CAP_MAX;
    if ((key === "user" || key === "index" || key === "topic") && fileOk) caps[key] = v;
    if (key === "project" && v >= CAP_MIN && v <= PROJECT_CAP_MAX) caps.project = v;
  }
  return caps;
}

/**
 * The chat as memory reaches it: the chat area's byId, setRemembered, setMemoryRefreshed, and the lines that wrote
 * memory (for a file's notes). Per instance, so a test can put a stand-in in on its own instance.
 */
export type MemoryChat = {
  byId(tx: Tx, messageId: string): Promise<ChatMessage | undefined>;
  setRemembered(tx: Tx, clock: Clock, message: ChatMessage, item: RememberedItem, text?: string): Promise<unknown>;
  setMemoryRefreshed(tx: Tx, clock: Clock, message: ChatMessage, refreshed: MemoryRefreshed): Promise<unknown>;
  /** The newest lines with `remembered` or `memoryRefreshed`, of one project or every one. */
  rememberedMessages(tx: Tx, project: ProjectRef | undefined, limit: number): Promise<ChatMessage[]>;
};
export const memoryChat = perInstance((): MemoryChat => ({ byId, setRemembered, setMemoryRefreshed, rememberedMessages }));

/** The exact text for launch and the personal section's position relative to its end, before rendering. */
export type Injection = { text: string; personal?: { personId: PersonId; section: string; trailing: number } };

/** The memory of one team, inside one transaction. */
export class Memory {
  private constructor(
    private readonly tx: Tx,
    private readonly team: string,
    private readonly clock: Clock,
    readonly caps: MemoryCaps,
    /** The person whose tidy makes these writes, which aren't outside writes to its run. */
    private readonly tidying?: PersonId,
  ) {}

  static async of(tx: Tx, team: string, clock: Clock, tidying?: PersonId): Promise<Memory> {
    return new Memory(tx, team, clock, await memoryCaps(tx), tidying);
  }

  /** For reads alone: what writes need (the team's lock, the time) it hasn't, and a write through it throws. */
  static async reading(tx: Tx): Promise<Memory> {
    const now = () => {
      throw new Error("memory: a read-only Memory was asked to write");
    };
    return new Memory(tx, "", { now }, await memoryCaps(tx));
  }

  /** The cap of file `t`: a core's (`user.md`, `MEMORY.md`) or a topic's. */
  cap(t: Target): number {
    if (t.topic !== undefined) return this.caps.topic;
    return t.project ? this.caps.index : this.caps.user;
  }

  /** Every file of `person`'s own memory: the core, then its topics by name. */
  async personFiles(person: PersonId): Promise<Target[]> {
    const core = userTarget(person);
    return [core, ...(await this.topicsOf(core)).map((topic) => userTarget(person, topic))];
  }

  /** Holds the lock of what `t` is part of to the end of the transaction: one person's file, or one project's files. */
  async lock(t: Target): Promise<void> {
    const [m, p, person] = keyOf(t);
    await this.tx`select pg_advisory_xact_lock(hashtextextended(${`memory ${this.team} ${m}/${p}/${person}`}, 0))`;
  }

  /** Holds the lock of each of `memories` (their cores), always in one order, so two that hold several never wait on each other. */
  async lockAll(memories: readonly Target[]): Promise<void> {
    const byKey = new Map(memories.map((t) => [keyOf(coreOf(t)).join("\u0000"), t]));
    for (const key of [...byKey.keys()].sort()) await this.lock(byKey.get(key) as Target);
  }

  /** Every file of `memories` (their cores, an empty one too), each core before its topics by name, in one read. */
  async filesOf(memories: readonly Target[]): Promise<{ target: Target; text: string }[]> {
    const keys = memories.map((t) => keyOf(t)).map(([m, p, person]) => ({ m, p, who: person }));
    const rows = await this.tx<{ m: string; p: string; who: string; name: string; text: string }[]>`
      select f.machine_id as m, f.project_id as p, f.person_id as who, f.name, f.text
      from (select distinct m, p, who from jsonb_to_recordset(${keys}::jsonb) as k(m text, p text, who text)) k
      join memory_files f on f.machine_id = k.m and f.project_id = k.p and f.person_id = k.who`;
    const at = (t: Target) => [...keyOf(t).slice(0, 3), t.topic ?? ""].join("\u0000");
    const files = rows
      .flatMap((row) => {
        const core = row.p === "" ? userTarget(row.who === "" ? undefined : row.who) : projectTarget({ machineId: row.m, projectId: row.p });
        if (row.name === nameOf(core)) return [{ target: core, text: row.text }];
        const prefix = core.project ? "" : USER_TOPIC_PREFIX;
        if (!row.name.startsWith(prefix) || !row.name.endsWith(".md")) return [];
        const topic = row.name.slice(prefix.length, -3);
        return isTopic(topic) ? [{ target: { ...core, topic }, text: row.text }] : [];
      });
    const empty = new Map(memories.map((t) => [at(coreOf(t)), { target: coreOf(t), text: "" }]));
    for (const f of files) empty.delete(at(f.target));
    return [...files, ...empty.values()].sort((a, b) => (at(a.target) < at(b.target) ? -1 : 1));
  }

  private async row(t: Target): Promise<{ text: string; updated_ms: string } | undefined> {
    const [m, p, person, name] = keyOf(t);
    const [row] = await this.tx<{ text: string; updated_ms: string }[]>`
      select text, updated_ms from memory_files where machine_id = ${m} and project_id = ${p} and person_id = ${person} and name = ${name}`;
    return row;
  }

  /** The file's text; empty when there is none. */
  async read(t: Target): Promise<string> {
    return (await this.row(t))?.text ?? "";
  }

  /** A project's topics, by name. */
  async topics(r: ProjectRef): Promise<string[]> {
    return this.topicsOf(projectTarget(r));
  }

  /** The topics of the memory whose core is `core`, by name: a project's, or a person's own (or the shared one's). */
  async topicsOf(core: Target): Promise<string[]> {
    const [m, p, person] = keyOf(core);
    const prefix = core.project ? "" : USER_TOPIC_PREFIX;
    const rows = await this.tx<{ name: string }[]>`
      select name from memory_files where machine_id = ${m} and project_id = ${p} and person_id = ${person} order by name`;
    return rows
      .flatMap((row) => {
        if (!row.name.startsWith(prefix) || !row.name.endsWith(".md")) return [];
        const topic = row.name.slice(prefix.length, -3);
        return isTopic(topic) ? [topic] : [];
      })
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** Every file of the project, MEMORY.md included, together. */
  async projectChars(r: ProjectRef): Promise<number> {
    let n = chars(await this.read(projectTarget(r)));
    for (const t of await this.topics(r)) n += chars(await this.read(projectTarget(r, t)));
    return n;
  }

  /**
   * Writes `text` to `t`, or deletes the file when it is empty, after the secret and cap checks. A person's own file
   * past its cap is written, and asks for a tidy of their memory. A bot's is refused only a write that grows it (or the
   * bot's total) past its cap, and never an admin's Keep of a held change (`kept`): the cap guards agents' writes.
   */
  private async put(t: Target, text: string, kept = false): Promise<void> {
    secretRefusal(text);
    const [len, cap, was] = [chars(text), this.cap(t), chars(await this.read(t))];
    if (personal(t) && t.person !== this.tidying) await noteOutsideWrite(this.tx, t.person as PersonId);
    if (len > cap && personal(t)) await askTidy(this.tx, t.person as PersonId, this.clock.now());
    else if (len > cap && len > was && !kept) throw capRefusal(`${nameOf(t)} would be ${len} characters, past its cap of ${cap}. Nothing was written.`, FILE_FIX);
    if (t.project && !kept) {
      const now = await this.projectChars(t.project);
      const total = now - was + len;
      if (total > this.caps.project && total > now) {
        throw capRefusal(`This bot's memory would be ${total} characters, past its cap of ${this.caps.project}. Nothing was written.`, PROJECT_FIX);
      }
    }
    const [m, p, person, name] = keyOf(t);
    if (!text.trim()) await this.tx`delete from memory_files where machine_id = ${m} and project_id = ${p} and person_id = ${person} and name = ${name}`;
    else {
      await this.tx`insert into memory_files (machine_id, project_id, person_id, name, text, updated_ms) values (${m}, ${p}, ${person}, ${name}, ${text}, ${this.clock.now()})
        on conflict (team_id, machine_id, project_id, person_id, name) do update set text = excluded.text, updated_ms = excluded.updated_ms`;
    }
    await wakeRefresh(this.tx);
  }

  /** A core's index with the line for `topic` added (`present`) or dropped; undefined when it is already so. */
  private async indexWith(core: Target, topic: string, present: boolean): Promise<string | undefined> {
    const lines = linesOf(await this.read(core));
    const link = `(${topic}.md)`;
    const has = lines.some((l) => isIndexLine(l) && l.includes(link));
    if (present && !has) lines.push(indexLine(topic));
    else if (!present && has) return joinLines(lines.filter((l) => !(isIndexLine(l) && l.includes(link))));
    else return undefined;
    return joinLines(lines);
  }

  /** The whole entry of `t` that contains `words`, refused unless exactly one does. */
  async entryOf(t: Target, words: string): Promise<string> {
    const lines = linesOf(await this.read(t));
    return (lines[oneEntry(t, lines, words)] as string).replace(/^(- )+/, "").trimEnd();
  }

  /**
   * What a `remember` of `call` would do, without writing (the hub's `wouldRemember`): whether the file already says
   * exactly that, and the whole entry `replaces` matches (refused unless it matches one). A line held for an admin is
   * checked so, and written later.
   */
  async wouldRemember(r: ProjectRef, person: PersonId | undefined, call: RememberCall): Promise<{ already: boolean; replaced?: string }> {
    secretRefusal(call.text);
    const t = targetFor(call.scope, r, person, call.topic);
    await this.lock(t);
    const lines = linesOf(await this.read(t));
    if (lines.some((l) => l.trimEnd() === entryLine(call.text))) return { already: true };
    if (call.replaces === undefined) return { already: false };
    const old = (lines[oneEntry(t, lines, call.replaces)] as string).replace(/^(- )+/, "").trimEnd();
    return old.length >= 1 ? { already: false, replaced: old } : { already: false };
  }

  /**
   * A change about to be held for an admin (the hub's `roomForHeld`), refused when it grows its file, the core (a new
   * topic's line) or the bot's total past a cap together with the changes already `waiting`: the proposer makes room
   * now, not the admin at Keep. A waiting removal frees nothing, as an admin may not keep it.
   */
  async roomForHeld(r: ProjectRef, item: RememberedItem, waiting: RememberedItem[]): Promise<void> {
    const core = projectTarget(r);
    const coreText = await this.read(core);
    const growth = new Map<string, number>();
    const opened = new Set<string>();
    const add = (t: Target, n: number) => growth.set(nameOf(t), (growth.get(nameOf(t)) ?? 0) + n);
    const grows = async (i: RememberedItem): Promise<number> => {
      if (i.forgotten === true) return 0;
      const t = projectTarget(r, i.topic);
      const lines = linesOf(await this.read(t)).map((l) => l.trimEnd());
      if (lines.includes(entryLine(i.text))) return 0;
      const freed = i.replaced !== undefined && lines.includes(entryLine(i.replaced)) ? chars(entryLine(i.replaced)) + 1 : 0;
      const n = chars(entryLine(i.text)) + 1 - freed;
      add(t, n);
      if (i.topic !== undefined && !opened.has(i.topic) && !linesOf(coreText).some((l) => isIndexLine(l) && l.includes(`(${i.topic}.md)`))) {
        opened.add(i.topic);
        add(core, chars(indexLine(i.topic)) + 1);
      }
      return n;
    };
    for (const w of waiting) await grows(w);
    const opens = item.topic !== undefined && !opened.has(item.topic);
    if ((await grows(item)) <= 0) return;
    const others = waiting.filter((w) => w.forgotten !== true).length;
    const also = others === 0 ? "" : ` with the ${others === 1 ? "change" : `${others} changes`} already waiting for an admin`;
    const t = projectTarget(r, item.topic);
    for (const f of opens && opened.has(item.topic as string) ? [t, core] : [t]) {
      const len = chars(await this.read(f)) + (growth.get(nameOf(f)) ?? 0);
      if (len > this.cap(f)) throw capRefusal(`${nameOf(f)} would be ${len} characters${also}, past its cap of ${this.cap(f)}. Nothing was held.`, FILE_FIX);
    }
    const total = (await this.projectChars(r)) + [...growth.values()].reduce((a, b) => a + b, 0);
    if (total > this.caps.project) throw capRefusal(`This bot's memory would be ${total} characters${also}, past its cap of ${this.caps.project}. Nothing was held.`, PROJECT_FIX);
  }

  /**
   * A lead's `remember` in project `r`, user scope in `person`'s memory: the entry appended, or put in place of the
   * one that contains `replaces`. `item` undefined when the file already says exactly that. `kept`: an admin's Keep of
   * a held change, which no cap refuses.
   */
  async remember(r: ProjectRef, person: PersonId | undefined, call: RememberCall, kept = false): Promise<{ target: Target; item?: RememberedItem; chars: number }> {
    const t = targetFor(call.scope, r, person, call.topic);
    await this.lock(t);
    const lines = linesOf(await this.read(t));
    const line = entryLine(call.text);
    if (lines.some((l) => l.trimEnd() === line)) return { target: t, chars: chars(joinLines(lines)) };
    let replaced: string | undefined;
    if (call.replaces !== undefined) {
      const i = oneEntry(t, lines, call.replaces);
      const old = (lines[i] as string).replace(/^(- )+/, "");
      if (old.length >= 1 && old.length <= FILE_CAP_MAX && !/[\r\n]/.test(old)) replaced = old;
      lines[i] = line;
    } else {
      // Entries go above the topic index, so MEMORY.md keeps its always-on part first.
      const i = lines.findIndex(isIndexLine);
      if (i >= 0 && t.topic === undefined) lines.splice(i, 0, line);
      else lines.push(line);
    }
    const text = joinLines(lines);
    // The index line is in the cap check of the topic write: both go, or neither.
    const index = t.topic !== undefined ? await this.indexWith(coreOf(t), t.topic, true) : undefined;
    if (index !== undefined && t.project && !kept) {
      const it = projectTarget(t.project);
      const room = Math.max(this.caps.project - ((await this.projectChars(t.project)) - chars(await this.read(t)) - chars(await this.read(it))), 0);
      if (chars(index) > this.cap(it) || chars(index) + chars(text) > room) throw capRefusal("This bot's memory is at its cap. Nothing was written.", PROJECT_FIX);
    }
    await this.put(t, text, kept);
    if (index !== undefined) await this.put(coreOf(t), index, kept);
    const item: RememberedItem = {
      scope: call.scope,
      ...(t.person === undefined ? {} : { person: t.person }),
      ...(call.topic === undefined ? {} : { topic: call.topic }),
      text: call.text,
      ...(replaced === undefined ? {} : { replaced }),
    };
    return { target: t, item, chars: chars(text) };
  }

  /**
   * A lead's `forget`: the one entry that contains `call.entry` goes. A topic left empty goes with its index line.
   * `kept`: an admin's Keep of a held removal, which no cap refuses.
   */
  async forget(r: ProjectRef, person: PersonId | undefined, call: ForgetCall, kept = false): Promise<{ target: Target; item: RememberedItem; chars: number }> {
    const t = targetFor(call.scope, r, person, call.topic);
    await this.lock(t);
    const lines = linesOf(await this.read(t));
    const i = oneEntry(t, lines, call.entry);
    const whole = (lines[i] as string).replace(/^(- )+/, "").trimEnd();
    if (whole.length < 1) throw invalid(`That line of ${nameOf(t)} is empty.`, "Quote words of an entry.");
    lines.splice(i, 1);
    const now = joinLines(lines);
    await this.putDroppingEmptyTopic(t, now, kept);
    const item: RememberedItem = {
      scope: call.scope,
      ...(t.person === undefined ? {} : { person: t.person }),
      ...(call.topic === undefined ? {} : { topic: call.topic }),
      text: whole,
      forgotten: true,
      ...(call.reason === undefined ? {} : { reason: call.reason }),
    };
    return { target: t, item, chars: chars(now) };
  }

  private async putDroppingEmptyTopic(t: Target, text: string, kept = false): Promise<void> {
    await this.put(t, text, kept);
    if (t.topic !== undefined && !text.trim()) {
      const index = await this.indexWith(coreOf(t), t.topic, false);
      if (index !== undefined) await this.put(coreOf(t), index, kept);
    }
  }

  /** Takes back what `item` wrote in project `r`: its entry goes, and the one it replaced comes back. */
  async undo(r: ProjectRef, item: RememberedItem): Promise<void> {
    if (item.forgotten === true) {
      await this.remember(r, item.person, { scope: item.scope, ...(item.topic === undefined ? {} : { topic: item.topic }), text: item.text });
      return;
    }
    const t = targetFor(item.scope, r, item.person, item.topic);
    await this.lock(t);
    const lines = linesOf(await this.read(t));
    const i = lines.findIndex((l) => l.trimEnd() === entryLine(item.text));
    if (i < 0) throw invalid(`${nameOf(t)} no longer has that entry; it was changed since.`, "Edit it in Settings > Memory.");
    if (item.replaced !== undefined) lines[i] = entryLine(item.replaced);
    else lines.splice(i, 1);
    await this.putDroppingEmptyTopic(t, joinLines(lines));
  }

  /** `person`'s files by name (`user.md`, `<topic>.md`), as they are now: what a tidy finds and leaves. */
  async snapshot(person: PersonId): Promise<Snapshot> {
    const out: Snapshot = {};
    for (const t of await this.personFiles(person)) {
      const text = await this.read(t);
      if (text !== "") out[t.topic === undefined ? USER_FILE : `${t.topic}.md`] = text;
    }
    return out;
  }

  /** Puts `person`'s files back as `snapshot` has them (`user.md`, `<topic>.md`), byte for byte, and no others. */
  async restore(person: PersonId, snapshot: Snapshot): Promise<void> {
    const core = userTarget(person);
    await this.lock(core);
    await noteOutsideWrite(this.tx, person);
    await this.tx`delete from memory_files where machine_id = '' and project_id = '' and person_id = ${person}`;
    for (const [name, text] of Object.entries(snapshot)) {
      if (text === "") continue;
      const topic = name === USER_FILE ? undefined : name.slice(0, -3);
      if (topic !== undefined && (!name.endsWith(".md") || !isTopic(topic))) continue;
      const [m, p, who, key] = keyOf(userTarget(person, topic));
      await this.tx`insert into memory_files (machine_id, project_id, person_id, name, text, updated_ms) values (${m}, ${p}, ${who}, ${key}, ${text}, ${this.clock.now()})`;
    }
    await wakeRefresh(this.tx);
  }

  /** A person's edit in the app: the whole file. Empty deletes it, and a topic's index line with it. */
  async set(t: Target, text: string): Promise<void> {
    await this.lock(t);
    await this.put(t, text);
    if (t.topic !== undefined) {
      const index = await this.indexWith(coreOf(t), t.topic, text.trim() !== "");
      if (index !== undefined) await this.put(coreOf(t), index);
    }
  }

  /** The file as the app shows it, with the notes of the entries `remember` wrote that are still in it. */
  async file(t: Target, chat: MemoryChat): Promise<MemoryFile> {
    const row = await this.row(t);
    const text = row?.text ?? "";
    const lines = linesOf(text).map((l) => l.trimEnd());
    return {
      scope: scopeOf(t),
      ...(t.topic === undefined ? {} : { topic: t.topic }),
      chars: chars(text),
      cap: this.cap(t),
      text,
      ...(row ? { updatedAt: isoMs(Number(row.updated_ms)) } : {}),
      notes: (await notes(this.tx, chat, t)).filter((n) => lines.includes(entryLine(n.text))),
    };
  }

  /** What a session of project `r` starts with: the memory of `you`, then the project's `MEMORY.md`. */
  async injected(r: ProjectRef, lead: boolean, you: You, canAskLead = true): Promise<Injection> {
    const target = youTarget(you);
    const user = target ? await this.read(target) : "";
    const project = await this.read(projectTarget(r));
    const { text, human, bot } = renderMemory(user, project, lead, canAskLead);
    if (!human || you.kind !== "person") return { text };
    return { text, personal: { personId: you.person, section: bot ? human : text, trailing: bot.length } };
  }
}

/** The remembered lines of the chats a file belongs to, filtered from already-fetched remembered messages. */
function notesFrom(messages: readonly ChatMessage[], t: Target): MemoryNote[] {
  const out: MemoryNote[] = [];
  const targetScope = scopeOf(t);
  for (const m of messages) {
    const items = [...(m.remembered ? [m.remembered] : []), ...(m.memoryRefreshed?.items ?? [])];
    for (const item of items) {
      if (item.undone === true || item.forgotten === true || item.scope !== targetScope || item.topic !== t.topic || item.person !== t.person) continue;
      if (out.length < 200) out.push({ text: item.text, at: m.createdAt, projectRef: m.projectRef, messageId: m.messageId });
    }
  }
  return out;
}

/** The remembered lines of the chats a file belongs to, and the nightly refresh's lines, newest first. */
async function notes(tx: Tx, chat: MemoryChat, t: Target): Promise<MemoryNote[]> {
  return notesFrom(await chat.rememberedMessages(tx, t.project, 400), t);
}

/** The team's people still on it, oldest first. */
export async function activePeople(tx: Tx): Promise<{ personId: PersonId; role: string }[]> {
  const rows = await tx<{ person_id: string; role: string }[]>`select person_id, role from people where removed_ms is null order by created_ms, person_id`;
  return rows.map((p) => ({ personId: p.person_id, role: p.role }));
}

/** The hub's `youOf`: a person still on the team, else the shared memory on a team with no people, else its one person. */
export async function youOf(tx: Tx, person: PersonId | undefined): Promise<You> {
  const people = await activePeople(tx);
  if (person !== undefined && people.some((p) => p.personId === person)) return { kind: "person", person };
  if (people.length === 0) return { kind: "shared" };
  if (people.length === 1) return { kind: "person", person: (people[0] as { personId: string }).personId };
  return { kind: "nobody" };
}

/**
 * Whose user memory a task reads: the order starter's when still active (never another person's if they were removed);
 * when no starter is recorded, the team's sole active person (or shared memory on a team with no people), else nobody.
 */
export async function youForTask(tx: Tx, startedBy: PersonId | undefined): Promise<You> {
  if (startedBy !== undefined) {
    const people = await activePeople(tx);
    return people.some((p) => p.personId === startedBy) ? { kind: "person", person: startedBy } : { kind: "nobody" };
  }
  return youOf(tx, undefined);
}

/**
 * The memory a lead's system prompt ends with (the hub's leads `Memory.injected(r, true, youForLead)`): the project's
 * MEMORY.md, and the user memory of the team's one person (the shared one on a team with none); none on a team of more.
 */
export async function leadMemory(tx: Tx, r: ProjectRef): Promise<Injection> {
  await deliverPendingInstructions(tx, Date.now());
  return (await Memory.reading(tx)).injected(r, true, await youOf(tx, undefined));
}

/**
 * The memory a task's system prompt ends with: the order starter's user memory (or the sole active person's when
 * unattributed, never another person's) and the bot's MEMORY.md.
 */
export async function taskMemory(tx: Tx, r: ProjectRef, startedBy: PersonId | undefined, canAskLead = true): Promise<Injection> {
  await deliverPendingInstructions(tx, Date.now());
  return (await Memory.reading(tx)).injected(r, false, await youForTask(tx, startedBy), canAskLead);
}

/** `memory.changed`, which tells the app to read the memory again. `project` undefined for `user.md`. */
export async function memoryChanged(tx: Tx, clock: Clock, project: ProjectRef | undefined, topic: string | undefined, by: string): Promise<void> {
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "memory.changed",
    ...(project ? {
      machineId: project.machineId,
      projectId: project.projectId,
      summary: `${topic === undefined ? INDEX_FILE : `${topic}.md`} of ${project.machineId}/${project.projectId} changed`,
      data: { scope: "project", projectRef: project, topic: topic ?? null, by },
    } : userMemoryChanged()),
  });
}

// ---- the tools (the hub's memory/tools.ts) ----

/** The caller's own memory: their person's; the shared user.md on a team with no people; nobody's for a key with none. */
export async function mine(tx: Tx, caller: Caller): Promise<You> {
  if (caller.person) return { kind: "person", person: caller.person.personId };
  return (await activePeople(tx)).length === 0 ? { kind: "shared" } : { kind: "nobody" };
}

async function knownProject(tx: Tx, caller: Caller, r: ProjectRef, role: "read" | "operate"): Promise<void> {
  requireRole(caller, role, r.machineId);
  if (!(await projectExists(tx, r))) throw unknownProject(r);
}

type PersonRow = { name: string; role: string; removed_ms: string | null };
const personOf = async (tx: Tx, p: PersonId) => (await tx<PersonRow[]>`select name, role, removed_ms from people where person_id = ${p}`)[0];

async function theirs(tx: Tx, p: PersonId): Promise<ToolError> {
  const name = (await personOf(tx, p))?.name || p;
  return new ToolError("forbidden", `${name}'s memory is theirs: only they read and edit it.`);
}

/** An owner's or admin's device with admin on every machine. */
async function administrator(tx: Tx, caller: Caller): Promise<boolean> {
  if (!caller.person || !isHuman(caller)) return false;
  const role = (await personOf(tx, caller.person.personId))?.role;
  return (role === "owner" || role === "admin") && allowsEverywhere(caller, "admin");
}

/** Another person's memory is edited by nobody: an owner or admin only deletes it once they are removed. */
async function removedPersons(tx: Tx, caller: Caller, p: PersonId, text: string): Promise<void> {
  const removed = (await personOf(tx, p))?.removed_ms != null;
  if (removed && !text.trim() && (await administrator(tx, caller))) return;
  const refusal = await theirs(tx, p);
  throw new ToolError(refusal.code, refusal.message, "Edit your own (memory_set without personId). An owner or admin may delete a removed person's memory, with empty text.");
}

/** Only its person undoes an entry of their own memory; one of the shared user.md is an admin's, once the team has people. */
async function mayUndo(tx: Tx, caller: Caller, item: RememberedItem): Promise<void> {
  if (item.scope === "project") return;
  const me = caller.person?.personId;
  if (item.person !== undefined) {
    if (item.person === me) return;
    throw await theirs(tx, item.person);
  }
  if ((await mine(tx, caller)).kind === "shared" || allowsEverywhere(caller, "admin")) return;
  throw new ToolError("forbidden", "That entry is in the shared memory, which only the workspace's owners and admins edit now.");
}

/** Every change a "Memory refreshed" line stands for; undefined for a line without a row. */
async function lineItems(tx: Tx, messageId: string): Promise<RememberedItem[] | undefined> {
  const [row] = await tx<{ items: string }[]>`select items from memory_refresh_lines where message_id = ${messageId}`;
  if (!row) return undefined;
  try {
    return JSON.parse(row.items) as RememberedItem[];
  } catch {
    return undefined;
  }
}

export async function putLineItems(tx: Tx, r: ProjectRef, messageId: string, items: RememberedItem[]): Promise<void> {
  await tx`insert into memory_refresh_lines (message_id, machine_id, project_id, items) values (${messageId}, ${r.machineId}, ${r.projectId}, ${JSON.stringify(items)})
    on conflict (team_id, message_id) do update set items = excluded.items`;
}

/** The files a tidy's line found and left (the hub's tidy_store `lineSnapshot`); undefined for another line. */
async function lineSnapshot(tx: Tx, messageId: string): Promise<{ person: PersonId; before: Snapshot; after: Snapshot } | undefined> {
  const [row] = await tx<{ snapshot: string | null }[]>`select snapshot from memory_refresh_lines where message_id = ${messageId}`;
  if (!row?.snapshot) return undefined;
  try {
    return JSON.parse(row.snapshot) as { person: PersonId; before: Snapshot; after: Snapshot };
  } catch {
    return undefined;
  }
}

// A legacy mixed refresh has two index spaces: the bot page, and just this person's items on Your memory.
// As on the hub, use a reversible message id beyond the range of row ids for the latter. It selects a view,
// never authority: both reads and Undo compute the view from the caller again.
const personalId = (id: string) => `m1${id.slice(1).padStart(19, "0")}`;
const personalSource = (id: string) => /^m1[0-9]{19}$/.test(id) ? `m${id.slice(2).replace(/^0+/, "")}` : undefined;

function visibleItem(item: RememberedItem, you: You, userOnly: boolean): boolean {
  if (item?.scope === "project") return !userOnly;
  if (item?.scope !== "user" || you.kind === "nobody") return false;
  return you.kind === "shared" ? item.person === undefined : item.person === you.person;
}

/** Activity's original id always represents just the bot items of a mixed refresh, even for the person who
 * owns the remaining items. Otherwise their Undo of item zero could undo a different entry than the one shown. */
function refreshPositions(items: RememberedItem[], you: You, userOnly: boolean): number[] {
  const bot = !userOnly && items.some((i) => i?.scope === "project");
  return items.flatMap((item, i) => (bot ? item?.scope === "project" : visibleItem(item, you, userOnly)) ? [i] : []);
}

/**
 * Undo on a "Memory refreshed" line: the change at `index`, or every change not yet undone, newest first. Each one
 * undone is marked, even when a later one can't be: that one says why. Undo all on a tidy's line whose person's files
 * are still as it left them puts back the files it found, byte for byte.
 */
async function undoRefreshed(
  call: Call,
  chat: MemoryChat,
  message: ChatMessage,
  refreshed: MemoryRefreshed,
  index: number | undefined,
  userOnly: boolean,
  // The line as its chat (or the Memory page, for a tidy's own line) shows it, marked.
  shown: (now: MemoryRefreshed) => Promise<unknown> = (now) => chat.setMemoryRefreshed(call.tx, call.clock, message, now),
): Promise<Undone> {
  const { tx, team, caller, clock } = call;
  const r = message.projectRef;
  const id = message.messageId;
  const items = (await lineItems(tx, id)) ?? refreshed.items.map((i) => ({ ...i }));
  const you = await mine(tx, caller);
  const positions = refreshPositions(items, you, userOnly);
  if (!positions.length && items.length) throw new ToolError("forbidden", "Only the owner can undo a personal memory change.");
  const snapshot = index === undefined && positions.length === items.length ? await lineSnapshot(tx, id) : undefined;
  if (snapshot && items.every((i) => i.undone !== true)) {
    const memory = await Memory.of(tx, team, clock);
    if (sameSnapshot(await memory.snapshot(snapshot.person), snapshot.after)) {
      if (caller.person?.personId !== snapshot.person) throw await theirs(tx, snapshot.person);
      await memory.restore(snapshot.person, snapshot.before);
      await memoryChanged(tx, clock, undefined, undefined, caller.name);
      const undone = items.map((i) => ({ ...i, undone: true }));
      await putLineItems(tx, r, id, undone);
      await shown(listed(undone));
      return { out: { ok: true } };
    }
  }
  let picked: number[];
  if (index !== undefined) {
    const original = positions[index];
    if (original === undefined) throw new ToolError("not_found", `That line has ${positions.length} changes, not a change ${index}.`);
    await mayUndo(tx, caller, items[original] as RememberedItem);
    picked = [original];
  } else picked = positions.reverse();
  const memory = await Memory.of(tx, team, clock);
  let failed: unknown;
  let done = 0;
  for (const i of picked) {
    const item = items[i] as RememberedItem;
    let allowed = true;
    try {
      await mayUndo(tx, caller, item);
    } catch {
      allowed = false;
    }
    // Undo all leaves another person's memory alone.
    if (item.undone === true || !allowed) continue;
    try {
      await tx`savepoint undo_one`;
      await memory.undo(r, item);
      await tx`release savepoint undo_one`;
    } catch (error) {
      await tx`rollback to savepoint undo_one`;
      failed = error;
      break;
    }
    await memoryChanged(tx, clock, item.scope === "project" ? r : undefined, item.topic, caller.name);
    items[i] = { ...item, undone: true };
    done += 1;
  }
  if (done > 0) {
    await putLineItems(tx, r, id, items);
    await shown(listed(items));
  }
  // The changes undone before it stay undone, as the hub keeps them: the refusal is the answer, once they commit.
  if (failed !== undefined) return { failed };
  return { out: { ok: true as const, ...(done === 0 ? { next: "Already undone." } : {}) } };
}

/** An undo's answer, or the refusal to answer once what it did commits. */
type Undone = { out: MemoryUndoOutput } | { failed: unknown };

type FileRow = { name: string; text: string; updated_ms: string };

function fileFromRow(caps: MemoryCaps, t: Target, row: FileRow | undefined, messages: readonly ChatMessage[]): MemoryFile {
  const text = row?.text ?? "";
  const lineSet = new Set(linesOf(text).map((l) => l.trimEnd()));
  const cap = t.topic !== undefined ? caps.topic : t.project ? caps.index : caps.user;
  return {
    scope: scopeOf(t),
    ...(t.topic === undefined ? {} : { topic: t.topic }),
    chars: chars(text),
    cap,
    text,
    ...(row ? { updatedAt: isoMs(Number(row.updated_ms)) } : {}),
    notes: notesFrom(messages, t).filter((n) => lineSet.has(entryLine(n.text))),
  };
}

function topicsFromRows(rows: readonly FileRow[], isProject: boolean): string[] {
  const prefix = isProject ? "" : USER_TOPIC_PREFIX;
  return rows
    .flatMap((row) => {
      if (!row.name.startsWith(prefix) || !row.name.endsWith(".md")) return [];
      const topic = row.name.slice(prefix.length, -3);
      return isTopic(topic) ? [topic] : [];
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function memoryGet({ tx, caller, service, clock }: Call, input: MemoryGetInput): Promise<MemoryGetOutput> {
  const r = input.projectRef;
  if (r) requireRole(caller, "read", r.machineId);
  await deliverPendingInstructions(tx, clock.now());
  const chat = memoryChat(service);
  const me = caller.person?.personId;
  // Load caps, caller scope, user files, remembered messages, and (when projectRef is given) bot files/authors/held in parallel.
  const [caps, you, userMsgList, preUserRows, lastPre, projExists, projRows, projAuthors, projHeld, projMsgList] = await together(
    memoryCaps(tx),
    mine(tx, caller),
    chat.rememberedMessages(tx, undefined, 400),
    me !== undefined
      ? tx<FileRow[]>`select name, text, updated_ms from memory_files where machine_id = '' and project_id = '' and person_id = ${me} order by name`
      : Promise.resolve<FileRow[] | undefined>(undefined),
    me !== undefined ? lastTidy(tx, me, chat.byId) : Promise.resolve<Awaited<ReturnType<typeof lastTidy>>>({}),
    r ? projectExists(tx, r) : Promise.resolve(true),
    r
      ? tx<FileRow[]>`select name, text, updated_ms from memory_files where machine_id = ${r.machineId} and project_id = ${r.projectId} and person_id = '' order by name`
      : Promise.resolve<FileRow[]>([]),
    r ? authorsAll(tx, r) : Promise.resolve(new Map()),
    r ? held(tx, r) : Promise.resolve([]),
    r ? chat.rememberedMessages(tx, r, 400) : Promise.resolve<ChatMessage[]>([]),
  );
  if (r && !projExists) throw unknownProject(r);
  const own = youTarget(you);
  const userRows =
    own === undefined
      ? []
      : preUserRows !== undefined && own.person === me
        ? preUserRows
        : await tx<FileRow[]>`select name, text, updated_ms from memory_files where machine_id = '' and project_id = '' and person_id = ${own.person ?? ""} order by name`;
  const userByName = new Map(userRows.map((row) => [row.name, row]));
  const user: MemoryFile = own
    ? fileFromRow(caps, own, userByName.get(keyOf(own)[3]), userMsgList)
    : { scope: "user", text: "", chars: 0, cap: caps.user, notes: [] };
  // Your own memory's topics, and the last tidy's line for the top of the Memory page.
  const userFiles: MemoryFile[] = [];
  if (own) {
    for (const topic of topicsFromRows(userRows, false)) {
      const t = userTarget(own.person, topic);
      userFiles.push(fileFromRow(caps, t, userByName.get(keyOf(t)[3]), userMsgList));
    }
  }
  const last: Awaited<ReturnType<typeof lastTidy>> = own?.person === undefined ? {} : own.person === me ? lastPre : await lastTidy(tx, own.person, chat.byId);
  const yours = { user, ...(userFiles.length > 0 ? { userFiles } : {}), ...(last.line ? { tidied: last.line } : {}), ...(last.run ? { tidyRun: last.run } : {}) };
  // Filter before applying the display cap, so the positions used by Undo match even for long refreshes.
  const full = await fullRefreshes(tx, r ? projMsgList : userMsgList);
  const toChange = (m: ChatMessage, userOnly: boolean): MemoryChange | undefined => {
    if (m.remembered !== undefined) {
      if (m.memoryRefreshed !== undefined || m.remembered.hold === "waiting" || m.remembered.hold === "dropped") return undefined;
      if (!visibleItem(m.remembered, you, userOnly)) return undefined;
      return { messageId: m.messageId, projectRef: m.projectRef, createdAt: m.createdAt, text: m.text, remembered: m.remembered };
    }
    if (m.memoryRefreshed !== undefined) {
      const all = full.get(m.messageId) ?? m.memoryRefreshed.items;
      const items = refreshPositions(all, you, userOnly).map((i) => all[i]!);
      if (items.length === 0) return undefined;
      // The summary is made from the items the caller sees.
      const whole = items.length === all.length && (m.memoryRefreshed.total ?? all.length) === all.length;
      return {
        messageId: userOnly && !whole ? personalId(m.messageId) : m.messageId,
        projectRef: m.projectRef,
        createdAt: m.createdAt,
        text: whole ? m.text : refreshedSummary(items),
        memoryRefreshed: whole ? m.memoryRefreshed : listed(items),
      };
    }
    return undefined;
  };
  if (!r) {
    const raw = userMsgList.slice(0, 100);
    const changes: MemoryChange[] = [];
    const seen = new Set<string>();
    for (const m of last.line ? [last.line, ...raw] : raw) {
      if (seen.has(m.messageId)) continue;
      seen.add(m.messageId);
      const c = toChange(m, true);
      if (c) changes.push(c);
      if (changes.length >= 40) break;
    }
    return { ...yours, changes, caps, next: "memory_get with projectRef adds that bot's MEMORY.md and topic files." };
  }
  const projByName = new Map(projRows.map((row) => [row.name, row]));
  const files: MemoryFile[] = [];
  let projectCharsTotal = 0;
  for (const topic of [undefined, ...topicsFromRows(projRows, true)]) {
    const t = projectTarget(r, topic);
    const file = fileFromRow(caps, t, projByName.get(keyOf(t)[3]), projMsgList);
    projectCharsTotal += file.chars;
    const taughtBy = authorsFrom(projAuthors.get(topic ?? ""), file.text);
    files.push(taughtBy.length > 0 ? { ...file, authors: taughtBy } : file);
  }
  const changes: MemoryChange[] = [];
  for (const m of projMsgList.slice(0, 60)) {
    const c = toChange(m, false);
    if (c) changes.push(c);
    if (changes.length >= 40) break;
  }
  return {
    ...yours,
    files,
    changes,
    ...(projHeld.length > 0 ? { held: projHeld } : {}),
    projectChars: projectCharsTotal,
    projectCap: caps.project,
    caps,
  };
}

/** A bot's file with who taught each of its lines that has a record (./memory_lines.ts). */
async function withAuthors(tx: Tx, r: ProjectRef, file: MemoryFile): Promise<MemoryFile> {
  const taughtBy = await authors(tx, r, file.topic, file.text);
  return taughtBy.length > 0 ? { ...file, authors: taughtBy } : file;
}

/** A person's edit of a bot's memory file (the hub's memory/tools.ts `taughtByEdit`): each line it adds is theirs. */
async function taughtByEdit(tx: Tx, clock: Clock, caller: Caller, memory: Memory, t: Target, edited: string): Promise<void> {
  // Every line but a blank or a topic's is an entry, written with "- " or without.
  const entries = (text: string) =>
    linesOf(text).flatMap((line) => {
      const l = line.trimEnd();
      return l.trim() === "" || isIndexLine(l) ? [] : [l.replace(/^(- )+/, "")];
    });
  const before = new Set(entries(await memory.read(t)));
  for (const entry of entries(edited)) {
    if (!before.has(entry)) await taught(tx, t.project as ProjectRef, t.topic, entry, caller.person?.personId, clock.now());
  }
}

export async function memorySet({ tx, team, caller, clock, service }: Call, input: MemorySetInput): Promise<MemorySetOutput> {
  requireHuman(caller, "memory_set");
  let project: ProjectRef | undefined;
  if (input.scope === "project" && input.projectRef) {
    await knownProject(tx, caller, input.projectRef, "operate");
    project = input.projectRef;
  }
  const me = caller.person?.personId;
  let you: You;
  if (input.personId !== undefined && input.personId !== me) {
    await removedPersons(tx, caller, input.personId, input.text);
    you = { kind: "person", person: input.personId };
  } else you = await mine(tx, caller);
  if (!project && input.topic === "user") throw invalid("user.md is the core of your memory; name the topic something else.");
  const core = youTarget(you);
  const t = project ? projectTarget(project, input.topic) : core && input.topic !== undefined ? userTarget(core.person, input.topic) : core;
  if (!t) {
    throw new ToolError("forbidden", "User memory is a person's own, and this key belongs to no person.", "Edit it from your own device (a human key from an invite or `fleetd pair`).");
  }
  const memory = await Memory.of(tx, team, clock);
  if (input.topic !== undefined && !isTopic(input.topic)) throw invalid("A topic is a lowercase slug, [a-z0-9][a-z0-9-]{0,47}, other than memory.");
  if (project) {
    await memory.lock(t);
    await taughtByEdit(tx, clock, caller, memory, t, input.text);
    await memory.set(t, input.text);
    await memoryChanged(tx, clock, project, input.topic, caller.name);
    return { file: await withAuthors(tx, project, await memory.file(t, memoryChat(service))) };
  }
  await memory.set(t, input.text);
  await memoryChanged(tx, clock, project, input.topic, caller.name);
  return { file: await memory.file(t, memoryChat(service)) };
}

/**
 * `memory_undo`, in a transaction of its own: undo all on a refreshed line keeps what it undid before a change it
 * can't, and answers that change's refusal, so the refusal is thrown after the commit.
 */
export async function memoryUndo(call: Omit<Call, "tx">, input: MemoryUndoInput): Promise<MemoryUndoOutput> {
  const undone = await call.service.db.transaction(call.team, (tx) => undoIn({ ...call, tx }, input));
  if ("failed" in undone) throw undone.failed;
  return undone.out;
}

async function undoIn(call: Call, input: MemoryUndoInput): Promise<Undone> {
  const { tx, team, caller, clock, service } = call;
  requireHuman(caller, "memory_undo");
  const chat = memoryChat(service);
  // A tidy's line only its person's Memory page shows: theirs to undo, whatever their grants on its machine.
  const page = await pageLine(tx, input.messageId);
  if (page) {
    if (caller.person?.personId !== page.person) throw await theirs(tx, page.person);
    const { line, person } = page;
    return undoRefreshed(call, chat, line, line.memoryRefreshed as MemoryRefreshed, input.item, false, (now) => setPageLine(tx, person, { ...line, memoryRefreshed: now }));
  }
  const r = input.projectRef;
  requireRole(caller, "operate", r.machineId);
  const notFound = () => new ToolError("not_found", `No remembered line ${input.messageId} in this chat.`);
  const source = personalSource(input.messageId);
  const message = await chat.byId(tx, source ?? input.messageId);
  if (!message || message.projectRef.machineId !== r.machineId || message.projectRef.projectId !== r.projectId) throw notFound();
  if (message.memoryRefreshed) return undoRefreshed(call, chat, message, message.memoryRefreshed, input.item, source !== undefined);
  if (source !== undefined) throw notFound();
  const item = message.remembered;
  if (!item) throw notFound();
  await mayUndo(tx, caller, item);
  if (item.undone === true) return { out: { ok: true, next: "Already undone." } };
  // A held line isn't in memory: its Undo only takes the ask back.
  if (item.hold === "waiting") {
    await chat.setRemembered(tx, clock, message, { ...item, hold: "dropped", undone: true });
    await retell(tx, clock, r);
    await memoryChanged(tx, clock, r, item.topic, caller.name);
    return { out: { ok: true } };
  }
  if (item.hold === "dropped") return { out: { ok: true, next: "It was never kept." } };
  await (await Memory.of(tx, team, clock)).undo(r, item);
  await memoryChanged(tx, clock, item.scope === "project" ? r : undefined, item.topic, caller.name);
  await chat.setRemembered(tx, clock, message, { ...item, undone: true });
  return { out: { ok: true } };
}

/**
 * `memory_hold_answer`: an owner's or admin's Keep or Don't keep on a bot memory line held for their OK (the hub's
 * memory/tools.ts). Keep writes it (in place of the entry it was to replace when that is still there, else added; a
 * held removal takes the entry out) and records who taught it; either way its chat line says who answered, and the
 * chat no longer waits on the admins for it.
 */
export async function memoryHoldAnswer({ tx, team, caller, clock, service }: Call, input: MemoryHoldAnswerInput): Promise<MemoryHoldAnswerOutput> {
  requireHuman(caller, "memory_hold_answer");
  const r = input.projectRef;
  await knownProject(tx, caller, r, "operate");
  if (!(await mayAdminBot(tx, caller, r.machineId))) {
    throw new ToolError("forbidden", "Only the workspace's owners and admins keep a held memory line.", `Ask one of them, or to make you an admin in ${settingsPath("People")}.`);
  }
  const chat = memoryChat(service);
  const message = await chat.byId(tx, input.messageId);
  const item = message?.remembered;
  if (!message || item?.scope !== "project" || message.projectRef.machineId !== r.machineId || message.projectRef.projectId !== r.projectId || item.hold === undefined) {
    throw new ToolError("not_found", "That memory line isn't waiting in this bot.");
  }
  if (item.hold !== "waiting") return { ok: true, next: item.hold === "kept" ? "Already kept." : "Already answered: not kept." };
  const name = (caller.person && (await personRef(tx, caller.person.personId))?.name) ?? caller.name;
  const topic = item.topic === undefined ? {} : { topic: item.topic };
  if (!input.keep) {
    await chat.setRemembered(tx, clock, message, { ...item, hold: "dropped" }, `Not kept by ${name}: ${item.text}`);
    await retell(tx, clock, r);
    // Memory is as it was, but its waiting list is shorter: an open Memory tab reads it again.
    await memoryChanged(tx, clock, r, item.topic, caller.name);
    return { ok: true };
  }
  const memory = await Memory.of(tx, team, clock);
  if (item.forgotten === true) {
    await memory.forget(r, undefined, { scope: "project", ...topic, entry: item.text }, true);
  } else {
    // The entry it was to replace may have gone since: then it is added.
    const still = item.replaced !== undefined && linesOf(await memory.read(projectTarget(r, item.topic))).some((l) => l.trimEnd() === entryLine(item.replaced as string));
    // An admin's decision: the cap guards agents' writes, so this one lands even past it.
    await memory.remember(r, undefined, { scope: "project", ...topic, text: item.text, ...(still ? { replaces: item.replaced } : {}) }, true);
    // A rewording held with nobody behind it (the nightly refresh's) stays the reworded line's person's.
    const kept = item.by === undefined && item.replaced !== undefined ? await whoTaught(tx, r, item.topic, item.replaced) : undefined;
    await taught(tx, r, item.topic, item.text, item.by?.personId ?? kept, clock.now());
  }
  await memoryChanged(tx, clock, r, item.topic, caller.name);
  const said = item.forgotten === true ? `Forgot, kept by ${name}: ${item.text}` : `Remembered, kept by ${name}: ${item.text}`;
  await chat.setRemembered(tx, clock, message, { ...item, hold: "kept" }, said);
  await retell(tx, clock, r);
  return { ok: true };
}
