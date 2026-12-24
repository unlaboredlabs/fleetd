#!/usr/bin/env bash
# The macOS downloads from what build.sh left: macos.sh <step> <version> <folder>
#
#   app      "fleetd native.app", signed with MACOS_SIGN_IDENTITY, or for this machine alone without one
#   update   fleetd-native-<version>-<machine>.tar.xz, what the app downloads to update itself
#   image    fleetd-native-<version>-<machine>.dmg, what a person downloads: the app beside a shortcut to Applications
#
# Three steps, as Apple's ticket is stapled onto the app after the first and onto the image after the last
# (.github/release/macos-sign.sh notarize, staple).
set -euo pipefail
step="${1:?step}" version="${2:?version}" out="$(cd "${3:?folder}" && pwd)"
here="$(cd "$(dirname "$0")" && pwd)"
name="fleetd-native-$version-$(cat "$out/machine")"
app="$out/fleetd native.app"
identity="${MACOS_SIGN_IDENTITY:--}"
# Apple's time on the signature, which only its own identities get.
stamp=--timestamp
[ "$identity" != - ] || stamp=--timestamp=none

case "$step" in
app)
  rm -rf "$app"
  mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
  cp "$out/fleetd-native" "$app/Contents/MacOS/"
  cp "$here/icon.icns" "$app/Contents/Resources/"
  cp "$out/licences.txt" "$app/Contents/Resources/"
  sed "s/VERSION/$version/g" "$here/Info.plist" > "$app/Contents/Info.plist"
  plutil -lint -s "$app/Contents/Info.plist"
  # No entitlements: it makes no code at run time and loads only the system's libraries.
  codesign --force --options runtime "$stamp" --sign "$identity" "$app"
  codesign --verify --deep --strict "$app"
  ;;
update)
  # Without the Mac's own extras (._ files): the signature is inside the app's files.
  COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata --uid 0 --gid 0 --options xz:compression-level=9 \
    -cJf "$out/$name.tar.xz" -C "$out" "fleetd native.app"
  ;;
image)
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  python3 -m venv "$tmp/venv"
  "$tmp/venv/bin/pip" install --quiet --disable-pip-version-check --no-deps --require-hashes \
    -r "$here/../../../.github/release/dmg-requirements.txt"
  rm -f "$out/$name.dmg"
  "$tmp/venv/bin/dmgbuild" -s "$here/dmg.py" -D app="$app" "fleetd native" "$out/$name.dmg" > /dev/null
  codesign --force "$stamp" --sign "$identity" "$out/$name.dmg"
  hdiutil verify -quiet "$out/$name.dmg"
  ;;
*)
  echo "app, update or image" >&2
  exit 1
  ;;
esac
