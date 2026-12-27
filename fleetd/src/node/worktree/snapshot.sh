# Run with bash at the worktree root. Optional pathspecs follow --. GIT_INDEX_FILE
# may name a saved starting index. Only our private copy and its lock are written.
set -eo pipefail
export LC_ALL=C
real=$(git rev-parse --path-format=absolute --git-path index)
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
export GIT_INDEX_FILE="$d/index"

# Return failure only for a racing file. A truncation can kill a mapped read
# with SIGBUS before Git gets to release the lock. Other errors end the save.
try_git() {
  local status=0 nl=$'\n' race
  git "$@" 2>"$d/error" || status=$?
  # Git can skip a whole directory with just a warning, even on a successful
  # add or ls-files. Never let a racing file mask a permission failure.
  # diff-files reports a bare path. In add's errors a line ending in
  # ": Permission denied" can be part of a filename printed across lines.
  local denied="(warning: could not open directory '.*/'|error: cannot lstat '.*'): Permission denied"
  if [[ $1 == diff-files ]]; then denied='.*: Permission denied'; fi
  if [[ -s $d/error && $(<"$d/error") =~ (^|$nl)$denied($nl|$) ]]; then
    cat "$d/error" >&2
    exit 1
  fi
  if (( status == 0 )); then return 0; fi
  rm -f "$GIT_INDEX_FILE.lock" || exit 1
  # Match across lines: Git prints raw filenames, including embedded newlines.
  race='(fatal: confused by unstable object source data for [0-9a-f]+|error: short read while indexing .*|error: readlink\(.*: Invalid argument|(fatal: unable to stat |error: (open|readlink)\().*: No such file or directory)'
  if (( status == 128 + bus )) || [[ $(<"$d/error") =~ (^|$nl)$race($nl|$) ]]; then
    return 1
  fi
  cat "$d/error" >&2
  exit "$status"
}

# Even writing the index can re-read files with the index's timestamp. If
# that races a truncation, keep the staged entries without their stat cache.
finish_git() {
  if try_git "$@"; then return; fi
  git ls-files --stage -z > "$d/entries"
  rm -f "$GIT_INDEX_FILE"
  git update-index -z --index-info < "$d/entries"
  git "$@"
}

# stat without -L checks the entry itself in one lookup. Separate -e and -L
# tests can miss a name swapped atomically between a dangling link and a file.
missing() {
  ! stat "./$1" >/dev/null 2>"$d/error" && grep -q 'No such file or directory$' "$d/error"
}

# Give a reused name another try, or feed one verified copy to Git with the
# real checkout's attributes and filters.
stage_one() {
  local path=$1 mode oid i size copy probe
  for i in 1 2 3; do
    if missing "$path"; then
      finish_git update-index --force-remove -- "$path"
      return
    fi
    if [[ ! -L $path && ! -f $path ]]; then
      if try_git update-index --add --remove --replace -- "$path"; then return; fi
      continue
    fi
    rm -f "$d/file" "$d/check"
    for copy in "$d/file" "$d/check"; do
      if ! cp -pP "./$path" "$copy" 2>"$d/error"; then
        if grep -q 'No such file or directory$' "$d/error"; then continue 2; fi
        if ! grep -Eq 'cannot read symbolic link .*: Invalid argument$|Too many levels of symbolic links$' "$d/error"; then
          cat "$d/error" >&2
          exit 1
        fi
        # A link can replace a file between every stat and open in cp.
        # Probe the name directly: one readlink captures a whole target.
        copy="./$path"
      elif [[ ! -L $copy ]]; then
        continue
      fi
      for probe in 1 2 3 4 5; do
        if readlink -n "$copy" > "$d/link"; then
          oid=$(git hash-object -w --stdin < "$d/link")
          finish_git update-index --add --replace --cacheinfo "120000,$oid,$path"
          return
        fi
      done
      continue 2
    done
    # Compare content even within one clock tick. A log may have grown.
    size=$(wc -c < "$d/file")
    if ! head -c "$((size))" "$d/check" | cmp -s - "$d/file"; then
      if (( i < 3 )); then sleep 0.02; fi
      continue
    fi
    mode=100644
    if [[ -x $d/file ]]; then mode=100755; fi
    oid=$(git hash-object -w --path="$path" --stdin < "$d/file")
    finish_git update-index --add --replace --cacheinfo "$mode,$oid,$path"
    return
  done
  if missing "$path"; then
    finish_git update-index --force-remove -- "$path"
    return
  fi
  echo "Could not read a consistent copy of '$path' while saving" >&2
  exit 1
}

# update-index commits a batch atomically. Split only a failed batch, keeping
# the successful halves staged. --remove handles files already gone at stat.
stage() {
  local start=$1 count=$2 half
  printf '%s\0' "${paths[@]:start:count}" > "$d/batch"
  if try_git update-index --add --remove --replace -z --stdin < "$d/batch"; then return; fi
  if (( count == 1 )); then
    stage_one "${paths[start]}"
  else
    half=$((count / 2))
    stage "$start" "$half"
    stage "$((start + half))" "$((count - half))"
  fi
}

bus=$(kill -l BUS)
if [[ -e $real ]]; then cp -p "$real" "$GIT_INDEX_FILE"; fi
: > "$d/start"
if ! try_git add -A "$@"; then
  # Freeze the list once. Children under a replacement symlink are deletions.
  try_git diff-files --diff-filter=D --name-only -z "$@" > "$d/deleted"
  git update-index --force-remove -z --stdin < "$d/deleted"
  try_git ls-files --modified -z "$@" > "$d/paths"
  try_git ls-files --others --exclude-standard -z "$@" >> "$d/paths"
  paths=()
  while IFS= read -r -d '' p; do paths+=("${p%/}"); done < "$d/paths"
  if (( ${#paths[@]} )); then stage 0 "${#paths[@]}"; fi
fi
# Git can successfully stage a torn read, especially for small or filtered
# files. Date the index from before staging so Git also checks content when
# the file and index timestamps would otherwise look clean.
touch -c -r "$d/start" "$GIT_INDEX_FILE"
try_git diff-files --name-status --diff-filter=MDT -z "$@" > "$d/verify"
while IFS= read -r -d '' status && IFS= read -r -d '' p; do
  if [[ $status == D ]]; then
    finish_git update-index --force-remove -- "$p"
  else
    stage_one "$p"
  fi
done < "$d/verify"
finish_git write-tree
