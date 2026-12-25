// Reading a file, or listing a folder, for the first time since it changed marks when it was read (its access time). On
// ext4 that is a write to the disk's journal, which waits as long as the disk is busy: a node that read the servers of a
// session it had just written was held up for most of a second, every agent of the machine with it. The node's home
// needs no such marks, and one flag on a folder (chattr's `A`) turns them off for all that is made in it from then on.
import { spawn } from "node:child_process";

// Level by level, the home itself first: whatever the node makes meanwhile is in a folder that already has the flag, or
// is there to be seen as its own level is listed. Five levels hold what the node reads (a Google sign-in's token is
// among the deepest); what lies deeper is the agents' programs' own, as is what is in `worktrees`, `tmp`, an agent's home and
// a preview, which are not walked: their new folders take the flag. The file at the end says all of it is done, so later
// starts only look.
const SCRIPT = `
cd "$1" || exit 0
flags=$(lsattr -d . 2>/dev/null) || exit 0
case "\${flags%% *}" in *A*) [ -e .unmarked-reads ] && exit 0 ;; esac
for level in 0 1 2 3 4 5; do
  find . -xdev -mindepth $level -maxdepth $level \\( -path './worktrees/*' -o -path './tmp/*' -o -path './homes/*/*/*' -o -path './previews/*/*/*' \\) -prune -o \\( -type d -o -type f \\) -exec chattr -f +A {} +
done
: > .unmarked-reads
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
