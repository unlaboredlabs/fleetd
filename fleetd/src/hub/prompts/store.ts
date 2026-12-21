// Where prompt texts live and which one a message gets. Overrides are files
// under `<hub home>/prompts` (`<id>.md`, `projects/<key>/<id>.md`, `<key>` a hash of the project ref), each with a
// `base:` frontmatter naming the default it was edited from. Files are read on every resolve, so an edit reaches the
// next session at once. Every text a session was given is kept in `prompt_versions`, and `session_prompts` pins each
// session to its refs.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  PersonId,
  PromptDetail,
  PromptOverride,
  PromptScope,
  PromptSummary,
  PromptVersion,
  PromptWarning,
  ProjectRef,
  RetiredPromptOverride,
  SessionPrompt,
  SessionPromptRef,
  StalePrompt,
} from "../../shared/contracts.ts";
import type { Injection } from "../memory/index.ts";
import type { HubDb } from "../store/db.ts";
import { type Audience, ENTRIES, getEntry, perProject, placeholdersOf, type RegistryEntry, safetyRules } from "./entry.ts";
import { gitBlobSha, merge, refOf, rulePresent, sameWords, warnings } from "./render.ts";
import { RETIRED_BY_ID, RETIRED_ORDER, type Retired } from "./retired.ts";
import { defaultEntries, defaultOf, PromptSet, type Resolved } from "./set.ts";
import { ALWAYS_DISALLOWED } from "./disallowed.ts";

export { PromptSet, type Resolved } from "./set.ts";

export { ALWAYS_DISALLOWED } from "./disallowed.ts";

/** An override file's text, without its frontmatter, and the default it was edited from. */
export type Override = { text: string; base?: string };

const versionOf = (id: string, o: Override): PromptOverride => ({
  ref: refOf(id, o.text),
  text: o.text,
  ...(o.base === undefined ? {} : { base: o.base }),
});

export function parseFile(raw: string): Override {
  if (raw.startsWith("---\n")) {
    const rest = raw.slice(4);
    const end = rest.indexOf("\n---\n");
    if (end >= 0) {
      const front = rest.slice(0, end);
      if (front.split("\n").every((l) => l.includes(":"))) {
        const base = front
          .split("\n")
          .find((l) => l.startsWith("base:"))
          ?.slice(5)
          .trim();
        return { text: rest.slice(end + 5), ...(base ? { base } : {}) };
      }
    }
  }
  return { text: raw };
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path.replace(/\.md$/, ".md.tmp");
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** Removes the file; one already gone is fine. */
function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new PromptError("io", `cannot remove the override: ${(error as Error).message}`);
  }
}

export class PromptError extends Error {
  constructor(
    readonly kind: "invalid" | "not_found" | "io",
    message: string,
  ) {
    super(message);
  }
}

export type StaleOverride = { entry: RegistryEntry; project?: ProjectRef; base?: string };

const PROJECT_KEY_CACHE = new Map<string, string>();

/** A project's override directory: a hash of its ref, never the ids themselves. */
export function projectKey(p: ProjectRef): string {
  const raw = `${p.machineId}\0${p.projectId}`;
  let key = PROJECT_KEY_CACHE.get(raw);
  if (key === undefined) {
    key = new Bun.CryptoHasher("sha256").update(raw).digest("hex").slice(0, 16);
    if (PROJECT_KEY_CACHE.size >= 4096) PROJECT_KEY_CACHE.clear();
    PROJECT_KEY_CACHE.set(raw, key);
  }
  return key;
}

export function entryOr(id: string): RegistryEntry {
  const e = getEntry(id);
  if (!e) throw new PromptError("not_found", `There is no prompt ${id}.`);
  return e;
}

function readText(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** `.md` basenames present in `dir` right now (one syscall; live edits show up at once). */
function listMdIds(dir: string): Set<string> {
  const out = new Set<string>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name.endsWith(".md")) out.add(name.slice(0, -3));
  }
  return out;
}

/** Subdirectory names under `<prompts>/projects`. */
function listProjectDirs(dir: string): Set<string> {
  try {
    return new Set(readdirSync(join(dir, "projects")));
  } catch {
    return new Set();
  }
}

/** `<home>/prompts` beside the database; undefined for an in-memory one, which has the shipped prompts only. */
export const promptsDir = (db: HubDb) => (db.path ? join(dirname(db.path), "prompts") : undefined);

/** The prompts of one hub, over its database and `<home>/prompts`. */
export class Prompts {
  constructor(private readonly db: HubDb) {}

  private fileOf(id: string, project?: ProjectRef): string | undefined {
    const dir = promptsDir(this.db);
    if (dir === undefined) return undefined;
    const file = project === undefined ? join(dir, `${id}.md`) : join(dir, "projects", projectKey(project), `${id}.md`);
    return resolve(file).startsWith(resolve(dir)) ? file : undefined;
  }

  /** The override at exactly this level. */
  overrideOf(e: RegistryEntry, project?: ProjectRef): Override | undefined {
    if (project !== undefined && !perProject(e)) return undefined;
    const raw = readText(this.fileOf(e.id, project));
    return raw === undefined ? undefined : parseFile(raw);
  }

  private readOverridesInDir(levelDir: string, isProject: boolean, skip?: ReadonlySet<string>): Map<string, Override> {
    const out = new Map<string, Override>();
    for (const id of listMdIds(levelDir)) {
      if (skip?.has(id)) continue;
      const e = getEntry(id);
      if (!e || (isProject && !perProject(e))) continue;
      const raw = readText(join(levelDir, `${id}.md`));
      if (raw !== undefined) out.set(id, parseFile(raw));
    }
    return out;
  }

  /** The texts in effect now: the project's override, else the hub-wide one, else the shipped default. */
  current(project?: ProjectRef): PromptSet {
    const entries = new Map(defaultEntries());
    const dir = promptsDir(this.db);
    if (dir !== undefined) {
      let localIds: Set<string> | undefined;
      if (project !== undefined) {
        const projDir = join(dir, "projects", projectKey(project));
        const locals = this.readOverridesInDir(projDir, true);
        if (locals.size > 0) {
          localIds = new Set<string>();
          for (const [id, o] of locals) {
            localIds.add(id);
            entries.set(id, { ref: refOf(id, o.text), scope: "project", text: o.text });
          }
        }
      }
      for (const [id, o] of this.readOverridesInDir(dir, false, localIds)) {
        entries.set(id, { ref: refOf(id, o.text), scope: "global", text: o.text });
      }
    }
    return new PromptSet(entries);
  }

  /** The texts for a message to this thread: what its session pinned at its start, the current ones for the rest. */
  forThread(machineId: string, threadId: string): PromptSet {
    try {
      return this.pinned(machineId, threadId);
    } catch (error) {
      console.warn("prompts: pinned texts unreadable, using the current ones:", error);
      return this.current();
    }
  }

  private pinned(machineId: string, threadId: string): PromptSet {
    const row = this.db.conn
      .query<{ project_id: string | null; refs: string }, [string, string]>(
        "SELECT project_id, refs FROM session_prompts WHERE machine_id = ? AND thread_id = ?",
      )
      .get(machineId, threadId);
    const projectOf = (id: string | null | undefined) => (id ? { machineId, projectId: id } : undefined);
    if (!row) {
      const t = this.db.conn
        .query<{ project_id: string }, [string, string]>("SELECT project_id FROM threads WHERE machine_id = ? AND thread_id = ?")
        .get(machineId, threadId);
      return this.current(projectOf(t?.project_id));
    }
    const set = this.current(projectOf(row.project_id));
    const pinnedRefs = JSON.parse(row.refs) as SessionPromptRef[];
    if (pinnedRefs.length === 0) return set;
    const byRef = this.versions(pinnedRefs.map((r) => r.ref));
    for (const r of pinnedRefs) {
      const text = byRef.get(r.ref);
      if (text === undefined) continue;
      const e = getEntry(r.id);
      if (e) set.entries.set(e.id, { ref: r.ref, scope: r.scope, text });
    }
    return set;
  }

  /** The texts for a wake to the project's lead: its session's, or the current ones when it has none. */
  forLead(project: ProjectRef): PromptSet {
    const row = this.db.conn
      .query<{ thread_id: string; run_machine: string }, [string, string]>(
        "SELECT thread_id, coalesce(thread_machine, machine_id) AS run_machine FROM leads WHERE machine_id = ? AND project_id = ?",
      )
      .get(project.machineId, project.projectId);
    return row ? this.forThread(row.run_machine, row.thread_id) : this.current(project);
  }

  /** The texts for a message to a task's thread (`T<n>`). */
  forTask(project: ProjectRef, taskId: string): PromptSet {
    const n = Number.parseInt(taskId.slice(1), 10) || 0;
    const row = this.db.conn.query<{ thread_id: string | null }, [number]>("SELECT thread_id FROM tasks WHERE n = ?").get(n);
    return row?.thread_id ? this.forThread(project.machineId, row.thread_id) : this.current(project);
  }

  private version(ref: string): string | undefined {
    return this.db.conn.query<{ text: string }, [string]>("SELECT text FROM prompt_versions WHERE ref = ?").get(ref)?.text;
  }

  private versions(refs: string[]): Map<string, string> {
    const unique = [...new Set(refs)];
    const out = new Map<string, string>();
    if (unique.length === 0) return out;
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.db.conn
        .query<{ ref: string; text: string }, string[]>(`SELECT ref, text FROM prompt_versions WHERE ref IN (${placeholders})`)
        .all(...chunk);
      for (const r of rows) out.set(r.ref, r.text);
    }
    return out;
  }

  private keep(versions: [string, string][]): void {
    if (versions.length === 0) return;
    this.db.transaction((c) => {
      const insert = c.query("INSERT OR IGNORE INTO prompt_versions (ref, text) VALUES (?, ?)");
      for (const [r, text] of versions) insert.run(r, text);
    });
  }

  /**
   * Moves the overrides of each prompt a release renamed (`prompt_renames`, which its migration fills) to the new id,
   * hub-wide and per project, their `base:` with them: first the base, in place, then the file, each step atomic, so a
   * stop between the two is finished at the next start. An override already under the new id is the one in effect: the
   * old file stays beside it, untouched, and is named in the log. Returns the files moved.
   */
  moveRenamed(): string[] {
    const dir = promptsDir(this.db);
    if (dir === undefined) return [];
    const renames = this.db.all<{ old_id: string; new_id: string }>("SELECT old_id, new_id FROM prompt_renames ORDER BY old_id");
    if (renames.length === 0) return [];
    const projects = [...listProjectDirs(dir)].map((key) => join(dir, "projects", key));
    const moved: string[] = [];
    for (const level of [dir, ...projects]) {
      const files = listMdIds(level);
      if (files.size === 0) continue;
      for (const { old_id: old, new_id: now } of renames) {
        if (!files.has(old)) continue;
        const from = join(level, `${old}.md`);
        const raw = readText(from);
        if (raw === undefined) continue;
        const to = join(level, `${now}.md`);
        if (existsSync(to)) {
          console.warn(`prompts: ${from} stays as it is: ${to}, the override of its new name, is the one in effect`);
          continue;
        }
        try {
          const o = parseFile(raw);
          const base = o.base?.startsWith(`${old}@`) ? `${now}${o.base.slice(old.length)}` : o.base;
          if (base !== o.base) writeAtomic(from, `---\nbase: ${base}\n---\n${o.text}`);
          renameSync(from, to);
          moved.push(to);
        } catch (error) {
          console.warn(`prompts: ${from} was not moved to ${to}: ${(error as Error).message}`);
        }
      }
    }
    return moved;
  }

  /** Keeps every shipped text, so an override edited from an older release can still be compared with its base. */
  keepDefaults(): void {
    const defs = [...defaultEntries().values()];
    const refs = defs.map((d) => d.ref);
    const placeholders = refs.map(() => "?").join(",");
    const have = new Set(
      this.db.conn
        .query<{ ref: string }, string[]>(`SELECT ref FROM prompt_versions WHERE ref IN (${placeholders})`)
        .all(...refs)
        .map((r) => r.ref),
    );
    const missing: [string, string][] = [];
    for (const d of defs) if (!have.has(d.ref)) missing.push([d.ref, d.text]);
    if (missing.length > 0) this.keep(missing);
  }

  /** Separate the private section at launch, while its scope and exact position are known. */
  pin(set: PromptSet, audience: Audience, project: ProjectRef, threadId: string, at: string, text: string, system: string, memory: Injection): string {
    const refs = set.refs(audience);
    this.keep(refs.map(([r, t]) => [r.ref, t]));
    let view = "{}";
    if (memory.personal) {
      const { personId, text: section, trailing } = memory.personal;
      // Never search for headings or quoted words.
      const offset = system.length - trailing - section.length;
      if (offset < 0 || text.slice(offset, offset + section.length) !== section) throw new Error("Unexpected memory position in session prompt");
      view = JSON.stringify({ personId, section, offset });
      text = text.slice(0, offset) + text.slice(offset + section.length);
    }
    const sha = gitBlobSha(text);
    this.db.conn
      .query(
        "INSERT OR REPLACE INTO session_prompts (machine_id, thread_id, project_id, started_at, refs, text_sha, text, memory_view) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(project.machineId, threadId, project.projectId, at, JSON.stringify(refs.map(([r]) => r)), sha, text, view);
    return sha;
  }

  session(machineId: string, threadId: string, viewer?: PersonId): SessionPrompt | undefined {
    const row = this.db.all<{ project_id: string | null; started_at: string; refs: string; text_sha: string; text: string; memory_view: string | null }>(
      "SELECT project_id, started_at, refs, text_sha, text, memory_view FROM session_prompts WHERE machine_id = ? AND thread_id = ?",
      [machineId, threadId],
    )[0];
    if (!row) return undefined;
    // Older pins can contain personal memory in the system prompt or the recap. Neither has reliable boundaries.
    let text = row.memory_view === null ? "This older prompt may contain personal memory, so its text is hidden." : row.text;
    if (viewer && row.memory_view) {
      const { personId, section, offset } = JSON.parse(row.memory_view);
      if (personId === viewer) text = text.slice(0, offset) + section + text.slice(offset);
    }
    return {
      machineId,
      threadId,
      ...(row.project_id ? { projectRef: { machineId, projectId: row.project_id } } : {}),
      startedAt: row.started_at,
      text,
      textSha: text === row.text ? row.text_sha : gitBlobSha(text),
      refs: JSON.parse(row.refs),
      disallowedTools: ALWAYS_DISALLOWED,
    } as SessionPrompt;
  }

  /** Saves an override (`scope` global or project) and keeps its text. Returns its ref. */
  save(e: RegistryEntry, scope: PromptScope, project: ProjectRef | undefined, text: string, base?: string): string {
    const level = this.level(e, scope, project);
    if (!text.trim()) {
      throw new PromptError("invalid", "The text is empty; reset the prompt to go back to the shipped one.");
    }
    const file = this.fileOf(e.id, level);
    if (file === undefined) throw new PromptError("invalid", "This workspace keeps no prompt files (an in-memory database).");
    try {
      writeAtomic(file, `---\nbase: ${base ?? refOf(e.id, e.default)}\n---\n${text}`);
    } catch (error) {
      throw new PromptError("io", `cannot write the override: ${(error as Error).message}`);
    }
    const r = refOf(e.id, text);
    this.keep([[r, text]]);
    return r;
  }

  /** `prompt_set`: what the edit may break, then the edit saved anyway (warnings never block). */
  set(
    e: RegistryEntry,
    scope: PromptScope,
    project: ProjectRef | undefined,
    text: string,
    base?: string,
  ): { ref: string; warnings: PromptWarning[] } {
    const found = warnings(e, text);
    return { ref: this.save(e, scope, project, text, base), warnings: found };
  }

  /** Removes the override at this level; the next level down is in effect again. */
  reset(e: RegistryEntry, scope: PromptScope, project?: ProjectRef): void {
    const file = this.fileOf(e.id, this.level(e, scope, project));
    if (file !== undefined) removeFile(file);
  }

  private level(e: RegistryEntry, scope: PromptScope, project?: ProjectRef): ProjectRef | undefined {
    if (scope === "default") throw new PromptError("invalid", "The shipped text cannot change; save a global or project override.");
    if (scope === "global") return undefined;
    if (!perProject(e)) throw new PromptError("invalid", `${e.id} has one workspace-wide text; save it with scope global.`);
    if (project === undefined) throw new PromptError("invalid", "A bot override needs projectRef.");
    return project;
  }

  /** Whether an override edited from `base` is still up to date with the default shipped now. */
  private baseCurrentWith(e: RegistryEntry, base: string | undefined, baseTexts?: ReadonlyMap<string, string>): boolean {
    if (base === undefined) return false;
    if (base === defaultOf(e).ref) return true;
    const text = baseTexts !== undefined ? baseTexts.get(base) : this.version(base);
    return text !== undefined && sameWords(text, e.default);
  }

  private staleOf(e: RegistryEntry, scope: PromptScope, o: Override, yoursRef?: string): StalePrompt | undefined {
    const def = defaultOf(e);
    if (o.base === def.ref) return undefined;
    const baseText = o.base === undefined ? undefined : this.version(o.base);
    if (baseText !== undefined && sameWords(baseText, e.default)) return undefined;
    const base: PromptVersion | undefined = o.base !== undefined && baseText !== undefined ? { ref: o.base, text: baseText } : undefined;
    const { text: merged, conflicts } = merge(base?.text ?? "", e.default, o.text);
    return {
      scope,
      ...(base ? { base } : {}),
      current: { ref: def.ref, text: e.default },
      yours: { ref: yoursRef ?? refOf(e.id, o.text), text: o.text },
      merged,
      conflicts,
    };
  }

  list(project?: ProjectRef): PromptSummary[] {
    const dir = promptsDir(this.db);
    const locals = dir !== undefined && project !== undefined ? this.readOverridesInDir(join(dir, "projects", projectKey(project)), true) : undefined;
    const skip = locals && locals.size > 0 ? new Set(locals.keys()) : undefined;
    const globals = dir !== undefined ? this.readOverridesInDir(dir, false, skip) : undefined;

    const neededBases: string[] = [];
    const effective = new Map<string, [PromptScope, Override]>();
    if (globals || locals) {
      for (const e of ENTRIES) {
        const local = locals?.get(e.id);
        const found: [PromptScope, Override] | undefined = local
          ? ["project", local]
          : globals?.has(e.id)
            ? ["global", globals.get(e.id) as Override]
            : undefined;
        if (!found) continue;
        effective.set(e.id, found);
        const base = found[1].base;
        if (base !== undefined && base !== defaultOf(e).ref) neededBases.push(base);
      }
    }
    const baseTexts = neededBases.length > 0 ? this.versions(neededBases) : undefined;

    return ENTRIES.map((e) => {
      const def = defaultOf(e);
      const found = effective.get(e.id);
      return {
        id: e.id,
        title: e.title,
        kind: e.kind,
        group: e.group,
        sentWhen: e.sentWhen,
        scope: found?.[0] ?? "default",
        defaultRef: def.ref,
        ...(found ? { overrideRef: refOf(e.id, found[1].text) } : {}),
        stale: found !== undefined && !this.baseCurrentWith(e, found[1].base, baseTexts),
      };
    });
  }

  detail(e: RegistryEntry, project?: ProjectRef): PromptDetail {
    const def = defaultOf(e);
    const global = this.overrideOf(e);
    const local = project === undefined ? undefined : this.overrideOf(e, project);
    const globalVer = global ? versionOf(e.id, global) : undefined;
    const localVer = local ? versionOf(e.id, local) : undefined;
    const [scope, mine, mineRef]: [PromptScope, Override | undefined, string] = local
      ? ["project", local, (localVer as PromptOverride).ref]
      : global
        ? ["global", global, (globalVer as PromptOverride).ref]
        : ["default", undefined, def.ref];
    const effective = mine?.text ?? e.default;
    const stale = mine ? this.staleOf(e, scope, mine, mineRef) : undefined;
    const rulePresence = new Map<string, boolean>();
    const checkedRules = safetyRules(e).map((r) => {
      const present = rulePresent(r.needle, effective);
      rulePresence.set(r.id, present);
      return { ...r, present };
    });
    return {
      id: e.id,
      title: e.title,
      kind: e.kind,
      group: e.group,
      sentWhen: e.sentWhen,
      perProject: perProject(e),
      default: { ref: def.ref, text: e.default },
      ...(globalVer ? { global: globalVer } : {}),
      ...(localVer ? { project: localVer } : {}),
      scope,
      placeholders: placeholdersOf(e),
      safetyRules: checkedRules,
      warnings: mine ? warnings(e, effective, rulePresence) : [],
      effective: { ref: mineRef, text: effective },
      ...(stale ? { stale } : {}),
    } as PromptDetail;
  }

  /** Every override edited from an older default than the one shipped now. */
  stale(): StaleOverride[] {
    const dir = promptsDir(this.db);
    if (dir === undefined) return [];
    const candidates: { entry: RegistryEntry; project?: ProjectRef; base?: string }[] = [];
    const neededBases: string[] = [];

    const collect = (levelDir: string, project?: ProjectRef) => {
      const overrides = this.readOverridesInDir(levelDir, project !== undefined);
      if (overrides.size === 0) return;
      for (const e of ENTRIES) {
        const o = overrides.get(e.id);
        if (!o) continue;
        if (o.base === defaultOf(e).ref) continue;
        if (o.base !== undefined) neededBases.push(o.base);
        candidates.push({ entry: e, ...(project ? { project } : {}), ...(o.base === undefined ? {} : { base: o.base }) });
      }
    };

    collect(dir);
    const projectDirs = listProjectDirs(dir);
    if (projectDirs.size > 0) {
      for (const p of this.knownProjects()) {
        const key = projectKey(p);
        if (projectDirs.has(key)) collect(join(dir, "projects", key), p);
      }
    }
    if (candidates.length === 0) return [];
    const baseTexts = neededBases.length > 0 ? this.versions(neededBases) : undefined;
    return candidates.filter((c) => !this.baseCurrentWith(c.entry, c.base, baseTexts));
  }

  private knownProjects(): ProjectRef[] {
    const known = this.db.all<{ machine_id: string; project_id: string }>("SELECT machine_id, project_id FROM projects");
    return known.filter((k) => k.machine_id).map((k) => ({ machineId: k.machine_id, projectId: k.project_id }));
  }

  private orphansInDir(levelDir: string, project?: ProjectRef): RetiredPromptOverride[] {
    const ids = listMdIds(levelDir);
    if (ids.size === 0) return [];
    const matched: Retired[] = [];
    for (const id of ids) {
      const r = RETIRED_BY_ID.get(id);
      if (r) matched.push(r);
    }
    if (matched.length === 0) return [];
    matched.sort((a, b) => (RETIRED_ORDER.get(a.id) ?? 0) - (RETIRED_ORDER.get(b.id) ?? 0));
    const out: RetiredPromptOverride[] = [];
    for (const r of matched) {
      const raw = readText(join(levelDir, `${r.id}.md`));
      if (raw === undefined) continue;
      out.push({
        id: r.id,
        title: r.title,
        scope: project ? "project" : "global",
        ...(project ? { projectRef: project } : {}),
        text: parseFile(raw).text,
        ...(r.target === undefined ? {} : { suggestedTarget: r.target }),
        why: r.why,
      });
    }
    return out;
  }

  /** Edits to retired prompts: hub-wide ones, and `project`'s when given. */
  orphans(project?: ProjectRef): RetiredPromptOverride[] {
    const dir = promptsDir(this.db);
    if (dir === undefined) return [];
    const out = this.orphansInDir(dir);
    if (project !== undefined) {
      out.push(...this.orphansInDir(join(dir, "projects", projectKey(project)), project));
    }
    return out;
  }

  /** Every edit to a retired prompt the hub keeps, at any level. */
  allOrphans(): RetiredPromptOverride[] {
    const dir = promptsDir(this.db);
    if (dir === undefined) return [];
    const out = this.orphansInDir(dir);
    const projectDirs = listProjectDirs(dir);
    if (projectDirs.size > 0) {
      for (const p of this.knownProjects()) {
        const key = projectKey(p);
        if (projectDirs.has(key)) out.push(...this.orphansInDir(join(dir, "projects", key), p));
      }
    }
    return out;
  }

  /** Deletes an edit to a retired prompt. */
  resetRetired(r: Retired, scope: PromptScope, project?: ProjectRef): void {
    if (scope === "default") {
      throw new PromptError("invalid", "A retired prompt has no shipped text to reset; give scope global or project.");
    }
    if (scope === "project" && project === undefined) throw new PromptError("invalid", "A bot override needs projectRef.");
    const file = this.fileOf(r.id, scope === "project" ? project : undefined);
    if (file !== undefined) removeFile(file);
  }
}

export const prompts = (db: HubDb) => new Prompts(db);
