/** A worktree as a tree id, on the agent's machine or in its box. A build may remove a file
 * between git listing it and reading it. Retry only that race, always from a fresh index.
 * A partial add could silently lose an unreadable file, so never write its tree. */
export const SNAPSHOT_TREE = String.raw`set -e
real=$(git rev-parse --path-format=absolute --git-path index)
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
export GIT_INDEX_FILE="$d/index"
for attempt in 1 2 3 4 5; do
  if [ -e "$real" ]; then cp -p "$real" "$d/index"; else rm -f "$d/index"; fi
  if [ "$attempt" = 1 ]; then
    if err=$(LC_ALL=C git add -A 2>&1); then break; else status=$?; fi
  else
    # Freeze the names once. update-index --remove accepts a name that
    # disappeared before stat, so even a build that never stops can be saved.
    # diff-files treats children below a new symlink as deleted without following it.
    if [ "$attempt" = 2 ]; then git diff-files --diff-filter=D --name-only -z > "$d/deleted"; fi
    git update-index --force-remove -z --stdin < "$d/deleted"
    if [ "$attempt" = 2 ]; then
      git -c core.quotePath=true ls-files --modified > "$d/new"
      git -c core.quotePath=true ls-files --others --exclude-standard >> "$d/new"
      # Both commands use Git's C quoting. Strip the slash on embedded repos.
      sed 's|/$||; s|/"$|"|' "$d/new" > "$d/paths"
    fi
    if err=$(LC_ALL=C git update-index --add --remove --replace --stdin < "$d/paths" 2>&1); then break; else status=$?; fi
  fi
  if [ "$attempt" = 5 ] || ! printf '%s\n' "$err" | grep -Eq '^(fatal: unable to stat |error: open\().*: No such file or directory$'; then
    printf '%s\n' "$err" >&2
    exit "$status"
  fi
done
git write-tree`;

/** Run the same script locally for a box's first copy or a push to the Mac. */
export async function snapshotTree(cwd: string, scratch?: string): Promise<string> {
  const child = Bun.spawn(["sh", "-c", SNAPSHOT_TREE], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(scratch && { TMPDIR: scratch }) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  if (code !== 0) throw new Error(`git snapshot failed: ${err.trim().slice(-600)}`);
  return out.trim();
}
