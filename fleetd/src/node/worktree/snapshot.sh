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
  local status
  if git "$@" 2>"$d/error"; then return 0; else status=$?; fi
  rm -f "$GIT_INDEX_FILE.lock" || exit 1
  if (( status == 128 + bus )) || grep -Eq '^(fatal: confused by unstable object source data for [0-9a-f]+$|error: short read while indexing |error: readlink\(.*: Invalid argument$|(fatal: unable to stat |error: (open|readlink)\().*: No such file or directory$)' "$d/error"; then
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

# Give a reused name another try, or feed one verified copy to Git with the
# real checkout's attributes and filters.
stage_one() {
  local path=$1 mode oid i size
  for i in 1 2 3; do
    if [[ ! -e $path && ! -L $path ]]; then
      finish_git update-index --force-remove -- "$path"
      return
    fi
    if [[ -f $path && ! -L $path ]]; then
      rm -f "$d/file"
      if cp -pP "./$path" "$d/file" 2>"$d/error"; then
        if [[ ! -L $d/file && -f $path && ! -L $path ]]; then
          # An in-place write can cross a copy within one filesystem clock tick.
          # Read those bytes again, allowing a log to have grown past them.
          size=$(wc -c < "$d/file")
          if ! head -c "$((size))" "./$path" 2>"$d/error" | cmp -s - "$d/file"; then
            if [[ -s $d/error ]] && ! grep -q 'No such file or directory' "$d/error"; then
              cat "$d/error" >&2
              exit 1
            fi
            if (( i < 3 )); then sleep 0.02; fi
            continue
          fi
          mode=100644
          if [[ -x $d/file ]]; then mode=100755; fi
          oid=$(git hash-object -w --path="$path" --stdin < "$d/file")
          finish_git update-index --add --replace --cacheinfo "$mode,$oid,$path"
          return
        fi
      elif ! grep -q 'No such file or directory' "$d/error"; then
        cat "$d/error" >&2
        exit 1
      fi
    fi
    if try_git update-index --add --remove --replace -- "$path"; then return; fi
  done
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
  git diff-files --diff-filter=D --name-only -z "$@" > "$d/deleted"
  git update-index --force-remove -z --stdin < "$d/deleted"
  git ls-files --modified -z "$@" > "$d/paths"
  git ls-files --others --exclude-standard -z "$@" >> "$d/paths"
  paths=()
  while IFS= read -r -d '' p; do paths+=("${p%/}"); done < "$d/paths"
  if (( ${#paths[@]} )); then stage 0 "${#paths[@]}"; fi
fi
# Git can successfully stage a torn read, especially for small or filtered
# files. Date the index from before staging so Git also checks content when
# the file and index timestamps would otherwise look clean.
touch -c -r "$d/start" "$GIT_INDEX_FILE"
git diff-files --name-only --diff-filter=M -z "$@" > "$d/verify"
while IFS= read -r -d '' p; do
  if [[ -f $p && ! -L $p ]]; then stage_one "$p"; fi
done < "$d/verify"
finish_git write-tree
