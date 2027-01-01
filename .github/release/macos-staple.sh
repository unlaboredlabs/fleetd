#!/usr/bin/env bash
# Staples a release's already-published fleetd.app once Apple accepts its notarization, without rebuilding: the
# release job ships the app signed but unstapled when Apple's queue outlasts its wait (see macos-sign.sh). The app is
# fleetd-desktop-macos-universal.zip, notarized as fleetd-desktop-notarize.zip; its feed is rewritten for the new zip,
# with its blockmap. For a numbered build (D701) that feed is the latest-mac.yml of the build's own release
# (build-<number>, publish.sh), which gets the stapled zip under its new pin beside the old one, never replacing it;
# edge's latest-mac.yml is then the rollout's (rollout.ts), left alone. Else it is edge's.
#
#   TAG=edge [SUBMISSION=<id>] .github/release/macos-staple.sh
#
# It downloads the release's app zip and checks the submission's ticket covers that exact code (the cdhash of each
# architecture), so it never staples a ticket onto a different build. Without SUBMISSION it takes the newest
# accepted submission of the app whose ticket matches. Then it staples, requires Gatekeeper to say
# "accepted, source=Notarized Developer ID", and replaces the zip and its SHA256SUMS line as publish.sh writes them:
# the new zip and its blockmap go up pinned too (pinned.sh), before the feed that names them, and release.json's sha256
# line for the zip (when it pins its builds) goes up last, with SHA256SUMS. release.signed is not written here: this job
# installs electron-builder and never holds the updates key, so it says which zip it replaced with which (GITHUB_OUTPUT)
# and staple.yml's sign job signs that line (staple-sign.sh).
# Without SUBMISSION, "nothing to do yet" (no notary key, an edge build running, nothing accepted) exits 0. With it,
# the submission must cover the app.
#
# The `nightly` release is publish.sh's copy of edge for builds from before the rename (D203), and is never stapled on
# its own: TAG=edge (TAG=nightly means it too) staples edge, then copies edge's app zip, its feed (with the copy's
# nightly-named version, naming the plain zip, as nightly holds no pins) and edge's SHA256SUMS to nightly whenever nightly's line for the zip differs from edge's. So
# both hold the same bytes under the same checksums, and a copy cut short is made on the next run.
# Env: TAG, GH_TOKEN, NOTARY_KEY_ID, NOTARY_ISSUER, NOTARY_KEY_P8_BASE64, optional SUBMISSION.
set -euo pipefail
: "${TAG:?}"
if [ "$TAG" = nightly ]; then TAG=edge; fi
if [ -z "${NOTARY_KEY_ID:-}" ] || [ -z "${NOTARY_ISSUER:-}" ] || [ -z "${NOTARY_KEY_P8_BASE64:-}" ]; then
  echo "no notary key; nothing to staple"
  exit 0
fi
# A release build may be about to replace the asset: leave it to that build's own notarization. Several run at once, and
# a CI that ends is a run here too (edge.yml), so more than the newest few are looked at.
building() {
  [ -n "$(gh run list --workflow edge.yml --branch main --limit 40 --json status \
    -q '[.[] | select(.status != "completed")] | .[0].status // empty')" ]
}
rolling() { [ "$TAG" = edge ]; }
if rolling && building; then
  echo "an edge build is running; trying again later"
  exit 0
fi
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=.github/release/pinned.sh
. "$here/pinned.sh"
p8="${RUNNER_TEMP:?}/fleetd-notary.p8"
trap 'rm -f "$p8"' EXIT
(umask 077 && printf '%s' "$NOTARY_KEY_P8_BASE64" | base64 --decode > "$p8")
auth=(--key "$p8" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER")
die() { echo "::error::$*"; exit 1; }
status() { xcrun notarytool info "$1" "${auth[@]}" --output-format json | plutil -extract status raw -o - - 2>/dev/null || echo unknown; }
history="$(xcrun notarytool history "${auth[@]}" --output-format json)"
pending=0
matched=0

# staple <asset> <submission name> [feed]: returns 0 when there was nothing to do or it stapled.
staple() {
  local asset="$1" name="$2" feed="${3:-}"
  local work="$RUNNER_TEMP/staple-$name"
  rm -rf "$work" && mkdir -p "$work/app"
  local files=(-p "$asset" -p SHA256SUMS -p release.json)
  if ! gh release download "$TAG" "${files[@]}" -D "$work" 2>/dev/null || [ ! -f "$work/$asset" ]; then
    echo "no $asset on $TAG"
    return 0
  fi
  [ -z "$feed" ] || gh release download "$feed_tag" -p "$feed" -D "$work" 2>/dev/null || true
  [ -z "$feed" ] || [ -f "$work/$feed" ] || die "$feed_tag has no $feed for $TAG's $asset"
  ditto -x -k "$work/$asset" "$work/app"
  local app="$work/app/fleetd.app"
  [ -d "$app" ] || die "$asset has no fleetd.app"
  if "$here/macos-sign.sh" validate "$app"; then
    echo "the $TAG $asset is already stapled"
    spctl -a -vv -t exec "$app" 2>&1 || true
    return 0
  fi
  pending=1
  local exe cdhashes
  exe="$app/Contents/MacOS/$(plutil -extract CFBundleExecutable raw -o - "$app/Contents/Info.plist")"
  cdhashes="$(for arch in $(lipo -archs "$exe"); do
    codesign -dvvv -a "$arch" "$app" 2>&1 | sed -n 's/^CDHash=//p'
  done | sort -u)"
  echo "$asset cdhashes: $(echo "$cdhashes" | tr '\n' ' ')"

  # Every cdhash of the published app is in the submission's ticket.
  covers() {
    local ticket
    ticket="$(xcrun notarytool log "$1" "${auth[@]}" 2>/dev/null |
      python3 -I -c 'import json, sys; print("\n".join(t.get("cdhash", "") for t in json.load(sys.stdin).get("ticketContents") or []))' 2>/dev/null)" || return 1
    while IFS= read -r h; do grep -qx "$h" <<< "$ticket" || return 1; done <<< "$cdhashes"
  }
  local candidates chosen="" id st
  if [ -n "${SUBMISSION:-}" ]; then
    candidates="$SUBMISSION"
  else
    candidates="$(NAME="$name" python3 -I -c '
import json, os, sys
for s in sorted(json.load(sys.stdin)["history"], key=lambda s: s["createdDate"], reverse=True):
    if s["name"] == os.environ["NAME"] and s["status"] == "Accepted":
        print(s["id"])' <<< "$history")"
  fi
  for id in $candidates; do
    st="$(status "$id")"
    echo "submission $id: $st"
    [ "$st" = Accepted ] || continue
    if covers "$id"; then chosen="$id"; break; fi
    echo "submission $id's ticket doesn't cover the published $asset"
  done
  if [ -z "$chosen" ]; then
    echo "no accepted submission covers the $TAG $asset yet"
    return 0
  fi
  matched=1
  echo "stapling the ticket of submission $chosen onto $asset"

  "$here/macos-sign.sh" staple "$app"
  local verdict
  verdict="$(spctl -a -vv -t exec "$app" 2>&1 || true)"
  echo "$verdict"
  if ! grep -q ': accepted' <<< "$verdict" || ! grep -q 'source=Notarized Developer ID' <<< "$verdict"; then
    die "Gatekeeper doesn't accept the stapled $asset"
  fi

  mkdir -p "$work/out"
  # --norsrc, as the release job zips it (see build-release.yml): no `._*` entries for a plain unzip to break the seal.
  ditto -c -k --keepParent --norsrc "$app" "$work/out/$asset"
  local maps=()
  if [ -n "$feed" ]; then
    # Same version, new bytes: an app reading the old feed would reject the new zip's sha512, and the old blockmap
    # would make its differential download fall back to the whole zip. update-yml.sh writes both, the blockmap with
    # app/desktop's electron-builder, installed here only now (no app scripts run).
    if [ ! -d "$here/../../app/desktop/node_modules/electron-builder" ]; then
      (cd "$here/../../app/desktop" &&
        npx --yes "$(node -p 'require("./package.json").packageManager')" install --frozen-lockfile --ignore-scripts)
    fi
    "$here/update-yml.sh" "$work/out/$asset" "$(awk '$1 == "version:" { print $2 }' "$work/$feed")" > "$work/out/$feed"
    cat "$work/out/$feed"
    maps=("$asset.blockmap")
  fi
  (cd "$work/out" && shasum -a 256 "$asset" ${maps[@]+"${maps[@]}"}) > "$work/new"
  local sum pin
  sum="$(awk -v n="$asset" '$2 == n { print $1 }' "$work/new")"
  pin="$(pinned "$asset" "$sum")"
  mkdir -p "$work/pins"
  cp "$work/out/$asset" "$work/pins/$pin"
  [ -z "$feed" ] || cp "$work/out/$asset.blockmap" "$work/pins/$pin.blockmap"
  # Its pin in release.json, when that pins the release's builds.
  local lists=("$work/out/SHA256SUMS")
  if [ -f "$work/release.json" ] && jq -e '.sha256' "$work/release.json" > /dev/null; then
    jq --arg a "$asset" --arg s "$sum" '.sha256[$a] = $s' "$work/release.json" > "$work/out/release.json"
    lists+=("$work/out/release.json")
  fi
  awk 'NR == FNR { built[$2] = 1; next } !($2 in built)' "$work/new" "$work/SHA256SUMS" | cat "$work/new" - | sort -k2 > "$work/out/SHA256SUMS"
  cat "$work/out/SHA256SUMS"
  # The lists it rewrites are the ones stapling started from, whole: a build that published meanwhile (even one that
  # left the app alone) keeps its own, never rolled back to these.
  mkdir -p "$work/now"
  gh release download "$TAG" -p SHA256SUMS -p release.json -D "$work/now" --clobber
  if ! cmp -s "$work/now/SHA256SUMS" "$work/SHA256SUMS" ||
    { [ -f "$work/release.json" ] && ! cmp -s "$work/now/release.json" "$work/release.json"; } ||
    { rolling && building; }; then
    echo "the $TAG release changed while stapling; leaving the new one alone"
    return 0
  fi
  "$here/replace.sh" "$TAG" "$work/pins/"*
  "$here/replace.sh" "$TAG" "$work/out/$asset"
  if [ "$feed_tag" != "$TAG" ]; then
    # The build's own release: the new pin beside the old, then the feed that names it.
    "$here/replace.sh" "$feed_tag" "$work/pins/"*
    "$here/replace.sh" "$feed_tag" "$work/out/$feed"
    "$here/replace.sh" "$TAG" "$work/out/$asset.blockmap"
  else
    [ -z "$feed" ] || "$here/replace.sh" "$TAG" "$work/out/$asset.blockmap" "$work/out/$feed"
  fi
  "$here/replace.sh" "$TAG" "${lists[@]}"
  echo "stapled and replaced $asset on $TAG"
  # For the sign job: the zip that was published, by its own bytes, and the stapled one that replaced it.
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    {
      echo "asset=$asset"
      echo "was=$(shasum -a 256 "$work/$asset" | cut -d' ' -f1)"
      echo "now=$sum"
    } >> "$GITHUB_OUTPUT"
  fi
}

# mirror <asset> <feed>: nightly gets edge's <asset>, <feed> and SHA256SUMS when its line for <asset> differs.
mirror() {
  local asset="$1" feed="$2"
  local work="$RUNNER_TEMP/mirror"
  rm -rf "$work" && mkdir -p "$work/edge" "$work/nightly"
  gh release download edge -p SHA256SUMS -D "$work/edge" 2>/dev/null || return 0
  gh release download nightly -p SHA256SUMS -D "$work/nightly" 2>/dev/null || true
  local want have
  want="$(awk -v n="$asset" '$2 == n { print $1 }' "$work/edge/SHA256SUMS")"
  have="$(awk -v n="$asset" '$2 == n { print $1 }' "$work/nightly/SHA256SUMS" 2>/dev/null || true)"
  if [ -z "$want" ] || [ "$want" = "$have" ]; then
    echo "nightly has edge's $asset"
    return 0
  fi
  gh release download edge -p "$asset" -p "$asset.blockmap" -p "$feed" -D "$work/edge"
  [ "$(shasum -a 256 "$work/edge/$asset" | cut -d' ' -f1)" = "$want" ] || {
    echo "the edge $asset changed while copying; leaving it to the next run"
    return 0
  }
  unpinned "$work/edge/$feed" | sed 's/^\(version: .*\)-edge\./\1-nightly./' > "$work/nightly/$feed"
  if building; then
    echo "an edge build started while copying; leaving it to the next run"
    return 0
  fi
  local copy=("$work/edge/$asset")
  # Edge's blockmap, once its builds publish one.
  [ ! -f "$work/edge/$asset.blockmap" ] || copy+=("$work/edge/$asset.blockmap")
  "$here/replace.sh" nightly "${copy[@]}"
  # A feed naming a build's own release is the rollout's (rollout.ts tick writes nightly's too): left as it is.
  grep -q 'https://' "$work/edge/$feed" || "$here/replace.sh" nightly "$work/nightly/$feed"
  "$here/replace.sh" nightly "$work/edge/SHA256SUMS"
  echo "copied edge's $asset to nightly"
}

# Where the app's feed is (see the top): the release of the build rollout.json lists with release.json's app version.
feed_tag="$TAG"
lookup="$RUNNER_TEMP/staple-feed"
rm -rf "$lookup" && mkdir -p "$lookup"
if gh release download "$TAG" -p release.json -p rollout.json -D "$lookup" 2>/dev/null && [ -f "$lookup/rollout.json" ]; then
  made="$(jq -rn '(input.appVersion // "") as $v | [input.builds[]? | select(.version == $v)] | .[0].build // empty' \
    "$lookup/release.json" "$lookup/rollout.json")"
  if [ -n "$made" ]; then feed_tag="build-$made"; fi
fi
staple fleetd-desktop-macos-universal.zip fleetd-desktop-notarize.zip latest-mac.yml
if [ "$TAG" = edge ]; then mirror fleetd-desktop-macos-universal.zip latest-mac.yml; fi
# An explicit id that doesn't fit the app is a mistake; the scheduled check just waits for Apple.
if [ -n "${SUBMISSION:-}" ] && [ "$pending" = 1 ] && [ "$matched" = 0 ]; then
  die "submission $SUBMISSION doesn't cover the unstapled app on $TAG"
fi
