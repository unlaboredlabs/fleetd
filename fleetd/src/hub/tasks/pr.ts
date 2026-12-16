// Which PR a write task's result links (D67). The host's PR for the task's branch
// is the answer; a URL in the report counts only when the host can't be read, and only one on the project's own
// remote. A URL is never taken for being the last one in the text. Also the remote forms of fleetd-contracts'
// projects.rs (`short_remote`, `github_repo`) that the lookup reads.
import type { ProjectRef, ProjectRepo, Task } from "../../shared/contracts.ts";
import { rateLimited } from "../train/budget.ts";
import { prUrls } from "./render.ts";

/** Why the host gave no answer for a branch's PR (ports.rs `BranchPrError`). */
export type BranchPrError =
  /** It couldn't be reached now (network, timeout, a 5xx, a rate limit): ask again later. */
  | { kind: "unread"; why: string }
  /** It refused, and asking again won't change that (gh not logged in or missing, a 404): the lead is told why. */
  | { kind: "refused"; why: string }
  /** fleetd has no reader for the host. */
  | { kind: "no_reader" };

/** Each step of a finished task's PR lookup: reading its report, its `origin`, the host. */
export const PR_LOOKUP_TIMEOUT_MS = 60_000;
/** When a lookup with no answer yet is given up on, after its task ended. */
export const PR_LOOKUP_GIVE_UP_MS = 24 * 3600_000;
/** The thread's newest actions the lookup reads for a PR URL. */
export const PR_ACTIONS = 30;
/** How long the node may take to say a checkout's `origin`, in seconds. */
export const ORIGIN_TIMEOUT_SEC = 15;

/** A PR of the branch as GitHub lists it (`pulls?head=…&state=all`). */
export type BranchPull = { number: number; state: string; merged?: boolean; merged_at?: string | null };

/** The branch's PR among GitHub's answer for it in `repo` ("owner/name"): the open one, else a merged one. */
export function openElseMerged(repo: string, pulls: readonly BranchPull[]): string | undefined {
  const pull = pulls.find((p) => p.state === "open") ?? pulls.find((p) => p.merged === true || (p.merged_at ?? null) !== null);
  return pull ? `https://github.com/${repo}/pull/${pull.number}` : undefined;
}

/** A PR GitHub lists open in a repo (`pulls?state=open`), as the writer's lookup reads it. */
export type OpenHeadPull = { number: number; draft?: boolean; head: { ref: string; repo?: { full_name: string } | null } };

/**
 * Whether a PR from `headRef` is the writer's: from its own branch, or from any other under the same
 * `<prefix>T<n>-` (`fleetd/T7-pricing-2`, `fleetd/T7-cloud-pin`), so a second PR in any of the bot's repos is its too.
 * A branch with no `T<n>-` of its task in it keeps the older rule: the branch itself, or `<branch>-<anything>`.
 */
export function writersBranch(taskId: string, branch: string, headRef: string): boolean {
  if (headRef === branch) return true;
  const at = branch.indexOf(`${taskId}-`);
  const own = at >= 0 && (at === 0 || !/[A-Za-z0-9]/.test(branch[at - 1]!)) ? branch.slice(0, at + taskId.length + 1) : `${branch}-`;
  return headRef.length > own.length && headRef.startsWith(own);
}

/**
 * The writer's newest open, non-draft PR in `repo` from another of its branches (`writersBranch`), not a fork's: a
 * resumed writer's second PR, once the one of its own branch merged. `open` as GitHub lists it, newest first.
 */
export function writersOpenPr(repo: string, taskId: string, branch: string, open: readonly OpenHeadPull[]): string | undefined {
  const pull = open.find(
    (p) => p.draft !== true && p.head.ref !== branch && writersBranch(taskId, branch, p.head.ref) && p.head.repo?.full_name.toLowerCase() === repo.toLowerCase(),
  );
  return pull ? `https://github.com/${repo}/pull/${pull.number}` : undefined;
}

/** "github.com/acme/shop" from any form of a remote URL: https, ssh, scp-like `git@host:path`, with or without `.git`. */
export function shortRemote(url: string): string {
  let u = url.trim().replace(/\/+$/, "");
  if (u.endsWith(".git")) u = u.slice(0, -4);
  if (u.startsWith("git@")) {
    const rest = u.slice(4);
    const colon = rest.indexOf(":");
    if (colon >= 0) return `${rest.slice(0, colon)}/${rest.slice(colon + 1)}`;
  }
  for (const scheme of ["https://", "http://", "ssh://git@", "ssh://", "git://"]) {
    if (u.startsWith(scheme)) {
      const rest = u.slice(scheme.length);
      const at = rest.lastIndexOf("@");
      return at >= 0 ? rest.slice(at + 1) : rest;
    }
  }
  return u;
}

const REPO = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;

/** GitHub refuses "." and ".." as repo names. */
export function isRepo(repo: string): boolean {
  const m = REPO.exec(repo);
  return m !== null && m[2] !== "." && m[2] !== "..";
}

/** The GitHub repository ("owner/name") in a URL, `github.com/o/r`, `git@github.com:o/r.git` or `o/r`. */
export function githubRepo(text: string): string | undefined {
  const t = text.trim();
  const short = shortRemote(t);
  let path: string | undefined;
  const rest = short.startsWith("github.com/") ? short.slice(11) : short.startsWith("www.github.com/") ? short.slice(15) : undefined;
  if (rest !== undefined) path = rest.split("/").slice(0, 2).join("/");
  else if (!t.includes(":") && !t.includes(".") && !t.startsWith("/")) path = short;
  if (path === undefined) return undefined;
  if (path.endsWith(".git")) path = path.slice(0, -4);
  return isRepo(path) ? path : undefined;
}

/**
 * `host` is the host's answer for the branch (an Error when it wasn't read); `remote` the project's `origin`,
 * shortened; `texts` the report, read in order.
 */
export function taskPrUrl(host: string | undefined | Error, remote: string | undefined, texts: string[]): string | undefined {
  if (!(host instanceof Error)) return host;
  if (remote === undefined) return undefined;
  return prUrls(texts).findLast((url) => onRemote(url, remote));
}

type PrivatePublication = {
  privateGit: { order: string; project: ProjectRef; branch: string } | undefined;
  privatePr: string | undefined;
};

export function privateTaskPr(bench: PrivatePublication, task: Pick<Task, "kind" | "projectRef" | "workstreamId" | "taskId" | "branch">) {
  const target = bench.privateGit;
  if (target && task.kind === "write" && task.workstreamId === target.order && task.projectRef.machineId === target.project.machineId &&
      task.projectRef.projectId === target.project.projectId && task.branch === target.branch && target.branch === `fleetd/${task.taskId}-bench`) {
    return bench.privatePr;
  }
}

/** A host's non-2xx answer to a branch's PR lookup: a 5xx, a rate limit or no status is worth asking again. */
export function hostError(status: number, message: string): BranchPrError {
  const why = `GitHub answered ${status}: ${message}`;
  return status >= 400 && status < 500 && !rateLimited(status, message) ? { kind: "refused", why } : { kind: "unread", why };
}

/** Whether `url` is on `remote`: the same host and the same repo path. A port on either side is ignored. */
export function onRemote(url: string, remote: string): boolean {
  const u = hostAndPath(url);
  const r = hostAndPath(remote);
  if (!u || !r || u[0] !== r[0]) return false;
  return u[1].startsWith(r[1]) && u[1].slice(r[1].length).startsWith("/");
}

function hostAndPath(text: string): [string, string] | undefined {
  const short = shortRemote(text).toLowerCase();
  const slash = short.indexOf("/");
  if (slash < 0) return undefined;
  let host = short.slice(0, slash).split(":")[0] ?? "";
  if (host.startsWith("www.")) host = host.slice(4);
  const path = short.slice(slash + 1).replace(/^\/+|\/+$/g, "");
  return host !== "" && path !== "" ? [host, path] : undefined;
}

/** The PR is in the repo: its URL is on the repo's remote (`github.com/acme/api/pull/3` on `github.com/acme/api`). */
export function holdsPr(repo: ProjectRepo, pr: string): boolean {
  const short = shortRemote(pr).toLowerCase();
  return repo.repoKey !== undefined && short.startsWith(`${repo.repoKey.toLowerCase()}/`);
}
