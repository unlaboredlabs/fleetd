#!/usr/bin/env bash
# Publishes the assets in dist/ to a GitHub release: the rolling `edge` prerelease (CHANNEL=edge) or the stable
# release v<VERSION> (CHANNEL=stable), whose tag it makes on the commit built (release.yml, started by hand on main).
#
#   publish.sh files   a numbered edge build's files into its own release, a draft, and the wait for CI (a stable one: only
#                      the wait). Any number of builds do this at once. Says ready=true (GITHUB_OUTPUT) when the build may go out
#   publish.sh out     puts the build out. One build at a time (build-release.yml's `publish` job); one that a newer build
#                      overtook ends here, green, and nothing of it is left
#   publish.sh         both, one after the other
#
# Next to the assets it uploads SHA256SUMS (plain `sha256sum` output, one line per asset), release.json
# ({channel, version, build, commit, date, cliVersion, appVersion, appCommit, sha256}), which `fleetd update`, the app's update
# notice and the next edge build's "did the app change" check read, and changes.json, the channel's "what's new" since
# the previous release's commit (changes.sh). An edge build that skipped the app (unchanged) or the CLI keeps the
# previous run's assets, checksums and versions for it. These files go up last, so a reader never sees checksums for
# assets that are not there yet.
#
# release.json also goes up signed, as release.signed (sign.sh, with the updates key): the one file fleetd's programs
# and site/install.sh take a build and its checksums from (fleetd/src/update/signed.ts). release.json and SHA256SUMS
# stay as they are beside it, for the builds from before it. The nightly copy has none: only those builds read it.
#
# Edge's assets change under the names they keep (replace.sh: the new file goes up beside the old one and takes its
# name, and the old one stays until the downloads begun on it are over), and GitHub's downloads can hand one reader files
# of two builds (a cache's older SHA256SUMS beside the next build's binary). So each CLI build and desktop app package also goes up pinned, under a
# name with the first 16 hex digits of its SHA-256 (pinned.sh) that never changes once uploaded, and release.json's
# sha256 ({asset: SHA-256}) names them: hubs, nodes, `fleetd update` and site/install.sh read a build and its checksums
# from that one file and download the pinned copies. The app's feeds (update-yml.sh) name its pinned package, so an
# app updating reads the package and its sha512 from one file too. Pins no release.json names go once their successor
# is 2 hours old, so a reader holding an older release.json or feed still finds its build, and ends its download. The nightly copy holds no
# pins: its release.json and feeds name the plain files.
#
# Edge was called nightly until D203, and builds from before then (CLI, hub, nodes, app) read the `nightly` release.
# So every edge publish uploads the same files there too, and they update to the edge build, which reads edge from
# then on. Only the app's version differs, in the feeds and release.json's appVersion: it says `-nightly.` where the
# build's says `-edge.`, because an app from before compares them as semver, where "edge" sorts before "nightly" and
# the newest build would look older. That version is only those comparisons'; the app it installs reports its own.
# The CLI's version stays as it is: hubs and nodes match it with what the new binary reports. The copy's SHA256SUMS
# is edge's: what this run didn't build goes there again from edge where the copy holds another, or none, so a checksum
# never names a file it doesn't hold; macos-staple.sh staples edge's app and then copies it, its feed and its checksums
# there, as they are on edge.
#
# The GPUI app's macOS zip, retired, leaves the release and its checksums: a `fleetd update` from before the Electron
# app then updates the CLI and stops, leaving the app alone (on macOS 11, where the Electron app can't run, it stays
# GPUI), and the next `fleetd update` moves it over. Its Linux tarball is still built, around the AppImage, so that
# CLI moves a Linux install in one run (build-release.yml).
#
# The Mac app's disk image (macos-dmg.sh) goes up under its plain name only, never pinned: it is for a person
# downloading, and nothing reads it from release.json. fleetd.sh/download/mac hands out the one in the newest app's own
# build-<number> release (site/cloudflare/download-mac.mjs), which nothing replaces; edge's is for the links to it.
#
# The desktop app's update feeds (latest-mac.yml, latest-linux.yml, from update-yml.sh) go up after the assets they
# point at, for the same reason. An edge build that didn't build the desktop app keeps the previous feeds.
#
# A numbered edge build (BUILD, D701) is also a release of its own, `build-<number>`: its pinned files (the Bun CLI's
# builds and the desktop app's packages this run built), the app's other files (the Mac's disk image, the deb), its feeds and, from the mobile job, its phone bundle. Nothing
# there is ever replaced (a stapled app goes up under its own pin, macos-staple.sh), so a reader can't get half a build.
# It also keeps the build's SHA256SUMS, changes.json and signed release.json, from before the build is listed: a publish that stops
# after that leaves edge's own behind, and the next build carries on from these.
# Its files go up while CI still runs on the commit (WAIT_FOR_CI), into a draft: GitHub makes no tag for one and answers
# 404 for its files to everyone who can't write here, and no list names the build, so nothing that updates can reach
# it. Once CI passed, the draft becomes the release (a CI that failed deletes it) and nothing is left to send.
# Then, at once, the build goes into rollout.json on edge (rollout.ts add), which names it: hubs take it from there ring
# by ring, and which build edge's latest-*.yml and phone bundle offer is the rollout's, so a numbered build doesn't
# upload them to edge. Its desktop feeds move right there (the app takes a build as soon as it is listed): before the
# edge copy, the old pins' pruning and the nightly copy, which nothing on the desktop app's way reads, so the Mac's feed
# no longer waits the 2 minutes they take. The first ring's self-check (first-ring.yml) starts there too.
#
# Builds of main run side by side (edge.yml), and an older one can finish last. Everything edge offers is then the newer
# build's: `out` first reads what edge holds and lists, and gives way to a higher number (edge-plan.sh: a later commit's).
# As one build at a time is in there, none can come in between.
#
# A call GitHub never answers is cut off and tried again (net.sh), and each step ends within 6 minutes: until Dec 25 one
# such call held a publish until its job's 10-minute limit, with the build listed and edge's copy half made.
#
# Env: CHANNEL, VERSION, BUILD (its number, 0.9.4), APP_BUILT, CLI_PUBLISH, GH_TOKEN, RELEASE_SHA (the commit
# built; GITHUB_SHA without it), UPDATES_PRIVATE_KEY_PEM (sign.sh says what happens without it), WAIT_FOR_CI (true:
# nothing goes out, a draft aside, before CI passed on the commit, wait-ci.sh), FORCE_APP (true: the app goes out though
# edge has one of the same app/desktop).
set -euo pipefail
step="${1:-}"
case "$step" in "" | files | out) ;; *) echo "usage: publish.sh [files | out]" >&2; exit 2 ;; esac
: "${CHANNEL:?}" "${VERSION:?}" "${APP_BUILT:?}" "${CLI_PUBLISH:?}" "${RELEASE_SHA:=${GITHUB_SHA:?}}" "${BUILD:=}"
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=.github/release/net.sh
. "$here/net.sh"
# shellcheck source=.github/release/pinned.sh
. "$here/pinned.sh"
cd dist
# The CLI's notices (bun-build.sh) go with its builds.
if [ "$CLI_PUBLISH" != true ]; then rm -f fleetd-bun-* fleetd-NOTICE.txt; fi
shopt -s nullglob
# The CLI's builds are fleetd-bun-<os>-<arch> (bun-build.sh). They also go up under the names the Rust builds had,
# fleetd-<os>-<arch> and its .lzma (`xz --format=lzma`, which the Rust build's `fleetd update` takes when SHA256SUMS
# lists it): a machine still on the Rust build (a hub, `fleetd update`, a node of an older hub) updates to this release
# by the asset it knows and comes back on the Bun build, at the same path, reporting this version. The Bun build reads
# the plain fleetd-bun-* names; Bun has no LZMA decoder. Level 1: 4 s a binary rather than -9e's 50, for a file 15%
# bigger that only those old machines download.
packing=()
for target in linux-x64 darwin-arm64 darwin-x64; do
  if [ "$step" != files ] && [ -f "fleetd-bun-$target" ]; then
    ln -f "fleetd-bun-$target" "fleetd-$target" 2>/dev/null || cp "fleetd-bun-$target" "fleetd-$target"
    xz --format=lzma -1 -c "fleetd-$target" > "fleetd-$target.lzma" &
    packing+=("$!")
  fi
done

if [ "$CHANNEL" = edge ]; then tag=edge; else tag="v$VERSION"; fi
numbered=false
if [ "$CHANNEL" = edge ] && [ -n "$BUILD" ]; then numbered=true; fi
own="build-$BUILD"
# The desktop app's files that are never pinned. A build's own release keeps them too, for a later build that carries the
# app on before edge has it.
app_plain=('fleetd-desktop-*.dmg' 'fleetd-desktop-*.deb' 'fleetd-desktop-*.json' 'fleetd-app-*')
# One line for whoever updates from before the Electron app (see the retired zip above).
upgrade="Updating a Mac from before the Electron app: run \`fleetd update\` twice (the CLI first, then the app)."

# Fetch previous release metadata while xz compresses in parallel.
prev="$(mktemp -d)"
fetch_pids=()
# held <gh release download's arguments>: whether a release holds those files. Only GitHub's own word is "there is none":
# an error, or no answer, ends the publish. Taken for none, an older build would go out over a newer one, and any build
# signed without what it carries on from the one before.
held() {
  local err
  err="$(mktemp)"
  if gh release download "$@" --clobber 2>"$err"; then return 0; fi
  if grep -q "^no assets " "$err"; then return 1; fi
  if grep -q "^release not found" "$err"; then
    # For a tag gh says so too when one of its two lookups (releases out, and drafts) failed. The newest stable has one.
    if [[ "$1" = -* ]]; then return 1; fi
    gh api "repos/${GITHUB_REPOSITORY:-unlaboredlabs/fleetd}/releases/tags/$1" >/dev/null 2>"$err" || true
    if grep -q "HTTP 404" "$err"; then return 1; fi
  fi
  cat "$err" >&2
  echo "::error::couldn't read what the build before this one holds, so nothing was published; run it again" >&2
  exit 1
}
if [ "$step" = files ]; then
  since="$prev"
elif [ "$CHANNEL" = edge ]; then
  # It first gets back the list a publish killed between two names left it without (replace.sh).
  (
    "$here/replace.sh" --mend edge
    # Before the first edge build, the last nightly carries on: its checksums, versions and what's new.
    held edge -p SHA256SUMS -p release.json -p release.signed -p changes.json -p rollout.json -p rollout.signed -D "$prev" ||
      held nightly -p SHA256SUMS -p release.json -p changes.json -D "$prev" ||
      echo "no previous edge build"
  ) &
  fetch_pids+=("$!")
  since="$prev"
else
  # The latest stable release, before this one exists: what's new runs from its commit.
  since="$(mktemp -d)"
  (held -p release.json -p changes.json -D "$since" || echo "no previous release") &
  fetch_pids+=("$!")
fi

for pid in ${packing[@]+"${packing[@]}"}; do wait "$pid"; done
for pid in ${fetch_pids[@]+"${fetch_pids[@]}"}; do wait "$pid"; done

assets=(fleetd-*)
if [ ${#assets[@]} -eq 0 ]; then
  echo "nothing was built; the release stays as it is"
  exit 0
fi
cli_built=false
if [ -n "$(compgen -G 'fleetd-bun-linux-*')" ]; then cli_built=true; fi

# What carries on from the previous build (the pins and versions of what this run didn't build) is what was signed:
# edge's release.signed, its JSON, checked, and a file that doesn't check stops the publish. A release.json with no
# signed file beside it is read only on a fork (sign.sh says what one sets): fleetd's own repo stops, so nothing but
# what an earlier publish signed is signed again.
if [ -f "$prev/release.signed" ]; then
  "$here/sign.sh" verify release "$prev/release.signed" "$prev/release.json" || {
    echo "::error::edge's release.signed doesn't check against fleetd's release certificates: nothing is carried on from it, and nothing was published" >&2
    exit 1
  }
elif [ -s "$prev/release.json" ] && [ "${GITHUB_REPOSITORY:-}" = unlaboredlabs/fleetd ]; then
  echo "::error::the release before this one has a release.json and no release.signed: nothing is carried on from an unsigned file, and nothing was published" >&2
  exit 1
fi
[ -s "$prev/release.json" ] || echo '{}' > "$prev/release.json"
touch "$prev/SHA256SUMS"

# drop: the build's own draft goes. Only what is a draft for sure: a release that is out may be listed, with its files
# being downloaded.
drop() {
  if [ "$(gh release view "$own" --json isDraft --jq .isDraft 2>/dev/null)" = true ]; then gh release delete "$own" --yes >/dev/null 2>&1 || true; fi
}
# A newer build is out, or listed by a publish that then failed: this one gives way before it writes anything. Day-numbered
# builds, from before 0.MINOR.PATCH, are older than any of today's and stay listed (rollout.ts).
listed=""
if [ "$numbered" = true ] && [ "$step" != files ]; then
  # replace.sh can leave either name free for a moment. The signed list goes up first and may be the only
  # one that names a build whose publish stopped there.
  if [[ -f "$prev/rollout.json" && ! -f "$prev/rollout.signed" || -f "$prev/rollout.signed" && ! -f "$prev/rollout.json" ]]; then
    sleep 1
    held edge -p rollout.json -p rollout.signed -D "$prev" || true
  fi
  if [ -f "$prev/rollout.signed" ]; then
    "$here/sign.sh" verify rollout "$prev/rollout.signed" "$prev/rollout.json"
  elif [ -f "$prev/rollout.json" ] && [ "${GITHUB_REPOSITORY:-}" = unlaboredlabs/fleetd ]; then
    echo "::error::edge has a rollout.json and no rollout.signed: nothing was published" >&2
    exit 1
  fi
  newest="$({ jq -r '.build // empty' "$prev/release.json"; jq -r '.builds[]?.build' "$prev/rollout.json"; echo "$BUILD"; } 2>/dev/null |
    grep -xE '[0-9]+\.[0-9]+\.[0-9]+' | sort -V | tail -1)"
  if [ "$newest" != "$BUILD" ]; then
    drop
    echo "::notice::build $newest, of a later commit, is out already and holds this one's changes: build $BUILD doesn't go out"
    exit 0
  fi
  if [ -f "$prev/rollout.json" ]; then
    listed="$(jq -c --arg build "$BUILD" --arg commit "$RELEASE_SHA" '
      .builds[]? | select(.build == $build)
      | if .commit != $commit then error($build + " is listed for another commit") else .sha256 end' "$prev/rollout.json")"
  fi
  # A publish that stopped once its build was listed left edge's files behind the list: what carries on is then what the
  # newest listed build signed, from its own release. Edge may not hold the app it offers yet: `app_from` is the build that does.
  app_from=""
  ahead=""
  if [ -f "$prev/rollout.json" ]; then
    ahead="$(jq -r --slurpfile edge "$prev/release.json" '.builds[0].build // empty | select(. != $edge[0].build)' "$prev/rollout.json")"
  fi
  if [ -n "$ahead" ] && held "build-$ahead" -p release.json -p release.signed -p SHA256SUMS -p changes.json -D "$prev/ahead"; then
    if [ -f "$prev/ahead/release.signed" ]; then
      "$here/sign.sh" verify release "$prev/ahead/release.signed" "$prev/ahead/release.json"
    elif [ "${GITHUB_REPOSITORY:-}" = unlaboredlabs/fleetd ]; then
      echo "::error::build-$ahead has no release.signed: nothing is carried on from an unsigned file, and nothing was published" >&2
      exit 1
    fi
    app_from="$(jq -r --slurpfile edge "$prev/release.json" --slurpfile list "$prev/rollout.json" '
      .appVersion | select(. != null and . != $edge[0].appVersion) as $app | $list[0].builds[] | select(.version == $app) | .build' "$prev/ahead/release.json")"
    cp "$prev/ahead/"*.json "$prev/ahead/SHA256SUMS" "$prev/"
  fi
  # Another build can have put out the app of the same last change to app/desktop since this one's plan. That app carries
  # on, as if this run had built none: under two versions, pulling either would leave the other on the feeds. A build
  # whose own app edge has already (a repeated publish) keeps it, and so does one started to build the app anew.
  if [ "$APP_BUILT" = true ] && [ "${FORCE_APP:-}" != true ] &&
    [ "$(jq -r '.appCommit // empty' "$prev/release.json")" != "$RELEASE_SHA" ]; then
    APP_BUILT="$("$here/edge-plan.sh" app "$prev/release.json" sure)"
    if [ "$APP_BUILT" = false ]; then
      echo "::notice::this commit's desktop app is out already, as $(jq -r .appVersion "$prev/release.json"): build $BUILD carries it on"
      rm -f fleetd-desktop-* fleetd-app-* latest-*.yml
    fi
  fi
  if [ "$APP_BUILT" = false ] && [ -n "$app_from" ]; then
    while read -r name sum; do
      pin="$(pinned "$name" "$sum")"
      if ! held "build-$app_from" -p "$pin" -p "$pin.blockmap" -D "$prev/app" || ! sha256sum --status -c - <<< "$sum  $prev/app/$pin"; then
        echo "::error::build-$app_from doesn't hold $name as its build signed it, so nothing was published" >&2
        exit 1
      fi
      mv "$prev/app/$pin" "$name"
      if [ -f "$prev/app/$pin.blockmap" ]; then mv "$prev/app/$pin.blockmap" "$name.blockmap"; fi
    done < <(jq -r '.sha256 // {} | to_entries[] | select(.key | startswith("fleetd-desktop-")) | "\(.key) \(.value)"' "$prev/release.json")
  fi
  # Its packages that are never pinned, the ones this run didn't build: a Mac app build ships no disk image when Apple
  # outlasts its wait.
  if [ -n "$app_from" ] && held "build-$app_from" "${app_plain[@]/#/--pattern=}" -D "$prev/plain"; then
    for file in "$prev/plain/"*; do
      name="$(basename "$file")"
      if [ -f "$name" ]; then continue; fi
      if ! grep -qxF "$(sha256sum < "$file" | cut -d' ' -f1)  $name" "$prev/SHA256SUMS"; then
        echo "::error::build-$app_from doesn't hold $name as its checksums say, so nothing was published" >&2
        exit 1
      fi
      mv "$file" "$name"
    done
  fi
  assets=(fleetd-*)
fi

# Compute changes.json and per-asset sha256 sums in parallel.
changes_pid=""
if [ "$step" != files ]; then
  net "$here/changes.sh" "$since" "$RELEASE_SHA" > changes.json &
  changes_pid="$!"
fi

sum_dir="$(mktemp -d)"
sum_pids=()
for i in "${!assets[@]}"; do
  sha256sum "${assets[i]}" > "$sum_dir/$i" &
  sum_pids+=("$!")
done
for pid in "${sum_pids[@]}"; do wait "$pid"; done
: > "$prev/built"
for i in "${!assets[@]}"; do cat "$sum_dir/$i" >> "$prev/built"; done
rm -rf "$sum_dir"
[ -z "$changes_pid" ] || wait "$changes_pid"

retired=(fleetd-app-macos-universal.zip)
# sums <previous SHA256SUMS>: this run's lines, then the previous ones for the assets it didn't build.
sums() {
  awk -v retired="${retired[*]}" 'BEGIN { split(retired, r, " "); for (i in r) gone[r[i]] = 1 }
    NR == FNR { built[$2] = 1; next } !($2 in built) && !($2 in gone)' "$prev/built" "$1" |
    cat "$prev/built" - | sort -k2
}
sums "$prev/SHA256SUMS" > SHA256SUMS

# This run's CLI builds and desktop app packages, pinned (see the top): the copies to upload (with the zip's blockmap,
# which electron-updater reads beside it), and their lines for release.json's sha256.
pinnable='^(fleetd-(bun-)?(linux|darwin)-[a-z0-9]+|fleetd-desktop-.+\.(zip|AppImage))$'
pins=()
mkdir -p "$prev/pins"
: > "$prev/pinned"
while read -r sum name; do
  if [[ "$name" =~ $pinnable ]]; then
    pin="$(pinned "$name" "$sum")"
    ln -f "$name" "$prev/pins/$pin" 2>/dev/null || cp "$name" "$prev/pins/$pin"
    pins+=("$prev/pins/$pin")
    if [ -f "$name.blockmap" ]; then
      ln -f "$name.blockmap" "$prev/pins/$pin.blockmap" 2>/dev/null || cp "$name.blockmap" "$prev/pins/$pin.blockmap"
      pins+=("$prev/pins/$pin.blockmap")
    fi
    echo "$sum $name" >> "$prev/pinned"
  fi
done < "$prev/built"
# The app's feeds (update-yml.sh) name the pinned packages: each must be one this run uploads.
for feed in latest-*.yml; do
  while read -r url; do
    [ -f "$prev/pins/$url" ] || { echo "::error::$feed names $url, which this run doesn't pin"; exit 1; }
  done < <(awk '$1 == "-" && $2 == "url:" { print $3 }' "$feed")
done

if [ "$step" != files ]; then
  # The previous release's pins carry on for what this run didn't build (the CLI or the app), as in SHA256SUMS; what it
  # built replaces its kind's, so a build that stops being made drops out. A release with none pinned leaves sha256 out,
  # and its readers take SHA256SUMS.
  jq -n --arg channel "$CHANNEL" --arg version "$VERSION" --arg build "$BUILD" --arg commit "$RELEASE_SHA" --arg date "$(date -u +%FT%TZ)" \
    --arg cli "$cli_built" --arg app "$APP_BUILT" --slurpfile prev "$prev/release.json" --rawfile pinned "$prev/pinned" '
    $prev[0] as $p
    | (($p.sha256 // {} | with_entries(select(if (.key | startswith("fleetd-desktop-")) then $app != "true" else $cli != "true" end)))
      + ($pinned | split("\n") | map(select(. != "") | split(" ") | {(.[1]): .[0]}) | add // {})) as $sha
    | {
      channel: $channel, version: $version, commit: $commit, date: $date,
      build: (if $build == "" then null else $build end),
      cliVersion: (if $cli == "true" then $version else $p.cliVersion end),
      appVersion: (if $app == "true" then $version else $p.appVersion end),
      appCommit: (if $app == "true" then $commit else $p.appCommit end)
    } + (if ($sha | length) > 0 then {sha256: $sha} else {} end) | with_entries(select(.value != null))' > release.json
  # Even when edge's release.json names this build, its checksums or nightly may still be behind.
  # Repeat the copies, but only with the CLI files the list names.
  if [ -n "$listed" ] && ! jq -e --argjson listed "$listed" '
    (.sha256 | with_entries(select(.key | startswith("fleetd-bun-")))) == $listed' release.json >/dev/null; then
    echo "::error::build $BUILD is listed with different CLI files: retry with the original artifacts" >&2
    exit 1
  fi
  # Signed before anything goes up: a key that isn't the one fleetd's programs check with stops the publish here.
  "$here/sign.sh" release release.json release.signed
  signed=()
  if [ -f release.signed ]; then signed=(./release.signed); fi
  cat SHA256SUMS release.json
  jq -r '.changes[:20][] | "\(.commit[:7]) \(.areas | join(",")): \(.subject)"' changes.json
fi

# put <tag> <file>...: the files on the release, side by side, none of them ever away or cut short under a download.
put() { NET_BUDGET="$(net_left)" "$here/replace.sh" "$@"; }

# green: returns once CI passed on the commit, and fails when it didn't. The wait takes none of the time the script has
# for GitHub (net.sh counts SECONDS).
green() {
  [ "${WAIT_FOR_CI:-}" = true ] || return 0
  local at="$SECONDS" rc=0
  "$here/wait-ci.sh" || rc=$?
  SECONDS="$at"
  return "$rc"
}

# rolling <tag> <title> <notes> [keep]: points <tag> at this commit and makes its prerelease say so; with `keep`, an
# existing release keeps its notes (edge's, once rollout.ts add wrote the rollout's there).
rolling() {
  local out
  if ! out="$(net git push -f origin "${RELEASE_SHA}:refs/tags/$1" 2>&1)"; then
    echo "$out" >&2
    # The tag only labels the release: readers take the build from its files, and the next build moves it on.
    net "$here/overtaken.sh" "$RELEASE_SHA" "$out" || return 1
    echo "::warning::GitHub refused to move the $1 tag to $RELEASE_SHA, as main has changed a workflow since: its files go up all the same"
  fi
  if gh release view "$1" >/dev/null 2>&1; then
    if [ "${4:-}" = keep ]; then
      gh release edit "$1" --prerelease --title "$2"
    else
      gh release edit "$1" --prerelease --title "$2" --notes "$3"
    fi
  else
    gh release create "$1" --prerelease --latest=false --title "$2" --notes "$3"
  fi
}

# upload <tag> <dir of its SHA256SUMS and release.json> <feed>...: the assets, then the feeds, then the files that
# list them.
upload() {
  local to="$1" lists="$2"
  shift 2
  put "$to" "${assets[@]}"
  if [ $# -gt 0 ]; then put "$to" "$@"; fi
  local listed=("$lists/SHA256SUMS" "$lists/release.json" changes.json)
  if [ -f "$lists/release.signed" ]; then listed+=("$lists/release.signed"); fi
  put "$to" "${listed[@]}"
  for name in "${retired[@]}"; do gh release delete-asset "$to" "$name" -y 2>/dev/null || true; done
  echo "published https://github.com/${GITHUB_REPOSITORY:-unlaboredlabs/fleetd}/releases/tag/$to"
}

feeds=(latest-*.yml)
# refused <answer>: ends the publish when GitHub won't have the build's release, with no draft of it left behind.
refused() {
  echo "$1" >&2
  drop
  net "$here/overtaken.sh" "$RELEASE_SHA" "$1" || exit 1
  # Nothing is out yet, and every push to main starts a build (edge.yml): the newer commit's carries this change.
  echo "::notice::GitHub refused build $BUILD's release, as main has changed a workflow since: the newer commit's build goes out instead"
  exit 0
}
# state: `draft` is true for a draft of the build's release, false for one that is out, and nothing when GitHub says there
# is none. Any other answer ends the publish, such as two at once: a try cut off after it answered (net.sh), and the next
# one's.
state() {
  if draft="$(gh release view "$own" --json isDraft --jq .isDraft 2>"$prev/own.err")"; then
    if [ "$draft" = true ] || [ "$draft" = false ]; then return 0; fi
  elif grep -q "release not found" "$prev/own.err"; then
    draft=""
    return 0
  fi
  cat "$prev/own.err" >&2
  echo "::error::couldn't read whether $own is there already, so nothing was published; run it again"
  exit 1
}

# fill: this run's files onto the build's own release; what it holds already stays as it is (replace.sh). With an earlier
# build's app carried on, one this run built and sent there goes: no list names it, so pulling the app would leave an
# install of it where it is.
fill() {
  local mine=() pin file names name
  for pin in ${pins[@]+"${pins[@]}"}; do
    [[ "$(basename "$pin")" =~ ^fleetd-(linux|darwin)- ]] && continue
    [[ "$APP_BUILT" = false && "$(basename "$pin")" = fleetd-desktop-* ]] || mine+=("$pin")
  done
  if [ "$APP_BUILT" = true ]; then
    # shellcheck disable=SC2068 # the patterns, each as the files it matches.
    for file in ${app_plain[@]}; do mine+=("$file"); done
  elif [ "$step" != files ]; then
    names="$(gh release view "$own" --json assets -q '.assets[].name')"
    while read -r name; do
      if [[ "$name" =~ fleetd-(desktop|app)-|latest- ]]; then gh release delete-asset "$own" "$name" -y; fi
    done <<< "$names"
  fi
  if [ "$step" != files ]; then mine+=(./SHA256SUMS ./release.json ./changes.json ${signed[@]+"${signed[@]}"}); fi
  if [ ${#mine[@]} -gt 0 ]; then put "$own" "${mine[@]}"; fi
  if [ ${#feeds[@]} -gt 0 ]; then put "$own" "${feeds[@]}"; fi
}

if [ "$numbered" = true ] && [ "$step" != out ]; then
  # The build's own release (see the top): its pins but the Rust-era CLI names, which only release.json's readers use,
  # and the Mac's disk image, then its feeds.
  # A number is one build's for good. Its release made by another commit stops the publish before anything goes up:
  # on Nov 26 builds that restarted at 0.9.0 put their files and feeds into the older builds' releases of the same
  # numbers. The same commit's (a re-run of this publish) carries on.
  if ! tagged="$(net git ls-remote --tags --refs origin "refs/tags/$own")"; then
    echo "::error::couldn't read the $own tag, so this build can't tell its release is its own; run it again"
    exit 1
  fi
  if [ -n "$tagged" ] && [ "${tagged%%[[:space:]]*}" != "$RELEASE_SHA" ]; then
    echo "::error::$own is already ${tagged%%[[:space:]]*}'s build, not $RELEASE_SHA's: a build number never goes to two builds (build-release.yml's plan)"
    exit 1
  fi
  state
  # A draft has no tag, so with the tag there the build is out: gh says "not found" also when its read of one failed.
  if [ -n "$tagged" ] && [ "$draft" != false ]; then
    echo "::error::$own has its tag, but GitHub doesn't show its release as out, so nothing was published; run it again"
    exit 1
  fi
  # A draft of this number is what a run that was cut off left: its files may be cut short, so it goes.
  if [ "$draft" = true ]; then
    gh release delete "$own" --yes
    draft=""
  fi
  if [ -z "$draft" ]; then
    out="$(gh release create "$own" --draft --prerelease --latest=false --target "$RELEASE_SHA" --title "fleetd $BUILD" \
      --notes "fleetd $BUILD, built from main at $RELEASE_SHA." 2>&1)" || refused "$out"
    # A draft is found through GitHub's search for it, which can lag its creation by a moment. Only what GitHub calls a
    # draft is written to and deleted below: a create that was cut off counts as done once any release is there (net.sh).
    for _ in 1 2 3 4 5; do
      state
      if [ -n "$draft" ]; then break; fi
      sleep 2
    done
    if [ "$draft" != true ]; then
      echo "::error::GitHub doesn't show $own as this run's draft, so nothing was published; run it again"
      exit 1
    fi
  fi
  # A public release may already be listed. Only out has checked the list and may fill it after CI passed.
  if [ "$draft" = false ]; then green; fi
  if [ "$draft" = true ] || { [ "$step" != files ] && [ -z "$listed" ]; }; then fill; fi
  if [ "$draft" = true ] && ! green; then
    gh release delete "$own" --yes || echo "::warning::$own stays behind as a draft: a later build deletes it"
    exit 1
  fi
elif [ "$step" != out ]; then
  green
fi
if [ "$step" = files ]; then
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "ready=true" >> "$GITHUB_OUTPUT"; fi
  exit 0
fi

if [ "$numbered" = true ]; then
  if [ "$step" = out ]; then state; fi
  if [ -z "$draft" ]; then
    echo "::error::$own isn't there with this build's files; run all of its jobs again"
    exit 1
  fi
  # The release may be another run's of this commit, made anew since this run's `files`: cut short, or with a Mac build
  # signed at another moment. What goes into the list is this run's, unless the build is in there already.
  if [ "$step" = out ] && [ -z "$listed" ]; then fill; fi
  if [ "$draft" = true ]; then
    out="$(gh release edit "$own" --draft=false 2>&1)" || refused "$out"
  fi
  feeds=()
  # Hubs take the build from here, ring by ring, and the desktop app's feeds offer it now (rollout.ts). Everything it
  # reads is up: the build's own release, and release.json and changes.json here in dist/.
  BUILD="$BUILD" VERSION="$VERSION" RELEASE_SHA="$RELEASE_SHA" timeout -k 5 "$(net_left)" bun "$here/rollout.ts" add
  # Checked from now on, beside the copies below. Refused, this run ends red, and its end starts the check instead.
  unchecked=false
  gh workflow run first-ring.yml -R "${GITHUB_REPOSITORY:-unlaboredlabs/fleetd}" || unchecked=true
fi

if [ "$CHANNEL" = edge ]; then
  # edge and nightly are independent releases; publish both in parallel once build-<n> and rollout.json are live.
  (
    notes="Rolling build of main at ${RELEASE_SHA} (${VERSION}), published after each merge."
    notes+=" Install: curl -fsSL https://fleetd.sh | sh"
    notes+=$'\n\n'"$upgrade"
    rolling edge "Edge" "$notes" "$([ "$numbered" = true ] && echo keep)"
    # Pins and plain assets have disjoint names; upload both before feeds, SHA256SUMS and release.json.
    put edge ${pins[@]+"${pins[@]}"} "${assets[@]}"
    if [ ${#feeds[@]} -gt 0 ]; then put edge "${feeds[@]}"; fi
    # The checksums first: once the signed release names this build, the next one carries its lines on from here, and
    # until then from the build's own release (`ahead`).
    put edge ./SHA256SUMS
    put edge ./release.json changes.json ${signed[@]+"${signed[@]}"}
    keep="$(jq -r '.sha256 // {} | to_entries[] | "\(.key) \(.value)"' release.json | while read -r name sum; do
      pin="$(pinned "$name" "$sum")"
      printf '%s\n%s\n' "$pin" "$pin.blockmap"
    done)"
    del_pids=()
    while read -r name; do
      if ! grep -qxF "$name" <<< "$keep"; then
        (gh release delete-asset edge "$name" -y || true) &
        del_pids+=("$!")
        if [ "${#del_pids[@]}" -ge 6 ]; then
          wait "${del_pids[0]}" || true
          del_pids=("${del_pids[@]:1}")
        fi
      fi
    done < <(gh release view edge --json assets | superseded '^fleetd-.+-[0-9a-f]{16}(\.zip|\.zip\.blockmap|\.AppImage)?$')
    for pid in ${del_pids[@]+"${del_pids[@]}"}; do wait "$pid" || true; done
    echo "published https://github.com/${GITHUB_REPOSITORY:-unlaboredlabs/fleetd}/releases/tag/edge"
  ) &
  edge_pid="$!"

  (
    # The copy for builds from before the rename (see the top): the same files, with a nightly-named app version. A
    # numbered build's feeds go there only once it reached everyone (rollout.ts tick), as edge's latest-*.yml do.
    mkdir -p "$prev/nightly"
    nightly_feeds=()
    for feed in latest-*.yml; do
      if [ "$numbered" = true ]; then break; fi
      unpinned "$feed" | sed 's/^\(version: .*\)-edge\./\1-nightly./' > "$prev/nightly/$feed"
      nightly_feeds+=("$prev/nightly/$feed")
    done
    # Without pins, which nightly doesn't hold.
    jq '.appVersion |= (if type == "string" then sub("-edge\\."; "-nightly.") else . end) | del(.sha256)' release.json > "$prev/nightly/release.json"
    notes="A copy of the edge release (${VERSION}) for fleetd builds from before Nightly was renamed Edge: they update"
    notes+=" from here to Edge, and follow https://github.com/${GITHUB_REPOSITORY:-unlaboredlabs/fleetd}/releases/tag/edge"
    notes+=" from then on."
    rolling nightly "Nightly (now Edge)" "$notes"
    # What this build carries on, where a publish that stopped here left nightly with an older one, or none. What nightly
    # has just as edge does stays, and nightly's checksums name it as it is: after a stopped publish the ones carried on
    # can miss Apple's ticket (macos-staple.sh).
    for copy in edge nightly; do
      gh release view "$copy" --json assets | jq -r '.assets[] | select(.digest) | "\(.digest | ltrimstr("sha256:"))  \(.name)"' > "$prev/nightly/$copy.holds"
    done
    cp "$prev/built" "$prev/nightly/sent"
    while read -r sum name; do
      if ! held edge -p "$name" -D "$prev/nightly/carried" || ! sha256sum --status -c - <<< "$sum  $prev/nightly/carried/$name"; then
        echo "::error::edge doesn't hold $name as its checksums say, so nightly's stay as they are" >&2
        exit 1
      fi
      assets+=("$prev/nightly/carried/$name")
      echo "$sum  $name" >> "$prev/nightly/sent"
    done < <(awk 'FILENAME == ARGV[1] { built[$2] = 1; next } FILENAME == ARGV[2] { edge[$2] = $1; next }
      FILENAME == ARGV[3] { holds[$2] = $1; next }
      !($2 in built) && holds[$2] != $1 && (!($2 in holds) || holds[$2] != edge[$2])' \
      "$prev/built" "$prev/nightly/edge.holds" "$prev/nightly/nightly.holds" SHA256SUMS)
    awk 'FILENAME != ARGV[3] { holds[$2] = $1; next } { print holds[$2] "  " $2 }' \
      "$prev/nightly/nightly.holds" "$prev/nightly/sent" SHA256SUMS > "$prev/nightly/SHA256SUMS"
    upload nightly "$prev/nightly" ${nightly_feeds[@]+"${nightly_feeds[@]}"}
  ) &
  nightly_pid="$!"

  edge_rc=0; nightly_rc=0
  wait "$edge_pid" || edge_rc=$?
  wait "$nightly_pid" || nightly_rc=$?
  # The drafts of older builds that never got here (a run that was cancelled or cut off): none of them can go out any
  # more. A run still sending its files is far younger than 2 hours, and gives way by itself.
  if [ "$numbered" = true ]; then
    while read -r left; do
      if [ "$(printf '%s\n' "$left" "$own" | sort -V | tail -1)" = "$own" ]; then
        gh release delete "$left" --yes || echo "::warning::$left stays behind as a draft: the next build deletes it"
      fi
    done < <(gh release list --limit 100 --json tagName,isDraft,createdAt | jq -r --arg own "$own" '.[] | select(.isDraft and .tagName != $own and
      (.tagName | test("^build-[0-9]+[.][0-9]+[.][0-9]+$")) and (.createdAt | fromdateiso8601) < now - 7200) | .tagName')
  fi
  if [ "${unchecked:-false}" = true ]; then
    echo "::error::$BUILD is out, and GitHub refused to start its self-check (first-ring.yml), which starts once this run has ended"
    exit 1
  fi
  [ "$edge_rc" -eq 0 ] && [ "$nightly_rc" -eq 0 ]
else
  if ! gh release view "$tag" >/dev/null 2>&1 &&
    ! out="$(gh release create "$tag" --target "$RELEASE_SHA" --title "fleetd $VERSION" --notes "$upgrade" --generate-notes 2>&1)"; then
    echo "$out" >&2
    if net "$here/overtaken.sh" "$RELEASE_SHA" "$out"; then
      echo "::error::GitHub refused $tag, as main has changed a workflow since this release started; a re-run is refused too. Nothing went out and $VERSION is still free: start Release again, on main's newest commit"
    fi
    exit 1
  fi
  # The pins first: the release.json that names them goes up after them.
  if [ ${#pins[@]} -gt 0 ]; then put "$tag" "${pins[@]}"; fi
  upload "$tag" . ${feeds[@]+"${feeds[@]}"}
fi

