// Reading a file, or listing a folder, for the first time since it changed marks when it was read (its access time). On
// ext4 that is a write to the disk's journal, which waits as long as the disk is busy: a node that read the servers of a
// session it had just written was held up for most of a second, every agent of the machine with it. The node's home
// needs no such marks, and one flag on a folder (chattr's `A`) turns them off for all that is made in it from then on.
import { spawn } from "node:child_process";

// The home's own flag goes last and says all of it is done, so only the first start on a home there already does more
// than look. What agents work in (`worktrees`, `tmp`) is not walked; their new folders take the flag from these two.
const SCRIPT = `
cd "$1" || exit 0
flags=$(lsattr -d . 2>/dev/null) || exit 0
case "\${flags%% *}" in *A*) exit 0 ;; esac
find . -xdev -mindepth 1 -maxdepth 2 \\( -path './worktrees/*' -o -path './tmp/*' \\) -prune -o \\( -type d -o -type f \\) -exec chattr -f +A {} +
chattr -f +A .
`;

/** Turns off the marks of reading under the node's `home`, by a program of its own. A disk or machine without the flag
 * (a Mac, a tmpfs) stays as it was. */
export function unmarkedReads(home: string): Promise<void> {
  if (process.platform !== "linux") return Promise.resolve();
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", SCRIPT, "sh", home], { stdio: "ignore" });
    child.once("error", () => resolve()).once("exit", () => resolve());
  });
}
