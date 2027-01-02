// Prompts (the hub's hub/prompts): which text a message gets, a team's edits to them, and what a
// session started with. The shipped texts, their rules and the words around them are the package's
// (hub/prompts/registry, entry, render, retired); the store is written again here, since the hub's is files. So are
// the tools' own replies (their `next` lines and refusals): the hub's sit inside handlers that read the Hub, which the
// package doesn't export.
//
// What the hub keeps elsewhere, and where it is here:
// - Overrides are files under `<hub home>/prompts`, read on every resolve. Here they are rows of
//   `prompt_overrides`, the team's own (hub-wide with an empty machine and project), read the same way.
// - At its start the hub keeps every shipped text and raises `prompt.default_changed` once per edit whose default
//   changed. Here that step runs once per team and release (`prompt_releases`, by a digest of the shipped texts):
//   for every team at an instance's first beat, and for a team that calls a prompt tool before that.
// - A project's override directory is a hash of its ref. Here the ref is the row's key.
import type {
  PersonId,
  PromptDetail,
  PromptGetInput,
  PromptGetOutput,
  PromptOverride,
  PromptScope,
  PromptSetInput,
  PromptSetOutput,
  PromptSummary,
  PromptVersion,
  PromptWarning,
  ProjectRef,
  RetiredPromptOverride,
  SessionPrompt,
  SessionPromptGetInput,
  SessionPromptGetOutput,
  SessionPromptRef,
  StalePrompt,
} from "fleetd/contracts";
import { type Audience, ENTRIES, getEntry, perProject, placeholdersOf, type RegistryEntry, safetyRules } from "fleetd/hub/prompts/entry";
import { gitBlobSha, merge, refOf, rulePresent, sameWords, warnings } from "fleetd/hub/prompts/render";
import { defaultOf, PromptSet, type Resolved } from "fleetd/hub/prompts/set";
import { RETIRED, type Retired, retired } from "fleetd/hub/prompts/retired";
import { isoMs } from "fleetd/hub/store/time";
import { ALWAYS_DISALLOWED } from "fleetd/hub/prompts/disallowed";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { allows, allowsEverywhere, append, type Call, type Caller, isHuman, perInstance, projectExists, requireRole, type Service, together, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { allBotsPath } from "../settings_path.ts";
import { type MemoryView, promptForViewer } from "./prompt_memory.ts";

/** An override's text and the default it was edited from. */
type Override = { text: string; base?: string };

/** A prompt's override at the project's level (`local`) or the hub-wide one, from `levels`. */
type At = (e: RegistryEntry, local: boolean) => Override | undefined;

/** The project's override, else the hub-wide one. */
function effective(at: At, e: RegistryEntry): [PromptScope, Override] | undefined {
  const local = at(e, true);
  if (local) return ["project", local];
  const global = at(e, false);
  return global ? ["global", global] : undefined;
}

const versionOf = (id: string, o: Override): PromptOverride => ({ ref: refOf(id, o.text), text: o.text, ...(o.base === undefined ? {} : { base: o.base }) });

/** The digest of this release's shipped texts: the step at start runs once per team for each. */
const DEFAULTS = new Bun.CryptoHasher("sha256").update(ENTRIES.map((e) => refOf(e.id, e.default)).join("\n")).digest("hex");

const levelOf = (project?: ProjectRef) => ({ machine: project?.machineId ?? "", project: project?.projectId ?? "" });

const INSTRUCTIONS_REMOVED = () =>
  new ToolError("not_found", "Instructions fields have been removed; rules now live in memory.", "Save rules in Settings › Memory (memory_set) or tell a bot's lead (remember).");

function entryOr(id: string): RegistryEntry {
  if (id === "instructions") throw INSTRUCTIONS_REMOVED();
  const e = getEntry(id);
  if (!e) throw new ToolError("not_found", `There is no prompt ${id}.`, "prompt_get without an id lists every prompt.");
  return e;
}

/** The prompts of one team, over its rows. */
export class Prompts {
  constructor(private readonly tx: Tx) {}

  /** All override rows hub-wide and (when given) at `project`'s level, in one read. */
  async loadOverrides(project?: ProjectRef): Promise<Map<string, Override>> {
    const { machine, project: p } = levelOf(project);
    const rows =
      project === undefined
        ? await this.tx<{ local: boolean; id: string; text: string; base: string | null }[]>`
            select false as local, id, text, base from prompt_overrides
            where machine_id = '' and project_id = ''`
        : await this.tx<{ local: boolean; id: string; text: string; base: string | null }[]>`
            select machine_id <> '' as local, id, text, base from prompt_overrides
            where (machine_id = '' and project_id = '') or (machine_id = ${machine} and project_id = ${p})`;
    return new Map(rows.map((r) => [`${r.local} ${r.id}`, { text: r.text, ...(r.base === null ? {} : { base: r.base }) }]));
  }

  private atFrom(found: Map<string, Override>, project?: ProjectRef): At {
    return (e, local) => (local && (project === undefined || !perProject(e)) ? undefined : found.get(`${local} ${e.id}`));
  }

  /**
   * Every override hub-wide and at `project`'s level, in one read: each lead message and agent start resolves every
   * prompt, and a read per prompt and level would be dozens of round trips to the database each time. A prompt with one
   * hub-wide text has no project override.
   */
  private async levels(project?: ProjectRef): Promise<At> {
    return this.atFrom(await this.loadOverrides(project), project);
  }

  /** The texts in effect now: the project's override, else the hub-wide one, else the shipped default. */
  async current(project?: ProjectRef): Promise<PromptSet> {
    const at = await this.levels(project);
    const entries = new Map<string, Resolved>();
    for (const e of ENTRIES) {
      const found = effective(at, e);
      entries.set(e.id, found ? { ref: refOf(e.id, found[1].text), scope: found[0], text: found[1].text } : defaultOf(e));
    }
    return new PromptSet(entries);
  }

  /** The texts for a message to this thread: what its session pinned at its start, the current ones for the rest. */
  async forThread(machineId: string, threadId: string): Promise<PromptSet> {
    const [row] = await this.tx<{ project_id: string | null; refs: string }[]>`
      select project_id, refs from session_prompts where machine_id = ${machineId} and thread_id = ${threadId}`;
    const projectOf = (id: string | null | undefined) => (id ? { machineId, projectId: id } : undefined);
    if (!row) {
      const [t] = await this.tx<{ project_id: string }[]>`select project_id from threads where machine_id = ${machineId} and thread_id = ${threadId}`;
      return await this.current(projectOf(t?.project_id));
    }
    const set = await this.current(projectOf(row.project_id));
    const refs = JSON.parse(row.refs) as SessionPromptRef[];
    const texts = await this.versions(refs.map((r) => r.ref));
    for (const r of refs) {
      const text = texts.get(r.ref);
      if (text === undefined) continue;
      const e = getEntry(r.id);
      if (e) set.entries.set(e.id, { ref: r.ref, scope: r.scope, text });
    }
    return set;
  }

  private async version(ref: string): Promise<string | undefined> {
    const [row] = await this.tx<{ text: string }[]>`select text from prompt_versions where ref = ${ref}`;
    return row?.text;
  }

  /** The texts of `refs` kept, in one read. No ref holds a comma (`refOf`: the prompt's id, then its digest). */
  private async versions(refs: string[]): Promise<Map<string, string>> {
    if (refs.length === 0) return new Map();
    const rows = await this.tx<{ ref: string; text: string }[]>`
      select ref, text from prompt_versions where ref = any (string_to_array(${refs.join(",")}, ','))`;
    return new Map(rows.map((r) => [r.ref, r.text]));
  }

  private async keep(versions: [string, string][]): Promise<void> {
    if (versions.length === 0) return;
    await this.tx`insert into prompt_versions ${this.tx(versions.map(([ref, text]) => ({ ref, text })))} on conflict do nothing`;
  }

  /** Keeps every shipped text, so an override edited from an older release can still be compared with its base. */
  keepDefaults(): Promise<void> {
    return this.keep(ENTRIES.map((e) => [refOf(e.id, e.default), e.default]));
  }

  /** Keep the shared prompt and its hash safe for old readers too. No template or rendered heading grants access. */
  async pin(set: PromptSet, audience: Audience, project: ProjectRef, threadId: string, at: string, text: string, personal?: MemoryView): Promise<string> {
    if (personal) {
      const { offset, section } = personal;
      if (offset < 0 || text.slice(offset, offset + section.length) !== section) throw new Error("Unexpected memory position in session prompt");
      text = text.slice(0, offset) + text.slice(offset + section.length);
    }
    const refs = set.refs(audience);
    await this.keep(refs.map(([r, t]) => [r.ref, t]));
    const sha = gitBlobSha(text);
    const pinned = JSON.stringify(refs.map(([r]) => r));
    await this.tx`
      insert into session_prompts (machine_id, thread_id, project_id, started_at, refs, text_sha, text, memory_view)
      values (${project.machineId}, ${threadId}, ${project.projectId}, ${at}, ${pinned}, ${sha}, ${text}, ${JSON.stringify(personal ?? {})})
      on conflict (team_id, machine_id, thread_id) do update set
        project_id = excluded.project_id, started_at = excluded.started_at, refs = excluded.refs, text_sha = excluded.text_sha, text = excluded.text, memory_view = excluded.memory_view`;
    return sha;
  }

  async session(machineId: string, threadId: string, viewer?: PersonId): Promise<SessionPrompt | undefined> {
    const [row] = await this.tx<{ project_id: string | null; started_at: string; refs: string; text_sha: string; text: string; memory_view: string | null }[]>`
      select project_id, started_at, refs, text_sha, text, memory_view from session_prompts where machine_id = ${machineId} and thread_id = ${threadId}`;
    if (!row) return undefined;
    const text = promptForViewer(row, viewer);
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

  /** Saves an override (`scope` global or project) and keeps its text, and the default it was edited from. */
  async save(e: RegistryEntry, scope: PromptScope, project: ProjectRef | undefined, text: string, base?: string): Promise<string> {
    const level = levelOf(this.level(e, scope, project));
    if (!text.trim()) throw new ToolError("invalid", "The text is empty; reset the prompt to go back to the shipped one.");
    const from = base ?? refOf(e.id, e.default);
    await this.tx`
      insert into prompt_overrides (machine_id, project_id, id, text, base) values (${level.machine}, ${level.project}, ${e.id}, ${text}, ${from})
      on conflict (team_id, machine_id, project_id, id) do update set text = excluded.text, base = excluded.base`;
    const r = refOf(e.id, text);
    await this.keep([
      [r, text],
      [refOf(e.id, e.default), e.default],
    ]);
    return r;
  }

  /** `prompt_set`: what the edit may break, then the edit saved anyway (warnings never block). */
  async set(e: RegistryEntry, scope: PromptScope, project: ProjectRef | undefined, text: string, base?: string): Promise<{ ref: string; warnings: PromptWarning[] }> {
    const found = warnings(e, text);
    return { ref: await this.save(e, scope, project, text, base), warnings: found };
  }

  /** Removes the override at this level; the next level down is in effect again. */
  async reset(e: RegistryEntry, scope: PromptScope, project?: ProjectRef): Promise<void> {
    const level = levelOf(this.level(e, scope, project));
    await this.tx`delete from prompt_overrides where machine_id = ${level.machine} and project_id = ${level.project} and id = ${e.id}`;
  }

  private level(e: RegistryEntry, scope: PromptScope, project?: ProjectRef): ProjectRef | undefined {
    if (scope === "default") throw new ToolError("invalid", "The shipped text cannot change; save a global or project override.");
    if (scope === "global") return undefined;
    if (!perProject(e)) throw new ToolError("invalid", `${e.id} has one workspace-wide text; save it with scope global.`);
    if (project === undefined) throw new ToolError("invalid", "A bot override needs projectRef.");
    return project;
  }

  /** Whether an override edited from `base` is still up to date with the default shipped now, given preloaded version texts. */
  private baseCurrentFrom(e: RegistryEntry, base: string | undefined, versions: Map<string, string>): boolean {
    if (base === undefined) return false;
    if (base === refOf(e.id, e.default)) return true;
    const text = versions.get(base);
    return text !== undefined && sameWords(text, e.default);
  }

  private async staleOf(e: RegistryEntry, scope: PromptScope, o: Override): Promise<StalePrompt | undefined> {
    if (o.base !== undefined && o.base === refOf(e.id, e.default)) return undefined;
    const baseText = o.base === undefined ? undefined : await this.version(o.base);
    if (baseText !== undefined && sameWords(baseText, e.default)) return undefined;
    const base: PromptVersion | undefined = o.base !== undefined && baseText !== undefined ? { ref: o.base, text: baseText } : undefined;
    const { text: merged, conflicts } = merge(base?.text ?? "", e.default, o.text);
    return {
      scope,
      ...(base ? { base } : {}),
      current: { ref: refOf(e.id, e.default), text: e.default },
      yours: { ref: refOf(e.id, o.text), text: o.text },
      merged,
      conflicts,
    };
  }

  async listFrom(found: Map<string, Override>, project?: ProjectRef): Promise<PromptSummary[]> {
    const at = this.atFrom(found, project);
    const resolved: [RegistryEntry, [PromptScope, Override] | undefined][] = [];
    const needBases = new Set<string>();
    for (const e of ENTRIES) {
      const hit = effective(at, e);
      resolved.push([e, hit]);
      const base = hit?.[1].base;
      if (base !== undefined && base !== refOf(e.id, e.default)) needBases.add(base);
    }
    const baseTexts = await this.versions([...needBases]);
    const out: PromptSummary[] = [];
    for (const [e, hit] of resolved) {
      out.push({
        id: e.id,
        title: e.title,
        kind: e.kind,
        group: e.group,
        sentWhen: e.sentWhen,
        scope: hit?.[0] ?? "default",
        defaultRef: refOf(e.id, e.default),
        ...(hit ? { overrideRef: refOf(e.id, hit[1].text) } : {}),
        stale: hit !== undefined && !this.baseCurrentFrom(e, hit[1].base, baseTexts),
      });
    }
    return out;
  }

  async loadSingleOverrides(id: string, project?: ProjectRef): Promise<{ global?: Override; local?: Override }> {
    const rows =
      project === undefined
        ? await this.tx<{ local: boolean; text: string; base: string | null }[]>`
            select false as local, text, base from prompt_overrides
            where machine_id = '' and project_id = '' and id = ${id}`
        : await this.tx<{ local: boolean; text: string; base: string | null }[]>`
            select machine_id <> '' as local, text, base from prompt_overrides
            where id = ${id} and ((machine_id = '' and project_id = '') or (machine_id = ${project.machineId} and project_id = ${project.projectId}))`;
    let global: Override | undefined;
    let local: Override | undefined;
    for (const row of rows) {
      const o: Override = { text: row.text, ...(row.base === null ? {} : { base: row.base }) };
      if (row.local) local = o;
      else global = o;
    }
    return { global, local };
  }

  async detailFrom(e: RegistryEntry, project: ProjectRef | undefined, loaded: { global?: Override; local?: Override }): Promise<PromptDetail> {
    const global = loaded.global;
    const local = project !== undefined && perProject(e) ? loaded.local : undefined;
    const [scope, mine]: [PromptScope, Override | undefined] = local ? ["project", local] : global ? ["global", global] : ["default", undefined];
    const effective = mine?.text ?? e.default;
    const stale = mine ? await this.staleOf(e, scope, mine) : undefined;
    return {
      id: e.id,
      title: e.title,
      kind: e.kind,
      group: e.group,
      sentWhen: e.sentWhen,
      perProject: perProject(e),
      default: { ref: refOf(e.id, e.default), text: e.default },
      ...(global ? { global: versionOf(e.id, global) } : {}),
      ...(local ? { project: versionOf(e.id, local) } : {}),
      scope,
      placeholders: placeholdersOf(e),
      safetyRules: safetyRules(e).map((r) => ({ ...r, present: rulePresent(r.needle, effective) })),
      warnings: mine ? warnings(e, effective) : [],
      effective: { ref: refOf(e.id, effective), text: effective },
      ...(stale ? { stale } : {}),
    } as PromptDetail;
  }

  async detail(e: RegistryEntry, project?: ProjectRef): Promise<PromptDetail> {
    const loaded = await this.loadSingleOverrides(e.id, perProject(e) ? project : undefined);
    return await this.detailFrom(e, project, loaded);
  }

  /** Every override edited from an older default than the one shipped now: hub-wide, then each project's. */
  async stale(): Promise<{ entry: RegistryEntry; project?: ProjectRef; base?: string }[]> {
    const rows = await this.tx<{ machine_id: string; project_id: string; id: string; text: string; base: string | null }[]>`
      select machine_id, project_id, id, text, base from prompt_overrides order by machine_id, project_id`;
    const byLevel = new Map<string, { project?: ProjectRef; entries: Map<string, Override> }>();
    const needBases = new Set<string>();
    for (const row of rows) {
      const key = `${row.machine_id}\0${row.project_id}`;
      let level = byLevel.get(key);
      if (!level) {
        level = { project: row.machine_id === "" ? undefined : { machineId: row.machine_id, projectId: row.project_id }, entries: new Map() };
        byLevel.set(key, level);
      }
      const o: Override = { text: row.text, ...(row.base === null ? {} : { base: row.base }) };
      level.entries.set(row.id, o);
      const e = getEntry(row.id);
      if (e && o.base !== undefined && o.base !== refOf(e.id, e.default)) needBases.add(o.base);
    }
    const baseTexts = await this.versions([...needBases]);
    const out: { entry: RegistryEntry; project?: ProjectRef; base?: string }[] = [];
    for (const { project, entries } of byLevel.values()) {
      for (const e of ENTRIES) {
        if (project !== undefined && !perProject(e)) continue;
        const o = entries.get(e.id);
        if (o && !this.baseCurrentFrom(e, o.base, baseTexts)) {
          out.push({ entry: e, ...(project ? { project } : {}), ...(o.base === undefined ? {} : { base: o.base }) });
        }
      }
    }
    return out;
  }

  orphansFrom(found: Map<string, Override>, project?: ProjectRef): RetiredPromptOverride[] {
    const out: RetiredPromptOverride[] = [];
    for (const level of project === undefined ? [undefined] : [undefined, project]) {
      const local = level !== undefined;
      for (const r of RETIRED) {
        const o = found.get(`${local} ${r.id}`);
        if (o === undefined) continue;
        out.push({
          id: r.id,
          title: r.title,
          scope: level ? "project" : "global",
          ...(level ? { projectRef: level } : {}),
          text: o.text,
          ...(r.target === undefined ? {} : { suggestedTarget: r.target }),
          why: r.why,
        });
      }
    }
    return out;
  }

  /** Deletes an edit to a retired prompt. */
  async resetRetired(r: Retired, scope: PromptScope, project?: ProjectRef): Promise<void> {
    if (scope === "default") throw new ToolError("invalid", "A retired prompt has no shipped text to reset; give scope global or project.");
    if (scope === "project" && project === undefined) throw new ToolError("invalid", "A bot override needs projectRef.");
    const level = levelOf(scope === "project" ? project : undefined);
    await this.tx`delete from prompt_overrides where machine_id = ${level.machine} and project_id = ${level.project} and id = ${r.id}`;
  }
}

export const prompts = (tx: Tx) => new Prompts(tx);

/**
 * The hub's step at start, for one team and this release, once: keeps the shipped texts and raises one
 * `prompt.default_changed` per override whose default changed since it was edited (once per new default). The
 * override stays in effect. Two instances at it at once: the second waits on the first's row, then finds it.
 */
export async function promptsStart(tx: Tx, clock: Clock): Promise<void> {
  const [done] = await tx`select 1 from prompt_releases where defaults = ${DEFAULTS}`;
  if (done) return;
  const fresh = await tx`insert into prompt_releases (defaults) values (${DEFAULTS}) on conflict do nothing returning defaults`;
  if (fresh.length === 0) return;
  await forEveryBot(tx, "a changed default is told to every bot that has its own wording", () => tellChanged(tx, clock));
}

async function tellChanged(tx: Tx, clock: Clock): Promise<void> {
  const p = prompts(tx);
  await p.keepDefaults();
  const at = isoMs(clock.now());
  for (const stale of await p.stale()) {
    const e = stale.entry;
    const current = refOf(e.id, e.default);
    const project = stale.project ? `${stale.project.machineId}/${stale.project.projectId}` : undefined;
    const [seen] = await tx`
      select 1 from events where type = 'prompt.default_changed' and data -> 'data' ->> 'id' = ${e.id}
        and data -> 'data' ->> 'current' = ${current} and coalesce(data -> 'data' ->> 'project', '') = ${project ?? ""}`;
    if (seen) continue;
    await append(tx, clock, {
      at,
      type: "prompt.default_changed",
      ...(stale.project ? { machineId: stale.project.machineId, projectId: stale.project.projectId } : {}),
      summary: `fleetd changed the default of ${e.id}, which you edited${project ? ` for ${project}` : ""}; yours stays in effect until you review it`,
      data: { id: e.id, scope: project ? "project" : "global", projectRef: stale.project ?? null, project: project ?? null, base: stale.base ?? null, current },
      attention: "loud",
    });
  }
}

/** Whether this instance has run the step for every team yet, and the run under way. */
const started = perInstance((): { done: boolean; running?: Promise<void> } => ({ done: false }));

/**
 * At an instance's first beat: the step for every team, off the beat, so a release that reaches many teams never
 * holds up the instance's own row. One that fails is tried again at a later beat.
 */
export function promptsBeat(service: Service): void {
  const state = started(service);
  if (state.done || state.running) return;
  state.running = (async () => {
    const teams = await service.db.sql<{ team_id: string }[]>`select team_id from teams`;
    let failed = false;
    for (const { team_id } of teams) {
      await service.db.transaction(team_id, (tx) => promptsStart(tx, service.clock)).catch((error) => {
        failed = true;
        console.error(`prompts: the step at start failed for a team: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    state.done = !failed;
  })()
    .catch((error) => console.error(`prompts: the step at start failed: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => (state.running = undefined));
}

/** The step at start this instance has under way, if any: a stopping instance and the tests wait for it. */
export const promptsSettled = (service: Service): Promise<void> => started(service).running ?? Promise.resolve();

/** A retired id gets told where its words went, instead of a bare "no such prompt". */
function entryOrRetired(id: string): RegistryEntry {
  if (id === "instructions") throw INSTRUCTIONS_REMOVED();
  const e = getEntry(id);
  if (e) return e;
  const r = retired(id);
  if (!r) throw new ToolError("not_found", `There is no prompt ${id}.`, "prompt_get without an id lists every prompt.");
  throw new ToolError(
    "not_found",
    `fleetd retired ${id}: ${r.why}.`,
    r.target === undefined
      ? `prompt_get without an id shows any edit you made to ${id} under orphans.`
      : `Edit ${r.target} instead; prompt_get without an id shows any edit you made to ${id} under orphans.`,
  );
}

async function readableProject(tx: Tx, caller: Caller, r: ProjectRef | undefined): Promise<void> {
  if (!r) return;
  requireRole(caller, "read", r.machineId);
  if (!(await projectExists(tx, r))) throw new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, "project_get without a projectId lists them.");
}

/**
 * A project's prompt: admin on its machine, or a person's device that may operate there. A hub-wide prompt reaches
 * every teammate's agents, so only admin on every machine changes it.
 */
function mayEdit(caller: Caller, scope: PromptScope, r: ProjectRef | undefined): void {
  if (scope === "project" && r) {
    if (allows(caller, "admin", r.machineId) || (isHuman(caller) && allows(caller, "operate", r.machineId))) return;
    throw new ToolError("forbidden", "Prompts steer every agent they reach; this key may not change them there.", "Use the desktop app, or a key from fleetd workspace key create --role admin.");
  }
  if (allowsEverywhere(caller, "admin")) return;
  throw new ToolError(
    "forbidden",
    "Workspace-wide prompts reach every teammate's agents: only the workspace's owners and admins change them.",
    `Ask an owner or admin (${allBotsPath()}), or edit this bot's own text instead.`,
  );
}

/** `prompt.changed`: an override was saved (`data.ref`, `data.warnings`) or reset. The text stays out of the event. */
export async function changed(tx: Tx, clock: Clock, id: string, scope: PromptScope, project: ProjectRef | undefined, data: Record<string, unknown>): Promise<void> {
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "prompt.changed",
    ...(project ? { machineId: project.machineId, projectId: project.projectId } : {}),
    summary: project ? `Prompt ${id} changed for ${project.machineId}/${project.projectId}` : `Prompt ${id} changed workspace-wide`,
    data: { ...data, id, scope, ...(project ? { projectRef: project } : {}) },
  });
}

const notReset = (ref: string): PromptSetOutput => ({ ref, warnings: [], next: "Not reset: dryRun." });

/** `prompt_set` with `reset: true`: back to the next level, or a retired prompt's edit deleted. */
async function reset({ tx, caller, clock }: Call, input: PromptSetInput): Promise<PromptSetOutput> {
  const r = input.projectRef;
  const old = retired(input.id);
  if (old) {
    mayEdit(caller, input.scope, r);
    await readableProject(tx, caller, r);
    // A retired prompt sends nothing: what is in effect is no text at all.
    const none = refOf(old.id, "");
    if (input.dryRun === true) return notReset(none);
    await prompts(tx).resetRetired(old, input.scope, r);
    await changed(tx, clock, old.id, input.scope, r, { retired: true });
    return { ref: none, warnings: [], next: `Your edit to ${old.id} is deleted; fleetd retired that prompt.` };
  }
  const e = entryOr(input.id);
  mayEdit(caller, input.scope, r);
  await readableProject(tx, caller, r);
  if (input.dryRun === true) {
    const d = await prompts(tx).detail(e, r);
    const next = input.scope === "project" ? d.global?.ref : d.project?.ref;
    return notReset(next ?? d.default.ref);
  }
  await prompts(tx).reset(e, input.scope, r);
  await changed(tx, clock, e.id, input.scope, r, {});
  return { ref: (await prompts(tx).detail(e, r)).effective.ref, warnings: [], next: "Reset: the next level's text is in effect." };
}

export async function promptGet({ tx, caller, clock }: Call, input: PromptGetInput): Promise<PromptGetOutput> {
  const r = input.projectRef;
  if (r) requireRole(caller, "read", r.machineId);
  const p = prompts(tx);
  const checkStart = tx`select 1 from prompt_releases where defaults = ${DEFAULTS}`;
  if (input.id === undefined) {
    const [exists, startedRows, found] = await together(r ? projectExists(tx, r) : Promise.resolve(true), checkStart, p.loadOverrides(r));
    if (!exists && r) throw new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, "project_get without a projectId lists them.");
    if (startedRows.length === 0) await promptsStart(tx, clock);
    const orphans = p.orphansFrom(found, r);
    return {
      prompts: await p.listFrom(found, r),
      orphans,
      next:
        orphans.length === 0
          ? "prompt_get with an id shows one prompt's texts, placeholders and safety rules."
          : "orphans are your edits to prompts fleetd retired: copy what you need into suggestedTarget, then delete the old one with prompt_set (reset true).",
    };
  }
  const [exists, startedRows, loaded] = await together(r ? projectExists(tx, r) : Promise.resolve(true), checkStart, p.loadSingleOverrides(input.id, r));
  if (!exists && r) throw new ToolError("not_found", `No bot ${r.projectId} on ${r.machineId}.`, "project_get without a projectId lists them.");
  const entry = entryOrRetired(input.id);
  if (startedRows.length === 0) await promptsStart(tx, clock);
  const prompt = await p.detailFrom(entry, r, loaded);
  return {
    prompt,
    ...(prompt.stale
      ? { next: `fleetd changed this prompt's default; yours is still in effect. Save the merged text (or yours) with base ${prompt.stale.current.ref}, or reset it with reset true.` }
      : {}),
  };
}

export async function promptSet(call: Call, input: PromptSetInput): Promise<PromptSetOutput> {
  const { tx, caller, clock } = call;
  await promptsStart(tx, clock);
  // A forgotten text must never wipe a person's edit: only an explicit reset deletes one.
  const resetting = input.reset === true;
  if (input.text === undefined && resetting) return await reset(call, input);
  if (input.text !== undefined && resetting) throw new ToolError("invalid", "Give text to save or reset: true to go back, not both.");
  if (input.text === undefined) throw new ToolError("invalid", "No text to save. Give text, or reset: true to go back to the next level.");
  const text = input.text;
  const e = entryOrRetired(input.id);
  const r = input.projectRef;
  mayEdit(caller, input.scope, r);
  await readableProject(tx, caller, r);
  if (input.dryRun === true) return { ref: refOf(e.id, text), warnings: warnings(e, text), next: "Not saved: dryRun." };
  const saved = await prompts(tx).set(e, input.scope, r, text, input.base);
  await changed(tx, clock, e.id, input.scope, r, { ref: saved.ref, warnings: saved.warnings.map((w) => w.code) });
  return {
    ref: saved.ref,
    warnings: saved.warnings,
    next: "New sessions get it now; a running lead gets it at its next fresh lead_start, a task at its next attempt.",
  };
}

export async function sessionPromptGet({ tx, caller }: Call, input: SessionPromptGetInput): Promise<SessionPromptGetOutput> {
  requireRole(caller, "read", input.machineId);
  const session = await prompts(tx).session(input.machineId, input.threadId, isHuman(caller) ? caller.person?.personId : undefined);
  if (!session) {
    throw new ToolError(
      "not_found",
      `fleetd kept no first message for thread ${input.threadId} on ${input.machineId}: it did not start it, or started it before prompts were kept.`,
      "thread_tail shows the thread's messages.",
    );
  }
  return { session, next: "thread_tail shows its later messages." };
}
