// The hub calls behind a project's Skills screens, each as the desktop makes it: the list (skills_list), a skill and its
// versions (skill_get, an older version's text by `version`; its view adds its skills_list row), the person's edit
// (skill_set), a restore (skill_revert), Turn Off (skill_off) and Delete (skill_delete). Every write fires
// skills.changed, which the screens read again on.
import type { HubError, HubEvent, ProjectRef, SkillOrigin } from "../../desktop";
import { keyOf } from "../../projectKey";
import type { Hub, Result } from "./api";
import { ProjectReads, ref, sameProject } from "./projectReads";
import type { Skill, SkillRead } from "./skillsModel";

// skill_revert and skill_off, and skill_get's `version`, aren't in the generated contracts yet (D261): called untyped.
type Untyped = (tool: string, input: unknown, timeoutMs?: number) => Promise<{ readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly error: HubError }>;
const untyped = (hub: Hub): Untyped => hub.call.bind(hub) as unknown as Untyped;

const lists = new ProjectReads<Result<readonly Skill[]>>();
const items = new ProjectReads<Result<SkillRead>>((r) => (r.ok ? r.value.versions[0]?.version : undefined));
/** Why a hub's project's repo skills are missing or old, by project. */
const unavailable = new WeakMap<Hub, Map<string, string>>();
const itemKey = (origin: SkillOrigin, name: string): string => `${origin}\0${name}`;

/** Drops cached skill lists and reads for a project (after a mutation, skills.changed event, or manual refresh). */
export const invalidateSkills = (hub: Hub, p: ProjectRef): void => {
  lists.drop(hub, p);
  items.drop(hub, p);
};

export const peekSkills = (hub: Hub, p: ProjectRef): Result<readonly Skill[]> | undefined => lists.peek(hub, p);

/** Why the repo's skills are missing or may be old (its computer is off, the last look failed), as the last list said. */
export const skillsUnavailable = (hub: Hub, p: ProjectRef): string | undefined => unavailable.get(hub)?.get(keyOf(p));

export const listSkills = (hub: Hub, p: ProjectRef): Promise<Result<readonly Skill[]>> =>
  lists.read(hub, p, async () => {
    const r = await hub.call("skills_list", { projectRef: ref(p) });
    if (!r.ok) return r;
    const why = unavailable.get(hub) ?? new Map<string, string>();
    unavailable.set(hub, why);
    if (r.output.repoUnavailable) why.set(keyOf(p), r.output.repoUnavailable);
    else why.delete(keyOf(p));
    return { ok: true, value: r.output.skills as readonly Skill[] };
  });

export const peekSkill = (hub: Hub, p: ProjectRef, origin: SkillOrigin, name: string, version?: number): Result<SkillRead> | undefined =>
  items.peek(hub, p, itemKey(origin, name), version);

/** A skill, its versions and the current text; with `version`, that version's text instead. */
export const readSkill = (hub: Hub, p: ProjectRef, origin: SkillOrigin, name: string, version?: number): Promise<Result<SkillRead>> => {
  const ask = async (): Promise<Result<SkillRead>> => {
    const r = await untyped(hub)("skill_get", { origin, projectRef: ref(p), name, ...(version === undefined ? {} : { version }) });
    if (!r.ok) return r;
    const out = r.output as Partial<SkillRead> & Pick<SkillRead, "skill" | "text">;
    return { ok: true, value: { skill: out.skill, text: out.text, versions: out.versions ?? [] } };
  };
  return items.read(hub, p, ask, { item: itemKey(origin, name), version });
};

const mergeSkillRow = (got: SkillRead, listed: readonly Skill[] | undefined): SkillRead => {
  const row = listed?.find((s) => s.origin === got.skill.origin && s.name === got.skill.name);
  const { off: _off, lastUsedAt: _used, shadowedBy: _shadowed, ...skill } = got.skill;
  const { off, lastUsedAt, shadowedBy } = row ?? {};
  const known = { ...(off === undefined ? {} : { off }), ...(lastUsedAt === undefined ? {} : { lastUsedAt }), ...(shadowedBy === undefined ? {} : { shadowedBy }) };
  return { ...got, skill: { ...skill, ...known } };
};

export const peekSkillView = (hub: Hub, p: ProjectRef, origin: SkillOrigin, name: string): Result<SkillRead> | undefined => {
  const got = peekSkill(hub, p, origin, name);
  if (got === undefined || !got.ok) return got;
  const listed = peekSkills(hub, p);
  return { ok: true, value: mergeSkillRow(got.value, listed?.ok === true ? listed.value : undefined) };
};

/**
 * A skill's view: skill_get's text and versions, with what only skills_list knows for the project: whether it is off there,
 * when it was last used, and whether another of its name wins.
 */
export const readSkillView = async (hub: Hub, p: ProjectRef, origin: SkillOrigin, name: string): Promise<Result<SkillRead>> => {
  const [got, listed] = await Promise.all([readSkill(hub, p, origin, name), listSkills(hub, p)]);
  if (!got.ok) return got;
  return { ok: true, value: mergeSkillRow(got.value, listed.ok ? listed.value : undefined) };
};

export interface SkillVersionPair {
  readonly after: SkillRead;
  /** The version before's text; undefined for the first, or one older than the hub keeps. */
  readonly before?: string;
}

export const peekSkillVersionPair = (hub: Hub, p: ProjectRef, origin: SkillOrigin, name: string, version: number): Result<SkillVersionPair> | undefined => {
  const after = peekSkill(hub, p, origin, name, version);
  if (after === undefined || !after.ok) return undefined;
  const prev = after.value.versions.find((v) => v.version < version);
  if (prev === undefined) return { ok: true, value: { after: after.value } };
  const before = peekSkill(hub, p, origin, name, prev.version);
  if (before === undefined || !before.ok) return undefined;
  return { ok: true, value: { after: after.value, before: before.value.text } };
};

/**
 * Reads a version and its predecessor in parallel whenever the version list is already cached from Skill/SkillHistory,
 * cutting the sequential 2-RTT waterfall to 1 RTT (or 0 when cached).
 */
export const readSkillVersionPair = async (
  hub: Hub,
  p: ProjectRef,
  origin: SkillOrigin,
  name: string,
  version: number,
): Promise<Result<SkillVersionPair>> => {
  const cur = peekSkill(hub, p, origin, name);
  const knownPrev = cur?.ok === true ? cur.value.versions.find((v) => v.version < version) : undefined;
  if (knownPrev !== undefined) {
    const [after, before] = await Promise.all([
      readSkill(hub, p, origin, name, version),
      readSkill(hub, p, origin, name, knownPrev.version),
    ]);
    if (!after.ok) return after;
    if (!before.ok) return before;
    return { ok: true, value: { after: after.value, before: before.value.text } };
  }
  const after = await readSkill(hub, p, origin, name, version);
  if (!after.ok) return after;
  const previous = after.value.versions.find((v) => v.version < version);
  if (previous === undefined) return { ok: true, value: { after: after.value } };
  const before = await readSkill(hub, p, origin, name, previous.version);
  return before.ok ? { ok: true, value: { after: after.value, before: before.value.text } } : before;
};

/** The person's edit of one of the project's own skills, a new version with their line on why when they gave one. */
export const saveSkill = async (hub: Hub, p: ProjectRef, name: string, text: string, why: string): Promise<Result<Skill>> => {
  const line = why.trim();
  const r = await untyped(hub)("skill_set", { scope: "project", projectRef: ref(p), name, text, ...(line === "" ? {} : { why: line }) });
  if (r.ok) invalidateSkills(hub, p);
  return r.ok ? { ok: true, value: (r.output as { skill: Skill }).skill } : r;
};

/** An older version's text back, as a new version. */
export const restoreSkill = async (hub: Hub, p: ProjectRef, name: string, version: number): Promise<Result<Skill>> => {
  const r = await untyped(hub)("skill_revert", { scope: "project", projectRef: ref(p), name, version });
  if (r.ok) invalidateSkills(hub, p);
  return r.ok ? { ok: true, value: (r.output as { skill: Skill }).skill } : r;
};

/** Off: the project's sessions don't get it from their next start; it stays, with its history. */
export const turnSkillOff = async (hub: Hub, p: ProjectRef, name: string, off: boolean): Promise<Result<null>> => {
  const r = await untyped(hub)("skill_off", { projectRef: ref(p), name, off });
  if (r.ok) invalidateSkills(hub, p);
  return r.ok ? { ok: true, value: null } : r;
};

export const deleteSkill = async (hub: Hub, p: ProjectRef, name: string): Promise<Result<null>> => {
  const r = await hub.call("skill_delete", { scope: "project", projectRef: ref(p), name });
  if (r.ok) invalidateSkills(hub, p);
  return r.ok ? { ok: true, value: null } : r;
};

/** A skills.changed that may change what the project's screens show: its own scope's, or a hub-wide one's. */
export const touchesSkills = (event: HubEvent, p: ProjectRef): boolean => {
  if (event.type !== "skills.changed") return false;
  const data = event.data as { scope?: string; projectRef?: ProjectRef } | undefined;
  if (data?.scope === "global") return true;
  return data?.projectRef === undefined || sameProject(data.projectRef, p);
};

/** What useProjectRead needs of the project's skills. */
export const skillsOf = { touches: touchesSkills, invalidate: invalidateSkills };
