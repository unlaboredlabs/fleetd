#!/usr/bin/env bash
# The renderer hot update's plan (desktop-renderer.yml): the version it goes out under, and whether it still may.
#
#   renderer-plan.sh version
#       prints the version, or `skip` when edge's own build already holds RELEASE_SHA (its app carries this page)
#   renderer-plan.sh publishable <held renderer.json>
#       exits 0 when this page may replace the one edge serves: neither edge's build, nor the newest build tag, nor the
#       held page holds RELEASE_SHA already. Run right before the upload: a build can land while this one built.
#   renderer-plan.sh generation
#       reserves and prints the page's generation (app/desktop/src/main/renderer-bundle.ts): one past the highest
#       desktop-page-<n> tag, taken by creating that tag at RELEASE_SHA. A tag that already exists (another run took
#       the number) is read again and the next one tried; a number is never reused. A page that then doesn't go out
#       leaves a gap, which the app doesn't mind: it takes only a page above the highest generation it took.
#   renderer-plan.sh latest <generation>
#       exits 0 when desktop-page-<generation> is the highest desktop-page tag and is at RELEASE_SHA: no run reserved
#       a generation since, so none can have published above it. Run right before the upload: a re-run of only failed
#       jobs keeps its first attempt's generation, and the tags last when edge's renderer.json doesn't.
#
# The version is the build number edge's next build takes (build-release.yml's plan: one past the highest
# build-MINOR.* tag, or edge's own build when its tag is missing) with the same `+day.commit` metadata. Every build after
# this commit's merge takes that number or a higher one, so the page's number is never above that of the build that
# carries it: the app takes the page as newer than what it runs (app/desktop/src/main/renderer-store.ts `refusal`)
# and drops it once it runs that build. The two versions can still differ: an edge build of an older commit already
# running takes the number first (the page then shows on that older build's number until its own build), a newer
# commit's build can carry this one (edge builds the newest waiting commit only), or the day turns between the two
# plans, and several pages can go out before one build. So the build that carries the page lists the app commits of its
# range (rollout.ts `add`: `appCommits`), and the app matches a page to the builds that hold its commit, its version's
# last part: a pull of that build, or an app-pull of any build carrying its app, pulls the page too
# (app/desktop/src/main/update-stage.ts `pulled`). Nor does the page go out once a build that holds its commit has a
# tag (publish.sh tags a build before it lists it): that build's app carries it already.
#
# Commits are compared through GitHub (the compare API), so the checkout needs no history beyond RELEASE_SHA.
#
# Env: RELEASE_SHA, GITHUB_REPOSITORY, GH_TOKEN (contents and actions: read; `generation`: contents: write).
set -euo pipefail
: "${RELEASE_SHA:?}" "${GITHUB_REPOSITORY:?}"
here="$(cd "$(dirname "$0")" && pwd)"

# relation <base> <head>: how <head> stands to <base>: ahead (holds it), identical, behind, diverged, or unknown.
relation() {
  local out
  for _ in 1 2 3; do
    if out="$(gh api "repos/$GITHUB_REPOSITORY/compare/$1...$2" --jq .status 2>/dev/null)" && [ -n "$out" ]; then
      echo "$out"
      return
    fi
    sleep 2
  done
  echo unknown
}

# holds <commit>: <commit> holds RELEASE_SHA (it is RELEASE_SHA, or newer on main).
holds() {
  local r
  r="$(relation "$RELEASE_SHA" "$1")"
  [ "$r" = ahead ] || [ "$r" = identical ]
}

minor="$(tr -d '[:space:]' < "$here/minor")"
# The build-MINOR.* tags, `<commit> <number>` each, highest number last.
build_tags() {
  local tags
  if ! tags="$(git ls-remote --tags --refs origin "refs/tags/build-$minor.*")"; then
    echo "::error::couldn't list the build-$minor.* tags; run it again" >&2
    return 1
  fi
  sed -n "s|^\([0-9a-f]*\)[[:space:]]*refs/tags/build-${minor//./\\.}\.\([0-9][0-9]*\)$|\1 \2|p" <<< "$tags" | sort -n -k2
}

read_edge() {
  local raw
  raw="$(curl -fsSL "https://github.com/$GITHUB_REPOSITORY/releases/download/edge/release.json" 2>/dev/null || true)"
  if jq -e . <<< "$raw" > /dev/null 2>&1; then printf '%s\n' "$raw"; else echo '{}'; fi
}

case "${1:-}" in
  version)
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    # Fetch edge release.json and build-* tags in parallel (saves a full network round-trip).
    read_edge > "$tmp/edge.json" &
    p_edge=$!
    build_tags > "$tmp/tags" &
    p_tags=$!
    wait "$p_edge"
    edge="$(cat "$tmp/edge.json")"
    edge_commit="$(jq -r '.commit // empty' <<< "$edge")"
    if [ -n "$edge_commit" ] && holds "$edge_commit"; then
      kill "$p_tags" 2>/dev/null || true
      echo "edge's build already holds $RELEASE_SHA ($edge_commit): its app carries this page" >&2
      echo skip
      exit 0
    fi
    wait "$p_tags"
    last="$(tail -1 "$tmp/tags" | cut -s -d' ' -f2)"
    held="$(jq -r '.build // empty' <<< "$edge")"
    if [ "${held%.*}" = "$minor" ] && [ "${held##*.}" -gt "${last:--1}" ] 2>/dev/null; then last="${held##*.}"; fi
    patch=$((${last:--1} + 1))
    echo "$minor.$patch+$(date -u +%Y%m%d).${RELEASE_SHA::7}"
    ;;
  publishable)
    held_file="${2:?usage: renderer-plan.sh publishable <held renderer.json>}"
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    held_version="$(jq -r '.payload | fromjson | .version // empty' "$held_file" 2>/dev/null || true)"
    held_commit="${held_version##*.}"
    # Run edge release.json, build_tags, and the held page commit compare in parallel.
    read_edge > "$tmp/edge.json" &
    p_edge=$!
    build_tags > "$tmp/tags" &
    p_tags=$!
    p_held=""
    if [[ "$held_version" == *+* && "$held_commit" =~ ^[0-9a-f]{7,40}$ ]]; then
      relation "$RELEASE_SHA" "$held_commit" > "$tmp/rel_held" &
      p_held=$!
    fi
    wait "$p_edge"
    wait "$p_tags"
    edge="$(cat "$tmp/edge.json")"
    edge_commit="$(jq -r '.commit // empty' <<< "$edge")"
    tagged="$(tail -1 "$tmp/tags" | cut -s -d' ' -f1)"
    p_edge_rel=""
    if [ -n "$edge_commit" ]; then
      relation "$RELEASE_SHA" "$edge_commit" > "$tmp/rel_edge" &
      p_edge_rel=$!
    fi
    p_tag_rel=""
    if [ -n "$tagged" ] && [ "$tagged" != "$edge_commit" ]; then
      relation "$RELEASE_SHA" "$tagged" > "$tmp/rel_tag" &
      p_tag_rel=$!
    fi
    if [ -n "$p_edge_rel" ]; then wait "$p_edge_rel"; fi
    if [ -n "$p_tag_rel" ]; then wait "$p_tag_rel"; fi
    if [ -n "$p_held" ]; then wait "$p_held"; fi
    if [ -n "$edge_commit" ]; then
      r="$(cat "$tmp/rel_edge")"
      if [ "$r" = ahead ] || [ "$r" = identical ]; then
        echo "edge's build already holds $RELEASE_SHA ($edge_commit): not publishing" >&2
        exit 1
      fi
    fi
    # The newest build tagged: publish.sh tags it before it lists it, and its app carries this page once it holds it.
    if [ -n "$tagged" ]; then
      if [ "$tagged" = "$edge_commit" ]; then r="$(cat "$tmp/rel_edge")"; else r="$(cat "$tmp/rel_tag")"; fi
      case "$r" in
        ahead | identical)
          echo "the newest build tag's commit $tagged holds $RELEASE_SHA: its build carries this page; not publishing" >&2
          exit 1
          ;;
        unknown)
          echo "::error::couldn't tell how $tagged (the newest build tag) and $RELEASE_SHA relate: not publishing" >&2
          exit 1
          ;;
      esac
    fi
    # The held page's commit, from its version's metadata (`+day.commit`).
    if [ -n "$p_held" ]; then
      r="$(cat "$tmp/rel_held")"
      case "$r" in
        ahead | identical)
          echo "edge already serves the page of $held_version, which holds $RELEASE_SHA: not publishing" >&2
          exit 1
          ;;
        behind) ;;
        *)
          echo "::error::couldn't tell how $held_commit (the page edge serves) and $RELEASE_SHA relate ($r): not publishing" >&2
          exit 1
          ;;
      esac
    fi
    echo "publishing over ${held_version:-no page}" >&2
    ;;
  generation)
    for _ in 1 2 3 4 5; do
      if ! tags="$(git ls-remote --tags --refs origin 'refs/tags/desktop-page-*')"; then
        echo "::error::couldn't list the desktop-page-* tags; run it again" >&2
        exit 1
      fi
      last="$(sed -n 's|^[0-9a-f]*[[:space:]]*refs/tags/desktop-page-\([1-9][0-9]\{0,14\}\)$|\1|p' <<< "$tags" | sort -n | tail -1)"
      next=$((${last:-0} + 1))
      if out="$(gh api -X POST "repos/$GITHUB_REPOSITORY/git/refs" -f "ref=refs/tags/desktop-page-$next" -f "sha=$RELEASE_SHA" 2>&1)"; then
        echo "generation $next: desktop-page-$next at $RELEASE_SHA" >&2
        echo "$next"
        exit 0
      fi
      if ! grep -q "Reference already exists" <<< "$out"; then
        echo "::error::couldn't create the desktop-page-$next tag: $(tail -1 <<< "$out")" >&2
        exit 1
      fi
      echo "desktop-page-$next is already taken: reading the tags again" >&2
    done
    echo "::error::couldn't take a generation in 5 tries; run it again" >&2
    exit 1
    ;;
  latest)
    generation="${2:?usage: renderer-plan.sh latest <generation>}"
    if ! tags="$(git ls-remote --tags --refs origin 'refs/tags/desktop-page-*')"; then
      echo "::error::couldn't list the desktop-page-* tags: not publishing; run it again" >&2
      exit 1
    fi
    last="$(sed -n 's|^[0-9a-f]*[[:space:]]*refs/tags/desktop-page-\([1-9][0-9]\{0,14\}\)$|\1|p' <<< "$tags" | sort -n | tail -1)"
    at="$(sed -n "s|^\([0-9a-f]*\)[[:space:]]*refs/tags/desktop-page-$generation\$|\1|p" <<< "$tags")"
    if [ "${last:-}" != "$generation" ] || [ "$at" != "$RELEASE_SHA" ]; then
      echo "::error::generation $generation isn't the newest reserved (desktop-page-${last:-none}): not publishing; re-run all jobs, which takes a fresh generation" >&2
      exit 1
    fi
    ;;
  *)
    echo "usage: renderer-plan.sh version | publishable <held renderer.json> | generation | latest <generation>" >&2
    exit 2
    ;;
esac
