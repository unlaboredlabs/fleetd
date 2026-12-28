// A bot's repo as the workspace keeps it when its computer goes: its whole Git history as one Git bundle, made by the
// node that has it (`history_copy`) and put back as the folder's `.git` on another (`history_restore`). The folder's
// copy (shared/folder_copy.ts) brings its files. The bundle alone is enough to put the repo back: what isn't a ref in
// Git is one in it, under the names below. Pure: the node, the engine and fleetd cloud read it alike.

/** The most bytes one `history_copy` answer, or one `history_restore` call, carries. */
export const HISTORY_PIECE = 4 * 1024 * 1024;

/** The largest history that is brought. */
export const HISTORY_MAX_BYTES = 4 * 1024 * 1024 * 1024;

/** The bundle's own refs: the branch checked out in the folder (its name follows), the commit of a folder on none, and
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
