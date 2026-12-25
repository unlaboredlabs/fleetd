// The skills the hub keeps: plain skill folders (a SKILL.md and its files) under
// `<hub home>/skills`, in no repo. `global/<name>` is every project's; `projects/<machine>/<project>/<name>` is one
// project's. A folder installed from a source keeps where from and its pin in `.fleetd-install.json`, a dot-file
// sessions never get. The hub is the only writer, and every write here is synchronous, so writes never interleave.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProjectRef, SkillInstall, SkillScope, SkillVersion } from "../../shared/contracts.ts";
import type { SkillBundle, SkillFile } from "../../shared/sessions.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { projectDirName } from "../memory/index.ts";
import { redact } from "../../shared/redact.ts";
import type { HubDb } from "../store/db.ts";
import { isoMs } from "../store/time.ts";
import { checkSkillMd, isSkillName, SCOPE_CAP, SKILL_BYTES_CAP, SKILL_FILE, SKILL_FILES_CAP } from "./frontmatter.ts";
import * as versions from "./versions.ts";
import { cmp, INSTALL_FILE, type Kept, originOf } from "./kept.ts";

export { INSTALL_FILE, type Kept, markShadowed, originOf, summary } from "./kept.ts";

/** What one launch carries, all skills together. */
const LAUNCH_BYTES_CAP = 4 * 1024 * 1024;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const UTF8_LENIENT = new TextDecoder();

/** A skill folder to put in place: its name, its files (folder-relative path, bytes) and where it came from. */
export type Folder = [name: string, files: [path: string, bytes: Uint8Array][], install: SkillInstall];

/** Walks non-dot files starting from an already-read top-level directory listing, also recording visited directories. */
function collectFilesAndDirs(
  dir: string,
  topEntries: import("node:fs").Dirent[],
  cap: number,
): { files: string[]; dirs: string[]; truncated: boolean } {
  const out: string[] = [];
  const dirs: string[] = [dir];
  const stack: [string, string][] = [];
  let truncated = false;
  for (const e of topEntries) {
    if (e.name.startsWith(".")) continue;
    if (e.isDirectory()) stack.push([join(dir, e.name), `${e.name}/`]);
    else if (e.isFile()) out.push(e.name);
    if (out.length > cap) {
      truncated = true;
      break;
    }
  }
  while (stack.length > 0 && out.length <= cap) {
    const [at, prefix] = stack.pop() as [string, string];
    dirs.push(at);
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const rel = `${prefix}${e.name}`;
      if (e.isDirectory()) stack.push([join(at, e.name), `${rel}/`]);
      else if (e.isFile()) out.push(rel);
      if (out.length > cap) {
        truncated = true;
        break;
      }
    }
  }
  if (stack.length > 0) truncated = true;
  return { files: out.sort(cmp), dirs, truncated };
}

/** The folder-relative paths of `dir`'s files, dot-files and dot-folders left out, at most one past `cap`. */
export function filesOf(dir: string, cap: number): string[] {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return collectFilesAndDirs(dir, entries, cap).files;
}

type StatSig = { path: string; ino: number; size: number; mtimeMs: number; ctimeMs: number };
type CachedBundle = {
  supportSigs: StatSig[];
  files: SkillFile[];
  totalBytes: number;
};
type CachedSkill = {
  dirSigs: StatSig[];
  mdSig: StatSig;
  installSig?: StatSig;
  text: string;
  install?: SkillInstall;
  files: string[];
  updatedAt?: string;
  bundle?: CachedBundle;
};

const SKILL_CACHE_MAX = 2048;
/** How old a file's or folder's stamps must be before what was read is cached. Stamps move by the file system's tick (a
 * few ms on FUSE and older Linux kernels, up to 2 s elsewhere), so one changed twice within a tick reads the same after:
 * a script added right after the skill was cached stayed unseen until the folder next changed. */
const SETTLED_MS = 2_000;
const skillCache = new Map<string, CachedSkill>();

function statSig(path: string): StatSig | undefined {
  try {
    const st = statSync(path);
    return { path, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
  } catch {
    return undefined;
  }
}

function sigMatches(sig: StatSig): boolean {
  try {
    const st = statSync(sig.path);
    return st.ino === sig.ino && st.size === sig.size && st.mtimeMs === sig.mtimeMs && st.ctimeMs === sig.ctimeMs;
  } catch {
    return false;
  }
}

function allSigsMatch(sigs: readonly StatSig[]): boolean {
  for (let i = 0; i < sigs.length; i++) {
    if (!sigMatches(sigs[i] as StatSig)) return false;
  }
  return true;
}

/** Whether any later change to these shows in their stamps. A stamp in the future never counts as settled. */
function settled(sigs: readonly StatSig[], now: number): boolean {
  return sigs.every((s) => Math.max(s.mtimeMs, s.ctimeMs) + SETTLED_MS < now);
}

function readCachedSkill(dir: string): CachedSkill | undefined {
  const hit = skillCache.get(dir);
  if (hit && allSigsMatch(hit.dirSigs) && sigMatches(hit.mdSig) && (!hit.installSig || sigMatches(hit.installSig))) {
    return hit;
  }
  if (hit) skillCache.delete(dir);
  const readAt = Date.now();
  let topEntries: import("node:fs").Dirent[];
  try {
    topEntries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  let hasMd = false;
  let hasInstall = false;
  for (const e of topEntries) {
    if (e.name === SKILL_FILE && e.isFile()) hasMd = true;
    else if (e.name === INSTALL_FILE && e.isFile()) hasInstall = true;
  }
  if (!hasMd) return undefined;
  const md = join(dir, SKILL_FILE);
  const mdSig = statSig(md);
  let text: string;
  try {
    text = readFileSync(md, "utf8");
  } catch {
    return undefined;
  }
  let install: SkillInstall | undefined;
  let installSig: StatSig | undefined;
  if (hasInstall) {
    const instPath = join(dir, INSTALL_FILE);
    installSig = statSig(instPath);
    try {
      install = JSON.parse(readFileSync(instPath, "utf8")) as SkillInstall;
    } catch {
      install = undefined;
    }
  }
  const updatedAt = mdSig ? isoMs(Math.floor(mdSig.mtimeMs)) : undefined;
  const { files: allFiles, dirs, truncated } = collectFilesAndDirs(dir, topEntries, SKILL_FILES_CAP);
  const files = allFiles.filter((f) => f !== SKILL_FILE);
  const entry: CachedSkill = {
    dirSigs: [],
    mdSig: mdSig ?? { path: md, ino: -1, size: -1, mtimeMs: -1, ctimeMs: -1 },
    ...(installSig ? { installSig } : {}),
    text,
    ...(install ? { install } : {}),
    files,
    ...(updatedAt ? { updatedAt } : {}),
  };
  if (!truncated && mdSig) {
    const dirSigs: StatSig[] = [];
    let ok = true;
    for (const d of dirs) {
      const s = statSig(d);
      if (!s) {
        ok = false;
        break;
      }
      dirSigs.push(s);
    }
    if (ok && settled([...dirSigs, mdSig, ...(installSig ? [installSig] : [])], readAt)) {
      entry.dirSigs = dirSigs;
      if (skillCache.size >= SKILL_CACHE_MAX) skillCache.clear();
      skillCache.set(dir, entry);
    }
  }
  return entry;
}

function readCachedBundle(dir: string): CachedBundle | undefined {
  const cached = readCachedSkill(dir);
  if (!cached) return undefined;
  if (cached.bundle && allSigsMatch(cached.bundle.supportSigs)) return cached.bundle;
  const readAt = Date.now();
  const files: SkillFile[] = [{ path: SKILL_FILE, text: cached.text }];
  let totalBytes = Buffer.byteLength(cached.text);
  const supportSigs: StatSig[] = [];
  let canCache = cached.dirSigs.length > 0;
  for (const rel of cached.files) {
    const full = join(dir, rel);
    const sig = statSig(full);
    if (sig) supportSigs.push(sig);
    else canCache = false;
    // Scripts, references, templates: text. Anything else stays on the hub.
    let text: string;
    let byteLen: number;
    try {
      const raw = readFileSync(full);
      text = UTF8_FATAL.decode(raw);
      byteLen = raw.byteLength >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.byteLength - 3 : raw.byteLength;
    } catch {
      continue;
    }
    totalBytes += byteLen;
    files.push({ path: rel, text });
  }
  const bundle: CachedBundle = { supportSigs, files: files.slice(0, SKILL_FILES_CAP), totalBytes };
  if (canCache && settled(supportSigs, readAt)) cached.bundle = bundle;
  return bundle;
}

function writePrivate(path: string, bytes: Uint8Array | string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, bytes, { mode: 0o600 });
}

function secretRefusal(text: string): void {
  if (redact(text) !== text) {
    throw new ToolError(
      "invalid",
      "That looks like a secret, and a skill never holds one.",
      "Leave the value out: a skill names the secret, and the agent asks for it with request_secret.",
    );
  }
}

const invalid = (message: string, fix?: string) => new ToolError("invalid", message, fix);
const ioError = (error: unknown) => new ToolError("failed", `cannot write the skill: ${(error as Error).message}`);

/** `<home>/skills`; a hub without a home keeps none. */
export const skillsDir = (hub: Hub) => (hub.config.home ? join(hub.config.home, "skills") : undefined);

/** The skills of one hub, over `<home>/skills`. */
export class Skills {
  constructor(
    private readonly db: HubDb,
    private readonly dir: string | undefined,
  ) {}

  static of(hub: Hub): Skills {
    return new Skills(hub.db, skillsDir(hub));
  }

  private root(): string {
    if (this.dir === undefined) throw new ToolError("failed", "This workspace has no home to keep skills in.");
    return this.dir;
  }

  /** The scope's folder; `r` is the project for scope project. */
  scopeDir(scope: SkillScope, r?: ProjectRef): string | undefined {
    if (this.dir === undefined) return undefined;
    if (scope === "global") return join(this.dir, "global");
    return r ? join(this.dir, "projects", r.machineId, projectDirName(r)) : undefined;
  }

  private skillDir(scope: SkillScope, r: ProjectRef | undefined, name: string): string | undefined {
    const d = this.scopeDir(scope, r);
    return d === undefined ? undefined : join(d, name);
  }

  private read(
    scope: SkillScope,
    r: ProjectRef | undefined,
    dir: string,
    prefetchedNewest?: ReadonlyMap<string, SkillVersion> | null,
  ): Kept | undefined {
    const name = dir.split("/").pop() ?? "";
    if (!isSkillName(name)) return undefined;
    const cached = readCachedSkill(dir);
    if (!cached) return undefined;
    let changed: SkillVersion | undefined;
    if (prefetchedNewest !== undefined) {
      changed = prefetchedNewest?.get(name);
    } else {
      try {
        changed = versions.newest(this.db, scope, r, name);
      } catch (error) {
        console.warn("skills: a skill's newest version not read:", error);
      }
    }
    return {
      name,
      scope,
      text: cached.text,
      ...(cached.install ? { install: cached.install } : {}),
      files: [...cached.files],
      ...(cached.updatedAt ? { updatedAt: cached.updatedAt } : {}),
      ...(changed ? { changed } : {}),
    };
  }

  /** The scope's skills, by name. */
  list(scope: SkillScope, r?: ProjectRef): Kept[] {
    const dir = this.scopeDir(scope, r);
    if (dir === undefined) return [];
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    const valid = names.filter(isSkillName);
    if (valid.length === 0) return [];
    let newestByName: Map<string, SkillVersion> | null = null;
    try {
      newestByName = versions.newestInScope(this.db, scope, r, valid);
    } catch (error) {
      console.warn("skills: a skill's newest version not read:", error);
    }
    const out: Kept[] = [];
    for (const n of valid) {
      const kept = this.read(scope, r, join(dir, n), newestByName);
      if (kept) out.push(kept);
    }
    return out.sort((a, b) => cmp(a.name, b.name));
  }

  get(scope: SkillScope, r: ProjectRef | undefined, name: string): Kept | undefined {
    const dir = this.skillDir(scope, r, name);
    return dir === undefined ? undefined : this.read(scope, r, dir);
  }

  private room(scope: SkillScope, r: ProjectRef | undefined, adding: number): void {
    const dir = this.scopeDir(scope, r);
    let have = 0;
    if (dir !== undefined) {
      try {
        for (const n of readdirSync(dir)) {
          if (!isSkillName(n)) continue;
          try {
            if (statSync(join(dir, n, SKILL_FILE)).isFile()) have++;
          } catch {}
        }
      } catch {}
    }
    if (have + adding > SCOPE_CAP) throw invalid(`This scope would hold ${have + adding} skills, past its cap of ${SCOPE_CAP}. Nothing was written.`);
  }

  /** Creates a skill or replaces its SKILL.md, kept as a new version of `who`'s; `create` refuses a name already there. */
  set(scope: SkillScope, r: ProjectRef | undefined, name: string, text: string, create: boolean, who: versions.Who): Kept {
    this.root();
    const why = checkSkillMd(name, text);
    if (why !== undefined) throw invalid(why);
    secretRefusal(text);
    const dir = this.skillDir(scope, r, name) as string;
    let exists = false;
    try {
      exists = statSync(join(dir, SKILL_FILE)).isFile();
    } catch {
      exists = false;
    }
    if (create && exists) throw invalid(`There is already a skill called ${name} here.`, "Pick another name, or open that skill to edit it.");
    if (!exists) this.room(scope, r, 1);
    try {
      const tmp = join(dir, ".SKILL.md.tmp");
      writePrivate(tmp, text);
      renameSync(tmp, join(dir, SKILL_FILE));
    } catch (error) {
      throw ioError(error);
    }
    skillCache.delete(dir);
    versions.keep(this.db.conn, scope, r, name, text, who);
    return this.read(scope, r, dir) as Kept;
  }

  /** Removes a skill's folder, its versions and (in a project) its off switch; false when there was none. */
  delete(scope: SkillScope, r: ProjectRef | undefined, name: string): boolean {
    this.root();
    const dir = this.skillDir(scope, r, name) as string;
    let removed = false;
    try {
      statSync(dir);
      removed = true;
    } catch {
      removed = false;
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      throw ioError(error);
    }
    skillCache.delete(dir);
    const c = this.db.conn;
    versions.forget(c, scope, r, name);
    // A hub-wide skill is turned off and used per project: those go too, unless the project has its own of the name.
    if (scope === "global") {
      for (const project of versions.usesOf(c, name)) {
        const own = this.skillDir("project", project, name);
        let has = false;
        try {
          has = own !== undefined && statSync(join(own, SKILL_FILE)).isFile();
        } catch {
          has = false;
        }
        if (!has) versions.forget(c, "project", project, name);
      }
    }
    return removed;
  }

  /** Puts whole skill folders in place of any of the same names, each with its install record and a new version. */
  putFolders(scope: SkillScope, r: ProjectRef | undefined, folders: Folder[], who: versions.Who): Kept[] {
    this.root();
    const base = this.scopeDir(scope, r) as string;
    const isFile = (p: string) => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    };
    this.room(scope, r, folders.filter(([name]) => !isFile(join(base, name, SKILL_FILE))).length);
    const decodedTexts = new Map<string, string>();
    for (const [name, files] of folders) {
      const md = files.find(([p]) => p === SKILL_FILE);
      if (!md) throw invalid(`${name} has no ${SKILL_FILE}.`);
      const text = UTF8_LENIENT.decode(md[1]);
      const why = checkSkillMd(name, text);
      if (why !== undefined) throw invalid(`${name}: ${why}`);
      secretRefusal(text);
      decodedTexts.set(name, text);
    }
    const staging = join(base, ".staging");
    const out: Kept[] = [];
    try {
      rmSync(staging, { recursive: true, force: true });
      for (const [name, files, install] of folders) {
        for (const [rel, bytes] of files) writePrivate(join(staging, name, rel), bytes);
        writePrivate(join(staging, name, INSTALL_FILE), JSON.stringify(install, null, 2));
      }
      for (const [name] of folders) {
        const to = join(base, name);
        rmSync(to, { recursive: true, force: true });
        renameSync(join(staging, name), to);
        skillCache.delete(to);
      }
      this.db.transaction((c) => {
        for (const [name] of folders) {
          versions.keep(c, scope, r, name, decodedTexts.get(name) as string, who);
        }
      });
      const newestByName = versions.newestInScope(
        this.db,
        scope,
        r,
        folders.map(([name]) => name),
      );
      for (const [name] of folders) {
        out.push(this.read(scope, r, join(base, name), newestByName) as Kept);
      }
      rmSync(staging, { recursive: true, force: true });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw ioError(error);
    }
    return out;
  }

  /** What a launch in project `r` carries: the project's skills, then the global ones of other names. */
  bundles(r: ProjectRef): SkillBundle[] {
    return this.bundlesIn([r]);
  }

  /** `bundles` for a checkout several projects' skills reach: each project's in order, then the global ones. */
  bundlesIn(projects: ProjectRef[]): SkillBundle[] {
    const out: SkillBundle[] = [];
    const seen = new Set<string>();
    let bytes = 0;
    let off = new Set<string>();
    try {
      off = versions.offIn(this.db, projects);
    } catch (error) {
      console.warn("skills: the skills turned off not read:", error);
    }
    const scopes: [SkillScope, ProjectRef | undefined][] = [...projects.map((r): [SkillScope, ProjectRef] => ["project", r]), ["global", undefined]];
    for (const [scope, project] of scopes) {
      const scopeDir = this.scopeDir(scope, project);
      if (scopeDir === undefined) continue;
      let names: string[];
      try {
        names = readdirSync(scopeDir);
      } catch {
        continue;
      }
      const candidates = names.filter((n) => isSkillName(n) && !seen.has(n) && !off.has(n)).sort(cmp);
      const origin = originOf(scope);
      for (const name of candidates) {
        if (seen.has(name)) continue;
        const bundle = readCachedBundle(join(scopeDir, name));
        if (!bundle) continue;
        if (bundle.totalBytes > SKILL_BYTES_CAP || bytes + bundle.totalBytes > LAUNCH_BYTES_CAP) {
          console.warn(`skill ${name} left out of the launch: too big`);
          continue;
        }
        bytes += bundle.totalBytes;
        seen.add(name);
        out.push({ name, origin, files: bundle.files.map((f) => ({ path: f.path, text: f.text })) });
      }
    }
    return out;
  }
}

