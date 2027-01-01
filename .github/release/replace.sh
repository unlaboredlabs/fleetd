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
# `--over <read>`, where <read> is the file as it was read, it takes the name only from that one: of two calls that read
# the same file, one gets the name, and the other changes nothing and exits 3, so that its caller reads again.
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
# What no one takes off a release on purpose.
lists="release.signed release.json rollout.signed rollout.json SHA256SUMS changes.json"
# astray <list>: `name address` of each of `lists` whose name is free, with the file that had it last.
astray() {
  awk -v lists="$lists" '
    { at[$1] = $4; name = $1 }
    sub(/^old-[0-9]+T[0-9]+Z-[0-9]+-/, "", name) && $1 > last[name] { last[name] = $1 }
    END { n = split(lists, all, " "); for (i = 1; i <= n; i++) if (!(all[i] in at) && all[i] in last) print all[i], at[last[all[i]]] }' "$1"
}
mend() {
  local name was try
  for try in 1 2 3 4; do
    [ -n "$(astray "$work/held")" ] || return 0
    # Another call can be between the two names right now. One that still is takes the name again by itself (swap).
    sleep 2
    held "$work/held"
    while read -r name was; do
      echo "::notice::a call that was killed left $to without its $name: the last one gets its name back (try $try)"
      rename "$was" "$name" || true
    done < <(astray "$work/held")
    held "$work/held"
  done
  [ -n "$(astray "$work/held")" ] || return 0
  echo "::error::$to is still without its $(astray "$work/held" | awk '{ printf "%s%s", s, $1; s = ", " }'), so nothing there was changed; run it again" >&2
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
  if [ -n "$(the 1 "$name" "$work/held")" ]; then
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
swap() {
  local name="$1" list="$work/held" new was="" at try
  new="$(the 4 "next-$began-$id-$name" "$list")"
  # Between the two names nothing stops it but GitHub.
  trap : INT TERM
  for try in 1 2 3 4 5 6; do
    # Something failed, or another call crossed this one: what is there now.
    if [ "$try" -gt 1 ]; then
      list="$work/$name.again"
      held "$list" || { sleep 1; continue; }
    fi
    at="$(the 4 "$name" "$list")"
    [ "$at" != "$new" ] || return 0
    # GitHub renames the old file whoever holds the name by now, and then refuses the new one a name that is taken: so
    # of two calls only one gets past here, and the other finds its file there.
    if [ -n "$over" ] && ! still_read "$name" "$list"; then crossed "$name" || return $?; fi
    if [ -n "$at" ]; then
      was="$at"
      rename "$at" "old-$(now)-$id$try-$name" || continue
    fi
    if rename "$new" "$name"; then return 0; fi
  done
  echo "::error::the new $name couldn't take its name on $to; the old one gets it back" >&2
  [ -z "$was" ] || rename "$was" "$name" || true
  return 1
}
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
  if [ -n "$over" ]; then swap "${taken[0]}" || exit $?; else side_by_side swap "${taken[@]}"; fi
fi

# 3.
remove() { gh api -X DELETE "$1" --silent || true; }
gone=()
while read -r url; do gone+=("$url"); done < <(jq -r '
  def before($s): now - $s | strftime("%Y%m%dT%H%M%SZ");
  before(90 * 60) as $big | before(20 * 60) as $small
  | .assets[]? | (.name | capture("^(old|next)-(?<at>[0-9]{8}T[0-9]{6}Z)-") | .at) as $at
  | select($at < (if .size >= 1000000 then $big else $small end)) | .apiUrl' "$work/held.json")
side_by_side remove ${gone[@]+"${gone[@]}"}
