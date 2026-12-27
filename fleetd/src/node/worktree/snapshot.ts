/** A worktree as a tree id, on the agent's machine or in its box. A build can remove or
 * rewrite a file while Git reads it. Retry those races from a fresh index.
 * A partial add could silently lose an unreadable file, so never write its tree. */
export const SNAPSHOT_TREE = String.raw`set -e
real=$(git rev-parse --path-format=absolute --git-path index)
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
export GIT_INDEX_FILE="$d/index"
copy=0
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
      git ls-files --modified -z > "$d/paths"
      git ls-files --others --exclude-standard -z >> "$d/paths"
    fi
    # Git can read a mapped file twice and see different bytes. In that case
    # give it private copies of the regular files, preserving Git's filters.
    if err=$(LC_ALL=C bash -e -s -- "$d" "$copy" 2>&1 <<'STAGE'
d=$1
if [[ $2 = 1 ]]; then rm -rf "$d/files"; fi
: > "$d/live"
: > "$d/copied"
while IFS= read -r -d '' p; do
  p=${"$"}{p%/}
  if [[ $2 = 1 && -f $p && ! -L $p ]]; then
    dest="$d/files/$p"
    mkdir -p "${"$"}{dest%/*}"
    if cp -pP "./$p" "$dest" 2>"$d/error"; then
      printf '%s\0' "$p" >> "$d/copied"
      continue
    fi
    if [[ -e $p || -L $p ]] || ! grep -q 'No such file or directory' "$d/error"; then
      cat "$d/error" >&2
      exit 1
    fi
  fi
  printf '%s\0' "$p" >> "$d/live"
done < "$d/paths"
git update-index --add --remove --replace -z --stdin < "$d/live"
if [ -s "$d/copied" ]; then
  git --work-tree="$d/files" update-index --add --remove --replace -z --stdin < "$d/copied"
fi
STAGE
    ); then break; else status=$?; fi
  fi
  if [ "$attempt" != 5 ]; then
    # Truncation during a mapped read can also give Git SIGBUS.
    if [ "$status" = 135 ] || printf '%s\n' "$err" | grep -Eq '^(fatal: confused by unstable object source data for [0-9a-f]+$|error: short read while indexing )'; then
      copy=1
      continue
    fi
    if printf '%s\n' "$err" | grep -Eq '^(fatal: unable to stat |error: open\().*: No such file or directory$'; then continue; fi
  fi
  printf '%s\n' "$err" >&2
  exit "$status"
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
