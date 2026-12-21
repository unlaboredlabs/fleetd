// What the leads remember: plain markdown under `<hub home>/memory`, in no repo.
// `people/<person>.md` is one person's own memory's core ("You", user scope, D212) and `people/<person>/<topic>.md` its
// topics; a hub from before people keeps one shared `user.md` (topics in `user/`). `<machine>/<project>/MEMORY.md` and
// its topic files belong to one project and are never read for another. A core is the always-on part, then one
// `- [topic](topic.md)` line per topic. The hub is the only writer: a lead's `remember` or `forget` (`calls`; the nightly
// `refresh` and `tidy` make them too) or a person's edit in the app (`tools`). A project write that grows a file past a
// cap is refused, never truncated, except an admin's Keep of a change held for them, which is their call: the lead
// makes room at its next write. A person's own write is never refused for size: it lands, and asks for a tidy of their
// memory (tidy_store `askTidy`). Every write here is synchronous, so writes never interleave.
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  MemoryCaps,
  MemoryFile,
  MemoryNote,
  MemoryScope,
  PersonId,
  ProjectRef,
  RememberedItem,
} from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { HubDb } from "../store/db.ts";
import { isoMs } from "../store/time.ts";
import { redact } from "../../shared/redact.ts";
import { CAP_MIN, charCount, coreOf, DEFAULT_CAPS, FILE_CAP_MAX, type ForgetCall, INDEX_FILE, isTopic, linesOf, nameOf, PEOPLE_DIR, PROJECT_CAP_MAX, projectDirName, projectTarget, type RememberCall, scopeOf, SHARED_TOPICS_DIR, type Target, USER_FILE, userTarget, type You, youTarget } from "./target.ts";
import { notesForTarget } from "./changes_store.ts";
import type { Snapshot } from "./tidy_rules.ts";
import { askTidy, noteOutsideWrite } from "./tidy_store.ts";

/** The memory appended to a system prompt, with the exact personal section relative to its end. */
export type Injection = { text: string; personal?: { personId: PersonId; text: string; trailing: number } };

const MIGRATED_KEY = "user_migrated";

export { CAP_MIN, charCount, coreOf, DEFAULT_CAPS, FILE_CAP_MAX, type ForgetCall, INDEX_FILE, isTopic, linesOf, nameOf, PEOPLE_DIR, PROJECT_CAP_MAX, projectDirName, projectTarget, type RememberCall, scopeOf, type Target, USER_FILE, userTarget, type You, youTarget } from "./target.ts";

export const memoryDir = (hub: Hub) => (hub.config.home ? join(hub.config.home, "memory") : undefined);

/** The caps the hub keeps; each one not set has its default. */
export function memoryCaps(db: HubDb): MemoryCaps {
  const caps = { ...DEFAULT_CAPS };
  for (const { key, value } of db.all<{ key: string; value: number }>("SELECT key, value FROM memory_settings")) {
    const fileOk = value >= CAP_MIN && value <= FILE_CAP_MAX;
    if ((key === "user" || key === "index" || key === "topic") && fileOk) caps[key] = value;
    if (key === "project" && value >= CAP_MIN && value <= PROJECT_CAP_MAX) caps.project = value;
  }
  return caps;
}

const entryLine = (text: string) => `- ${text}`;
const indexLine = (topic: string) => `- [${topic}](${topic}.md)`;
/** A core's `- [topic](topic.md)` line, which lists a topic and is no entry. */
export const isIndexLine = (line: string) => line.startsWith("- [") && line.trimEnd().endsWith(".md)");
const chars = charCount;

const joinLines = (lines: string[]) => (lines.length === 0 ? "" : `${lines.join("\n")}\n`);

function writeAtomic(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = path.replace(/\.md$/, ".md.tmp");
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

const invalid = (message: string, fix?: string) => new ToolError("invalid", message, fix);

/** A write past a cap, refused: the lead is told how to make room, a person (an edit, an Undo) in their own words. */
const capRefusal = (message: string, fix: string) =>
  new ToolError("invalid", message, fix, undefined, "Merge entries that overlap, or delete ones that no longer hold, then try again.");
const ENTRY_ROOM = "Merge or replace: fold this into an entry it overlaps (remember with replaces), or drop one that no longer holds.";
const PROJECT_ROOM = "Merge or replace: fold topics together, or drop entries that no longer hold.";

function secretRefusal(text: string): void {
  if (redact(text) !== text) {
    throw invalid("That looks like a secret, and memory never holds one.", "Leave the value out; a secret goes through request_secret.");
  }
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

/** The memory of one hub, over `<home>/memory`. */
export class Memory {
  readonly caps: MemoryCaps;

  constructor(
    private readonly db: HubDb,
    private readonly dir: string | undefined,
    private readonly now: () => number = Date.now,
    /** The person whose tidy makes these writes, which aren't outside writes to its run. */
    private readonly tidying?: PersonId,
  ) {
    this.caps = memoryCaps(db);
  }

  static of(hub: Hub, tidying?: PersonId): Memory {
    return new Memory(hub.db, memoryDir(hub), () => hub.clock.now(), tidying);
  }

  /** The cap of file `t`: a core's (`user.md`, `MEMORY.md`) or a topic's. */
  cap(t: Target): number {
    if (t.topic !== undefined) return this.caps.topic;
    return t.project ? this.caps.index : this.caps.user;
  }

  /** Whether any file of `person`'s own memory is past its cap. */
  overCap(person: PersonId): boolean {
    const core = userTarget(person);
    return [core, ...this.topicsOf(core).map((topic) => userTarget(person, topic))].some((t) => chars(this.read(t)) > this.cap(t));
  }

  private root(): string {
    if (this.dir === undefined) throw new ToolError("failed", "This workspace has no home to keep memory in.");
    return this.dir;
  }

  projectDir(r: ProjectRef): string | undefined {
    return this.dir === undefined ? undefined : join(this.dir, r.machineId, projectDirName(r));
  }

  /** The folder of the topics of `core`'s file. */
  private topicDir(core: Target): string | undefined {
    if (this.dir === undefined) return undefined;
    if (core.project) return this.projectDir(core.project);
    return core.person === undefined ? join(this.dir, SHARED_TOPICS_DIR) : join(this.dir, PEOPLE_DIR, core.person);
  }

  path(t: Target): string | undefined {
    if (this.dir === undefined) return undefined;
    if (t.topic !== undefined) return join(this.topicDir(t) as string, nameOf(t));
    if (!t.project) return t.person === undefined ? join(this.dir, USER_FILE) : join(this.dir, PEOPLE_DIR, `${t.person}.md`);
    return join(this.projectDir(t.project) as string, INDEX_FILE);
  }

  /** The file's text; empty when there is none. */
  read(t: Target): string {
    const p = this.path(t);
    if (p === undefined) return "";
    try {
      return readFileSync(p, "utf8");
    } catch {
      return "";
    }
  }

  private updatedAt(t: Target): string | undefined {
    const p = this.path(t);
    if (p === undefined) return undefined;
    try {
      return isoMs(Math.floor(statSync(p).mtimeMs));
    } catch {
      return undefined;
    }
  }

  /** A project's topics, by name. */
  topics(r: ProjectRef): string[] {
    return this.topicsOf(projectTarget(r));
  }

  /** The topics of the memory whose core is `core`, by name: a project's, or a person's own. */
  topicsOf(core: Target): string[] {
    const dir = this.topicDir(core);
    if (dir === undefined) return [];
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    return names
      .flatMap((n) => (n.endsWith(".md") && isTopic(n.slice(0, -3)) ? [n.slice(0, -3)] : []))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** Every file of the project, MEMORY.md included, together. */
  projectChars(r: ProjectRef): number {
    return chars(this.read(projectTarget(r))) + this.topics(r).reduce((n, t) => n + chars(this.read(projectTarget(r, t))), 0);
  }

  /**
   * Writes `text` to `t`, or deletes the file when it is empty, after the secret and cap checks. A person's own file
   * past its cap is written, and asks for a tidy of their memory. A project write that grows a file, or the bot's
   * memory, past its cap is refused, unless it is an admin's Keep (`kept`); one that shrinks a file already past it
   * goes.
   */
  private put(t: Target, text: string, kept: boolean): void {
    this.root();
    secretRefusal(text);
    const [len, cap, was] = [chars(text), this.cap(t), chars(this.read(t))];
    if (personal(t) && t.person !== this.tidying) noteOutsideWrite(this.db, t.person as PersonId);
    if (len > cap && personal(t)) askTidy(this.db, t.person as PersonId, this.now());
    else if (len > cap && len > was && !kept) {
      throw capRefusal(`${nameOf(t)} would be ${len} characters, past its cap of ${cap}. Nothing was written.`, ENTRY_ROOM);
    }
    if (t.project && !kept) {
      const now = this.projectChars(t.project);
      const total = now - was + len;
      if (total > this.caps.project && total > now) {
        throw capRefusal(`This bot's memory would be ${total} characters, past its cap of ${this.caps.project}. Nothing was written.`, PROJECT_ROOM);
      }
    }
    const path = this.path(t) as string;
    if (!text.trim()) {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ToolError("failed", `cannot write the memory file: ${(error as Error).message}`);
      }
    } else {
      try {
        writeAtomic(path, text);
      } catch (error) {
        throw new ToolError("failed", `cannot write the memory file: ${(error as Error).message}`);
      }
    }
  }

  /** A core's index with the line for `topic` added (`present`) or dropped; undefined when it is already so. */
  private indexWith(core: Target, topic: string, present: boolean): string | undefined {
    const lines = linesOf(this.read(core));
    const link = `(${topic}.md)`;
    const has = lines.some((l) => isIndexLine(l) && l.includes(link));
    if (present && !has) lines.push(indexLine(topic));
    else if (!present && has) return joinLines(lines.filter((l) => !(isIndexLine(l) && l.includes(link))));
    else return undefined;
    return joinLines(lines);
  }

  /** The whole entry of `t` that contains `words`, refused unless exactly one does. */
  entryOf(t: Target, words: string): string {
    const lines = linesOf(this.read(t));
    return (lines[oneEntry(t, lines, words)] as string).replace(/^(- )+/, "").trimEnd();
  }

  /**
   * What a `remember` of `call` would do, without writing: whether the file already says exactly that, and the whole
   * entry `replaces` matches (refused unless it matches one). A line held for an admin is checked so, and written later.
   */
  wouldRemember(r: ProjectRef, person: PersonId | undefined, call: RememberCall): { already: boolean; replaced?: string } {
    secretRefusal(call.text);
    const t = targetFor(call.scope, r, person, call.topic);
    const lines = linesOf(this.read(t));
    if (lines.some((l) => l.trimEnd() === entryLine(call.text))) return { already: true };
    if (call.replaces === undefined) return { already: false };
    const old = (lines[oneEntry(t, lines, call.replaces)] as string).replace(/^(- )+/, "").trimEnd();
    return old.length >= 1 ? { already: false, replaced: old } : { already: false };
  }

  /**
   * Refuses a lead's change held for an admin (`item`) that, written with the changes already waiting in project `r`
   * (`waiting`), would grow a file it writes, or the bot's memory, past its cap: the lead makes room now, so an admin's
   * Keep never meets the cap. Lines waiting to be taken out free nothing, as an admin may not keep them.
   */
  roomForHeld(r: ProjectRef, item: RememberedItem, waiting: readonly RememberedItem[]): void {
    const growth = new Map<string | undefined, number>();
    const add = (topic: string | undefined, n: number) => growth.set(topic, (growth.get(topic) ?? 0) + n);
    const opened = new Set<string>();
    const grows = (i: RememberedItem): boolean => {
      if (i.forgotten === true) return false;
      const t = projectTarget(r, i.topic);
      const lines = linesOf(this.read(t)).map((l) => l.trimEnd());
      if (lines.includes(entryLine(i.text))) return false;
      const gone = i.replaced !== undefined && lines.includes(entryLine(i.replaced)) ? chars(entryLine(i.replaced)) + 1 : 0;
      const n = chars(entryLine(i.text)) + 1 - gone;
      add(i.topic, n);
      if (i.topic !== undefined && !opened.has(i.topic) && this.indexWith(coreOf(t), i.topic, true) !== undefined) {
        opened.add(i.topic);
        add(undefined, chars(indexLine(i.topic)) + 1);
      }
      return n > 0;
    };
    for (const w of waiting) grows(w);
    if (!grows(item)) return;
    const others = waiting.filter((w) => w.forgotten !== true).length;
    const counted = others === 0 ? "" : ` with the ${others === 1 ? "change" : `${others} changes`} already waiting for an admin`;
    for (const topic of new Set([item.topic, ...(item.topic !== undefined && opened.has(item.topic) ? [undefined] : [])])) {
      const t = projectTarget(r, topic);
      const len = chars(this.read(t)) + (growth.get(topic) ?? 0);
      if (len > this.cap(t)) throw capRefusal(`${nameOf(t)} would be ${len} characters${counted}, past its cap of ${this.cap(t)}. Nothing was held.`, ENTRY_ROOM);
    }
    const total = this.projectChars(r) + [...growth.values()].reduce((a, b) => a + b, 0);
    if (total > this.caps.project) {
      throw capRefusal(`This bot's memory would be ${total} characters${counted}, past its cap of ${this.caps.project}. Nothing was held.`, PROJECT_ROOM);
    }
  }

  /**
   * A lead's `remember` in project `r`, user scope in `person`'s memory: the entry appended, or put in place of the
   * one that contains `replaces`. `item` undefined when the file already says exactly that. `kept`: an admin's Keep,
   * which no cap refuses.
   */
  remember(r: ProjectRef, person: PersonId | undefined, call: RememberCall, kept = false): { target: Target; item?: RememberedItem; chars: number } {
    this.root();
    const t = targetFor(call.scope, r, person, call.topic);
    const lines = linesOf(this.read(t));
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
    const index = t.topic !== undefined ? this.indexWith(coreOf(t), t.topic, true) : undefined;
    if (index !== undefined && t.project && !kept) {
      const it = projectTarget(t.project);
      const room = Math.max(this.caps.project - (this.projectChars(t.project) - chars(this.read(t)) - chars(this.read(it))), 0);
      if (chars(index) > this.cap(it) || chars(index) + chars(text) > room) {
        throw capRefusal("This bot's memory is at its cap. Nothing was written.", PROJECT_ROOM);
      }
    }
    this.put(t, text, kept);
    if (index !== undefined) this.put(coreOf(t), index, kept);
    const item: RememberedItem = {
      scope: call.scope,
      ...(t.person === undefined ? {} : { person: t.person }),
      ...(call.topic === undefined ? {} : { topic: call.topic }),
      text: call.text,
      ...(replaced === undefined ? {} : { replaced }),
    };
    return { target: t, item, chars: chars(text) };
  }

  /** A lead's `forget`: the one entry that contains `call.entry` goes. A topic left empty goes with its index line. */
  forget(r: ProjectRef, person: PersonId | undefined, call: ForgetCall, kept = false): { target: Target; item: RememberedItem; chars: number } {
    this.root();
    const t = targetFor(call.scope, r, person, call.topic);
    const lines = linesOf(this.read(t));
    const i = oneEntry(t, lines, call.entry);
    const whole = (lines[i] as string).replace(/^(- )+/, "").trimEnd();
    if (whole.length < 1) throw invalid(`That line of ${nameOf(t)} is empty.`, "Quote words of an entry.");
    lines.splice(i, 1);
    const now = joinLines(lines);
    this.putDroppingEmptyTopic(t, now, kept);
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

  private putDroppingEmptyTopic(t: Target, text: string, kept: boolean): void {
    this.put(t, text, kept);
    if (t.topic !== undefined && !text.trim()) {
      const index = this.indexWith(coreOf(t), t.topic, false);
      if (index !== undefined) this.put(coreOf(t), index, kept);
    }
  }

  /** Takes back what `item` wrote in project `r`: its entry goes, and the one it replaced comes back. */
  undo(r: ProjectRef, item: RememberedItem): void {
    if (item.forgotten === true) {
      this.remember(r, item.person, { scope: item.scope, ...(item.topic === undefined ? {} : { topic: item.topic }), text: item.text });
      return;
    }
    const t = targetFor(item.scope, r, item.person, item.topic);
    const lines = linesOf(this.read(t));
    const i = lines.findIndex((l) => l.trimEnd() === entryLine(item.text));
    if (i < 0) throw invalid(`${nameOf(t)} no longer has that entry; it was changed since.`, "Edit it in Settings > Memory.");
    if (item.replaced !== undefined) lines[i] = entryLine(item.replaced);
    else lines.splice(i, 1);
    this.putDroppingEmptyTopic(t, joinLines(lines), false);
  }

  /** A person's edit in the app: the whole file. Empty deletes it, and a topic's index line with it. */
  set(t: Target, text: string): void {
    this.put(t, text, false);
    if (t.topic !== undefined) {
      const index = this.indexWith(coreOf(t), t.topic, text.trim() !== "");
      if (index !== undefined) this.put(coreOf(t), index, false);
    }
  }

  /**
   * Batched user-memory import: applies pre-validated entries in memory with the exact cap, replacement, and
   * deduplication rules of `remember(scope: "user")`, then writes atomically once.
   */
  importUserEntries(
    person: PersonId | undefined,
    entries: readonly { text: string; replaces?: string; norm: string; secret?: string }[],
    sameOf: (line: string) => string,
    maxAdded: number,
  ): {
    added: { text: string; replaced?: string }[];
    skipped: { text: string; why: "secret" | "duplicate" | "full" }[];
    chars: number;
    cap: number;
  } {
    this.root();
    const t = userTarget(person);
    const before = this.read(t);
    const lines = linesOf(before);
    const cap = this.cap(t);
    const isPersonal = personal(t);
    const existingNorm = new Set<string>(lines.map((l) => sameOf(l)));
    const exactLines = new Set<string>(lines.map((l) => l.trimEnd()));
    const existingHasSecret = redact(before) !== before;
    let curChars = chars(joinLines(lines));
    let dirty = false;
    let crossedCap = false;
    const added: { text: string; replaced?: string }[] = [];
    const skipped: { text: string; why: "secret" | "duplicate" | "full" }[] = [];

    for (const e of entries) {
      if (added.length >= maxAdded) break;
      if (e.secret !== undefined) {
        skipped.push({ text: e.secret, why: "secret" });
        continue;
      }
      if (existingNorm.has(e.norm)) {
        skipped.push({ text: e.text, why: "duplicate" });
        continue;
      }
      const line = entryLine(e.text);
      if (exactLines.has(line)) {
        skipped.push({ text: e.text, why: "duplicate" });
        continue;
      }
      if (existingHasSecret) {
        skipped.push({ text: e.text, why: "full" });
        continue;
      }
      let replaceIdx = -1;
      let replaced: string | undefined;
      if (e.replaces !== undefined) {
        let hit = -1;
        let count = 0;
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i]!;
          if (!isIndexLine(l) && l.includes(e.replaces)) {
            hit = i;
            if (++count > 1) break;
          }
        }
        if (count === 1) {
          replaceIdx = hit;
          const old = lines[hit]!.replace(/^(- )+/, "");
          if (old.length >= 1 && old.length <= FILE_CAP_MAX && !/[\r\n]/.test(old)) replaced = old;
        }
      }
      const prevLine = replaceIdx >= 0 ? lines[replaceIdx]! : undefined;
      let insertAt = -1;
      if (replaceIdx >= 0) {
        lines[replaceIdx] = line;
      } else {
        insertAt = lines.findIndex(isIndexLine);
        if (insertAt >= 0) lines.splice(insertAt, 0, line);
        else {
          insertAt = lines.length;
          lines.push(line);
        }
      }
      const nextChars = curChars + (prevLine !== undefined ? chars(line) - chars(prevLine) : chars(line) + 1);
      if (!isPersonal && nextChars > cap && nextChars > curChars) {
        if (replaceIdx >= 0) lines[replaceIdx] = prevLine!;
        else lines.splice(insertAt, 1);
        skipped.push({ text: e.text, why: "full" });
        continue;
      }
      if (isPersonal && nextChars > cap) crossedCap = true;
      curChars = nextChars;
      dirty = true;
      if (prevLine !== undefined) {
        exactLines.delete(prevLine.trimEnd());
        const prevNorm = sameOf(prevLine);
        if (!lines.some((l) => sameOf(l) === prevNorm)) existingNorm.delete(prevNorm);
      }
      exactLines.add(line);
      existingNorm.add(e.norm);
      added.push({ text: e.text, ...(replaced === undefined ? {} : { replaced }) });
    }

    if (dirty) {
      const finalText = joinLines(lines);
      secretRefusal(finalText);
      if (isPersonal && t.person !== this.tidying) noteOutsideWrite(this.db, t.person as PersonId);
      if (crossedCap && isPersonal) askTidy(this.db, t.person as PersonId, this.now());
      const path = this.path(t) as string;
      try {
        writeAtomic(path, finalText);
      } catch (error) {
        throw new ToolError("failed", `cannot write the memory file: ${(error as Error).message}`);
      }
      curChars = chars(finalText);
    }

    return { added, skipped, chars: curChars, cap };
  }

  /** The file as the app shows it, with the notes of the entries `remember` wrote that are still in it. */
  file(t: Target, preloadedNotes?: MemoryNote[]): MemoryFile {
    const text = this.read(t);
    const lineSet = new Set(linesOf(text).map((l) => l.trimEnd()));
    const updatedAt = this.updatedAt(t);
    return {
      scope: scopeOf(t),
      ...(t.topic === undefined ? {} : { topic: t.topic }),
      chars: chars(text),
      cap: this.cap(t),
      text,
      ...(updatedAt === undefined ? {} : { updatedAt }),
      notes: (preloadedNotes ?? notesForTarget(this.db, t)).filter((n) => lineSet.has(entryLine(n.text))),
    };
  }

  /** What a session of project `r` starts with: the memory of `you`, then the project's `MEMORY.md`. */
  injected(r: ProjectRef, lead: boolean, you: You): Injection {
    const target = youTarget(you);
    const user = target ? this.read(target) : "";
    const project = this.read(projectTarget(r));
    if (!user.trim() && !project.trim()) return { text: "" };
    let out = "## Memory\n";
    out += lead
      ? "What you remembered in earlier sessions, with `remember`. Open a topic with `memory_read` when its work comes up: scope user for one listed under how the human works."
      : "What fleetd remembers about the human and this bot. Follow it.";
    const human = user.trim() ? `\n\n### How the human works (user.md)\n${user.trimEnd()}` : "";
    const bot = project.trim() ? `\n\n### This bot (MEMORY.md)\n${project.trimEnd()}` : "";
    const text = out + human + bot;
    if (!human || you.kind !== "person") return { text };
    return { text, personal: { personId: you.person, text: bot ? human : text, trailing: bot.length } };
  }

  /** `person`'s own memory, every file by name: `user.md` (the core, when there is one) and each `<topic>.md`. */
  snapshot(person: PersonId): Snapshot {
    const core = userTarget(person);
    const out: Snapshot = {};
    for (const t of [core, ...this.topicsOf(core).map((topic) => userTarget(person, topic))]) {
      const text = this.read(t);
      if (text) out[nameOf(t)] = text;
    }
    return out;
  }

  /** Puts `person`'s own memory back to `files` exactly, as a snapshot took them: a file it lacks goes. */
  restore(person: PersonId, files: Snapshot): void {
    this.root();
    noteOutsideWrite(this.db, person);
    const names = new Set([...Object.keys(this.snapshot(person)), ...Object.keys(files)]);
    for (const name of names) {
      const t = name === USER_FILE ? userTarget(person) : userTarget(person, name.slice(0, -3));
      const path = this.path(t) as string;
      const text = files[name];
      try {
        if (text) writeAtomic(path, text);
        else unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ToolError("failed", `cannot write the memory file: ${(error as Error).message}`);
      }
    }
  }

  migrateRules(target: Target, rules: string): void {
    const entries = linesOf(rules).filter(line => line.trim()).map(line => {
      const entry = line.startsWith("- ") ? line : entryLine(line);
      return isIndexLine(entry) ? entryLine(`Rule: ${entry.slice(2)}`) : entry;
    });
    if (!entries.length) return;
    const path = this.path(target);
    if (!path) throw new Error("This hub has no memory directory");
    let text = "";
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const block = joinLines(entries);
    const existing = text && !text.endsWith("\n") ? `${text}\n` : text;
    if (`\n${existing}`.includes(`\n${block}`)) return;
    this.put(target, existing + block, true);
  }

  /** Copies the shared `user.md` to `owner`'s own memory, once per hub. */
  migrateShared(owner: PersonId): boolean {
    this.root();
    if (this.db.all<{ done: number }>("SELECT EXISTS (SELECT 1 FROM memory_settings WHERE key = ?1) AS done", [MIGRATED_KEY])[0]?.done) {
      return false;
    }
    const shared = this.read(userTarget());
    const mine = userTarget(owner);
    const copied = shared.trim() !== "" && this.read(mine).trim() === "";
    if (copied) writeAtomic(this.path(mine) as string, shared);
    this.db.conn.query("INSERT INTO memory_settings (key, value) VALUES (?1, 1) ON CONFLICT (key) DO NOTHING").run(MIGRATED_KEY);
    return copied;
  }
}

/** The hub's people still on it, oldest first (people/mod.rs `active`). */
export function activePeople(db: HubDb): { personId: PersonId; role: string }[] {
  return db
    .all<{ person_id: string; role: string }>("SELECT person_id, role FROM people WHERE removed_ms IS NULL ORDER BY created_ms, rowid")
    .map((p) => ({ personId: p.person_id, role: p.role }));
}

/** `person` (one still on the hub) when there is one; else the shared file, the only person, or nobody. */
export function youOf(db: HubDb, person: PersonId | undefined): You {
  const people = activePeople(db);
  if (person !== undefined && people.some((p) => p.personId === person)) return { kind: "person", person };
  if (people.length === 0) return { kind: "shared" };
  if (people.length === 1) return { kind: "person", person: (people[0] as { personId: string }).personId };
  return { kind: "nobody" };
}

/** A lead's, for its whole session: only on a one-person hub. */
export const youForLead = (db: HubDb) => youOf(db, undefined);

/** A task's, for `order`: that of whoever started the order. */
export function youForTask(db: HubDb, order: string): You {
  const n = Number.parseInt(order.slice(1), 10) || 0;
  const started = db.all<{ p: string | null }>("SELECT json_extract(data, '$.startedBy.personId') AS p FROM workstreams WHERE n = ?", [n])[0]?.p;
  const known = started && activePeople(db).some((p) => p.personId === started) ? started : undefined;
  return youOf(db, known);
}
