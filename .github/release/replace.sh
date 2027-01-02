#!/usr/bin/env bash
# Puts files on a GitHub release that is already read, each under its own name, so that whoever fetches one gets the
# old file or the new one whole, and a download already under way ends as it began.
#
#   .github/release/replace.sh <tag> <file>...
#   .github/release/replace.sh --over <read> <tag> <file>      only over the file it was made from (see below)
#   .github/release/replace.sh --mend <tag>      only what a killed call left (see the end of this comment)
#
# GitHub can't replace a file: `gh release upload --clobber` deletes the old one first and then sends the new, so for
# as long as that takes the name answers 404 and every download of the old file breaks off in the middle. On Dec 25 a
# visitor's Mac app stopped twice at 84 of 220 MB, and its address then answered 404 for two minutes. So here:
# 1. every new file goes up beside the old one, as `next-<time>-<id>-<name>`;
# 2. once all of them are there and whole, each pair changes names: the old file becomes `old-<time>-<id>-<name>` and
#    the new one takes its name. GitHub has no way to do the two at once, so the name is free for the 0.2 to 0.5 s
#    between them; what must never meet that reads an address that doesn't change (a pinned file, a build's own
#    release);
# 3. what was replaced stays that long that a download begun at the last moment still ends: 90 minutes, or 20 for a
#    file under 1 MB. The next call after that deletes it, with what a call that broke off left. A release holds 1000
#    files at most, so nothing stays longer.
# A file the release doesn't hold yet just goes up, and one it holds with the same bytes is left alone. When anything
# fails to go up, nothing is replaced. Two calls that cross end with one of the two files under the name, whole.
#
# A call killed between the two names leaves the name free. For a release's lists (`lists` below) that would stop every
# later publish, which signs nothing anew without what was signed before. So each call first gives such a name back to
# the file that had it last, as if the killed call had never begun: what it was putting there, its own retry or the next
# publish makes again. While GitHub refuses that, the call fails and changes nothing.
#
# A file made from what the release held (rollout.ts's list) must not undo what another call put there meanwhile. With
# `--over <read>`, where <read> is the file as it was read (empty: there was none), it takes the name only from that one:
# of two calls that read the same file, one gets the name, and the other changes nothing and exits 3, so that its caller
# reads again. GitHub renames a file whatever name it has by then, so looking first isn't enough. These calls, and the
# giving back above, take turns: the new file first takes the one name `turn` says, which GitHub gives to one file at a
# time, and only then does its call look and change the names; the new file's own name ends its turn. A call killed in
# its turn has its new file deleted by the next one after TURN_S, longer than a turn can take: whatever it still asks of
# GitHub then comes too late.
#
# Runs on Linux and macOS (its bash 3.2 too). Env: GH_TOKEN; GITHUB_REPOSITORY, where it isn't run in a checkout.
set -euo pipefail
usage="usage: replace.sh <tag> <file>... | --over <read> <tag> <file> | --mend <tag>"
mend_only=false over=""
if [ "${1:-}" = --mend ]; then mend_only=true; shift; fi
if [ "${1:-}" = --over ]; then over="${2:?$usage}"; shift 2; fi
to="${1:?$usage}"
shift
[ $# -gt 0 ] || [ "$mend_only" = true ] || exit 0
if [ -n "$over" ] && [ $# -ne 1 ]; then echo "$usage" >&2; exit 2; fi
if [ -n "${GITHUB_REPOSITORY:-}" ]; then export GH_REPO="${GH_REPO:-$GITHUB_REPOSITORY}"; fi
# Every call ends (net.sh); macOS has no `timeout`, and its jobs their own limits.
if command -v timeout >/dev/null; then
  # shellcheck source=.github/release/net.sh
  . "$(cd "$(dirname "$0")" && pwd)/net.sh"
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/up"
id="$$$RANDOM"
now() { date -u +%Y%m%dT%H%M%SZ; }
began="$(now)"

# short_try <command>...: caps NET_TRY at 20 s for small (< 1 MB) uploads without raising a smaller caller limit.
short_try() {
  local NET_TRY="${NET_TRY:-45}"
  if [ "$NET_TRY" -gt 20 ]; then NET_TRY=20; fi
  "$@"
}

# held <file>: the release's files as GitHub lists them, into <file>.json, and as `name digest size address` lines.
held() {
  gh release view "$to" --json assets > "$1.json" &&
    jq -r '.assets[]? | select((.state // "uploaded") == "uploaded") | "\(.name) \(.digest // "-") \(.size // "-") \(.apiUrl)"' "$1.json" > "$1"
}
# the <field> <name> <list>: that field of <name>'s line, empty when the release doesn't hold it.
the() { awk -v f="$1" -v n="$2" '$1 == n { print $f }' "$3"; }
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -c1-64; }
# still_read <name> <list>: whether <name> is still the file this call's was made from (--over), or was last, while
# another call is between its two names.
still_read() {
  local is
  is="$(awk -v n="$1" '
    $1 == n { has = $2 " " $3 }
    { name = $1 }
    sub(/^old-[0-9]+T[0-9]+Z-[0-9]+-/, "", name) && name == n && $1 > last { last = $1; was = $2 " " $3 }
    END { print has == "" ? was : has }' "$2")"
  if [ ! -s "$over" ]; then [ -z "$is" ]; return; fi
  [ "$is" = "sha256:$(sha "$over") $(wc -c < "$over" | tr -d ' ')" ] || [ "$is" = "- $(wc -c < "$over" | tr -d ' ')" ]
}
crossed() {
  echo "another write changed $1 on $to since it was read: this one changes nothing" >&2
  return 3
}
# side_by_side <command> <argument>...: the command for each argument, 6 at once; fails when one did.
side_by_side() {
  local run="$1"
  shift
  [ $# -gt 0 ] || return 0
  if [ "${BASH_VERSINFO[0]:-0}" -gt 4 ] || { [ "${BASH_VERSINFO[0]:-0}" -eq 4 ] && [ "${BASH_VERSINFO[1]:-0}" -ge 3 ]; }; then
    # Subshell keeps wait -n from reaping a caller's background job (put_small) and prevents a hung upload from
    # blocking the remaining slots. Each job marks its own failure and a plain `wait` drains the rest, because bash
    # 4.4-5.2 can return 127 from `wait -n` when two jobs exit together even though every job succeeded.
    local flag="$work/side-failed-$$-$RANDOM"
    rm -f "$flag"
    (
      running=0
      for arg in "$@"; do
        { "$run" "$arg" || : > "$flag"; } &
        running=$((running + 1))
        if [ "$running" -ge 6 ]; then
          wait -n || true
          running=$((running - 1))
        fi
      done
      wait
    )
    if [ -e "$flag" ]; then
      rm -f "$flag"
      return 1
    fi
    return 0
  fi
  local failed=0 pids=() pid
  for arg in "$@"; do
    "$run" "$arg" &
    pids+=("$!")
    if [ "${#pids[@]}" -ge 6 ]; then
      wait "${pids[0]}" || failed=1
      pids=("${pids[@]:1}")
    fi
  done
  for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" || failed=1; done
  return "$failed"
}

rename() { gh api -X PATCH "$1" -f "name=$2" --silent; }
remove() { gh api -X DELETE "$1" --silent || true; }
# refused <file>: whether what a failed call said, kept there, is GitHub's own no. After anything else it may have done it.
refused() { grep -q 'HTTP 4[0-9][0-9]' "$1"; }
# turn <name>: the name a new file has during its turn to become <name>. It is never due to be cleared away (3).
turn() { echo "next-99999999T999999Z-0-$1"; }
: "${TURN_S:=120}"
# take_turn <name> <address of the new file>: waits for it. SECONDS then counts from when it can have begun.
take_turn() {
  local list="$work/$1.turn" holder seen="" since=0 free=0 asked=0 rc
  SECONDS=0 NET_BUDGET=$((TURN_S + 120))
  while [ "$SECONDS" -lt "$NET_BUDGET" ]; do
    rc=0
    rename "$2" "$(turn "$1")" 2> "$work/$1.said" || rc=$?
    if [ "$rc" -eq 0 ]; then SECONDS=$((SECONDS - asked)); return 0; fi
    if held "$list"; then
      holder="$(the 4 "$(turn "$1")" "$list")"
      if [ "$holder" = "$2" ]; then SECONDS=$((SECONDS - asked)); return 0; fi
      if [ -z "$holder" ]; then
        free=$((free + 1))
        if [ "$free" -ge 4 ]; then break; fi
      elif [ "$holder" != "$seen" ]; then
        seen="$holder" since="$SECONDS"
      elif [ $((SECONDS - since)) -ge "$TURN_S" ]; then
        echo "::notice::a call was killed in its turn to replace $1 on $to: its new file goes" >&2
        remove "$holder"
      fi
    fi
    sleep 1
    if [ "$rc" -ne 124 ] && refused "$work/$1.said"; then asked="$SECONDS"; fi
  done
  cat "$work/$1.said" >&2
  echo "::error::the new $1 didn't get its turn on $to, so $1 wasn't changed" >&2
  return 1
}

# What no one takes off a release on purpose.
lists="release.signed release.json rollout.signed rollout.json phone.json SHA256SUMS changes.json"
# astray <list>: `name old-name` of each of `lists` whose name is free, with the file that had it last.
astray() {
  awk -v lists="$lists" '
    { at[$1] = 1; name = $1 }
    sub(/^old-[0-9]+T[0-9]+Z-[0-9]+-/, "", name) && $1 > last[name] { last[name] = $1 }
    END { n = split(lists, all, " "); for (i = 1; i <= n; i++) if (!(all[i] in at) && all[i] in last) print all[i], last[all[i]] }' "$1"
}
# give_back <name> <old-name>: a copy of the old file takes the name in a turn of its own, so that one asked for too late
# never puts an older file back.
give_back() {
  local name="$1" as="next-$began-${id}0-$1" over="$work/back/$1" got=0
  rm -rf "$work/back"
  mkdir "$work/back"
  gh release download "$to" -p "$2" -D "$work/back" --clobber && mv "$work/back/$2" "$over" && ln -s "$over" "$work/back/$as" || return 1
  short_try gh release upload "$to" "$work/back/$as" --clobber || return 1
  held "$work/held" || return 1
  swap "$name" "$as" || got=$?
  # Another call's file is there by now.
  [ "$got" -eq 0 ] || [ "$got" -eq 3 ]
}
mend() {
  local name was
  [ -n "$(astray "$work/held")" ] || return 0
  # Another call can be between the two names right now.
  sleep 2
  held "$work/held"
  astray "$work/held" > "$work/astray"
  while read -r name was; do
    echo "::notice::a call that was killed left $to without its $name: the last one gets its name back"
    # A shell of its own: the time a turn has isn't this call's.
    (give_back "$name" "$was") < /dev/null || true
  done < "$work/astray"
  held "$work/held"
  [ -n "$(astray "$work/held")" ] || return 0
  sleep 2
  held "$work/held"
  [ -n "$(astray "$work/held")" ] || return 0
  echo "::error::$to is still without its $(astray "$work/held" | awk '{ printf "%s%s", s, $1; s = ", " }'), so nothing there was changed; run it again" >&2
  return 1
}

# swap <name> <next-name>: the file up as <next-name> takes <name>.
swap() {
  local name="$1" list="$work/held" new was="" at try stamp cut=false rc
  new="$(the 4 "$2" "$list")"
  if [ -n "$over" ]; then
    take_turn "$name" "$new" || { remove "$new"; return 1; }
    NET_BUDGET=60
  fi
  # Between the two names nothing stops it but GitHub.
  trap : INT TERM
  for try in 1 2 3 4 5 6; do
    # Older than what the list shows, so that a rename that comes late never makes an old file the last one.
    stamp="$(now)"
    # Its turn has come, something failed, or another call crossed this one: what is there now.
    if [ "$try" -gt 1 ] || [ -n "$over" ]; then
      list="$work/$name.again"
      held "$list" || { sleep 1; continue; }
    fi
    at="$(the 4 "$name" "$list")"
    [ "$at" != "$new" ] || return 0
    if [ -n "$over" ]; then
      if [ "$(the 4 "$(turn "$name")" "$list")" != "$new" ] || ! still_read "$name" "$list"; then
        # One that may have the name after all, or get it yet, is never deleted.
        [ "$cut" = true ] || remove "$new"
        crossed "$name" || return $?
      fi
      # Two of one second have no order.
      if grep -q "^old-$stamp-[0-9]*-$name " "$list"; then sleep 1; continue; fi
    fi
    if [ -n "$at" ]; then
      was="$at"
      rename "$at" "old-$stamp-$id$try-$name" || continue
    fi
    rc=0
    rename "$new" "$name" 2> "$work/$name.said" || rc=$?
    if [ "$rc" -eq 0 ]; then return 0; fi
    cat "$work/$name.said" >&2
    if [ "$rc" -eq 124 ] || ! refused "$work/$name.said"; then cut=true; fi
  done
  echo "::error::the new $name couldn't take its name on $to; the old one gets it back" >&2
  [ -z "$was" ] || rename "$was" "$name" || true
  [ -z "$over" ] || [ "$cut" = true ] || remove "$new"
  return 1
}

if ! held "$work/held" 2> "$work/said"; then
  cat "$work/said" >&2
  # A release that isn't there has nothing to give back.
  [ "$mend_only" = true ] && grep -q "release not found" "$work/said" && exit 0
  exit 1
fi
mend
if [ "$mend_only" = true ]; then exit 0; fi
big=() small=() taken=()
for file in "$@"; do
  name="$(basename "$file")" as="$(basename "$file")" size="$(wc -c < "$file" | tr -d ' ')" sum="$(sha "$file")"
  if [ -n "$over$(the 1 "$name" "$work/held")" ]; then
    if [ "$(the 2 "$name" "$work/held")" = "sha256:$sum" ]; then
      echo "$to holds this $name already"
      continue
    fi
    as="next-$began-$id-$name"
    taken+=("$name")
    echo "$sum $size" > "$work/$name.new"
  fi
  if [ -n "$over" ] && ! still_read "$name" "$work/held"; then crossed "$name" || exit $?; fi
  ln -s "$(cd "$(dirname "$file")" && pwd)/$name" "$work/up/$as"
  if [ "$size" -ge 1000000 ]; then big+=("$work/up/$as"); else small+=("$work/up/$as"); fi
done

# 1. A large file is a call of its own; the small ones share one, as each call reads the whole release first.
put() { gh release upload "$to" "$1" --clobber; }
put_small() { short_try gh release upload "$to" "${small[@]}" --clobber; }
sent=0
if [ ${#small[@]} -gt 0 ]; then
  put_small &
  small_pid="$!"
fi
side_by_side put ${big[@]+"${big[@]}"} || sent=1
if [ ${#small[@]} -gt 0 ]; then wait "$small_pid" || sent=1; fi
if [ "$sent" -ne 0 ]; then
  echo "::error::not everything went up to $to, so nothing there was replaced" >&2
  exit 1
fi

# 2.
replaced() { swap "$1" "next-$began-$id-$1"; }
if [ ${#taken[@]} -gt 0 ]; then
  # The names' own minute, whatever sending the files took.
  SECONDS=0 NET_BUDGET=60
  if [ "${NET_TRY:-45}" -gt 20 ]; then NET_TRY=20; fi
  held "$work/held"
  for name in "${taken[@]}"; do
    next="next-$began-$id-$name" is=""
    read -r sum size < "$work/$name.new"
    is="$(the 2 "$next" "$work/held")"
    if [ "$is" != "sha256:$sum" ] && ! { [ "$is" = - ] && [ "$(the 3 "$next" "$work/held")" = "$size" ]; }; then
      echo "::error::$to doesn't hold the new $name whole, so nothing there was replaced" >&2
      exit 1
    fi
  done
  if [ -n "$over" ]; then replaced "${taken[0]}" || exit $?; else side_by_side replaced "${taken[@]}"; fi
fi

# 3.
gone=()
while read -r url; do gone+=("$url"); done < <(jq -r '
  def before($s): now - $s | strftime("%Y%m%dT%H%M%SZ");
  before(90 * 60) as $big | before(20 * 60) as $small
  | .assets[]? | (.name | capture("^(old|next)-(?<at>[0-9]{8}T[0-9]{6}Z)-") | .at) as $at
  | select($at < (if .size >= 1000000 then $big else $small end)) | .apiUrl' "$work/held.json")
side_by_side remove ${gone[@]+"${gone[@]}"}
