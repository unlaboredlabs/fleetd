#!/usr/bin/env bash
# Two builds of this commit that trust a key made up here, and try.py on them: try.sh <work folder> [scene]...
set -euo pipefail
work="${1:?work folder}"
shift
mkdir -p "$work"
work="$(cd "$work" && pwd)"
cd "$(dirname "$0")/.."
# A Mac's own openssl has no Ed25519.
if [ "$(uname -s)" = Darwin ]; then export OPENSSL="${OPENSSL:-$(brew --prefix openssl@3)/bin/openssl}"; fi
"${OPENSSL:=openssl}" genpkey -algorithm ed25519 -out "$work/key.pem"
FLEETD_NATIVE_UPDATE_KEYS="$(release/key.sh "$work/key.pem")"
export FLEETD_NATIVE_UPDATE_KEYS
for version in 0.0.1 0.0.2; do
  release/build.sh "$version" "$work/$version"
  echo "Not shipped." > "$work/$version/licences.txt"
  if [ "$(uname -s)" = Darwin ]; then
    release/macos.sh app "$version" "$work/$version"
    release/macos.sh update "$version" "$work/$version"
  else
    release/linux.sh "$version" "$work/$version"
  fi
done
screen=()
[ "$(uname -s)" = Darwin ] || screen=(xvfb-run -a)
${screen[@]+"${screen[@]}"} release/try.py "$work/0.0.1" "$work/0.0.2" "$work/key.pem" "$@"
