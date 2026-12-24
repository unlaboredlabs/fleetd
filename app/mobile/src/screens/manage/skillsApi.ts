// The hub calls behind a project's Skills screens, each as the desktop makes it: the list (skills_list), a skill and its
// versions (skill_get, an older version's text by `version`; its view adds its skills_list row), the person's edit
// (skill_set), a restore (skill_revert), Turn Off (skill_off) and Delete (skill_delete). Every write fires
// skills.changed, which the screens read again on.
import type { HubError, HubEvent, ProjectRef, SkillOrigin } from "../../desktop";
import type { Hub, Result } from "./api";
import type { Skill, SkillRead } from "./skillsModel";

// skill_revert and skill_off, and skill_get's `version`, aren't in the generated contracts yet (D261): called untyped.
type Untyped = (tool: string, input: unknown, timeoutMs?: number) => Promise<{ readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly error: HubError }>;
const untyped = (hub: Hub): Untyped => hub.call.bind(hub) as unknown as Untyped;

const ref = (p: ProjectRef): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });
const pkey = (p: ProjectRef): string => `${p.machineId}/${p.projectId}`;
const skey = (p: ProjectRef, origin: SkillOrigin, name: string, version?: number): string =>
  `${pkey(p)}\0${origin}\0${name}\0${version === undefined ? "cur" : String(version)}`;

const SKILLS_TTL_MS = 15_000;

interface CacheEntry<T> {
  readonly value: Result<T>;
  readonly at: number;
}

interface HubSkillsCache {
  readonly list: Map<string, CacheEntry<readonly Skill[]>>;
  readonly listPending: Map<string, Promise<Result<readonly Skill[]>>>;
  readonly unavailable: Map<string, string>;
  readonly skill: Map<string, CacheEntry<SkillRead>>;
  readonly skillPending: Map<string, Promise<Result<SkillRead>>>;
}

const cacheByHub = new WeakMap<Hub, HubSkillsCache>();
const cacheOf = (hub: Hub): HubSkillsCache => {
  let c = cacheByHub.get(hub);
  if (c === undefined) {
    c = { list: new Map(), listPending: new Map(), unavailable: new Map(), skill: new Map(), skillPending: new Map() };
    cacheByHub.set(hub, c);
  }
  return c;
};

/** Drops cached skill lists and reads for a project (after a mutation, skills.changed event, or manual refresh). */
export const invalidateSkills = (hub: Hub, p: ProjectRef): void => {
  const c = cacheByHub.get(hub);
  if (c === undefined) return;
  const k = pkey(p);
  c.list.delete(k);
  c.listPending.delete(k);
  const prefix = `${k}\0`;
  for (const key of c.skill.keys()) if (key.startsWith(prefix)) c.skill.delete(key);
  for (const key of c.skillPending.keys()) if (key.startsWith(prefix)) c.skillPending.delete(key);
};

export const peekSkills = (hub: Hub, p: ProjectRef): Result<readonly Skill[]> | undefined => {
  const hit = cacheByHub.get(hub)?.list.get(pkey(p));
  return hit !== undefined && Date.now() - hit.at < SKILLS_TTL_MS ? hit.value : undefined;
};

/** Why the repo's skills are missing or may be old (its computer is off, the last look failed), as the last list said. */
export const skillsUnavailable = (hub: Hub, p: ProjectRef): string | undefined => cacheByHub.get(hub)?.unavailable.get(pkey(p));

export const listSkills = (hub: Hub, p: ProjectRef): Promise<Result<readonly Skill[]>> => {
  const c = cacheOf(hub);
  const k = pkey(p);
  const hit = c.list.get(k);
  if (hit !== undefined && Date.now() - hit.at < SKILLS_TTL_MS) return Promise.resolve(hit.value);
  const inflight = c.listPending.get(k);
  if (inflight !== undefined) return inflight;
  const run = hub
    .call("skills_list", { projectRef: ref(p) })
    .then((r): Result<readonly Skill[]> => {
      const res: Result<readonly Skill[]> = r.ok ? { ok: true, value: r.output.skills as readonly Skill[] } : r;
      if (res.ok) c.list.set(k, { value: res, at: Date.now() });
      if (r.ok) {
        if (r.output.repoUnavailable) c.unavailable.set(k, r.output.repoUnavailable);
        else c.unavailable.delete(k);
      }
      return res;
    })
    .finally(() => {
      if (c.listPending.get(k) === run) c.listPending.delete(k);
    });
  c.listPending.set(k, run);
  return run;
};

export const peekSkill = (hub: Hub, p: ProjectRef, origin: SkillOrigin, name: string, version?: number): Result<SkillRead> | undefined => {
  const c = cacheByHub.get(hub);
  if (c === undefined) return undefined;
  const hit = c.skill.get(skey(p, origin, name, version));
  if (hit !== undefined && (version !== undefined || Date.now() - hit.at < SKILLS_TTL_MS)) return hit.value;
  // If requesting the current version explicitly by number, check the current entry too.
  if (version !== undefined) {
    const cur = c.skill.get(skey(p, origin, name));
    if (cur !== undefined && cur.value.ok && Date.now() - cur.at < SKILLS_TTL_MS && cur.value.value.versions[0]?.version === version) {
      return cur.value;
    }
  }
  return undefined;
};

/** A skill, its versions and the current text; with `version`, that version's text instead. */
export const readSkill = (hub: Hub, p: ProjectRef, origin: SkillOrigin, name: string, version?: number): Promise<Result<SkillRead>> => {
  const cached = peekSkill(hub, p, origin, name, version);
  if (cached !== undefined) return Promise.resolve(cached);
  const c = cacheOf(hub);
  const k = skey(p, origin, name, version);
  const inflight = c.skillPending.get(k);
  if (inflight !== undefined) return inflight;
  const run = untyped(hub)("skill_get", { origin, projectRef: ref(p), name, ...(version === undefined ? {} : { version }) })
    .then((r): Result<SkillRead> => {
      if (!r.ok) return r;
      const out = r.output as Partial<SkillRead> & Pick<SkillRead, "skill" | "text">;
      const res: Result<SkillRead> = { ok: true, value: { skill: out.skill, text: out.text, versions: out.versions ?? [] } };
      c.skill.set(k, { value: res, at: Date.now() });
      return res;
    })
    .finally(() => {
      if (c.skillPending.get(k) === run) c.skillPending.delete(k);
    });
  c.skillPending.set(k, run);
  return run;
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
  return data?.projectRef === undefined || (data.projectRef.machineId === p.machineId && data.projectRef.projectId === p.projectId);
};
