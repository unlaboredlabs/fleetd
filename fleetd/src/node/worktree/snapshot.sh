# Run with bash at the worktree root. Optional pathspecs follow --. GIT_INDEX_FILE
# may name a saved starting index. Only our private copy and its lock are written.
set -eo pipefail
export LC_ALL=C
real=$(git rev-parse --path-format=absolute --git-path index)
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
export GIT_INDEX_FILE="$d/index"

# Suppress line-ending warnings, including Git's default, but keep strict checks.
crlf=()
if [[ $(git config --default warn --get core.safecrlf) == [Ww][Aa][Rr][Nn] ]]; then crlf=(-c core.safecrlf=false); fi

# Return failure only for a racing file. A truncation can kill a mapped read
# with SIGBUS before Git gets to release the lock. Other errors end the save.
try_git() {
  local status=0 nl=$'\n' race access err
  git "${crlf[@]}" "$@" 2>"$d/error" || status=$?
  err=$(<"$d/error")
  if (( status == 0 )); then
    # A successful scan can skip a directory or ignore file. Git also
    # reports lstat errors via ls-files and bare perror paths via diff-files.
    access="(warning: (could not open directory|unable to access)|error: cannot lstat) '.*'"
    if [[ $1 == diff-files && $err != warning:* ]]; then access='.*'; fi
    access+=': (Permission denied|Input/output error|No space left on device)'
    if [[ $err =~ (^|$nl)$access($nl|$) ]]; then cat "$d/error" >&2; exit 1; fi
    return 0
  fi
  rm -f "$GIT_INDEX_FILE.lock" || exit 1
  # Match across lines: Git prints raw filenames, including embedded newlines.
  race='(fatal: confused by unstable object source data for [0-9a-f]+|error: short read while indexing .*|error: readlink\(.*: Invalid argument|(fatal: unable to stat |error: (open|readlink)\().*: No such file or directory)'
  if (( status == 128 + bus )) || [[ $err =~ (^|$nl)$race($nl|$) ]]; then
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
  git "${crlf[@]}" "$@"
}

# Size and modification time to nanoseconds, without reading a link target.
stamp=(-c '%s %y')
if [[ $OSTYPE == darwin* ]]; then stamp=(-f '%z %.9Fm'); fi

file_stamp() {
  stat "${stamp[@]}" "./$1" 2>"$d/error" || {
    [[ $(<"$d/error") == *': No such file or directory' ]] || { cat "$d/error" >&2; exit 1; }
  }
}

# A name may trade places with a link, vanish or return at any step.
# Each retry checks the entry itself, then tries every kind of file again.
stage_one() {
  local path=$1 mode oid i size copy before after
  for i in {1..20}; do
    before=$(file_stamp "$path")
    if [[ -z $before ]]; then
      finish_git update-index --force-remove -- "$path"
      return
    fi
    if readlink -n "./$path" 2>"$d/error" > "$d/link"; then
      oid=$(git hash-object -w --stdin < "$d/link")
      finish_git update-index --add --replace --cacheinfo "120000,$oid,$path"
      return
    fi
    if [[ -s $d/error ]]; then cat "$d/error" >&2; exit 1; fi
    if [[ ! -f $path ]]; then
      if try_git update-index --add --remove --replace -- "$path"; then return; fi
      continue
    fi
    rm -f "$d/file" "$d/check"
    for copy in "$d/file" "$d/check"; do
      # On the last try prefer a direct read for the second copy. Linux
      # ext4 serializes it with buffered writes. Bound it even if a log grows.
      if [[ $i == 20 && $copy == "$d/check" && $OSTYPE == linux* ]] && dd --version >/dev/null 2>&1; then
        size=${before%% *}
        if dd if="./$path" of="$copy" bs=1M count=$((size / 1048576 + 1)) iflag=direct,nofollow,nonblock status=none 2>"$d/error"; then
          continue
        fi
        case $(<"$d/error") in
          *": Invalid argument"|*": Operation not supported"|*": No such file or directory"|*": Too many levels of symbolic links") rm -f "$copy";;
          *) cat "$d/error" >&2; exit 1;;
        esac
      fi
      if ! cp -pP "./$path" "$copy" 2>"$d/error"; then
        case $(<"$d/error") in
          *": No such file or directory"|*": Too many levels of symbolic links") continue 2;;
          *"cannot read symbolic link "*": Invalid argument"|"cp: readlink: "*": Invalid argument") continue 2;;
        esac
        cat "$d/error" >&2
        exit 1
      fi
      # cp -P can capture a complete link after the live readlink missed it.
      if [[ -L $copy ]]; then
        oid=$(readlink -n "$copy" | git hash-object -w --stdin)
        finish_git update-index --add --replace --cacheinfo "120000,$oid,$path"
        return
      fi
    done
    after=$(file_stamp "$path")
    if [[ -z $after ]]; then
      finish_git update-index --force-remove -- "$path"
      return
    fi
    # Repeated overwrites can tear both reads in exactly the same place.
    # Require an unchanged stamp too, except for a growing log with a matching prefix.
    size=$(wc -c < "$d/file")
    copy="$d/check"
    if ! head -c "$((size))" "$d/check" | cmp - "$d/file" >/dev/null; then
      # cmp exits 1 on a difference and may close the pipe early (SIGPIPE).
      [[ ${PIPESTATUS[*]} == "0 1" || ${PIPESTATUS[*]} == "141 1" ]] || exit 1
    elif [[ $size -ge ${before%% *} && ( $before == "$after" || ${after%% *} -gt ${before%% *} ) ]]; then
      copy="$d/file"
    fi
    # If the writer never pauses, keep the last copy and save the other edits.
    if [[ $copy == "$d/check" && $i != 20 ]]; then sleep 0.02; continue; fi
    mode=100644
    if [[ -x $d/file ]]; then mode=100755; fi
    oid=$(git "${crlf[@]}" hash-object -w --path="$path" --stdin < "$copy")
    finish_git update-index --add --replace --cacheinfo "$mode,$oid,$path"
    return
  done
  echo "Could not read '$path' while saving" >&2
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
if ! try_git add -A --no-warn-embedded-repo "$@"; then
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
