#!/usr/bin/env bash
# The shipped program for this machine: build.sh <version> <out folder>
#
# Leaves in <out>: fleetd-native, and fleetd-native-<version>-<machine>.symbols.gz, the same program with its names
# still in it: a crash record holds only offsets, and this file is what reads them.
#
# FLEETD_NATIVE_UPDATE_KEYS: the public keys updates are signed with, in hex. Without it the build never updates itself.
set -euo pipefail
version="${1:?version}" out="${2:?out}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
cd "$(dirname "$0")/.."
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "a version is three numbers: 0.1.42" >&2; exit 1; }
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) machine=macos-arm64 ;;
  Darwin-x86_64) machine=macos-x86_64 ;;
  Linux-aarch64) machine=linux-arm64 ;;
  *) machine=linux-x86_64 ;;
esac
export FLEETD_NATIVE_VERSION="$version" CARGO_PROFILE_RELEASE_STRIP=none MACOSX_DEPLOYMENT_TARGET=12.0
./rune.sh
cargo build --release --locked -p fleetd-native
built="${CARGO_TARGET_DIR:-target}/release/fleetd-native"
gzip -9nc "$built" > "$out/fleetd-native-$version-$machine.symbols.gz"
cp "$built" "$out/fleetd-native"
if [ "$(uname -s)" = Darwin ]; then strip "$out/fleetd-native"; else strip --strip-all "$out/fleetd-native"; fi
echo "$machine" > "$out/machine"
[ "$("$out/fleetd-native" --fleetd-update try)" = "$version" ]
# Rune leaves out the windows that pick and save files without a word when its feature isn't named.
if [ "$(uname -s)" = Darwin ]; then window=NSOpenPanel; else window=org.freedesktop.portal.FileChooser; fi
grep -qa "$window" "$out/fleetd-native" || { echo "this build has no file windows: $window isn't in it" >&2; exit 1; }
