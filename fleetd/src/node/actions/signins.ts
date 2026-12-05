// A project's browser profile from before its sign-ins were kept in the workspace (D221, D310): the profile its lead's
// browser sessions kept, under `<node home>/browser/kept/<id>` (or where it was before, until the node's start moves
// it: own_homes.ts). The next session of its lead or a person's screen of it imports it and it goes
// (browser/index.ts `legacy`); it goes too when the project does.
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { unmovedProfile } from "../own_homes.ts";

/** The folder a project's kept profile lives in; none for an id a path can't hold. */
export function keptDir(home: string, projectId: string): string | undefined {
  const plain = !!projectId && projectId.length <= 128 && !projectId.startsWith(".") && /^[A-Za-z0-9._-]+$/.test(projectId);
  if (!plain) return undefined;
  return unmovedProfile(home, projectId) ?? join(home, "browser", "kept", projectId);
}

/** Whether a project keeps sign-ins on this machine (`project_worktrees`' `signinsKept`). */
export function signinsKept(home: string, projectId: string): boolean {
  const dir = keptDir(home, projectId);
  return !!dir && existsSync(dir) && statSync(dir).isDirectory();
}

/** Deletes a project's kept profile from before, where it is and where it was before it moved; throws why it stays. */
export function dropLegacyProfile(home: string, projectId: string): void {
  const dir = keptDir(home, projectId);
  if (!dir) return;
  for (const d of new Set([dir, join(home, "browser", "kept", projectId)])) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch (error) {
      throw new Error(`bot ${projectId}'s browser profile from before stays: cannot delete ${d}: ${(error as Error).message}`);
    }
  }
}
