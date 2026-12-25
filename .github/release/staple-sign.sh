#!/usr/bin/env bash
# release.signed after stapling (staple.yml's sign job, once macos-staple.sh replaced the release's app zip): the signed
# release file gets the stapled zip's checksum in place of the published one's, and release.json beside it the same
# JSON. A job of its own, with the updates key and no installed package (bash, jq and openssl only): stapling installs
# electron-builder for the blockmap, and never holds the key.
#
#   TAG=edge .github/release/staple-sign.sh <asset> <the SHA-256 it had> <the SHA-256 it has now>
#
# What it signs is the release.signed that is there, checked (sign.sh verify), with that one line changed; one that
# doesn't check stops it, and so does a release of fleetd's own repo that has none: release.json is never signed in
# its place. Nothing to do, exit 0: a fork's release has no release.signed yet (its next publish signs the first), its
# line for the asset is the new one already, or is another build's (a publish replaced the app meanwhile).
# Env: TAG, GH_TOKEN, UPDATES_PRIVATE_KEY_PEM (sign.sh says what happens without it).
set -euo pipefail
: "${TAG:?}"
if [ "$TAG" = nightly ]; then TAG=edge; fi
asset="${1:-}" was="${2:-}" now="${3:-}"
hex='^[0-9a-f]{64}$'
if ! [[ "$asset" =~ ^fleetd-desktop-macos-[a-z0-9_]+\.zip$ && "$was" =~ $hex && "$now" =~ $hex ]]; then
  echo "usage: TAG=<tag> staple-sign.sh <app zip> <the SHA-256 it had> <the SHA-256 it has now>" >&2
  exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/was" "$work/out" "$work/again"

# held <dir>: the release's release.signed into <dir>; 1 when the release has none.
held() {
  local said
  if said="$(gh release download "$TAG" -p release.signed -D "$1" 2>&1)" && [ -f "$1/release.signed" ]; then return 0; fi
  if grep -qiE 'no assets match|not found' <<< "$said"; then return 1; fi
  echo "::error::couldn't read $TAG's release.signed: $said" >&2
  exit 1
}

if ! held "$work/was"; then
  if [ "${GITHUB_REPOSITORY:-}" = unlaboredlabs/fleetd ]; then
    echo "::error::$TAG has no release.signed: the stapled $asset's checksum has no signed file to go into, and release.json is not signed in its place" >&2
    exit 1
  fi
  echo "$TAG has no release.signed yet; the next publish signs its release.json"
  exit 0
fi
"$here/sign.sh" verify release "$work/was/release.signed" "$work/was/release.json" || {
  echo "::error::$TAG's release.signed doesn't check against fleetd's release certificates: nothing is signed from it" >&2
  exit 1
}
have="$(jq -r --arg a "$asset" '.sha256[$a] // ""' "$work/was/release.json")"
if [ "$have" = "$now" ]; then
  echo "$TAG's release.signed names the stapled $asset already"
  exit 0
fi
if [ "$have" != "$was" ]; then
  echo "$TAG's release.signed names another $asset than the one stapled; leaving it alone"
  exit 0
fi
jq --arg a "$asset" --arg s "$now" '.sha256[$a] = $s' "$work/was/release.json" > "$work/out/release.json"
"$here/sign.sh" release "$work/out/release.json" "$work/out/release.signed"
[ -f "$work/out/release.signed" ] || exit 0
# The file it changed is the one still there: a build that published meanwhile keeps its own.
if ! held "$work/again" || ! cmp -s "$work/again/release.signed" "$work/was/release.signed"; then
  echo "the $TAG release changed while signing; leaving the new one alone"
  exit 0
fi
# The signed file first, as a publish: release.json is for the builds from before it.
gh release upload "$TAG" "$work/out/release.signed" --clobber
gh release upload "$TAG" "$work/out/release.json" --clobber
echo "signed $TAG's release.json with the stapled $asset"
