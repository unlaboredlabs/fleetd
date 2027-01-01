#!/usr/bin/env bash
# What an edge build of RELEASE_SHA is, and whether it is needed (build-release.yml's plan; renderer-plan.sh takes a
# page's number from here too).
#
#   edge-plan.sh number
#       prints the build's number (release.version-scheme), 0.MINOR.PATCH: MINOR is the one line in .github/release/minor,
#       bumped by hand (1.0 at launch), and PATCH is the commit's place in main's history, the number of commits up to
#       it. So builds that run side by side each have their own number from the start, a later commit's is always higher
#       (main only grows, by squashed commits), and the same commit's is always the same.
#   edge-plan.sh verdict <number> <edge's release.json>
#       prints `build`, `out` when this commit's build is out already, or `older` when a later commit's is. Out is one
#       that edge's rollout lists or its release.json names: with its tag alone, its publish failed before it listed
#       it, so nothing offered it to anyone, and it is built again. It fails when the number is another commit's, or a
#       build that isn't of a later commit has a higher one: a number never goes down or to a second build. Read from the build-<number> tags, which publish.sh's releases make and nobody
#       deletes, and edge's release.json, should a tag be missing. A list that can't be read fails too: on Nov 26 a read
#       that crossed a publish got nothing, the number went back to 0, and every app on 0.9.42-0.9.49 saw each newer
#       build as a downgrade. Day-numbered tags, from before 0.MINOR.PATCH, don't count.
#   edge-plan.sh app <edge's release.json> [sure]
#       prints `false` when edge's desktop app is as new as this commit's app/desktop, else `true`: its newest change up
#       to this commit is in the commit edge's app was built from. Not a comparison of the two commits' files: a change
#       and its revert leave them the same, while a build between the two may be about to put its app out. A question
#       GitHub doesn't answer builds the app, or with `sure` (publish.sh, which has built it) fails.
#
# A checkout without its whole history has the rest fetched first (the commits alone, a second), and a history that is
# still cut short fails: its count would be a small number.
#
# Env: RELEASE_SHA; `verdict` and `app`: GITHUB_REPOSITORY and GH_TOKEN (contents: read).
set -euo pipefail
: "${RELEASE_SHA:?}"
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=.github/release/net.sh
. "$here/net.sh"
fail() { echo "::error::$*" >&2; exit 1; }

# relation <base> <head>: how <head> stands to <base>: ahead (holds it), identical, behind or diverged; or unknown.
relation() {
  local out
  out="$(gh api "repos/${GITHUB_REPOSITORY:?}/compare/$1...$2" --jq .status 2>/dev/null)" || out=""
  echo "${out:-unknown}"
}

# above <number> <number>: the first is the higher one.
above() { [ "$1" != "$2" ] && [ "$(printf '%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]; }

case "${1:-}" in
  number)
    shallow() { [ "$(git rev-parse --is-shallow-repository)" != false ]; }
    if shallow; then net git fetch -q --unshallow --filter=tree:0 --no-tags origin "$RELEASE_SHA" >&2 || true; fi
    if shallow; then fail "this checkout doesn't have main's whole history, so the build's number is unknown; run it again"; fi
    count="$(git rev-list --count "$RELEASE_SHA")"
    echo "$(tr -d '[:space:]' < "$here/minor").$count"
    ;;
  verdict)
    number="${2:?usage: edge-plan.sh verdict <number> <release.json>}" edge="${3:?usage: edge-plan.sh verdict <number> <release.json>}"
    tags="$(net git ls-remote --tags --refs origin 'refs/tags/build-*')" || fail "couldn't list the build-* tags, so it is unknown whether $number is free; run it again"
    # `<number> <commit>` each, the highest last.
    builds="$({
      sed -nE 's|^([0-9a-f]+)[[:space:]]+refs/tags/build-([0-9]+\.[0-9]+\.[0-9]+)$|\2 \1|p' <<< "$tags"
      jq -r 'select((.build // "" | test("^[0-9]+[.][0-9]+[.][0-9]+$")) and .commit != null) | "\(.build) \(.commit)"' "$edge"
    } | sort -V)"
    echo "highest build out: $(tail -1 <<< "$builds"); this one: $number $RELEASE_SHA" >&2
    while read -r build commit; do
      [ "$build" != "$number" ] || [ "$commit" = "$RELEASE_SHA" ] || fail "build $number is $commit's already, not $RELEASE_SHA's: a number never goes to two builds"
    done <<< "$builds"
    read -r build commit <<< "$(tail -1 <<< "$builds")" || true
    if [ -z "$build" ] || above "$number" "$build"; then echo build; exit 0; fi
    if [ "$build" != "$number" ]; then
      case "$(relation "$RELEASE_SHA" "$commit")" in
        ahead) ;;
        unknown) fail "couldn't tell whether $commit, whose build $build is out, is later than $RELEASE_SHA; run it again" ;;
        *) fail "build $build of $commit is out, which isn't a later commit than $RELEASE_SHA: its number $number would go down, and every install would see a downgrade" ;;
      esac
    fi
    # The tag alone can be of a publish that stopped before it listed the build: that one is made again.
    numbers='select(test("^[0-9]+[.][0-9]+[.][0-9]+$"))'
    listed="$(jq -r ".build // \"\" | $numbers" "$edge")"
    if [ -z "$listed" ] || above "$number" "$listed"; then
      lists="$(mktemp -d)"
      # The signed one goes up first (rollout.ts): a build in either is listed.
      if ! gh release download edge -R "${GITHUB_REPOSITORY:?}" -p rollout.signed -p rollout.json -D "$lists" --clobber >&2 ||
        ! listed="$(for list in "$lists"/rollout.*; do sed -n '/^{/,$p' "$list" | jq -er ".builds[].build | $numbers" || exit 1; done)"; then
        fail "couldn't read which builds are listed, so it is unknown whether $number is out; run it again"
      fi
      rm -rf "$lists"
    fi
    if grep -qxF "$number" <<< "$listed"; then echo out; exit 0; fi
    while read -r build; do
      if above "$build" "$number"; then echo older; exit 0; fi
    done <<< "$listed"
    echo "a publish of $number stopped before it was listed: it is built again" >&2
    echo build
    ;;
  app)
    edge="${2:?usage: edge-plan.sh app <release.json>}"
    has="$(jq -r '.appCommit // empty' "$edge")"
    sure="${3:-}"
    unsure() { [ "$sure" != sure ] || fail "couldn't read whether edge has this commit's desktop app already; run it again"; }
    changed="$(gh api "repos/${GITHUB_REPOSITORY:?}/commits?sha=$RELEASE_SHA&path=app/desktop&per_page=1" --jq '.[0].sha // empty' 2>/dev/null)" || changed=""
    echo "edge's app is built from ${has:-nothing}; app/desktop last changed in ${changed:-an unknown commit}" >&2
    if [ -n "$has" ] && [ -n "$changed" ]; then
      case "$(relation "$changed" "$has")" in
        ahead | identical) echo false; exit 0 ;;
        unknown) unsure ;;
      esac
    elif [ -n "$has" ]; then
      unsure
    fi
    echo true
    ;;
  *)
    echo "usage: edge-plan.sh number | verdict <number> <edge's release.json> | app <edge's release.json> [sure]" >&2
    exit 2
    ;;
esac
