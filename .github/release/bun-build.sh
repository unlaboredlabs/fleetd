#!/usr/bin/env bash
# Builds the CLI (fleetd/, `bun build --compile`) for every platform it ships on, into dist/ as fleetd-bun-<os>-<arch>:
# the names `fleetd update` asks for (src/update `cliAsset`). publish.sh copies them to the Rust builds' old names too,
# for the machines still on the Rust build.
#
# FLEETD_VERSION goes in at build time: a Bun build reads `process.env.FLEETD_VERSION` for its version, which a
# service's environment doesn't have. The x64 builds are the baseline ones (no AVX2), which run on any x64 CPU, VMs
# that hide AVX2 included. The binary for this machine is checked to start and say the version.
#
# Beside them, fleetd-NOTICE.txt: the open-source notices of what the binaries hold (notices.ts), from the first
# build's list of the files it bundled. Every target bundles the same ones.
#
# Env: FLEETD_VERSION. Run from the repo's root after `bun install` in fleetd/.
set -euo pipefail
: "${FLEETD_VERSION:?}"
root="$(pwd)"
mkdir -p dist
# Keep intermediate .map and .meta.json files on the same filesystem so moving binaries into dist/ is an instant rename.
work="$(mktemp -d "$root/dist/.work.XXXXXX")"
trap 'rm -rf "$work"' EXIT
cd fleetd
# The entry points of package.json's `compile`: the program and each thread it starts, which a binary lacks unless named.
read -ra entries <<< "$(bun -e 'console.log(require("./package.json").scripts.compile.match(/src\/\S+\.ts/g).join(" "))')"
pids=()
for pair in linux-x64:bun-linux-x64-baseline linux-arm64:bun-linux-arm64 darwin-arm64:bun-darwin-arm64 darwin-x64:bun-darwin-x64-baseline; do
  asset="fleetd-bun-${pair%%:*}"
  meta=()
  # Every target bundles the same files; only linux-x64 needs to write the metafile for notices.ts.
  if [ "$asset" = fleetd-bun-linux-x64 ]; then meta=(--metafile="$work/$asset.meta.json"); fi
  # With the flags of package.json's `compile`, for one target, run in parallel across all 4 targets.
  (
    bun build --compile --minify --bytecode --sourcemap --target="${pair#*:}" \
      --define "process.env.FLEETD_VERSION=\"$FLEETD_VERSION\"" \
      "${meta[@]}" \
      --root . "${entries[@]}" --outfile "$work/$asset"
    mv "$work/$asset" "$root/dist/$asset"
  ) &
  pids+=("$!")
done
rc=0
for pid in "${pids[@]}"; do wait "$pid" || rc=1; done
[ "$rc" = 0 ] || exit "$rc"
cd "$root"
bun .github/release/notices.ts "$work/fleetd-bun-linux-x64.meta.json" > dist/fleetd-NOTICE.txt
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) own=dist/fleetd-bun-linux-x64 ;;
  Linux-aarch64) own=dist/fleetd-bun-linux-arm64 ;;
  Darwin-arm64) own=dist/fleetd-bun-darwin-arm64 ;;
  *) own= ;;
esac
if [ -n "$own" ]; then
  said="$("$own" --version)"
  echo "$own: $said"
  case "$said" in
    # An edge build says `fleetd <label> (<version>, protocol 1)`, a tagged one `fleetd <version> (protocol 1)`.
    *"($FLEETD_VERSION,"* | *" $FLEETD_VERSION ("*) ;;
    *) echo "::error::$own doesn't say it is $FLEETD_VERSION"; exit 1 ;;
  esac
fi
rm -rf "$work"
ls -l dist/fleetd-bun-* dist/fleetd-NOTICE.txt
