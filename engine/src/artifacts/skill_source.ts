// Installing skills from a source (the hub's hub/skills/install.ts; its parsing and records are the package's
// hub/skills/source): the sources `npx skills add` takes, each skill pinned to one commit of its source. `owner/repo`,
// `owner/repo@skill`, GitHub URLs (with `/tree/<ref>/<path>`). Nothing is read through a link: a linked folder is no
// skill, a source path through a link is refused, and a skill that holds a link is refused whole.
//
// What the hub has that the service doesn't: git, the hub machine's keys and its disk. The hub runs `git fetch` of
// any git URL, or reads a local folder. Here a source is a GitHub repo, fetched as the tarball of one commit through
// the guarded fetch (./fetch.ts: public addresses only, a deadline, a size cap), unpacked in memory and searched as
// the hub searches a checkout. Another git host's URL, an SSH address and a local folder are refused, saying so.
//
// A fetch and its unpacking take tens or hundreds of MiB: at most INSTALLS_AT_ONCE run at once on an instance, a few
// more wait their turn and the rest are refused. A team has one install at most in flight on an instance, running or
// waiting, so no one team fills the places every team shares. The unpacking runs off the request thread, and stops at
// UNPACK_RATIO times the packed size (UNPACKED_FLOOR at least): a source packed far tighter than code is refused
// before it is unpacked in full.
import { gunzip } from "node:zlib";
import { frontmatter, isSkillName, SKILL_BYTES_CAP, SKILL_FILE, SKILL_FILES_CAP } from "fleetd/hub/skills/frontmatter";
import { isLocal, refused, type Source } from "fleetd/hub/skills/source";
import { ToolError } from "fleetd/shared/errors";
import { perInstance, type Service } from "../area.ts";
import { serviceLabel } from "../plugs/words.ts";
import { FetchRefused, guardedFetch } from "./fetch.ts";
import { Turns } from "./turns.ts";

/** A source's tarball, compressed, at most. */
export const TARBALL_MAX_BYTES = 32 * 1024 * 1024;
/** What it unpacks to, at most. */
export const UNPACKED_MAX_BYTES = 128 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 120_000;
/** Sources fetched and unpacked at once on an instance, and how many more wait their turn. */
export const INSTALLS_AT_ONCE = 2;
export const INSTALLS_WAITING = 8;
/** What a source may unpack to at most, as times its packed size; and at least this, whatever it packed to. */
export const UNPACK_RATIO = 40;
export const UNPACKED_FLOOR = 8 * 1024 * 1024;

const installs = perInstance(() => new Turns(INSTALLS_AT_ONCE, INSTALLS_WAITING));
/** The teams with an install in flight on an instance. */
const installing = perInstance(() => new Set<string>());

const unpack = (packed: Uint8Array, most: number) =>
  new Promise<Buffer>((resolve, reject) => gunzip(packed, { maxOutputLength: most }, (error, out) => (error ? reject(error) : resolve(out))));

export { isLocal, parse, record, type Source, sourceOf } from "fleetd/hub/skills/source";

/** A fetched tree: every file by its repo-relative path, every folder, and every link (which is neither). */
export type Tree = { files: Map<string, Uint8Array>; dirs: Set<string>; links: Set<string> };
export type Fetched = { commit: string; tree: Tree };
/** One skill found in a fetched tree: its name, its folder (repo-relative), its files. */
export type Found = { name: string; path: string; files: [string, Uint8Array][] };

/** Where GitHub's tarballs are fetched from; a test points its own instance at a stand-in. */
export const skillSources = perInstance((): { codeload: string } => ({ codeload: "https://codeload.github.com" }));

const GITHUB = /^https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

/**
 * Fetches `source` at the newest commit of its ref, for `team`: GitHub's tarball of it, unpacked in memory, in its turn
 * among the instance's installs.
 */
export async function fetchSource(service: Service, team: string, source: Source): Promise<Fetched> {
  if (isLocal(source)) {
    throw new ToolError("invalid", `${serviceLabel()} has no disk of yours to install a local folder from.`, "Push the skill to a GitHub repo and install it from there.");
  }
  const gh = source.url.match(GITHUB);
  if (!gh) {
    throw new ToolError("invalid", `${serviceLabel()} installs skills from GitHub repos only, not from ${source.url}.`, "Give owner/repo, owner/repo@skill or a GitHub URL.");
  }
  const [, owner, repo] = gh as unknown as [string, string, string];
  const url = `${skillSources(service).codeload}/${owner}/${repo}/tar.gz/${encodeURIComponent(source.gitRef).replace(/%2F/g, "/")}`;
  const busy = () => new ToolError("failed", `${serviceLabel()} is fetching other skills' sources right now.`, "Try again in a minute.");
  const teams = installing(service);
  if (teams.has(team)) throw new ToolError("failed", "This workspace is installing another skill right now.", "Try again once it's installed.");
  teams.add(team);
  try {
    return await installs(service).run(() => fetchAndUnpack(service, team, url, owner, repo, source.gitRef), busy);
  } finally {
    teams.delete(team);
  }
}

async function fetchAndUnpack(service: Service, team: string, url: string, owner: string, repo: string, gitRef: string): Promise<Fetched> {
  let answer: Awaited<ReturnType<typeof guardedFetch>>;
  try {
    answer = await guardedFetch(service, url, { team, redirect: "same-origin", timeoutMs: FETCH_TIMEOUT_MS, maxBytes: TARBALL_MAX_BYTES });
  } catch (error) {
    if (!(error instanceof FetchRefused)) throw error;
    if (error.reason === "too_large") throw new ToolError("failed", `The source is past ${TARBALL_MAX_BYTES / (1024 * 1024)} MiB packed.`, "Install from a smaller repo, or a folder of one.");
    if (error.reason === "timeout") throw new ToolError("failed", "GitHub took too long to send the source.");
    throw new ToolError("failed", `The source couldn't be fetched: ${error.message}`, "Check the source: a public repo on GitHub.");
  }
  if (answer.status === 404) throw new ToolError("failed", `git fetch: couldn't find ${owner}/${repo} at ${gitRef}`, "Check the source: a public repo on GitHub.");
  if (answer.status !== 200) throw new ToolError("failed", `GitHub answered ${answer.status} for ${owner}/${repo}.`, "Retry shortly.");
  const most = Math.min(UNPACKED_MAX_BYTES, Math.max(UNPACKED_FLOOR, answer.body.length * UNPACK_RATIO));
  let tar: Uint8Array;
  try {
    tar = await unpack(answer.body, most);
  } catch (error) {
    if (most < UNPACKED_MAX_BYTES && (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      throw new ToolError("failed", `The source unpacks to more than ${UNPACK_RATIO} times its packed ${answer.body.length} bytes, which no repo of code does.`, "Install from another repo.");
    }
    throw new ToolError("failed", `The source is not a tarball, or unpacks past ${UNPACKED_MAX_BYTES / (1024 * 1024)} MiB.`);
  }
  return untar(tar);
}

const NUL = 0;
const field = (block: Uint8Array, at: number, len: number) => {
  const raw = block.subarray(at, at + len);
  const end = raw.indexOf(NUL);
  return new TextDecoder().decode(end < 0 ? raw : raw.subarray(0, end));
};
const octal = (block: Uint8Array, at: number, len: number) => Number.parseInt(field(block, at, len).trim() || "0", 8);

/** `len key=value\n` records (a pax header). */
function pax(body: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    if (space < 0) break;
    const len = Number(new TextDecoder().decode(body.subarray(at, space)));
    if (!Number.isInteger(len) || len <= 0) break;
    const record = new TextDecoder().decode(body.subarray(space + 1, at + len - 1));
    const eq = record.indexOf("=");
    if (eq > 0) out.set(record.slice(0, eq), record.slice(eq + 1));
    at += len;
  }
  return out;
}

/** A GitHub tarball's tree, its first folder (`owner-repo-sha/`) taken off, and the commit its global header names. */
export function untar(tar: Uint8Array): Fetched {
  const tree: Tree = { files: new Map(), dirs: new Set([""]), links: new Set() };
  let commit = "";
  let longName: string | undefined;
  let paxPath: string | undefined;
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "g") {
      commit = pax(body).get("comment") ?? commit;
      continue;
    }
    if (type === "x") {
      paxPath = pax(body).get("path");
      continue;
    }
    if (type === "L") {
      longName = field(body, 0, body.length);
      continue;
    }
    const prefix = field(header, 345, 155);
    const name = paxPath ?? longName ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    paxPath = undefined;
    longName = undefined;
    const parts = name.split("/").filter((p) => p !== "" && p !== ".");
    if (parts.some((p) => p === "..")) continue;
    const path = parts.slice(1).join("/");
    if (path === "") continue;
    for (let i = 2; i < parts.length; i++) tree.dirs.add(parts.slice(1, i).join("/"));
    if (type === "5") tree.dirs.add(path);
    else if (type === "0" || type === "\0" || type === "7") tree.files.set(path, body.slice());
    else if (type === "1" || type === "2") tree.links.add(path);
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new ToolError("failed", "The source's tarball doesn't say which commit it is.");
  return { commit, tree };
}

const join = (...parts: string[]) => parts.filter(Boolean).join("/");
const childrenOf = (tree: Tree, dir: string) => {
  const names = new Set<string>();
  const prefix = dir === "" ? "" : `${dir}/`;
  for (const p of [...tree.dirs, ...tree.files.keys(), ...tree.links]) {
    if (p !== dir && p.startsWith(prefix)) names.add(p.slice(prefix.length).split("/")[0] as string);
  }
  return [...names];
};
const realDir = (tree: Tree, p: string) => tree.dirs.has(p) && !tree.links.has(p);
const isSkill = (tree: Tree, dir: string) => realDir(tree, dir) && tree.files.has(join(dir, SKILL_FILE));
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The skill folders under `base`, in the hub's discovery order. */
function skillDirs(tree: Tree, base: string): string[] {
  if (isSkill(tree, base)) return [base];
  const out: string[] = [];
  for (const sub of ["skills", ".agents/skills", ".claude/skills", ""]) {
    const at = join(base, sub);
    if (!realDir(tree, at)) continue;
    out.push(...childrenOf(tree, at).map((n) => join(at, n)).filter((d) => isSkill(tree, d)).sort(cmp));
  }
  if (out.length === 0) {
    const stack: [string, number][] = [[base, 0]];
    while (stack.length > 0) {
      const [dir, depth] = stack.pop() as [string, number];
      if (depth > 4) continue;
      for (const n of childrenOf(tree, dir)) {
        const p = join(dir, n);
        if (n === ".git" || n === "node_modules" || !realDir(tree, p)) continue;
        if (isSkill(tree, p)) out.push(p);
        else stack.push([p, depth + 1]);
      }
    }
    out.sort(cmp);
  }
  return out;
}

/** The folder-relative paths of `dir`'s files, dot-files and dot-folders left out, sorted. */
function filesUnder(tree: Tree, dir: string): string[] {
  const prefix = dir === "" ? "" : `${dir}/`;
  return [...tree.files.keys()]
    .filter((p) => p.startsWith(prefix))
    .map((p) => p.slice(prefix.length))
    .filter((rel) => !rel.split("/").some((part) => part.startsWith(".")))
    .sort(cmp);
}

/** The skills in a fetched tree, under the source's path; `want` keeps one of them. */
export function find(tree: Tree, source: Source, repoName: string, want?: string): Found[] {
  const base = source.path;
  // Each folder from the repo's top down to the source's path is a real one.
  let at = "";
  for (const part of source.path.split("/").filter(Boolean)) {
    at = join(at, part);
    if (!realDir(tree, at)) throw refused(`The source has no folder ${source.path} (a link is not one).`);
  }
  if (!realDir(tree, base)) throw refused(`The source has no folder ${source.path}.`);
  const out: Found[] = [];
  for (const dir of skillDirs(tree, base)) {
    const md = new TextDecoder().decode(tree.files.get(join(dir, SKILL_FILE)) ?? new Uint8Array());
    const fromFolder = dir === "" ? repoName : dir.split("/").pop();
    const fm = frontmatter(md).name;
    const name = fm !== undefined && isSkillName(fm) ? fm : fromFolder !== undefined && isSkillName(fromFolder.toLowerCase()) ? fromFolder.toLowerCase() : undefined;
    if (name === undefined || out.some((f) => f.name === name) || (want !== undefined && want !== name)) continue;
    const prefix = dir === "" ? "" : `${dir}/`;
    const link = [...tree.links].filter((p) => p.startsWith(prefix)).sort(cmp)[0];
    if (link !== undefined) {
      throw new ToolError(
        "invalid",
        `${name} holds a link, ${link.slice(prefix.length)}: fleetd installs no links, which could reach outside the skill.`,
        "Ask the source's owner to commit the file itself, or install another skill.",
      );
    }
    const listed = filesUnder(tree, dir);
    if (listed.length > SKILL_FILES_CAP) throw refused(`${name} has more than ${SKILL_FILES_CAP} files.`);
    let bytes = 0;
    const files: [string, Uint8Array][] = listed.map((f) => {
      const data = tree.files.get(join(dir, f)) as Uint8Array;
      bytes += data.length;
      return [f, data];
    });
    if (bytes > SKILL_BYTES_CAP) throw refused(`${name} is past ${SKILL_BYTES_CAP / 1024} KB.`);
    out.push({ name, path: dir, files });
  }
  if (out.length === 0) {
    throw want !== undefined ? refused(`The source has no skill called ${want}.`) : refused("The source has no skill: no folder with a SKILL.md.");
  }
  return out;
}

/** A source's repo name, as the hub names a skill at a repo's top. */
export const repoNameOf = (source: Source) => source.url.replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:]/).pop() ?? "";
