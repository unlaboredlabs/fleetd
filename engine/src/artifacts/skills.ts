// The skills the hub keeps (its hub/skills): skills_list, skill_get, skill_set, skill_delete,
// skill_install, skill_update, skill_revert and skill_off, with the hub's rules and words. Writes are a person's, each
// a new version of theirs; the repo's skills are read from the project's machine and never written here. What a
// lead's `skill_save` and `skill_install` and a launch need is exported for the areas that serve those
// (`setSkill`, `installFrom`, `skillBundles`, `skillRan`).
//
// What the hub leans on that an instance doesn't have:
// - Skill folders under its home. Here a skill is a row of `skills` (its SKILL.md, where it came from, the list of its
//   other files), and its other files one object of the team, `skills/<sha256>` (the bundle).
// - Writes that never interleave, being synchronous in one process. Here every write to a scope first takes that
//   scope's lock for its transaction (`pg_advisory_xact_lock`), so a version number, the scope's cap and a name
//   created twice are each decided one write at a time, whichever instances take them.
// - git on the hub machine. Here a source is fetched as GitHub's tarball of one commit (./skill_source.ts), outside
//   any transaction; its bundles are written to the store with none open too, and the rows in a short one after
//   (./objects.ts, `putThen`), which takes the bundles back when it refuses.
// - The project's machine over the link, for the repo's own skills (`RepoSkills`, ./repo_skills.ts). skills_list and
//   skill_get read the rows in a short transaction and ask the machine with none open.
import type {
  ProjectRef,
  SkillDeleteInput,
  SkillDeleteOutput,
  SkillGetInput,
  SkillGetOutput,
  SkillInstall,
  SkillInstallInput,
  SkillInstallOutput,
  SkillOffInput,
  SkillOffOutput,
  SkillOrigin,
  SkillRevertInput,
  SkillRevertOutput,
  SkillScope,
  SkillSetInput,
  SkillSetOutput,
  SkillSummary,
  SkillUpdateInput,
  SkillUpdateOutput,
  SkillVersion,
  SkillsListInput,
  SkillsListOutput,
  ThreadRef,
} from "fleetd/contracts";
import { redact } from "fleetd/hub/memory/redact";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import type { RepoSkill, SkillBundle, SkillFile } from "fleetd/shared/sessions";
import { allowsEverywhere, append, type Call, type Caller, isHuman, perInstance, projectExists, requireHuman, requireRole, type Service, together, type Tx, unknownProject } from "../area.ts";
import { checkSkillMd, descriptionOf, isSkillName, SCOPE_CAP, SKILL_BYTES_CAP, SKILL_FILE, SKILL_FILES_CAP, SKILL_VERSIONS_KEPT, WHY_CAP } from "fleetd/hub/skills/frontmatter";
import { cmp, type Kept as HubKept, markShadowed, originOf, summary } from "fleetd/hub/skills/kept";
import { botOf } from "../projects/tool_options_follow.ts";
import { objects, type Objects, type Put, putThen } from "./objects.ts";
import { fetchSource, find, type Found, isLocal, parse, record, repoNameOf, type Source, sourceOf } from "./skill_source.ts";
import { forEveryBot } from "../hidden.ts";
import { botSettingsPath } from "../settings_path.ts";

/** What a session's own list puts before a skill's name. */
const SESSION_PREFIX = "fleetd:";
/** What one launch carries, all skills together. */
const LAUNCH_BYTES_CAP = 4 * 1024 * 1024;

export { markShadowed, originOf, summary };

/** Who writes a version, and why. */
export type Who = { author: "person" | "agent"; by: string; why?: string; atMs: number };
export const personWho = (by: string, why: string | undefined, atMs: number): Who => ({ author: "person", by, ...(why === undefined ? {} : { why }), atMs });
export const agentWho = (by: string, why: string, atMs: number): Who => ({ author: "agent", by, why, atMs });

/** One skill the team keeps: the hub's, and the object its other files are in. */
export type Kept = HubKept & { bundleSha?: string };

/** A skill folder to put in place: its name, its files (folder-relative path, bytes) and where it came from. */
export type Folder = [name: string, files: [path: string, bytes: Uint8Array][], install: SkillInstall];

const invalid = (message: string, fix?: string) => new ToolError("invalid", message, fix);
const clip = (s: string, cap: number) => [...s.split(/\s+/u).filter(Boolean).join(" ")].slice(0, cap).join("");
const notFound = (name: string) => new ToolError("not_found", `No skill called ${name} here.`, "skills_list lists them.");

/** A scope's key in the tables: a project's machine and id, or two empty strings for the global scope. */
const keyOf = (scope: SkillScope, r?: ProjectRef): [string, string] => (scope === "project" && r ? [r.machineId, r.projectId] : ["", ""]);

/** Holds the scope's lock to the end of the transaction: its writes go one at a time. */
async function lockScope(tx: Tx, team: string, scope: SkillScope, r: ProjectRef | undefined): Promise<void> {
  const [m, p] = keyOf(scope, r);
  await tx`select pg_advisory_xact_lock(hashtextextended(${`skills ${team} ${m}/${p}`}, 0))`;
}

function secretRefusal(text: string): void {
  if (redact(text) !== text) {
    throw invalid("That looks like a secret, and a skill never holds one.", "Leave the value out: a skill names the secret, and the agent asks for it with request_secret.");
  }
}

// ---- versions (the hub's skills/versions.ts) ----

type VersionRow = { version: string; author: string; by_name: string; why: string | null; at_ms: string };

const versionOf = (r: VersionRow): SkillVersion => ({
  version: Number(r.version),
  author: r.author === "agent" ? "agent" : "person",
  by: r.by_name || "someone",
  at: isoMs(Number(r.at_ms)),
  ...(r.why ? { why: r.why } : {}),
});

/** Keeps `text` as the skill's next version; returns its number. The caller holds the scope's lock. */
async function keepVersion(tx: Tx, scope: SkillScope, r: ProjectRef | undefined, name: string, text: string, who: Who): Promise<number> {
  const [m, p] = keyOf(scope, r);
  const [last] = await tx<{ v: string | null }[]>`select max(version) as v from skill_versions where machine_id = ${m} and project_id = ${p} and name = ${name}`;
  const version = Number(last?.v ?? 0) + 1;
  const why = who.why === undefined ? null : clip(who.why, WHY_CAP) || null;
  await tx`insert into skill_versions (machine_id, project_id, name, version, author, by_name, why, text, at_ms)
    values (${m}, ${p}, ${name}, ${version}, ${who.author}, ${clip(who.by, 200)}, ${why}, ${text}, ${who.atMs})`;
  await tx`delete from skill_versions where machine_id = ${m} and project_id = ${p} and name = ${name} and version <= ${version - SKILL_VERSIONS_KEPT}`;
  return version;
}

/** The skill's versions, newest first, without their texts. */
export async function versionsOf(tx: Tx, scope: SkillScope, r: ProjectRef | undefined, name: string): Promise<SkillVersion[]> {
  const [m, p] = keyOf(scope, r);
  const rows = await tx<VersionRow[]>`
    select version, author, by_name, why, at_ms from skill_versions where machine_id = ${m} and project_id = ${p} and name = ${name} order by version desc`;
  return rows.map(versionOf);
}

/** One version with its text. */
async function versionGet(tx: Tx, scope: SkillScope, r: ProjectRef | undefined, name: string, version: number): Promise<{ version: SkillVersion; text: string } | undefined> {
  const [m, p] = keyOf(scope, r);
  const [row] = await tx<(VersionRow & { text: string })[]>`
    select version, author, by_name, why, at_ms, text from skill_versions where machine_id = ${m} and project_id = ${p} and name = ${name} and version = ${version}`;
  return row ? { version: versionOf(row), text: row.text } : undefined;
}

/** How a project's sessions get a skill: off there, and its last use there. */
export type Use = { off: boolean; lastUsedMs?: number };

export async function uses(tx: Tx, r: ProjectRef): Promise<Map<string, Use>> {
  const rows = await tx<{ name: string; off: string; last_used_ms: string | null }[]>`
    select name, off, last_used_ms from skill_uses where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return new Map(rows.map((row) => [row.name, { off: Number(row.off) !== 0, ...(row.last_used_ms === null ? {} : { lastUsedMs: Number(row.last_used_ms) }) }]));
}

/**
 * A session ran `ran` (`fleetd:<name>`) with the Skill tool (the hub's `ran`): its last use in the session's bot is now.
 * The bot is the one whose lead or agent it is, wherever it runs, else the project the machine runs it in.
 */
export async function skillRan(tx: Tx, thread: ThreadRef, ran: string, atMs: number): Promise<void> {
  const name = ran.slice(SESSION_PREFIX.length);
  if (!ran.startsWith(SESSION_PREFIX) || !isSkillName(name)) return;
  const { machineId, threadId } = thread;
  let r = await botOf(tx, machineId, threadId);
  if (!r) {
    const [row] = await tx<{ project_id: string }[]>`select project_id from threads where machine_id = ${machineId} and thread_id = ${threadId}`;
    if (!row) return;
    r = { machineId, projectId: row.project_id };
  }
  await tx`insert into skill_uses (machine_id, project_id, name, last_used_ms) values (${r.machineId}, ${r.projectId}, ${name}, ${atMs})
    on conflict (team_id, machine_id, project_id, name) do update set last_used_ms = excluded.last_used_ms`;
}

// ---- the kept skills (the hub's skills/index.ts) ----

type SkillRow = { name: string; text: string; install: SkillInstall | null; files: string[]; bundle_sha: string | null; updated_ms: string };

type SkillWithVersionRow = SkillRow & {
  version: string | null;
  author: string | null;
  by_name: string | null;
  why: string | null;
  at_ms: string | null;
};

function keptFromRow(scope: SkillScope, row: SkillRow, newest?: SkillVersion): Kept {
  return {
    name: row.name,
    scope,
    text: row.text,
    ...(row.install ? { install: row.install } : {}),
    files: [...row.files].sort(cmp),
    ...(row.bundle_sha ? { bundleSha: row.bundle_sha } : {}),
    updatedAt: isoMs(Number(row.updated_ms)),
    ...(newest ? { changed: newest } : {}),
  };
}

/** The scope's skills, by name, with each skill's newest version in a single query. */
export async function listSkills(tx: Tx, scope: SkillScope, r?: ProjectRef): Promise<Kept[]> {
  if (scope === "project" && !r) return [];
  const [m, p] = keyOf(scope, r);
  const rows = await tx<SkillWithVersionRow[]>`
    select s.name, s.text, s.install, s.files, s.bundle_sha, s.updated_ms,
      v.version, v.author, v.by_name, v.why, v.at_ms
    from skills s
    left join lateral (
      select version, author, by_name, why, at_ms
      from skill_versions
      where team_id = s.team_id and machine_id = s.machine_id and project_id = s.project_id and name = s.name
      order by version desc limit 1
    ) v on true
    where s.machine_id = ${m} and s.project_id = ${p}
    order by s.name`;
  const out: Kept[] = [];
  for (const row of rows) {
    if (!isSkillName(row.name)) continue;
    const newest =
      row.version !== null && row.author !== null && row.by_name !== null && row.at_ms !== null
        ? versionOf({ version: row.version, author: row.author, by_name: row.by_name, why: row.why, at_ms: row.at_ms })
        : undefined;
    out.push(keptFromRow(scope, row, newest));
  }
  return out.sort((a, b) => cmp(a.name, b.name));
}

export async function getSkill(tx: Tx, scope: SkillScope, r: ProjectRef | undefined, name: string): Promise<Kept | undefined> {
  if (scope === "project" && !r) return undefined;
  const [m, p] = keyOf(scope, r);
  const [row] = await tx<SkillWithVersionRow[]>`
    select s.name, s.text, s.install, s.files, s.bundle_sha, s.updated_ms,
      v.version, v.author, v.by_name, v.why, v.at_ms
    from skills s
    left join lateral (
      select version, author, by_name, why, at_ms
      from skill_versions
      where team_id = s.team_id and machine_id = s.machine_id and project_id = s.project_id and name = s.name
      order by version desc limit 1
    ) v on true
    where s.machine_id = ${m} and s.project_id = ${p} and s.name = ${name}`;
  if (!row) return undefined;
  const newest =
    row.version !== null && row.author !== null && row.by_name !== null && row.at_ms !== null
      ? versionOf({ version: row.version, author: row.author, by_name: row.by_name, why: row.why, at_ms: row.at_ms })
      : undefined;
  return keptFromRow(scope, row, newest);
}

async function room(tx: Tx, scope: SkillScope, r: ProjectRef | undefined, adding: number): Promise<void> {
  const [m, p] = keyOf(scope, r);
  const [row] = await tx<{ n: string }[]>`select count(*) as n from skills where machine_id = ${m} and project_id = ${p}`;
  const have = Number(row?.n ?? 0);
  if (have + adding > SCOPE_CAP) throw invalid(`This scope would hold ${have + adding} skills, past its cap of ${SCOPE_CAP}. Nothing was written.`);
}

export const bundlePath = (sha: string) => ["skills", sha];

/** Deletes a bundle no skill of the team names any more. */
async function dropBundle(tx: Tx, store: Objects, sha: string | null | undefined): Promise<void> {
  if (!sha) return;
  const [used] = await forEveryBot(tx, "a skill's folder stays while any bot's skill has it", () => tx`select 1 from skills where bundle_sha = ${sha} limit 1`);
  if (!used) await store.drop(bundlePath(sha));
}

/**
 * Creates a skill or replaces its SKILL.md, kept as a new version of `who`'s; `create` refuses a name already there.
 * What skill_set, skill_revert and a lead's skill_save write through.
 */
export async function setSkill(
  tx: Tx,
  team: string,
  clock: Clock,
  scope: SkillScope,
  r: ProjectRef | undefined,
  name: string,
  text: string,
  create: boolean,
  who: Who,
): Promise<Kept> {
  const why = checkSkillMd(name, text);
  if (why !== undefined) throw invalid(why);
  secretRefusal(text);
  await lockScope(tx, team, scope, r);
  const [m, p] = keyOf(scope, r);
  const exists = (await tx`select 1 from skills where machine_id = ${m} and project_id = ${p} and name = ${name}`).length > 0;
  if (create && exists) throw invalid(`There is already a skill called ${name} here.`, "Pick another name, or open that skill to edit it.");
  if (!exists) await room(tx, scope, r, 1);
  await tx`insert into skills (machine_id, project_id, name, text, updated_ms) values (${m}, ${p}, ${name}, ${text}, ${clock.now()})
    on conflict (team_id, machine_id, project_id, name) do update set text = excluded.text, updated_ms = excluded.updated_ms`;
  await keepVersion(tx, scope, r, name, text, who);
  return (await getSkill(tx, scope, r, name)) as Kept;
}

/** Removes a skill, its versions and (in a project) its off switch; false when there was none. */
export async function deleteSkill(tx: Tx, team: string, store: Objects, scope: SkillScope, r: ProjectRef | undefined, name: string): Promise<boolean> {
  await lockScope(tx, team, scope, r);
  const [m, p] = keyOf(scope, r);
  const gone = await tx<{ bundle_sha: string | null }[]>`delete from skills where machine_id = ${m} and project_id = ${p} and name = ${name} returning bundle_sha`;
  await dropBundle(tx, store, gone[0]?.bundle_sha);
  const forget = async (mm: string, pp: string) => {
    await tx`delete from skill_versions where machine_id = ${mm} and project_id = ${pp} and name = ${name}`;
    await tx`delete from skill_uses where machine_id = ${mm} and project_id = ${pp} and name = ${name}`;
  };
  await forget(m, p);
  // A hub-wide skill is turned off and used per project: those go too, unless the project has its own of the name.
  if (scope === "global") await forEveryBot(tx, "a skill of the workspace is turned off and used in any bot", async () => {
    const used = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from skill_uses where name = ${name} and machine_id != ''`;
    for (const u of used) {
      const own = await tx`select 1 from skills where machine_id = ${u.machine_id} and project_id = ${u.project_id} and name = ${name}`;
      if (own.length === 0) await forget(u.machine_id, u.project_id);
    }
  });
  return gone.length > 0;
}

/** A folder's files other than SKILL.md as the one object they are kept in, named by its sha256; none without any. */
function bundleOf(files: Folder[1]): { sha: string; bundle: string } | undefined {
  const others = files.filter(([path]) => path !== SKILL_FILE).sort(([a], [b]) => cmp(a, b));
  if (others.length === 0) return undefined;
  const bundle = JSON.stringify(others.map(([path, bytes]) => [path, Buffer.from(bytes).toString("base64")]));
  return { sha: new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), bundle };
}

/** Each folder's SKILL.md, checked: what putFolders keeps, refused before anything is written. */
function checkFolders(folders: Folder[]): Map<string, string> {
  const texts = new Map<string, string>();
  for (const [name, files] of folders) {
    const md = files.find(([path]) => path === SKILL_FILE);
    if (!md) throw invalid(`${name} has no ${SKILL_FILE}.`);
    const text = new TextDecoder().decode(md[1]);
    const why = checkSkillMd(name, text);
    if (why !== undefined) throw invalid(`${name}: ${why}`);
    secretRefusal(text);
    texts.set(name, text);
  }
  return texts;
}

/**
 * Puts whole skill folders in place of any of the same names, each with its install record and a new version: the
 * rows. Their bundles are in the store already (`keepFolders` writes them first).
 */
export async function putFolders(tx: Tx, team: string, clock: Clock, store: Objects, scope: SkillScope, r: ProjectRef | undefined, folders: Folder[], who: Who): Promise<Kept[]> {
  const texts = checkFolders(folders);
  await lockScope(tx, team, scope, r);
  const [m, p] = keyOf(scope, r);
  const have = new Set((await tx<{ name: string }[]>`select name from skills where machine_id = ${m} and project_id = ${p}`).map((row) => row.name));
  await room(tx, scope, r, folders.filter(([name]) => !have.has(name)).length);
  const out: Kept[] = [];
  for (const [name, files, install] of folders) {
    const others = files.filter(([path]) => path !== SKILL_FILE).sort(([a], [b]) => cmp(a, b));
    const sha = bundleOf(files)?.sha ?? null;
    const [was] = await tx<{ bundle_sha: string | null }[]>`select bundle_sha from skills where machine_id = ${m} and project_id = ${p} and name = ${name}`;
    const text = texts.get(name) as string;
    const paths = others.map(([path]) => path);
    await tx`insert into skills (machine_id, project_id, name, text, install, files, bundle_sha, updated_ms)
      values (${m}, ${p}, ${name}, ${text}, ${install}::jsonb, ${JSON.stringify(paths)}::text::jsonb, ${sha}, ${clock.now()})
      on conflict (team_id, machine_id, project_id, name) do update set text = excluded.text, install = excluded.install,
        files = excluded.files, bundle_sha = excluded.bundle_sha, updated_ms = excluded.updated_ms`;
    if (was?.bundle_sha && was.bundle_sha !== sha) await dropBundle(tx, store, was.bundle_sha);
    await keepVersion(tx, scope, r, name, text, who);
    out.push((await getSkill(tx, scope, r, name)) as Kept);
  }
  return out;
}

/**
 * Keeps whole skill folders: their bundles written to the store with no transaction open, then `putFolders` in a
 * short transaction of the team between `around.before` (the caller's checks, again at write time) and `around.after`
 * (its event). A refusal there takes the bundles back.
 */
export async function keepFolders(
  service: Service,
  team: string,
  clock: Clock,
  scope: SkillScope,
  r: ProjectRef | undefined,
  folders: Folder[],
  who: Who,
  around: { before?: (tx: Tx) => Promise<unknown>; after?: (tx: Tx, kept: Kept[]) => Promise<void> } = {},
): Promise<Kept[]> {
  checkFolders(folders);
  const bundles = new Map<string, Put>();
  for (const [, files] of folders) {
    const b = bundleOf(files);
    if (b) bundles.set(b.sha, { path: bundlePath(b.sha), data: b.bundle, type: "application/json", same: true });
  }
  return putThen(service, team, [...bundles.values()], async (tx) => {
    await around.before?.(tx);
    const put = await putFolders(tx, team, clock, objects(service, team, tx), scope, r, folders, who);
    await around.after?.(tx, put);
    return put;
  });
}

/** A skill a launch may carry, as its row says: its other files are still in the store, in the bundle named. */
export type Carried = { name: string; origin: SkillOrigin; text: string; bundleSha?: string };

/**
 * The skills a launch reaching `projects` may carry, from their rows alone: each project's in order, then the global
 * ones, the ones turned off in any of them left out. A name may come more than once: `skillBundles` takes the first
 * that fits.
 */
export async function skillsToCarry(tx: Tx, projects: ProjectRef[]): Promise<Carried[]> {
  const off = new Set<string>();
  for (const r of projects) for (const [n, u] of await uses(tx, r)) if (u.off) off.add(n);
  const scopes: [SkillScope, ProjectRef | undefined][] = [...projects.map((r): [SkillScope, ProjectRef] => ["project", r]), ["global", undefined]];
  const out: Carried[] = [];
  for (const [scope, project] of scopes) {
    for (const kept of await listSkills(tx, scope, project)) {
      if (off.has(kept.name)) continue;
      out.push({ name: kept.name, origin: originOf(scope), text: kept.text, ...(kept.bundleSha ? { bundleSha: kept.bundleSha } : {}) });
    }
  }
  return out;
}

/** A bundle is a compact JSON array of [path, base64] pairs. It can be larger than a JS
 * string. A quote before ] ends a pair unless it is escaped inside a path or opens a
 * path starting with ]. Base64 contains neither quotes nor brackets. */
export async function* bundleFiles(store: Pick<Objects, "size" | "slice">, sha: string | null | undefined, missing?: () => void): AsyncGenerator<[string, Uint8Array]> {
  if (!sha) return;
  const path = bundlePath(sha);
  const size = await store.size(path);
  if (size === undefined) return missing?.();
  const decoder = new TextDecoder();
  let pending = "";
  for (let at = 0; at < size; ) {
    const chunk = await store.slice(path, at, 8 * 1024 ** 2, size);
    if (!chunk) return missing?.();
    if (!chunk.length) throw new Error("The skill bundle ended early.");
    at += chunk.length;
    pending += decoder.decode(chunk, { stream: at < size });
    let start = 0;
    for (const end of pending.matchAll(/(?<![\\[])"\]/g)) {
      // Skip the array's opening bracket or the comma before the next pair.
      const [name, data] = JSON.parse(pending.slice(start + 1, end.index + 2)) as [string, string];
      start = end.index + 2;
      yield [name, Buffer.from(data, "base64")];
    }
    pending = pending.slice(start);
  }
  if (pending !== "]" && pending !== "[]") throw new Error("The skill bundle ended early.");
}

/**
 * What a launch carries of `carried`: the first of each name that fits, with its files from the store; a skill's
 * files that aren't UTF-8 text stay here. It waits on the store, so the caller holds no transaction.
 */
export async function skillBundles(store: Objects, carried: Carried[]): Promise<SkillBundle[]> {
  const out: SkillBundle[] = [];
  let bytes = 0;
  for (const kept of carried) {
    if (out.some((b) => b.name === kept.name)) continue;
    const files: SkillFile[] = [{ path: SKILL_FILE, text: kept.text }];
    let size = Buffer.byteLength(kept.text);
    for await (const [rel, data] of bundleFiles(store, kept.bundleSha)) {
      // Scripts, references, templates: text. Anything else stays here.
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(data);
      } catch {
        continue;
      }
      size += Buffer.byteLength(text);
      if (size > SKILL_BYTES_CAP || bytes + size > LAUNCH_BYTES_CAP) break;
      files.push({ path: rel, text });
    }
    if (size > SKILL_BYTES_CAP || bytes + size > LAUNCH_BYTES_CAP) {
      console.warn(`skill ${kept.name} left out of the launch: too big`);
      continue;
    }
    bytes += size;
    out.push({ name: kept.name, origin: kept.origin, files: files.slice(0, SKILL_FILES_CAP) });
  }
  return out;
}

// ---- the repo's skills, from the project's machine ----

/**
 * The project's machine as skills reach it: its repo's skills, and why they aren't all to show or are the last known;
 * and one file of its checkout. Without `wait`, the list is the last one kept, read again beside the answer
 * (./repo_skills.ts).
 */
export type RepoSkills = {
  list(service: Service, team: string, r: ProjectRef, wait: boolean): Promise<{ skills: RepoSkill[]; why?: string }>;
  readFile(service: Service, team: string, r: ProjectRef, path: string): Promise<string | undefined>;
};

const repoSummary = (s: RepoSkill): SkillSummary => ({ name: s.name, origin: s.origin, description: s.description, path: s.path, files: [] }) as SkillSummary;
const REPO_DIRS: Partial<Record<SkillOrigin, string>> = { repo_agents: ".agents/skills", repo_claude: ".claude/skills" };

// ---- the tools (the hub's skills/tools.ts) ----

/** A person's write, as its version names them: their name, else their key's. */
const person = (caller: Caller, clock: Clock, why?: string) => personWho(caller.person?.name ?? caller.name, why, clock.now());

async function knownProject(tx: Tx, caller: Caller, r: ProjectRef, role: "read" | "operate"): Promise<void> {
  requireRole(caller, role, r.machineId);
  if (!(await projectExists(tx, r))) throw unknownProject(r);
}

/**
 * The project a write in `scope` is for, checked; undefined for global. A project's skills take operate on its
 * machine; global ones reach every machine's agents, so they take admin on every machine.
 */
async function scopeProject(tx: Tx, caller: Caller, scope: SkillScope, r: ProjectRef | undefined): Promise<ProjectRef | undefined> {
  if (scope === "project") {
    if (!r) throw new ToolError("invalid", "scope project needs projectRef.");
    await knownProject(tx, caller, r, "operate");
    return r;
  }
  if (allowsEverywhere(caller, "admin")) return undefined;
  throw new ToolError(
    "forbidden",
    "Global skills reach every machine's agents, so they take admin on every machine, and this key lacks it.",
    "Use a key with admin on every machine, or keep the skill in one bot.",
  );
}

/** `skills.changed`, which tells the app to list the skills again. `project` undefined for the global scope. */
export async function skillsChanged(tx: Tx, clock: Clock, project: ProjectRef | undefined, names: string[], by: string): Promise<void> {
  const list = names.join(", ") || "its repo's list";
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "skills.changed",
    ...(project ? { machineId: project.machineId, projectId: project.projectId } : {}),
    summary: project ? `skills of ${project.machineId}/${project.projectId} changed: ${list}` : `global skills changed: ${list}`,
    data: { scope: project ? "project" : "global", projectRef: project ?? null, names, by },
  });
}

/** `skills_list`: the rows in one transaction, the repo's skills from its machine with none open. */
export async function skillsList({ service, team, caller }: Omit<Call, "tx">, input: SkillsListInput, repoSkills: RepoSkills): Promise<SkillsListOutput> {
  const r = input.projectRef;
  if (r) requireRole(caller, "read", r.machineId);
  const { list, used } = await service.db.transaction(team, async (tx) => {
    const [globalSkills, exists, projectSkills, projectUses] = await together(
      listSkills(tx, "global"),
      r ? projectExists(tx, r) : Promise.resolve(true),
      r ? listSkills(tx, "project", r) : Promise.resolve<Kept[]>([]),
      r ? uses(tx, r) : Promise.resolve(new Map<string, Use>()),
    );
    if (r && !exists) throw unknownProject(r);
    const out = globalSkills.map(summary);
    if (r) out.push(...projectSkills.map(summary));
    return { list: out, used: projectUses };
  });
  let repoUnavailable: string | undefined;
  if (r) {
    // A person's app lists again on `skills.changed`; a bot or an agent asks once, so it waits for the fresh list.
    const repo = await repoSkills.list(service, team, r, !isHuman(caller));
    repoUnavailable = repo.why;
    list.push(...repo.skills.map(repoSummary));
    for (const s of list) {
      const u = used.get(s.name);
      if (!u) continue;
      // Off holds back the hub's skills only: a repo's reaches its sessions from the checkout.
      if (u.off && (s.origin === "project" || s.origin === "global")) s.off = true;
      if (u.lastUsedMs !== undefined) s.lastUsedAt = isoMs(u.lastUsedMs);
    }
  }
  markShadowed(list);
  return { skills: list, ...(repoUnavailable === undefined ? {} : { repoUnavailable }), ...(r ? {} : { next: "skills_list with projectRef adds that bot's skills and its repo's." }) };
}

/** `skill_get`: a kept skill in a transaction of its own, a repo's from its machine with none open. */
export async function skillGet({ service, team, caller }: Omit<Call, "tx">, input: SkillGetInput, repoSkills: RepoSkills): Promise<SkillGetOutput> {
  const r = input.projectRef;
  if (input.origin !== "global" && input.origin !== "project" && r) {
    await service.db.transaction(team, (tx) => knownProject(tx, caller, r, "read"));
    const path = `${REPO_DIRS[input.origin] ?? ""}/${input.name}/SKILL.md`;
    const text = await repoSkills.readFile(service, team, r, path);
    if (text === undefined) throw notFound(input.name);
    return { skill: repoSummary({ name: input.name, origin: input.origin, description: descriptionOf(text), path }), text, versions: [] };
  }
  return await service.db.transaction(team, (tx) => keptSkill(tx, caller, input));
}

async function keptSkill(tx: Tx, caller: Caller, input: SkillGetInput): Promise<SkillGetOutput> {
  const r = input.projectRef;
  if (r) requireRole(caller, "read", r.machineId);
  const scope: SkillScope = input.origin === "global" ? "global" : "project";
  if (scope === "project" && !r) throw new ToolError("invalid", "Only a global skill is read without projectRef.");
  const at = scope === "global" ? undefined : r;
  const [m, p] = keyOf(scope, at);
  const [exists, [row], history, versionRow] = await together(
    r ? projectExists(tx, r) : Promise.resolve(true),
    tx<SkillRow[]>`select name, text, install, files, bundle_sha, updated_ms from skills where machine_id = ${m} and project_id = ${p} and name = ${input.name}`,
    versionsOf(tx, scope, at, input.name),
    input.version !== undefined ? versionGet(tx, scope, at, input.name, input.version) : Promise.resolve(undefined),
  );
  if (r && !exists) throw unknownProject(r);
  if (!row) throw notFound(input.name);
  const kept = keptFromRow(scope, row, history[0]);
  let text = kept.text;
  if (input.version !== undefined) {
    if (!versionRow) throw new ToolError("not_found", `${input.name} has no version ${input.version}.`, "skill_get without version lists the ones kept.");
    text = versionRow.text;
  }
  return { skill: summary(kept), text, versions: history };
}

export async function skillSet({ tx, team, caller, clock }: Call, input: SkillSetInput): Promise<SkillSetOutput> {
  requireHuman(caller, "skill_set");
  const r = await scopeProject(tx, caller, input.scope, input.projectRef);
  const kept = await setSkill(tx, team, clock, input.scope, r, input.name, input.text, input.create === true, person(caller, clock, input.why));
  await skillsChanged(tx, clock, r, [input.name], caller.name);
  return { skill: summary(kept), next: "Saved. Sessions get it from their next start." };
}

export async function skillDelete({ tx, team, caller, clock, service }: Call, input: SkillDeleteInput): Promise<SkillDeleteOutput> {
  requireHuman(caller, "skill_delete");
  const r = await scopeProject(tx, caller, input.scope, input.projectRef);
  if (!(await deleteSkill(tx, team, objects(service, team, tx), input.scope, r, input.name))) throw notFound(input.name);
  await skillsChanged(tx, clock, r, [input.name], caller.name);
  return { ok: true };
}

export async function skillRevert({ tx, team, caller, clock }: Call, input: SkillRevertInput): Promise<SkillRevertOutput> {
  requireHuman(caller, "skill_revert");
  const r = await scopeProject(tx, caller, input.scope, input.projectRef);
  if (!(await getSkill(tx, input.scope, r, input.name))) throw notFound(input.name);
  const v = await versionGet(tx, input.scope, r, input.name, input.version);
  if (!v) throw new ToolError("not_found", `${input.name} has no version ${input.version}.`, "skill_get lists the versions kept.");
  const kept = await setSkill(tx, team, clock, input.scope, r, input.name, v.text, false, person(caller, clock, `Back to version ${input.version}`));
  await skillsChanged(tx, clock, r, [input.name], caller.name);
  return { skill: summary(kept), next: "Reverted, as a new version. Sessions get it from their next start." };
}

export async function skillOff({ tx, caller, clock }: Call, input: SkillOffInput): Promise<SkillOffOutput> {
  requireHuman(caller, "skill_off");
  await knownProject(tx, caller, input.projectRef, "operate");
  const kept = (await getSkill(tx, "project", input.projectRef, input.name)) !== undefined || (await getSkill(tx, "global", undefined, input.name)) !== undefined;
  if (input.off && !kept) {
    throw new ToolError(
      "not_found",
      `The workspace keeps no skill called ${input.name} for this bot.`,
      "Only the workspace's skills turn off here: one in the repo's or a bot's folder reaches its sessions from there, so remove it from that folder.",
    );
  }
  const r = input.projectRef;
  await tx`insert into skill_uses (machine_id, project_id, name, off) values (${r.machineId}, ${r.projectId}, ${input.name}, ${input.off ? 1 : 0})
    on conflict (team_id, machine_id, project_id, name) do update set off = excluded.off`;
  await skillsChanged(tx, clock, r, [input.name], caller.name);
  return { ok: true, next: input.off ? "Off: the bot's sessions don't get it from their next start." : "On: the bot's sessions get it from their next start." };
}

/** Who installs a skill: a person from any source; a lead from a remote source only. */
export type Installer = "person" | "lead";

/** A source at its newest commit with the skills there (`want` alone, when named); none are read while that is still `pinned`. */
export type Sourced = (source: Source, want?: string, pinned?: string) => Promise<{ commit: string; found: Found[] }>;
/** How sources are fetched where the service's own computer does it, with its git and its disk (a self-hosted start); unset, `fetchSource` does. */
export const ownSources = perInstance((): { fetch?: Sourced } => ({}));

const sourced = (service: Service, team: string): Sourced => ownSources(service).fetch ?? (async (source, want, pinned) => {
  const { commit, tree } = await fetchSource(service, team, source);
  return { commit, found: commit === pinned ? [] : find(tree, source, repoNameOf(source), want) };
});

/**
 * Fetches `given` and keeps its skills (or `want`) in the scope, pinned to the commit fetched: the fetch outside any
 * transaction, the write in one of its own, which runs `around.before` first (the caller's checks, again at write
 * time) and `around.after` last (its event).
 */
export async function installFrom(
  service: Service,
  team: string,
  clock: Clock,
  scope: SkillScope,
  r: ProjectRef | undefined,
  given: string,
  want: string | undefined,
  by: Installer,
  who: Who,
  around: { before?: (tx: Tx) => Promise<unknown>; after?: (tx: Tx, kept: Kept[], commit: string) => Promise<void> } = {},
): Promise<{ kept: Kept[]; commit: string }> {
  const source = parse(given);
  if (isLocal(source) && by !== "person") {
    throw new ToolError("forbidden", "A lead installs from a remote source only.", `Give owner/repo or a GitHub URL; a person can install a local one in ${botSettingsPath(undefined, "Memory", "Skills")}.`);
  }
  const { commit, found } = await sourced(service, team)(source, want ?? source.skill);
  const at = isoMs(clock.now());
  const { after } = around;
  const kept = await keepFolders(
    service,
    team,
    clock,
    scope,
    r,
    found.map((f): Folder => [f.name, f.files, record(given, source, commit, f.path, at)]),
    { ...who, why: `Installed from ${given} at ${commit.slice(0, 12)}` },
    { ...around, after: after && ((tx, put) => after(tx, put, commit)) },
  );
  return { kept, commit };
}

/** The checks a person's install or update makes, in a transaction of its own: before the fetch, and again at its write. */
const personScope = (call: Omit<Call, "tx">, tool: string, scope: SkillScope, r: ProjectRef | undefined) => async (tx: Tx) => {
  requireHuman(call.caller, tool);
  return scopeProject(tx, call.caller, scope, r);
};

export async function skillInstall(call: Omit<Call, "tx">, input: SkillInstallInput): Promise<SkillInstallOutput> {
  const { service, team, caller, clock } = call;
  const check = personScope(call, "skill_install", input.scope, input.projectRef);
  const r = await service.db.transaction(team, check);
  const { kept, commit } = await installFrom(service, team, clock, input.scope, r, input.source, input.skill, "person", person(caller, clock), {
    before: check,
    after: (tx, put) =>
      skillsChanged(
        tx,
        clock,
        r,
        put.map((k) => k.name),
        caller.name,
      ),
  });
  return { installed: kept.map(summary), next: `Pinned to ${commit.slice(0, 12)}. Sessions get it from their next start; Update fetches newer commits.` };
}

export async function skillUpdate(call: Omit<Call, "tx">, input: SkillUpdateInput): Promise<SkillUpdateOutput> {
  const { service, team, caller, clock } = call;
  const check = personScope(call, "skill_update", input.scope, input.projectRef);
  const { r, pin } = await service.db.transaction(team, async (tx) => {
    const r = await check(tx);
    const kept = await getSkill(tx, input.scope, r, input.name);
    if (!kept) throw notFound(input.name);
    if (!kept.install) throw new ToolError("invalid", `${input.name} was written here, not installed: it has no source to update from.`);
    return { r, pin: kept.install };
  });
  const source = sourceOf(pin);
  const { commit, found } = await sourced(service, team)(source, input.name, pin.commit);
  if (commit === pin.commit) {
    const now = await service.db.transaction(team, (tx) => getSkill(tx, input.scope, r, input.name));
    if (!now) throw notFound(input.name);
    return { skill: summary(now), updated: false, next: "Already at the newest commit." };
  }
  const at = isoMs(clock.now());
  const why = `Updated from ${pin.source} to ${commit.slice(0, 12)}`;
  const put = await keepFolders(
    service,
    team,
    clock,
    input.scope,
    r,
    found.map((f): Folder => [f.name, f.files, record(pin.source, source, commit, f.path, at)]),
    person(caller, clock, why),
    { before: check, after: (tx) => skillsChanged(tx, clock, r, [input.name], caller.name) },
  );
  return { skill: summary(put[0] as Kept), updated: true, next: "Updated. Sessions get it from their next start." };
}
