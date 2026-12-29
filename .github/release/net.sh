#!/usr/bin/env bash
# Sourced by publish.sh, replace.sh and build-release.yml's publish job: every call to GitHub ends. On Dec 25 one `gh` call of a
# publish never came back, and the job sat on it until its own 10-minute limit cut everything else off with it.
#
# `net <command>...` cuts a try off after NET_TRY seconds and tries again, 3 tries in all and none past NET_BUDGET
# seconds from the start of the script, so a publish ends well inside its job's limit whatever hangs. `gh` below is
# always called through it.
#
# An upload has limits of its own. A file of 130 to 224 MB is up in 5 to 26 s, but at times GitHub stops taking one's
# bytes for about 50 s in the middle and then goes on, done after 74 to 84 s: up to one in four on a bad evening. One
# begun again is most likely up long before that, so three tries get 30 s each; the fourth gets 100 s, which outlasts
# such a stall.
#
# Only a call that was cut off is tried again: any other failure is the caller's, at once, as it was. After a cut-off
# nobody knows whether GitHub had done it:
# - an upload runs with --clobber, so the next try takes away what the last left, half a file or a whole one, and a
#   try that finds the last one's file landing meanwhile (already_exists) fails and is followed by another;
# - a release's create looks first whether the release is there by now;
# - a tag's push, an edit and a delete come to the same done twice.
# It answers 124 when it gave up on a call GitHub never answered, which no caller may read as "there is none".
: "${NET_TRY:=45}" "${NET_BUDGET:=360}"
# What it says goes to the script's own stderr, also where the caller drops or keeps the command's.
exec 9>&2

# net_left: the seconds the script still has for GitHub, 1 at least (`timeout 0` would wait forever).
net_left() { echo $((NET_BUDGET - SECONDS > 1 ? NET_BUDGET - SECONDS : 1)); }

net() {
  local try limit tries=3 cap="$NET_TRY" last="$NET_TRY" rc cut=false
  case "${*:1:3}" in
    "gh api "* | "gh release view" | "gh release create" | "gh release edit" | "gh release delete-asset")
      if [ "$cap" -gt 20 ]; then cap=20 last=20; fi ;;
    "gh release upload")
      tries=4
      if [ "$cap" -gt 30 ]; then cap=30 last=100; fi ;;
  esac
  for ((try = 1; try <= tries; try++)); do
    if [ "$try" -eq "$tries" ]; then cap="$last"; fi
    if [ "$SECONDS" -ge "$NET_BUDGET" ]; then
      echo "::warning::no time is left to ask GitHub: ${*:1:4}" >&9
      return 124
    fi
    limit="$(net_left)"
    if [ "$limit" -gt "$cap" ]; then limit="$cap"; fi
    if [ "$cut" = true ] && [ "${*:1:3}" = "gh release create" ] && timeout -k 5 "$limit" gh release view "$4" >/dev/null 2>&1; then return 0; fi
    rc=0
    timeout -k 5 "$limit" "$@" || rc=$?
    if [ "$rc" -eq 0 ]; then return 0; fi
    if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
      cut=true
      echo "::warning::GitHub didn't answer within $limit s, so this was cut off (try $try of $tries): ${*:1:4}" >&9
    elif [ "$cut" = false ]; then
      return "$rc"
    fi
  done
  return 124
}

gh() { net gh "$@"; }
