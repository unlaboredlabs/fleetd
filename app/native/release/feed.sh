#!/usr/bin/env bash
# Writes and signs the feed for the builds in a folder: feed.sh <version> <folder> <Ed25519 private key, PEM> [name]
#
# Every update file of that version in the folder is named in it, so all machines' builds are there first. Publishing
# it is the last step of a release: before it is there, nobody is offered the new files. Needs OpenSSL 3 (not a Mac's
# own openssl).
set -euo pipefail
version="${1:?version}" dir="${2:?folder}" key="${3:?key}" feed="${4:-latest}"
cd "$dir"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
{
  echo "version $version"
  for file in "fleetd-native-$version"-*.AppImage "fleetd-native-$version"-*.tar.xz; do
    [ -f "$file" ] || continue
    machine="${file#"fleetd-native-$version-"}"
    machine="${machine%.AppImage}"
    echo "${machine%.tar.xz} $(wc -c < "$file" | tr -d ' ') $("${OPENSSL:-openssl}" dgst -sha256 -r "$file" | cut -d' ' -f1) $file"
  done
} > "$tmp/body"
[ "$(wc -l < "$tmp/body")" -gt 1 ] || { echo "no update files for $version in $dir" >&2; exit 1; }
{ echo "fleetd-native 1"; cat "$tmp/body"; } > "$tmp/signed"
"${OPENSSL:-openssl}" pkeyutl -sign -rawin -inkey "$key" -in "$tmp/signed" -out "$tmp/signature"
{ echo "fleetd-native 1"; od -An -v -tx1 "$tmp/signature" | tr -d ' \n'; echo; cat "$tmp/body"; } > "$tmp/feed"
mv "$tmp/feed" "$feed"
cat "$feed"
