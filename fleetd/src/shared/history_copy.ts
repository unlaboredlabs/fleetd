// A bot's repo as the workspace keeps it when its computer goes: its whole Git history as one Git bundle, made by the
// node that has it (`history_copy`) and put back as the folder's `.git` on another (`history_restore`). The folder's
// copy (shared/folder_copy.ts) brings its files. The bundle alone is enough to put the repo back: what isn't a ref in
// Git is one in it, under the names below. Pure: the node, the engine and fleetd cloud read it alike.

/** The most bytes one `history_copy` answer, or one `history_restore` call, carries. */
export const HISTORY_PIECE = 4 * 1024 * 1024;

/** The largest history that is brought. */
export const HISTORY_MAX_BYTES = 4 * 1024 * 1024 * 1024;

/** The bundle's own refs: the branch checked out in the folder (its name follows; one with no commit yet isn't among the
 * branches), the commit of a folder on none, and
 * each stash, the newest 0. Gone once the repo is back. */
export const HISTORY_HEAD = "refs/fleetd/head/";
export const HISTORY_DETACHED = "refs/fleetd/detached";
export const HISTORY_STASH = "refs/fleetd/stash/";
/** The commit of a worktree on no branch, by its hash; it stays in the repo that is put back, so Git keeps it. */
export const HISTORY_WORKTREE = "refs/fleetd/archive/";

/** "512 MB", "1.5 GB". */
export const historySize = (bytes: number): string => {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${Number((mb / 1024).toFixed(1))} GB` : `${Math.floor(mb)} MB`;
};

/** The remotes not on the computer itself, from `git config -z --get-regexp '^remote\\..*\\.url$'`: a path or a file://
 * address goes with the computer. */
export const awayRemotes = (config: string): string[] => {
  const remotes = new Map<string, boolean>();
  for (const entry of config.split("\0").filter(Boolean)) {
    const [key, url] = [entry.slice(0, entry.indexOf("\n")), entry.slice(entry.indexOf("\n") + 1)];
    const name = key.slice("remote.".length, -".url".length);
    // As git tells them apart: `scheme://`, or `host:path` with no slash before the colon.
    remotes.set(name, remotes.get(name) !== false && !/^file:/i.test(url) && /^[^/]+:/.test(url));
  }
  return [...remotes].filter(([, away]) => away).map(([name]) => name);
};
