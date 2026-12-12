#!/usr/bin/env bash
# The desktop shell's shadow record (desktop-shell.mts): what each desktop build would need, printed and kept in the
# job's summary, while what goes out stays as it was. Never fails the job: a fingerprint that doesn't hold is a
# warning to look at, and the release still packages natively, as it does today.
#
#   desktop-shell.sh shadow <shell.json> <label>
#       one line: the decision against edge's last native fingerprint (fleetd-desktop-shell.json, which only a native
#       build that passed its checks and published puts there) and the page edge serves (renderer.json)
#   desktop-shell.sh packaged <shell.json> <app.asar> <resources dir> <label>
#       the packaged app holds exactly the fingerprinted main, preload and notices
#   desktop-shell.sh same <shell.json> <other shell.json> <label>
#       the two builds (the Mac's and Linux's) fingerprinted one shell
#
# Reads only edge's public assets. Prints hashes and the repository's paths, nothing else: these logs are public.
# Env: GITHUB_REPOSITORY; GITHUB_STEP_SUMMARY (optional); EDGE_DIR, a directory holding edge's two files instead.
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
      for name in fleetd-desktop-shell.json renderer.json; do
        curl -fsSL -o "$edge/$name" "https://github.com/${GITHUB_REPOSITORY:?}/releases/download/edge/$name" 2>/dev/null || rm -f "$edge/$name"
      done
    fi
    baseline="$edge/fleetd-desktop-shell.json"
    [ -s "$baseline" ] || baseline=-
    if ! out="$("${tool[@]}" classify "$baseline" "$shell" "$edge/renderer.json" 2>&1)"; then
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
    fi
    ;;
  same)
    a="${2:?usage: desktop-shell.sh same <shell.json> <other shell.json> <label>}" b="${3:?}" label="${4:?}"
    sa="$(jq -r '.shell // empty' "$a" 2>/dev/null)" sb="$(jq -r '.shell // empty' "$b" 2>/dev/null)"
    if [ -n "$sa" ] && [ "$sa" = "$sb" ]; then
      record "$label one shell ${sa::16}"
    else
      echo "::warning::desktop shell fingerprints differ ($label): ${sa:-none} vs ${sb:-none}"
      record "$label MISMATCH ${sa::16} vs ${sb::16}"
    fi
    ;;
  *)
    echo "usage: desktop-shell.sh shadow|packaged|same …" >&2
    exit 2
    ;;
esac
