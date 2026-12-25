#!/usr/bin/env bash
# Sourced by publish.sh, replace.sh and build-release.yml's publish job: every call to GitHub ends. On Dec 25 one `gh` call of a
# publish never came back, and the job sat on it until its own 10-minute limit cut everything else off with it.
#
# `net <command>...` cuts a try off after NET_TRY seconds (the largest file, 224 MB, takes at most ~30 s, median 7 s;
# 45 s gives 1.5x headroom while letting 3 hung uploads retry inside NET_BUDGET) and tries again, 3 tries in all and
# none past NET_BUDGET seconds from the start of the script, so a publish ends well inside its job's limit whatever
# hangs. `gh` below is always called through it. Only a call that was cut off is tried again: any other failure is the
# caller's, at once, as it was. After a cut-off nobody knows whether GitHub had done it:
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
  local try limit cap="$NET_TRY" rc cut=false
  case "${*:1:3}" in
    "gh api "* | "gh release view" | "gh release create" | "gh release edit" | "gh release delete-asset")
      if [ "$cap" -gt 20 ]; then cap=20; fi ;;
  esac
  for try in 1 2 3; do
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
      echo "::warning::GitHub didn't answer within $limit s, so this was cut off (try $try of 3): ${*:1:4}" >&9
    elif [ "$cut" = false ]; then
      return "$rc"
    fi
  done
  return 124
}

gh() { net gh "$@"; }
