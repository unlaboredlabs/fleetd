#!/usr/bin/env bash
# Signs the phone app's over-the-air updates (D219), for mobile-release.yml (edge, after a merge whose native
# fingerprint the newest TestFlight build has, D800) and build-release.yml (stable, each tagged release).
#
#   mobile-update.sh sign <export dir> <channel> <tarball> [<served dir>]
#   mobile-update.sh served <tarball> <channel>
#                          waits until FLEETD_UPDATES_URL serves each platform's update in <tarball> to the rollout's
#                          first stage, as a phone with that runtime version asks for it; fails, naming what it served
#                          instead, when it doesn't within SERVED_WAIT_S seconds (default 900): a published update that
#                          never reaches a phone is a failed run, never a quiet one.
#
# From the repo's root, with Node alone (no npm install, so the key is never near npm's packages). <export dir> is an
# export job's: `expo export`'s dist/, the public config (expo-config.json) and each platform's runtime version
# (runtimes, ios=… and android=… lines). The manifests are signed by app/mobile/scripts/updates.ts, which refuses a
# bundle that isn't Hermes bytecode. Reads UPDATES_PRIVATE_KEY_PEM, UPDATES_CERT_PEM and FLEETD_UPDATES_URL. The
# tarball's updates.txt names each manifest and the certificate, so a release that holds the same can skip it. With
# <served dir>, the channel's directory as fleetd.sh serves it now, each update's back copy goes in back/ (updates.ts
# --served): what a pull serves (.github/release/phone-rollout.ts). With RELEASE_SHA, each update's id takes in the
# commit (updates.ts --commit), so every merge is an update of its own, a revert too.
set -euo pipefail

case "${1:-}" in
sign)
  export="${2:?}"
  channel="${3:?}"
  tarball="${4:?}"
  served=("${@:5:1}")
  key="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/updates-key.pem"
  out="$(mktemp -d)"
  (umask 077 && printf '%s\n' "${UPDATES_PRIVATE_KEY_PEM:?}" > "$key")
  trap 'rm -f "$key"; rm -rf "$out"' EXIT
  node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON app/mobile/scripts/updates.ts --dist "$export/dist" \
    --out "$out" --url "${FLEETD_UPDATES_URL:-https://fleetd.sh/updates}" --channel "$channel" \
    --key "$key" --config "$export/expo-config.json" \
    --runtime "$(grep '^ios=' "$export/runtimes")" --runtime "$(grep '^android=' "$export/runtimes")" \
    ${served[0]:+--served "${served[0]}"} ${RELEASE_SHA:+--commit "$RELEASE_SHA"}
  # The same updates signed with another certificate's key are new ones too.
  echo "cert $(printf '%s\n' "${UPDATES_CERT_PEM:?}" | sha256sum | cut -d' ' -f1)" >> "$out/updates.txt"
  GZIP=-1 tar -czf "$tarball" -C "$out" .
  ;;
served)
  tarball="${2:?}"
  channel="${3:?}"
  url="${FLEETD_UPDATES_URL:-https://fleetd.sh/updates}"
  deadline=$((SECONDS + ${SERVED_WAIT_S:-900}))
  # An install id the first stage (about 10%) serves: site/cloudflare/worker.mjs routes 00-1a there.
  client=00000000-0000-4000-8000-000000000000
  pids=()
  while read -r platform runtime id; do
    (
      while :; do
        got="$(curl -fsS --max-time 30 "$url" -H "expo-channel-name: $channel" -H "eas-client-id: $client" \
          -H "expo-runtime-version: $runtime" -H "expo-platform: $platform" -H 'expo-protocol-version: 1' 2>/dev/null |
          grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4 || true)"
        if [ "$got" = "$id" ]; then
          echo "$url serves $platform $runtime its update $id."
          exit 0
        fi
        if [ "$SECONDS" -ge "$deadline" ]; then
          echo "::error::$url still serves ${got:-no update} to $platform runtime $runtime, not the update $id just published: phones won't get it." >&2
          exit 1
        fi
        sleep 3
      done
    ) &
    pids+=("$!")
  done < <(tar -xzOf "$tarball" ./updates.txt | grep -E '^(ios|android) ')
  rc=0
  for pid in "${pids[@]}"; do wait "$pid" || rc=1; done
  [ "$rc" = 0 ] || exit "$rc"
  ;;
*)
  echo "usage: mobile-update.sh sign <export dir> <channel> <tarball> [<served dir>] | served <tarball> <channel>" >&2
  exit 2
  ;;
esac
