#!/usr/bin/env bash
# Keeps edge's web-bundle files well under GitHub's 1,000-file release limit:
# - web-<contract>.json manifests older than 3 days go (never the one just published): only fleetd-cloud's
#   src/web/feed.ts reads them, for its pinned commit's contract, and a 404 falls back cleanly to the binary's built-in
#   web app. Pin bumps happen ~25-30 times/day (longest recent gap 16 h; 20 kept rollback deploys span ~6 h-2 days).
# - superseded web-*.bin archives no surviving (or just-replaced old-*) manifest names go once a newer web-*.bin has
#   been up for 2 hours (matching pinned.sh's default, and well past feed.ts's 2-minute download limit).
#
#   .github/release/web-prune.sh <tag> <current-manifest> <current-archive>
set -euo pipefail
tag="${1:?usage: web-prune.sh <tag> <current-manifest> <current-archive>}"
current_manifest="${2:?usage: web-prune.sh <tag> <current-manifest> <current-archive>}"
current_archive="${3:?usage: web-prune.sh <tag> <current-manifest> <current-archive>}"
if [ -n "${GITHUB_REPOSITORY:-}" ]; then export GH_REPO="${GH_REPO:-$GITHUB_REPOSITORY}"; fi
here="$(cd "$(dirname "$0")" && pwd)"
if command -v timeout >/dev/null; then
  # shellcheck source=.github/release/net.sh
  . "$here/net.sh"
  if [ "${NET_TRY:-45}" -gt 20 ]; then NET_TRY=20; fi
fi
# shellcheck source=.github/release/pinned.sh
. "$here/pinned.sh"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/m" "$work/named"

# Run <command> for each argument, 6 at once; returns non-zero if any failed.
side_by_side() {
  local run="$1"
  shift
  [ $# -gt 0 ] || return 0
  if [ "${BASH_VERSINFO[0]:-0}" -gt 4 ] || { [ "${BASH_VERSINFO[0]:-0}" -eq 4 ] && [ "${BASH_VERSINFO[1]:-0}" -ge 3 ]; }; then
    # Each job marks its own failure and plain `wait` drains the rest, because bash 4.4-5.2 can return 127 from
    # `wait -n` when two jobs exit together even though every job succeeded.
    local flag="$work/side-failed-$$-$RANDOM"
    rm -f "$flag"
    (
      running=0
      for arg in "$@"; do
        { "$run" "$arg" || : > "$flag"; } &
        running=$((running + 1))
        if [ "$running" -ge 6 ]; then
          wait -n || true
          running=$((running - 1))
        fi
      done
      wait
    )
    if [ -e "$flag" ]; then
      rm -f "$flag"
      return 1
    fi
    return 0
  fi
  local failed=0 pids=() pid
  for arg in "$@"; do
    "$run" "$arg" &
    pids+=("$!")
    if [ "${#pids[@]}" -ge 6 ]; then
      wait "${pids[0]}" || failed=1
      pids=("${pids[@]:1}")
    fi
  done
  for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" || failed=1; done
  return "$failed"
}

gh release view "$tag" --json assets > "$work/assets.json"

# 1. Remove web-<contract>.json manifests older than 3 days (never the one just published).
expired=()
while IFS= read -r url; do
  [ -n "$url" ] && expired+=("$url")
done < <(jq -r --arg keep "$current_manifest" '
  (now - 3 * 86400 | strftime("%Y-%m-%dT%H:%M:%SZ")) as $cutoff
  | .assets[]?
  | select((.state // "uploaded") == "uploaded")
  | select(.name | test("^web-[0-9a-f]{64}\\.json$"))
  | select(.name != $keep and .createdAt < $cutoff)
  | .apiUrl' "$work/assets.json")

remove() { gh api -X DELETE "$1" --silent || true; }
side_by_side remove ${expired[@]+"${expired[@]}"}

# 2. Read every surviving manifest (and any just-replaced old-* manifest still on the release) to collect the
#    archives they point to. If any read fails, leave archives untouched rather than risking deleting a live one.
surviving=()
while IFS= read -r name; do
  [ -n "$name" ] && surviving+=("$name")
done < <(jq -r --arg keep "$current_manifest" '
  (now - 3 * 86400 | strftime("%Y-%m-%dT%H:%M:%SZ")) as $cutoff
  | .assets[]?
  | select((.state // "uploaded") == "uploaded")
  | select(
      ((.name | test("^web-[0-9a-f]{64}\\.json$")) and .name != $keep and .createdAt >= $cutoff)
      or (.name | test("^old-[0-9]{8}T[0-9]{6}Z-[^-]+-web-[0-9a-f]{64}\\.json$"))
    )
  | .name' "$work/assets.json")

read_manifest() {
  local name="$1" file
  gh release download "$tag" -p "$name" -O "$work/m/$name" --clobber >/dev/null 2>&1 || return 1
  file="$(jq -er '.payload | fromjson | .file' "$work/m/$name" 2>/dev/null)" || return 1
  printf '%s\n' "$file" > "$work/named/$name"
}

if ! side_by_side read_manifest ${surviving[@]+"${surviving[@]}"}; then
  echo "::warning::couldn't read every kept web manifest on $tag; skipping old web archive cleanup" >&2
  exit 0
fi

printf '%s\n' "$current_archive" > "$work/keep.txt"
for f in "$work/named/"*; do
  [ -f "$f" ] && cat "$f" >> "$work/keep.txt"
done

# 3. Remove unreferenced web-*.bin archives once a newer web-*.bin has been up for 2 hours.
jq -r '.assets[]? | select((.state // "uploaded") == "uploaded") | "\(.name) \(.apiUrl)"' "$work/assets.json" > "$work/urls"
stale_bins=()
while IFS= read -r name; do
  [ -n "$name" ] || continue
  if ! grep -qxF "$name" "$work/keep.txt"; then
    url="$(awk -v n="$name" '$1 == n { print $2; exit }' "$work/urls")"
    [ -n "$url" ] && stale_bins+=("$url")
  fi
done < <(superseded '^web-.+\.bin$' 2 < "$work/assets.json")

side_by_side remove ${stale_bins[@]+"${stale_bins[@]}"}
