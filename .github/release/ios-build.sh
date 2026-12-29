#!/usr/bin/env bash
# The iPhone app built with Xcode's compilation cache (.xcode-cas). Run from app/mobile after `expo prebuild`:
#
#   ios-build.sh archive <archive> [xcodebuild setting]...
#     Its Release archive for devices, for ci.yml's `mobile (ios build)`, unsigned, and mobile-release.yml's `ios`,
#     signed: both compile with the same settings and paths, so the release finds what main's check compiled.
#   ios-build.sh simulator <Release or Debug> [xcodebuild setting]...
#     The app for the simulators of Apple silicon and Intel Macs, for Nightly's `mobile (ios)`: into
#     build/Build/Products/<configuration>-iphonesimulator.
#
# ExpoModulesJSI is the one pod that builds itself in an xcodebuild of its own, out of the cache's reach (70 s). Its
# script (expo-modules-jsi/apple/scripts/build-xcframework.sh) keeps a slice whose recorded hash of its sources, React
# Native's headers and Xcode still holds, so the slice built last travels with the cache. That hash says nothing of the
# slice itself, so its files' checksums travel too, and one they don't fit is built anew.
#
# `limit`: a build that ends with more than half of it in the cache makes Xcode start a second copy at the next build and
# keep the first, so all that is kept and fetched is twice as large. One full build takes 1.6 GB as an archive and
# 3.2 GB for the simulators.
#
# A build that fails on something else than the source is made once more without the cache.
set -euo pipefail
kind="$1"
case "$kind" in
archive)
  archive="$2"
  slice=ios-arm64
  limit=5G
  args=(-configuration Release -destination 'generic/platform=iOS' -archivePath "$archive")
  action=archive
  ;;
simulator)
  archive=
  slice=ios-arm64_x86_64-simulator
  limit=8G
  args=(-configuration "$2" -sdk iphonesimulator -destination 'generic/platform=iOS Simulator')
  action=build
  ;;
*)
  echo "ios-build.sh: archive or simulator, not $kind" >&2
  exit 2
  ;;
esac
shift 2
cas="${GITHUB_WORKSPACE:?}/.xcode-cas"
jsi="node_modules/expo-modules-jsi/apple/Products/ExpoModulesJSI.xcframework/$slice"
log="$RUNNER_TEMP/build.log"

build() {
  rm -rf build ${archive:+"$archive"}
  xcodebuild -workspace ios/fleetd.xcworkspace -scheme fleetd "${args[@]}" -derivedDataPath build \
    COMPILATION_CACHE_CAS_PATH="$cas/cas" COMPILATION_CACHE_LIMIT_SIZE="$limit" COMPILATION_CACHE_ENABLE_DIAGNOSTIC_REMARKS=YES \
    "$@" "$action" > "$log" 2>&1
}
# The compiler's errors in the source, each once. One in a file under build/ is about what the build put there itself.
errors() { grep -E '^/.+:[0-9]+:([0-9]+:)? error: ' "$log" | grep -vF "$PWD/build/" | sort -u | head -n 20; }

# The JavaScript files Metro has transformed travel with it: read from there, all it used written beside. Its own keys
# miss two things, so the folder's name has them: the version of every package that transforms, and an image's other
# sizes (@2x), whose hashes are written into the image's module.
js="$({ find package-lock.json metro.config.js patches assets -type f -print0 2>/dev/null || true; } | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256 | cut -c1-64)"
export EXPO_METRO_CACHE_RESTORE_DIR="$cas/metro-$js" EXPO_METRO_CACHE_OUTPUT_DIR="$RUNNER_TEMP/metro"
rm -rf "$EXPO_METRO_CACHE_OUTPUT_DIR"
mkdir -p "$EXPO_METRO_CACHE_OUTPUT_DIR"

cached=false
if [ -d "$cas" ]; then cached=true; fi
if [ -s "$cas/jsi/.build-hash" ] && (cd "$cas/jsi" && shasum -a 256 --status -c ../jsi.sha256); then
  rm -rf "$jsi"
  mkdir -p "$(dirname "$jsi")"
  cp -R "$cas/jsi" "$jsi"
fi
if ! build COMPILATION_CACHE_ENABLE_CACHING=YES "$@"; then
  if [ "$cached" = true ] && [ -z "$(errors)" ]; then
    tail -n 40 "$log"
    echo "::warning::The build failed with what the cache held: building again without it."
    rm -rf "$cas" "$jsi/.build-hash"
    build COMPILATION_CACHE_ENABLE_CACHING=NO "$@" && failed=false || failed=true
  else
    failed=true
  fi
  if [ "$failed" = true ]; then
    # On the commit, where its author sees them, not only at the end of a long log.
    errors | sed -E -e "s#^$GITHUB_WORKSPACE/##" -e 's#^([^:]+):([0-9]+):([0-9]+:)? error: (.*)$#::error file=\1,line=\2::\4#' || true
    tail -n 200 "$log"
    exit 1
  fi
fi
tail -n 20 "$log"
echo "Xcode's compilation cache: $(grep -ciE 'cache hit' "$log" || true) hits, $(grep -ciE 'cache miss' "$log" || true) misses"
if [ -d "$cas" ]; then
  rm -rf "$cas"/metro-*
  cp -R "$EXPO_METRO_CACHE_OUTPUT_DIR" "$EXPO_METRO_CACHE_RESTORE_DIR"
fi
if [ -d "$cas" ] && [ -s "$jsi/.build-hash" ]; then
  rm -rf "$cas/jsi"
  cp -R "$jsi" "$cas/jsi"
  (cd "$cas/jsi" && find . -type f -exec shasum -a 256 {} + > ../jsi.sha256)
fi
