#!/usr/bin/env bash
# The desktop shell's shadow record (desktop-shell.mts): what each desktop build would need, printed and kept in the
# job's summary, while what goes out stays as it was. Never fails the job: a fingerprint that doesn't hold is a
# warning to look at, and the release still packages natively, as it does today.
#
#   desktop-shell.sh shadow <shell.json> <label>
#       one line: the decision against what edge holds now (desktop-shell.mts `EDGE_FILES`): its last native
#       fingerprint (fleetd-desktop-shell.json, which a native build publishes, or a marker in its place when its checks
#       below failed), the app its feeds offer, the page it serves (renderer.json) and the rollout's pulls. Edge it
#       can't read within a minute, or doesn't read as what it is, is unknown (native), never taken for an empty edge.
#   desktop-shell.sh packaged <shell.json> <app.asar> <resources dir> <label>
#       the packaged app holds exactly the fingerprinted main, preload and notices; else <shell.json> becomes a marker
#       that it isn't a checked shell
#   desktop-shell.sh same <shell.json> <other shell.json> <label>
#       the two builds (the Mac's and Linux's) fingerprinted one shell of one version; else <shell.json> becomes the
#       marker, so edge holds no checked shell and no older one stays in its place either
#
# Reads only edge's public assets. Prints hashes, versions and the repository's paths, nothing else: these logs are
# public. Env: GITHUB_REPOSITORY; GITHUB_STEP_SUMMARY (optional); EDGE_DIR, a directory holding edge's files instead
# (a file it lacks is one edge doesn't have).
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tool=(node "$here/desktop-shell.mts")

record() {
  echo "desktop-shell shadow: $*"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "- desktop shell (shadow): $*" >> "$GITHUB_STEP_SUMMARY"; fi
}

case "${1:-}" in
  shadow)
    shell="${2:?usage: desktop-shell.sh shadow <shell.json> <label>}" label="${3:?}"
    edge="${EDGE_DIR:-}"
    if [ -z "$edge" ]; then
      edge="$(mktemp -d)"
      # A minute for all of them: the record never holds up signing or publishing.
      deadline=$((SECONDS + 60))
      for name in fleetd-desktop-shell.json renderer.json rollout.json latest-mac.yml latest-linux.yml \
        stage10-mac.yml stage10-linux.yml stage50-mac.yml stage50-linux.yml; do
        left=$((deadline - SECONDS))
        code=000
        if [ "$left" -gt 0 ]; then
          code="$(curl -sSL --connect-timeout 10 --max-time "$left" -o "$edge/$name" -w '%{http_code}' \
            "https://github.com/${GITHUB_REPOSITORY:?}/releases/download/edge/$name" 2>/dev/null)" || code=000
        fi
        case "$code" in
          200) ;;
          404) rm -f "$edge/$name" ;;
          *)
            record "$label unknown (native): couldn't read edge's $name (HTTP $code)"
            exit 0
            ;;
        esac
      done
    fi
    if ! out="$("${tool[@]}" classify "$edge" "$shell" 2>&1)"; then
      record "$label unknown (native): couldn't classify: $(tail -1 <<< "$out")"
      exit 0
    fi
    record "$label $(jq -r '"\(.decision) shell=\(.shell[:16]) baseline=\(.baseline // "none" | .[:16]): \(.reasons | join("; "))"' <<< "$out")"
    ;;
  packaged)
    shell="${2:?usage: desktop-shell.sh packaged <shell.json> <app.asar> <resources dir> <label>}" asar="${3:?}" resources="${4:?}" label="${5:?}"
    if out="$("${tool[@]}" packaged "$shell" "$asar" "$resources" 2>&1)"; then
      record "$label $out"
    else
      echo "::warning::desktop shell fingerprint ($label): $(tail -1 <<< "$out")"
      record "$label MISMATCH $(tail -1 <<< "$out")"
      "${tool[@]}" unchecked "$label: the packaged app differs from its fingerprint" > "$shell"
    fi
    ;;
  same)
    a="${2:?usage: desktop-shell.sh same <shell.json> <other shell.json> <label>}" b="${3:?}" label="${4:?}"
    sa="$(jq -r '"\(.shell // "") \(.version // "")"' "$a" 2>/dev/null)" sb="$(jq -r '"\(.shell // "") \(.version // "")"' "$b" 2>/dev/null)"
    # One shell of one version (a marker of a failed check, or a file that isn't there, has neither).
    if [[ "$sa" =~ ^[0-9a-f]{64}\ [^\ ]+$ ]] && [ "$sa" = "$sb" ]; then
      record "$label one shell ${sa::16}"
    else
      echo "::warning::desktop shell fingerprints differ ($label): ${sa:-none} vs ${sb:-none}"
      record "$label MISMATCH ${sa::16} vs ${sb::16}"
      "${tool[@]}" unchecked "$label: the Mac and Linux packages hold different shells" > "$a"
    fi
    ;;
  *)
    echo "usage: desktop-shell.sh shadow|packaged|same …" >&2
    exit 2
    ;;
esac
