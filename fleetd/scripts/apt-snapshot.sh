#!/usr/bin/env bash
# The hosted template's Ubuntu snapshot (src/sandbox/image/Dockerfile) as a small apt repository in one tarball on a
# GitHub release of this repo, where a template build reads it: the date's indexes and every .deb the build installs.
# snapshot.ubuntu.com is slow and uneven (0.4 MB/s and 5 to 13 s a file from the devbox, slower on bad days): its
# indexes timed a build's first apt step out at 15 minutes on Nov 27, 28 and 30, and the .debs Ubuntu's archive drops
# once they're superseded (19 in that step 11 days after the date) took 2 minutes more. The files are the snapshot's
# own, so apt checks them as it would there: each suite's InRelease is signed by Ubuntu and names every index's
# SHA-256, each index every .deb's. The Dockerfile pins the tarball's SHA-256 besides.
#
#   fleetd/scripts/apt-snapshot.sh            packs the Dockerfile's date in $TMPDIR/apt-snapshot, prints its SHA-256
#   fleetd/scripts/apt-snapshot.sh --upload   and puts it on the release apt-<date> (made once: a prerelease, never
#                                             the repo's latest, which site/install.sh reads)
#
# It needs Docker: the .debs are the ones a build of the Dockerfile on its own base image fetches (a hosted provider's
# base has more installed, so it needs fewer; one it needs that isn't here comes from the archive, else the snapshot).
# To move the date: change it in the Dockerfile (every snapshot.ubuntu.com URL and the release's tag), run this with
# --upload, then put the SHA-256 it prints in the Dockerfile's download-file line.
set -euo pipefail
cd "$(dirname "$0")/.."

dockerfile=src/sandbox/image/Dockerfile
date=$(grep -o 'snapshot\.ubuntu\.com/ubuntu/[0-9]\{8\}T[0-9]\{6\}Z' "$dockerfile" | sort -u | cut -d/ -f3)
[ "$(printf '%s\n' "$date" | wc -l)" = 1 ] || { echo "apt-snapshot: the Dockerfile names more than one snapshot date: $date" >&2; exit 1; }
base="https://snapshot.ubuntu.com/ubuntu/$date"
out="${TMPDIR:-/tmp}/apt-snapshot"
rm -rf "$out" && mkdir -p "$out/tree" "$out/build"

# The indexes the Dockerfile's build sources read: these suites and components, amd64's package lists (no
# translations, no command-not-found or AppStream metadata).
for suite in noble noble-updates noble-security; do
  mkdir -p "$out/tree/dists/$suite"
  curl -fsS --retry 5 -o "$out/tree/dists/$suite/InRelease" "$base/dists/$suite/InRelease"
  for comp in main restricted universe multiverse; do
    path="$comp/binary-amd64/Packages.xz"
    sum=$(sed -n '/^SHA256:/,/^[A-Za-z]/p' "$out/tree/dists/$suite/InRelease" | awk -v p="$path" '$3 == p { print $1 }')
    [ -n "$sum" ] || { echo "apt-snapshot: $suite's InRelease names no $path" >&2; exit 1; }
    mkdir -p "$out/tree/dists/$suite/${path%/*}"
    curl -fsS --retry 5 -o "$out/tree/dists/$suite/$path" "$base/dists/$suite/$path"
    echo "$sum  $out/tree/dists/$suite/$path" | sha256sum -c --quiet -
  done
done
if [ -r /usr/share/keyrings/ubuntu-archive-keyring.gpg ] && command -v gpgv >/dev/null; then
  for f in "$out"/tree/dists/*/InRelease; do gpgv --keyring /usr/share/keyrings/ubuntu-archive-keyring.gpg "$f" 2>/dev/null; done
fi

# The .debs: the Dockerfile built with these indexes in place of the release's tarball, keeping what apt fetched
# (Docker's ubuntu image deletes it after each install).
tar -C "$out/tree" -cf "$out/build/indexes.tar" dists
{
  sed -n '1,/^FROM /p' "$dockerfile"
  printf 'COPY indexes.tar /fleetd-indexes.tar\n'
  printf "RUN rm -f /etc/apt/apt.conf.d/docker-clean && printf 'Binary::apt::APT::Keep-Downloaded-Packages \"true\";\\\\n' > /etc/apt/apt.conf.d/zz-keep\n"
  sed '1,/^FROM /d' "$dockerfile" | sed -E 's#/usr/lib/apt/apt-helper download-file [^ ]+ (/tmp/fleetd-apt\.tar) SHA256:[0-9a-f]{64}#cp /fleetd-indexes.tar \1#'
} > "$out/build/Dockerfile"
grep -q 'cp /fleetd-indexes.tar' "$out/build/Dockerfile" || { echo "apt-snapshot: the Dockerfile has no apt-helper download-file line" >&2; exit 1; }
image="fleetd-apt-snapshot-$$"
docker build -q -t "$image" "$out/build" >/dev/null
box=$(docker create "$image")
trap 'docker rm -f "$box" >/dev/null; docker rmi -f "$image" >/dev/null' EXIT
docker cp -q "$box:/var/cache/apt/archives" "$out/debs"

# Each where the snapshot's indexes have it (pool/...), when its SHA-256 is theirs. apt names a cached .deb with its
# version's epoch (as %3a); the pool's name has none.
for f in "$out"/tree/dists/*/*/binary-amd64/Packages.xz; do
  xz -dc "$f" | awk '/^Filename:/ { f = $2 } /^SHA256:/ { s = $2 } /^$/ { if (f != "") { n = f; sub(/.*\//, "", n); print n, f, s }; f = "" }'
done | sort -u > "$out/pool.txt"
kept=0
skipped=()
for deb in "$out"/debs/*.deb; do
  name=$(basename "$deb" | sed -E 's/_[0-9]+%3a/_/')
  read -r _ path sum < <(awk -v n="$name" '$1 == n { print; exit }' "$out/pool.txt") || true
  if [ -n "${path:-}" ] && [ "$(sha256sum "$deb" | cut -d' ' -f1)" = "$sum" ]; then
    mkdir -p "$out/tree/${path%/*}" && cp "$deb" "$out/tree/$path" && kept=$((kept + 1))
  else
    skipped+=("$name")
  fi
  path=""
done
[ ${#skipped[@]} -eq 0 ] || echo "apt-snapshot: not the snapshot's, left out: ${skipped[*]}"

tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$out/tree" -cf "$out/ubuntu-snapshot.tar" dists pool
sum=$(sha256sum "$out/ubuntu-snapshot.tar" | cut -d' ' -f1)
echo "apt-snapshot: $out/ubuntu-snapshot.tar ($kept .debs, $(du -h "$out/ubuntu-snapshot.tar" | cut -f1)) SHA256:$sum"

if [ "${1:-}" = --upload ]; then
  tag="apt-$date"
  gh release view "$tag" >/dev/null 2>&1 ||
    gh release create "$tag" --prerelease --latest=false --title "Ubuntu snapshot $date" \
      --notes "snapshot.ubuntu.com/ubuntu/$date's indexes and the .debs the hosted template's build installs (fleetd/scripts/apt-snapshot.sh)."
  gh release upload "$tag" "$out/ubuntu-snapshot.tar" --clobber
  echo "apt-snapshot: https://github.com/unlaboredlabs/fleetd/releases/download/$tag/ubuntu-snapshot.tar"
fi
