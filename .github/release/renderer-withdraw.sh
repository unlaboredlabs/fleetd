#!/usr/bin/env bash
# Withdraws one desktop page (rollout.yml `-f action=page-withdraw -f build=<archive SHA-256>`): adds its archive to
# edge's renderer-withdrawn.json, signed with the update key, so no app takes it again, even re-signed, and an app on it
# goes back to its last confirmed page, or its own (app/desktop/src/main/renderer-hot.ts). The archive is the page's
# payload.sha256 (the desktop-renderer.yml run that published it prints it; renderer.json's payload names it), never
# its file name.
#
# Separate from a build's pull or app-pull, which pull pages through rollout.json (update-stage.ts `pulled`). When the
# page edge serves is the one withdrawn, the list's floor rises to its generation, so no app takes a page at or below
# it again; else the floor stays. The way back is a newer page: merge the fix or the revert, and desktop-renderer.yml
# publishes it at a fresh generation. Apps that haven't read the list yet can take the withdrawn page until they do.
#
# The list is never pruned, and nothing else writes it. A held list that doesn't verify, or that edge doesn't answer
# for, stops here: replacing it would bring back every archive on it. So does a list at the app's limit
# (renderer-withdraw.mts MAX_WITHDRAWN). Before replacing the list it puts the held one up as renderer-withdrawn-kept.json: an upload that
# fails deletes the list it replaces (gh's --clobber deletes first), and the run after starts from that copy when edge
# holds no list. After the upload it reads the list back from edge and fails unless it holds the archive (another
# withdrawal at the same moment): run it again.
#
# Prints hashes, generations and counts only: these logs are public. Env: GITHUB_REPOSITORY, GH_TOKEN (contents:
# write), UPDATES_PRIVATE_KEY_PEM, UPDATES_CERT_PEM; ROLLOUT_DRY_RUN=1 says what it would write and writes nothing.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
archive="${1:?usage: renderer-withdraw.sh <archive SHA-256>}"
: "${GITHUB_REPOSITORY:?}" "${UPDATES_CERT_PEM:?the update certificate is not set}"
if [[ ! "$archive" =~ ^[0-9a-f]{64}$ ]]; then
  echo "::error::$archive isn't a page archive's SHA-256 (renderer.json's payload.sha256, 64 lowercase hex)"
  exit 1
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
tool=(node "$here/renderer-withdraw.mts")
kept=renderer-withdrawn-kept.json

# fetch <name>: edge's <name> into $work/<name>; prints 200 or 404, and stops on anything else.
fetch() {
  local code
  code="$(curl -sSL --connect-timeout 10 --max-time 60 -o "$work/$1" -w '%{http_code}' \
    "https://github.com/$GITHUB_REPOSITORY/releases/download/edge/$1" 2>/dev/null)" || code=000
  case "$code" in
    200 | 404) echo "$code" ;;
    *)
      echo "::error::couldn't read edge's $1 (HTTP $code): not withdrawing; run it again" >&2
      return 1
      ;;
  esac
}

held=""
code="$(fetch renderer-withdrawn.json)"
if [ "$code" = 200 ]; then
  held="$work/renderer-withdrawn.json"
else
  # No list: none yet, or an upload that failed after deleting it, whose copy put up before it holds every archive it
  # did. A copy edge doesn't answer for stops here, as the list does.
  code="$(fetch "$kept")"
  if [ "$code" = 200 ]; then
    held="$work/$kept"
    echo "edge holds no renderer-withdrawn.json but the copy kept before its last replacement: starting from that"
  fi
fi
floor=0
code="$(fetch renderer.json)"
if [ "$code" = 200 ]; then
  # A renderer.json that doesn't verify stops here (an assignment keeps set -e's exit; a here-string's wouldn't).
  page="$("${tool[@]}" served "$work/renderer.json")"
  read -r served generation <<< "$page"
  if [ "$served" = "$archive" ]; then
    floor="$generation"
    echo "edge serves this page (generation $generation): the floor rises to it"
  else
    echo "edge serves another page (${served::16}, generation $generation): the floor stays"
  fi
fi
"${tool[@]}" merge "$held" "$archive" "$floor" "$work/list.json"

if [ -n "${ROLLOUT_DRY_RUN:-}" ]; then
  echo "dry run: would sign and upload renderer-withdrawn.json with $(jq -r '"\(.withdrawn | length) archives, floor \(.floor)"' "$work/list.json")"
  exit 0
fi
: "${UPDATES_PRIVATE_KEY_PEM:?the update key is not set}"
mkdir -p "$work/out"
node "$root/app/desktop/scripts/renderer-bundle.ts" sign-withdrawn "$work/list.json" "$work/out/renderer-withdrawn.json"
"${tool[@]}" check "$work/out/renderer-withdrawn.json" "$work/list.json"
if [ "$held" = "$work/renderer-withdrawn.json" ]; then
  # The held list (verified by merge above), kept before the upload deletes it. One read from the copy is on edge
  # already, and the only one there: never put up again over itself, which deletes it first.
  mkdir -p "$work/keep"
  cp "$held" "$work/keep/$kept"
  gh release upload edge -R "$GITHUB_REPOSITORY" "$work/keep/$kept" --clobber
fi
gh release upload edge -R "$GITHUB_REPOSITORY" "$work/out/renderer-withdrawn.json" --clobber
code="$(fetch renderer-withdrawn.json)"
if [ "$code" != 200 ] || ! "${tool[@]}" check "$work/renderer-withdrawn.json" "$work/list.json" "$archive"; then
  echo "::error::edge's renderer-withdrawn.json doesn't list ${archive::16} after the upload (another withdrawal at the same moment?): run it again"
  exit 1
fi
echo "withdrawn: ${archive::16}; edge's renderer-withdrawn.json lists it"
