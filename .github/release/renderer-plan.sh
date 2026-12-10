#!/usr/bin/env bash
# The renderer hot update's plan (desktop-renderer.yml): the version it goes out under, and whether it still may.
#
#   renderer-plan.sh version
#       prints the version, or `skip` when edge's own build already holds RELEASE_SHA (its app carries this page)
#   renderer-plan.sh publishable <held renderer.json>
#       exits 0 when this page may replace the one edge serves: neither edge's build nor the held page holds
#       RELEASE_SHA already. Run again right before the upload: a build can land while this one built.
#
# The version is the build number edge's next build takes (build-release.yml's plan: one past the highest
# build-MINOR.* tag, or edge's own build when its tag is missing) with the same `+day.commit` metadata, so a page that
# goes out before its commit's full build carries that build's version, and the app takes it as newer than what it runs
# (app/desktop/src/main/renderer-store.ts `refusal`) and drops it once it runs that build. Edge builds one at a time
# (edge.yml), and an edge build already running for an older commit takes that number first: this commit's own build
# comes after it. So with one running whose commit doesn't hold RELEASE_SHA, the page takes the number after, else the
# older commit's full build would bring back its older page over this one, as the same version, until the next.
# A running build for a newer commit (one that holds RELEASE_SHA) takes nothing from it: its build carries this page.
# When GitHub can't say how two commits relate, the page takes the lower number: a page a little behind for one build
# rather than an older page over a newer build's.
#
# Commits are compared through GitHub (the compare API), so the checkout needs no history beyond RELEASE_SHA.
#
# Env: RELEASE_SHA, GITHUB_REPOSITORY, GH_TOKEN (contents and actions: read).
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

# Edge's release.json: the commit its build holds, and its number.
edge="$(curl -fsSL "https://github.com/$GITHUB_REPOSITORY/releases/download/edge/release.json" 2>/dev/null || true)"
jq -e . <<< "$edge" > /dev/null 2>&1 || edge='{}'
edge_commit="$(jq -r '.commit // empty' <<< "$edge")"

case "${1:-}" in
  version)
    if [ -n "$edge_commit" ] && holds "$edge_commit"; then
      echo "edge's build already holds $RELEASE_SHA ($edge_commit): its app carries this page" >&2
      echo skip
      exit 0
    fi
    minor="$(tr -d '[:space:]' < "$here/minor")"
    if ! tags="$(git ls-remote --tags --refs origin "refs/tags/build-$minor.*")"; then
      echo "::error::couldn't list the build-$minor.* tags, so the page's version is unknown; run it again" >&2
      exit 1
    fi
    last="$(sed -n "s|^[0-9a-f]*[[:space:]]*refs/tags/build-${minor//./\\.}\.\([0-9][0-9]*\)$|\1|p" <<< "$tags" | sort -n | tail -1)"
    held="$(jq -r '.build // empty' <<< "$edge")"
    if [ "${held%.*}" = "$minor" ] && [ "${held##*.}" -gt "${last:--1}" ] 2>/dev/null; then last="${held##*.}"; fi
    patch=$((${last:--1} + 1))
    # Edge's builds running now (a push's or a CI re-run's), each a commit.
    running="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/edge.yml/runs?branch=main&status=in_progress&per_page=20" \
      --jq '.workflow_runs[] | select(.event == "push" or .event == "workflow_run" or .event == "workflow_dispatch") | .head_sha' 2>/dev/null || true)"
    for sha in $running; do
      [ "$sha" = "$RELEASE_SHA" ] && continue
      if [ "$(relation "$sha" "$RELEASE_SHA")" = ahead ]; then
        echo "edge is building $sha, older than $RELEASE_SHA: it takes $minor.$patch, so this page takes the number after" >&2
        patch=$((patch + 1))
        break
      fi
    done
    echo "$minor.$patch+$(date -u +%Y%m%d).${RELEASE_SHA::7}"
    ;;
  publishable)
    held_file="${2:?usage: renderer-plan.sh publishable <held renderer.json>}"
    if [ -n "$edge_commit" ] && holds "$edge_commit"; then
      echo "edge's build already holds $RELEASE_SHA ($edge_commit): not publishing" >&2
      exit 1
    fi
    # The held page's commit, from its version's metadata (`+day.commit`).
    held_version="$(jq -r '.payload | fromjson | .version // empty' "$held_file" 2>/dev/null || true)"
    held_commit="${held_version##*.}"
    if [[ "$held_version" == *+* && "$held_commit" =~ ^[0-9a-f]{7,40}$ ]]; then
      r="$(relation "$RELEASE_SHA" "$held_commit")"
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
  *)
    echo "usage: renderer-plan.sh version | publishable <held renderer.json>" >&2
    exit 2
    ;;
esac
